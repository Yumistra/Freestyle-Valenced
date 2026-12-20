import { ToastActionCreators } from '@valenced/discord/actions'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { Tokens } from '@valenced/discord/common/tokens'
import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import { callNativeMethod } from '@valenced/modules/native'
import { getModuleWithImportedPath } from '@valenced/discord/utils/modules/finders'
import { instead } from '@valenced/patcher'
import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { useEffect, useState } from 'react'
import { AppState, ScrollView, View } from 'react-native'

/**
 * Voice Overlay: like the PC voice overlay, shows the people in your voice channel (avatar, name, green ring when speaking)
 * on top of other apps such as games. Native (Android) code draws it; the member list is sent from here (JS).
 */

const NATIVE = 'yumistra.voice-overlay'
const S = () => Stores as any

interface Settings {
	enabled: boolean
	onlySpeaking: boolean
	hideInDiscord: boolean
	scale: number
	opacity: number
	/** Opacity of people who aren't speaking */
	idleAlpha: number
	/** Prevent dragging */
	locked: boolean
	/** Touches pass through the overlay to the app underneath (game) */
	passThrough: boolean
	/** On long-pressing the overlay */
	longPress: 'menu' | 'chat' | 'discord' | 'off'
	/** Talk button when Discord is in push-to-talk mode */
	pttButton: boolean
	/** Chat button: tap, long press, hide */
	chatButton: 'tap' | 'long' | 'hidden'
	/** Block the overlay Discord shows itself */
	hideDiscordOverlay: boolean
	/** Use the friend nickname if there is one */
	friendNicknames: boolean
	/** Name position: right of avatar, left, hidden */
	names: 'right' | 'left' | 'hidden'
	x?: number
	y?: number
}
const DEFAULTS: Settings = {
	enabled: true,
	onlySpeaking: false,
	hideInDiscord: true,
	scale: 1,
	opacity: 1,
	idleAlpha: 0.45,
	locked: false,
	passThrough: false,
	longPress: 'menu',
	chatButton: 'long',
	hideDiscordOverlay: false,
	friendNicknames: true,
	pttButton: true,
	names: 'right',
}
let storage: any
const settings = (): Settings => ({ ...DEFAULTS, ...(storage?.cache ?? {}) })
const native = (name: string, args: any[] = []) =>
	Promise.resolve((callNativeMethod as any)(`${NATIVE}.${name}`, args))

function save(patch: Partial<Settings>) {
	storage?.set?.({ ...settings(), ...patch }, true)
	sendConfig()
}
/** Whether Discord voice input is in push-to-talk mode */
const isPttMode = () => {
	try {
		return S().MediaEngineStore?.getMode?.() === 'PUSH_TO_TALK'
	} catch {
		return false
	}
}

function sendConfig() {
	const s = settings()
	native('config', [
		JSON.stringify({ ...s, ptt: s.pttButton && isPttMode() }),
	]).catch(() => {})
}

/** The overlay's talk button: while held, same as holding Discord's talk button */
function pushToTalk(on: boolean) {
	try {
		const engine = S().MediaEngineStore?.getMediaEngine?.()
		find('setPushToTalkState')?.setPushToTalkState?.(engine, on)
	} catch (e: any) {
		toast(`Push to talk failed: ${e?.message ?? e}`)
	}
}

// ── People in the voice channel ─────────────────────────────────────────────
function avatarOf(userId: string, guildId?: string | null): string {
	try {
		const member = guildId
			? S().GuildMemberStore?.getMember?.(guildId, userId)
			: undefined
		if (member?.avatar)
			return `https://cdn.discordapp.com/guilds/${guildId}/users/${userId}/avatars/${member.avatar}.png?size=96`
		const u = S().UserStore?.getUser?.(userId)
		if (u?.avatar)
			return `https://cdn.discordapp.com/avatars/${userId}/${u.avatar}.png?size=96`
		return `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(userId) >> 22n) % 6n)}.png`
	} catch {
		return ''
	}
}
function nameOf(userId: string, guildId?: string | null): string {
	try {
		// Friend nicknames first, like on PC
		if (settings().friendNicknames) {
			const friend = S().RelationshipStore?.getNickname?.(userId)
			if (friend) return friend
		}
		const nick = guildId
			? S().GuildMemberStore?.getNick?.(guildId, userId)
			: undefined
		const u = S().UserStore?.getUser?.(userId)
		return nick || u?.globalName || u?.global_name || u?.username || userId
	} catch {
		return userId
	}
}

function snapshot() {
	const channelId = S().SelectedChannelStore?.getVoiceChannelId?.()
	if (!channelId) return []
	const guildId = S().ChannelStore?.getChannel?.(channelId)?.guild_id ?? null
	const states =
		S().VoiceStateStore?.getVoiceStatesForChannel?.(channelId) ?? {}
	const list = (Array.isArray(states) ? states : Object.values(states)) as any[]
	return list
		.map(v => {
			const id = v?.userId ?? v?.user_id
			if (!id) return null
			return {
				id,
				name: nameOf(id, guildId),
				avatar: avatarOf(id, guildId),
				speaking: !!S().SpeakingStore?.isSpeaking?.(id),
				muted: !!(v.selfMute || v.mute || v.self_mute),
				deafened: !!(v.selfDeaf || v.deaf || v.self_deaf),
				live: !!(v.selfStream || v.self_stream),
			}
		})
		.filter(Boolean)
		.sort((a: any, b: any) => a.name.localeCompare(b.name))
}

// ── Hiding Discord's floating call window (small tile at the top right) ─────────
const PIP_PATH = 'modules/voice_panel/native/pip/VoicePanelPIP.tsx'
let pipStatus = 'not found yet'
function patchCallTile(cleanup: (...f: any[]) => void) {
	cleanup(
		getModuleWithImportedPath(PIP_PATH, (mod: any) => {
			// It may be a plain function or wrapped in memo/forwardRef
			const targets: Array<[any, string]> = []
			// Screen components only (capitalized names or default). Helper functions are left alone
			const keys = Object.keys(mod ?? {}).filter(
				k =>
					k === 'default' ||
					/^[A-Z]/.test(k) ||
					/^[A-Z]/.test(mod[k]?.name ?? ''),
			)
			for (const key of keys) {
				const v = mod[key]
				if (typeof v === 'function') targets.push([mod, key])
				else if (v && typeof v === 'object') {
					if (typeof v.type === 'function') targets.push([v, 'type'])
					else if (typeof v.render === 'function') targets.push([v, 'render'])
				}
			}
			if (!targets.length) {
				pipStatus = `module found, nothing to patch (${Object.keys(mod ?? {}).join(', ')})`
				return
			}
			for (const [obj, key] of targets) {
				cleanup(
					instead(
						obj,
						key,
						function (this: unknown, args: any[], orig: (...a: any[]) => any) {
							const out = orig.apply(this, args)
							// Not rendering it at all can make Discord crash looking for this tile when the call ends: render it, but invisible and untouchable
							if (!settings().hideDiscordOverlay || out == null) return out
							return (
								<View style={{ opacity: 0 }} pointerEvents="none">
									{out}
								</View>
							)
						},
					),
				)
			}
			pipStatus = `patched ${targets.map(([o, k]) => (o === mod ? k : `${k}()`)).join(', ')}`
		}) as any,
	)
}

let timer: any
let lastSent = ''
let lastChannel: string | null | undefined
let lastPtt: boolean | undefined
function push() {
	clearTimeout(timer)
	timer = setTimeout(() => {
		try {
			// Resend settings every time a call is joined (defaults may have gone out before saved settings were read at startup)
			const ch = S().SelectedChannelStore?.getVoiceChannelId?.() ?? null
			const ptt = isPttMode()
			if (ch !== lastChannel || ptt !== lastPtt) {
				lastChannel = ch
				lastPtt = ptt
				if (ch) sendConfig()
			}
			const json = JSON.stringify(snapshot())
			if (json === lastSent) return
			lastSent = json
			native('update', [json]).catch(() => {})
		} catch {}
	}, 60)
}

// ── Events from the overlay: leave, quick chat ─────────────────────────
const find = (prop: string, ...props: string[]): any => {
	try {
		return lookupModule(withProps(prop, ...props))[0]
	} catch {}
}
const myId = () => {
	try {
		return S().UserStore?.getCurrentUser?.()?.id
	} catch {}
}
/** Time only if today, otherwise the date too */
function timeText(t: number) {
	const d = new Date(t)
	const now = new Date()
	const hm = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
	return d.toDateString() === now.toDateString()
		? hm
		: `${d.toLocaleDateString()} ${hm}`
}

let chatOn = false
let chatChannel: string | undefined
let chatTimer: any
let lastChat = ''

/** Recent messages for the quick chat (the voice channel's chat) */
function pushChat() {
	clearTimeout(chatTimer)
	chatTimer = setTimeout(() => {
		if (!chatOn || !chatChannel) return
		try {
			const ch = S().ChannelStore?.getChannel?.(chatChannel)
			const guildId = ch?.guild_id ?? null
			const msgs = S().MessageStore?.getMessages?.(chatChannel)
			const arr: any[] = msgs?.toArray?.() ?? msgs?._array ?? []
			const list = arr.slice(-40)
			// Like Discord: if the same person continues within 7 minutes, content only without name and avatar
			const messages = list.map((m, i) => {
				const prev = list[i - 1]
				const t =
					Number(m.timestamp?.valueOf?.() ?? Date.parse(m.timestamp)) ||
					Date.now()
				const pt = prev
					? Number(prev.timestamp?.valueOf?.() ?? Date.parse(prev.timestamp)) ||
						0
					: 0
				const head =
					!prev ||
					prev.author?.id !== m.author?.id ||
					t - pt > 7 * 60000 ||
					!!m.messageReference
				let color = ''
				try {
					color =
						(guildId &&
							S().GuildMemberStore?.getMember?.(guildId, m.author?.id)
								?.colorString) ||
						''
				} catch {}
				return {
					author: nameOf(m.author?.id, guildId),
					color,
					avatar: avatarOf(m.author?.id, guildId),
					time: timeText(t),
					content: (
						m.content ||
						(m.attachments?.length
							? `[${m.attachments.map((a: any) => a.filename).join(', ')}]`
							: m.stickerItems?.length || m.sticker_items?.length
								? '[Sticker]'
								: m.embeds?.length
									? '[Embed]'
									: '')
					).slice(0, 800),
					head,
				}
			})
			const json = JSON.stringify({ title: ch?.name ?? 'Voice chat', messages })
			if (json === lastChat) return
			lastChat = json
			native('chat', [json]).catch(() => {})
		} catch {}
	}, 120)
}

function openChat() {
	chatOn = true
	chatChannel = S().SelectedChannelStore?.getVoiceChannelId?.()
	lastChat = ''
	// Fetch recent messages if the channel hasn't been loaded yet
	try {
		const msgs = S().MessageStore?.getMessages?.(chatChannel)
		if (chatChannel && !(msgs?.length ?? msgs?._array?.length))
			find('fetchMessages', 'sendMessage')?.fetchMessages?.({
				channelId: chatChannel,
				limit: 30,
			})
	} catch {}
	pushChat()
}

function send(text: string) {
	const channelId =
		chatChannel ?? S().SelectedChannelStore?.getVoiceChannelId?.()
	const actions = find('sendMessage', 'receiveMessage')
	if (!channelId || !actions) return toast('Could not send the message')
	try {
		actions.sendMessage(
			channelId,
			{
				content: text,
				invalidEmojis: [],
				tts: false,
				validNonShortcutEmojis: [],
			},
			undefined,
			{},
		)
	} catch {
		toast('Could not send the message')
	}
}

function leave() {
	try {
		const v =
			find('selectVoiceChannel', 'disconnect') ?? find('selectVoiceChannel')
		if (typeof v?.disconnect === 'function') v.disconnect()
		else v?.selectVoiceChannel?.(null)
	} catch {
		toast('Could not leave the voice channel')
	}
}

/** Mute mic, deafen */
function toggle(kind: 'mute' | 'deafen') {
	try {
		const m = find('toggleSelfMute', 'toggleSelfDeaf')
		if (kind === 'mute') m.toggleSelfMute()
		else m.toggleSelfDeaf()
	} catch {
		toast(
			kind === 'mute'
				? 'Could not change the microphone'
				: 'Could not change the headset',
		)
	}
}

/**
 * Start/stop streaming (screen share). Done in the same order as mobile Discord's screen share button:
 *  start: if the call notification (foreground service) is running, the voice engine's startBroadcast (shows Android's screen recording consent)
 *  stop: stopBroadcast, stopStream for my stream, clear the broadcast source
 */
function stream() {
	try {
		const engine = find('getVoiceEngine')?.getVoiceEngine?.()
		const mine = S().ApplicationStreamingStore?.getCurrentUserActiveStream?.()
		if (mine) {
			engine?.stopBroadcast?.()
			const keyOf = find('encodeStreamKey')
			const key = keyOf?.encodeStreamKey
				? keyOf.encodeStreamKey(mine)
				: (mine.streamKey ??
					`${mine.streamType}:${mine.guildId}:${mine.channelId}:${mine.ownerId}`)
			;(find('stopStream', 'startStream') ?? find('stopStream'))?.stopStream?.(
				key,
			)
			find('setGoLiveSource')?.setGoLiveSource?.(null)
			return
		}
		if (typeof engine?.startBroadcast !== 'function')
			return toast('Go Live is not available here')
		const fg = find('isForegroundServiceRunning')
		const go = () => {
			try {
				engine.startBroadcast()
			} catch (e: any) {
				toast(`Go Live failed: ${e?.message ?? e}`)
			}
		}
		if (typeof fg?.isForegroundServiceRunning === 'function')
			fg.isForegroundServiceRunning((running: boolean) => {
				if (running) go()
				else toast('Go Live needs the call notification to be on')
			})
		else go()
	} catch (e: any) {
		toast(`Go Live failed: ${e?.message ?? e}`)
	}
}

/** Reports my state to the overlay menu */
let lastSelf = ''
function pushSelf() {
	try {
		const me = S().MediaEngineStore
		const st = [
			!!me?.isSelfMute?.(),
			!!me?.isSelfDeaf?.(),
			!!S().ApplicationStreamingStore?.getCurrentUserActiveStream?.(),
		]
		const k = st.join()
		if (k === lastSelf) return
		lastSelf = k
		native('self', st).catch(() => {})
	} catch {}
}

async function takeEvents() {
	let list: any[] = []
	try {
		list = JSON.parse(String(await native('events')))
	} catch {
		return
	}
	for (const e of list) {
		if (e?.type === 'ptt') pushToTalk(!!e.on)
		else if (
			e?.type === 'leave' ||
			(e?.type === 'action' && e.name === 'leave')
		)
			leave()
		else if (e?.type === 'action' && (e.name === 'mute' || e.name === 'deafen'))
			toggle(e.name)
		else if (e?.type === 'action' && e.name === 'stream') stream()
		else if (e?.type === 'chatOpen') openChat()
		else if (e?.type === 'chatClose') chatOn = false
		else if (e?.type === 'send' && typeof e.text === 'string') send(e.text)
	}
}

const toast = (text: string) => {
	try {
		;(ToastActionCreators as any).open(`voice-overlay-${Date.now()}`, { text })
	} catch {}
}

// ── Settings screen ───────────────────────────────────────────────────
/** Theme color (whichever of several token names exists) */
function color(names: string[], fallback: string) {
	try {
		const t: any = (Tokens as any).default ?? Tokens
		const theme = S().ThemeStore?.theme ?? 'dark'
		for (const n of names) {
			const c =
				t.colors?.[n] && t.internal?.resolveSemanticColor?.(theme, t.colors[n])
			if (typeof c === 'string') return c
		}
	} catch {}
	return fallback
}

/** Card grouping settings rows (the rounded box in Discord settings) */
function Card({ children }: { children: any }) {
	return (
		<View
			style={{
				borderRadius: 16,
				borderWidth: 1,
				borderColor: color(
					['BORDER_SUBTLE', 'BACKGROUND_MOD_SUBTLE'],
					'#ffffff14',
				),
				backgroundColor: color(
					['CARD_PRIMARY_BG', 'BACKGROUND_BASE_LOWER'],
					'#0f1012',
				),
				padding: 16,
				gap: 18,
			}}
		>
			{children}
		</View>
	)
}

/** Field for typing a percentage directly. Red hint when out of range, saved immediately when valid */
function PercentInput({
	label,
	description,
	value,
	min,
	max,
	onSave,
}: {
	label: string
	description?: string
	value: number
	min: number
	max: number
	onSave: (v: number) => void
}) {
	const { TextInput } = Design as any
	const [text, setText] = useState(String(Math.round(value * 100)))
	const n = Number(text)
	const bad = text.trim() === '' || !Number.isFinite(n) || n < min || n > max
	return (
		<TextInput
			label={label}
			description={description}
			value={text}
			keyboardType="numeric"
			placeholder={`${min} to ${max}`}
			errorMessage={bad ? `Enter a number from ${min} to ${max}.` : undefined}
			onChange={(v: string) => {
				const t = v.replace(/[^0-9]/g, '').slice(0, 3)
				setText(t)
				const x = Number(t)
				if (t && x >= min && x <= max) onSave(x / 100)
			}}
		/>
	)
}

function SettingsPage() {
	storage?.use?.()
	const {
		TableRowGroup,
		TableRow,
		TableSwitchRow,
		TableRadioGroup,
		TableRadioRow,
		Button,
		Text,
	} = Design as any
	const choose = <T extends string>(
		title: string,
		value: T,
		options: Array<[T, string, string?]>,
		onChange: (v: T) => void,
	) =>
		TableRadioGroup && TableRadioRow ? (
			<TableRadioGroup title={title} defaultValue={value} onChange={onChange}>
				{options.map(([v, label, sub]) => (
					<TableRadioRow key={v} label={label} subLabel={sub} value={v} />
				))}
			</TableRadioGroup>
		) : (
			<TableRowGroup title={title}>
				{options.map(([v, label, sub]) => (
					<TableRow
						key={v}
						label={`${v === value ? '✓ ' : ''}${label}`}
						subLabel={sub}
						onPress={() => onChange(v)}
					/>
				))}
			</TableRowGroup>
		)
	const s = settings()
	const [allowed, setAllowed] = useState<boolean | undefined>()
	useEffect(() => {
		const check = () =>
			native('canOverlay')
				.then(v => setAllowed(!!v))
				.catch(() => setAllowed(undefined))
		check()
		// Re-check after granting the permission in system settings and returning
		const sub = AppState.addEventListener(
			'change',
			st => st === 'active' && check(),
		)
		return () => sub.remove()
	}, [])
	const heading = (t: string) => (
		<Text variant="heading-lg/bold" style={{ marginTop: 8 }}>
			{t}
		</Text>
	)
	const copyLog = async () => {
		try {
			const st = await native('status')
			const words = [
				'microphone',
				'headphones',
				'screen',
				'phone',
				'chat',
				'send',
				'xsmall',
			]
			const found: string[] = []
			for (const w of words)
				found.push(`${w}: ${await native('findIcons', [w])}`)
			Clipboard.setString(
				`Voice Overlay log\nStatus: ${JSON.stringify(st)}\nCall tile: ${pipStatus}\n\nIcons:\n${found.join('\n')}`,
			)
			toast('Copied')
		} catch (e: any) {
			toast(`Could not copy: ${e?.message ?? e}`)
		}
	}
	return (
		<ScrollView
			contentContainerStyle={{ padding: 16, paddingBottom: 48, gap: 16 }}
		>
			{heading('Permission')}
			<TableRowGroup>
				<TableRow
					label={
						allowed
							? 'Display over other apps, allowed'
							: allowed === false
								? 'Display over other apps, not allowed'
								: 'Checking'
					}
					onPress={
						allowed
							? undefined
							: () =>
									native('requestOverlay').catch(() =>
										toast('Could not open the settings'),
									)
					}
					arrow={!allowed}
				/>
			</TableRowGroup>

			{heading('Overlay')}
			<TableRowGroup>
				<TableSwitchRow
					label="Show the overlay"
					value={s.enabled}
					onValueChange={(v: boolean) => save({ enabled: v })}
				/>
				<TableSwitchRow
					label="Only people talking"
					value={s.onlySpeaking}
					onValueChange={(v: boolean) => save({ onlySpeaking: v })}
				/>
				<TableSwitchRow
					label="Hide while Discord is open"
					value={s.hideInDiscord}
					onValueChange={(v: boolean) => save({ hideInDiscord: v })}
				/>
				<TableSwitchRow
					label="Push to talk button"
					value={s.pttButton}
					onValueChange={(v: boolean) => save({ pttButton: v })}
				/>
				<TableSwitchRow
					label="Use friend nicknames"
					value={s.friendNicknames}
					onValueChange={(v: boolean) => (
						save({ friendNicknames: v }), (lastSent = ''), push()
					)}
				/>
				<TableSwitchRow
					label="Hide Discord's floating call"
					value={s.hideDiscordOverlay}
					onValueChange={(v: boolean) => save({ hideDiscordOverlay: v })}
				/>
			</TableRowGroup>

			{heading('Touch')}
			<TableRowGroup>
				<TableSwitchRow
					label="Lock position"
					value={s.locked}
					onValueChange={(v: boolean) => save({ locked: v })}
				/>
				<TableSwitchRow
					label="Touches go through"
					value={s.passThrough}
					onValueChange={(v: boolean) => save({ passThrough: v })}
				/>
			</TableRowGroup>
			{choose(
				'Chat button',
				s.chatButton,
				[
					['long', 'Long press to open'],
					['tap', 'Tap to open'],
					['hidden', 'Hidden'],
				],
				v => save({ chatButton: v }),
			)}
			{choose(
				'Long press the overlay',
				s.longPress,
				[
					['menu', 'Menu'],
					['chat', 'Chat'],
					['discord', 'Open Discord'],
					['off', 'Nothing'],
				],
				v => save({ longPress: v }),
			)}

			{heading('Appearance')}
			<Card>
				<PercentInput
					label="Size"
					value={s.scale}
					min={50}
					max={200}
					onSave={v => save({ scale: v })}
				/>
				<PercentInput
					label="Opacity"
					value={s.opacity}
					min={20}
					max={100}
					onSave={v => save({ opacity: v })}
				/>
				<PercentInput
					label="People not talking"
					value={s.idleAlpha}
					min={10}
					max={100}
					onSave={v => save({ idleAlpha: v })}
				/>
			</Card>

			{choose(
				'Names',
				s.names,
				[
					['right', 'Right of the avatar'],
					['left', 'Left of the avatar'],
					['hidden', 'Hidden'],
				],
				v => save({ names: v }),
			)}

			{heading('More')}
			<View style={{ gap: 10 }}>
				<Button
					size="lg"
					variant="secondary"
					text="Reset position"
					onPress={() => save({ x: 24, y: 200 })}
				/>
				<Button
					size="lg"
					variant="secondary"
					text="Copy log"
					onPress={copyLog}
				/>
			</View>
		</ScrollView>
	)
}

export default plugin({
	jsonStorage: { load: true, default: DEFAULTS },
	start({ cleanup, jsonStorage }: any) {
		storage = jsonStorage
		patchCallTile(cleanup)
		sendConfig()
		// Loading saved settings can take time, so once more a little later
		const again = [setTimeout(sendConfig, 1500), setTimeout(sendConfig, 5000)]
		cleanup(() => again.forEach(clearTimeout))
		for (const name of ['MediaEngineStore', 'ApplicationStreamingStore']) {
			const st = S()[name]
			if (!st?.addChangeListener) continue
			st.addChangeListener(pushSelf)
			cleanup(() => st.removeChangeListener?.(pushSelf))
		}
		pushSelf()
		const stores = [
			'SpeakingStore',
			'VoiceStateStore',
			'SelectedChannelStore',
			'UserStore',
			'GuildMemberStore',
			'ApplicationStreamingStore',
			'RelationshipStore',
			'MediaEngineStore',
		]
		for (const name of stores) {
			const st = S()[name]
			if (!st?.addChangeListener) continue
			st.addChangeListener(push)
			cleanup(() => st.removeChangeListener?.(push))
		}
		push()
		// Quick chat updates whenever messages change
		const ms = S().MessageStore
		if (ms?.addChangeListener) {
			ms.addChangeListener(pushChat)
			cleanup(() => ms.removeChangeListener?.(pushChat))
		}
		// Events from the overlay (polled often only while in a voice channel)
		// Much more often when the talk button is visible so presses register right away (0.04 s), otherwise every 0.25 s
		let ev: any
		let fast = false
		const loop = () => {
			const inCall = !!S().SelectedChannelStore?.getVoiceChannelId?.()
			if (chatOn || inCall) takeEvents()
			fast = inCall && settings().pttButton && isPttMode()
			ev = setTimeout(loop, fast ? 40 : 250)
		}
		ev = setTimeout(loop, 250)
		cleanup(() => clearTimeout(ev))
		// Leaving the voice channel also closes the chat window
		const sel = S().SelectedChannelStore
		const onSel = () => {
			if (chatOn && !sel?.getVoiceChannelId?.()) {
				chatOn = false
				native('closeChat').catch(() => {})
			}
		}
		sel?.addChangeListener?.(onSel)
		cleanup(() => sel?.removeChangeListener?.(onSel))
		// Save the dragged position (it stays there next time Discord starts)
		const pos = setInterval(() => {
			native('position')
				.then((p: any) => {
					if (!Array.isArray(p)) return
					const s = settings()
					if (p[0] !== s.x || p[1] !== s.y)
						storage?.set?.({ ...s, x: p[0], y: p[1] }, true)
				})
				.catch(() => {})
		}, 5000)
		cleanup(() => clearInterval(pos))
		cleanup(() => {
			clearTimeout(timer)
			native('update', ['[]']).catch(() => {})
		})
	},
	SettingsComponent: SettingsPage,
} as any)
