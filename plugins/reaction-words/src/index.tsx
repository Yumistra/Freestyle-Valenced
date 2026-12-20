import {
	ActionSheetActionCreators,
	AlertActionCreators,
} from '@valenced/discord/actions'
import { Tokens } from '@valenced/discord/common/tokens'
import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import { lookupModule, getModules } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { callNativeMethod } from '@valenced/modules/native'
import { instead as rawInstead } from '@valenced/patcher'

/**
 * If the Valenced patcher fails (e.g. a function another plugin already wrapped, "trap result is not configurable"),
 * replace the function directly so the feature still works. If that fails too, only that patch is skipped.
 */
const failedPatches: string[] = []
function instead(
	obj: any,
	name: string,
	fn: (this: any, args: any[], orig: any) => any,
): () => void {
	try {
		return rawInstead(obj, name, fn)
	} catch (e) {
		const why = String((e as any)?.message ?? e)
		try {
			const prev = obj[name]
			if (typeof prev !== 'function') throw new Error('not a function')
			const wrapped = function (this: any) {
				return fn.call(this, Array.prototype.slice.call(arguments), prev)
			}
			try {
				Object.defineProperty(obj, name, {
					value: wrapped,
					configurable: true,
					writable: true,
					enumerable: true,
				})
			} catch {
				obj[name] = wrapped
			}
			if (obj[name] !== wrapped) throw new Error('could not replace')
			failedPatches.push(`${name}: fallback used (${why})`)
			return () => {
				if (obj[name] !== wrapped) return
				try {
					Object.defineProperty(obj, name, {
						value: prev,
						configurable: true,
						writable: true,
						enumerable: true,
					})
				} catch {
					obj[name] = prev
				}
			}
		} catch (e2) {
			failedPatches.push(
				`${name}: skipped (${why}; ${String((e2 as any)?.message ?? e2)})`,
			)
			return () => {}
		}
	}
}
import { lookupGeneratedIconComponent } from '@valenced/utils/discord'
import { useEffect, useRef, useState } from 'react'
import {
	Keyboard,
	Platform,
	ScrollView,
	Switch as RNSwitch,
	Text as RNText,
	View,
} from 'react-native'

/**
 * Reaction+ (formerly Reaction Words)
 *  - Adds a "React with a word" row to the sheet shown when long-pressing a message. Typing a word reacts with letter emojis (🇵🇱🇺🇬🇮🇳).
 *    When the same letter comes up again, alternate shapes like 🅰️ ⭕ are used.
 *  - Long-pressing the "Add reaction" button next to reactions reacts with every emoji on that message.
 *    Without Nitro, emojis that only exist as super reactions are skipped.
 * In Discord chat, long-pressing the add reaction button calls handleLongPressReaction without a reaction.
 */

const D = () => Design as any
const S = () => Stores as any
const VS = '️'

let seq = 0
/** No notifications (toasts) are shown */
const toast = (_text: string) => {}

// ── Adding reactions ───────────────────────────────────────────────────

/** lookupModule returns [module, ...] */
const find = (...props: string[]) => {
	try {
		return (lookupModule(withProps(...(props as [string])) as any) as any)?.[0]
	} catch {}
}

let reactionMod: any
function reactions(): any {
	reactionMod ??= find('addReaction', 'removeReaction')
	return reactionMod
}

const isNitro = () => {
	try {
		return (S().UserStore?.getCurrentUser?.()?.premiumType ?? 0) > 0
	} catch {
		return false
	}
}

async function react(
	channelId: string,
	messageId: string,
	emoji: any,
	burst = false,
) {
	const m = reactions()
	if (typeof m?.addReaction !== 'function')
		throw new Error('Could not find how Discord adds reactions')
	await m.addReaction(
		channelId,
		messageId,
		emoji,
		undefined,
		burst ? { burst: true } : undefined,
	)
}

/** Whether it's the same emoji (id for custom, name for Unicode; variation selectors ignored) */
const keyOf = (e: any) =>
	e?.id ? `id:${e.id}` : `u:${String(e?.name ?? '').replace(/️/g, '')}`

let busy = false
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/**
 * Sends reactions one at a time. Doesn't wait for Discord's response; after sending, rests for the set time and sends the next
 * (for both react-all and words)
 */
async function run(_label: string, jobs: Array<() => Promise<void>>) {
	if (busy) return
	busy = true
	try {
		note(`send ${jobs.length} reactions, ${wordDelay()} ms apart`)
		for (let i = 0; i < jobs.length; i++) {
			jobs[i]().catch((e: any) =>
				note(
					`reaction ${i + 1} failed: ${String(e?.message ?? e).slice(0, 200)}`,
				),
			)
			if (i < jobs.length - 1) await sleep(wordDelay())
		}
	} finally {
		busy = false
	}
}

// ── 1. React with every emoji on the message ──────────────────────────────────

function reactWithAll(message: any, channel: any) {
	const list: any[] = message?.reactions ?? []
	const nitro = isNitro()
	const jobs: Array<() => Promise<void>> = []
	let skipped = 0
	for (const r of list) {
		const normal =
			(r.count ?? 0) - (r.me ? 1 : 0) > 0 ||
			(r.count ?? 0) > (r.burst_count ?? 0)
		if (!r.me && (r.count ?? 0) > 0 && normal)
			jobs.push(() => react(channel.id, message.id, r.emoji))
		if ((r.burst_count ?? 0) > 0 && !r.me_burst) {
			if (nitro) jobs.push(() => react(channel.id, message.id, r.emoji, true))
			else skipped++
		}
	}
	if (!jobs.length)
		return toast(
			skipped
				? 'Only super reactions left, they need Nitro'
				: 'You already reacted with all of them',
		)
	run('React with all', jobs)
}

// ── 2. React with a word ──────────────────────────────────────────────

const REGIONAL = (c: string) =>
	String.fromCodePoint(0x1f1e6 + c.charCodeAt(0) - 65)
/** Alternate shapes used when the same letter repeats */
const ALT: Record<string, string[]> = {
	A: ['🅰' + VS],
	B: ['🅱' + VS],
	C: ['©' + VS],
	E: ['📧'],
	I: ['ℹ' + VS],
	M: ['Ⓜ' + VS],
	O: ['🅾' + VS, '⭕'],
	P: ['🅿' + VS],
	R: ['®' + VS],
	X: ['❌', '✖' + VS],
	'!': ['❗', '❕'],
	'?': ['❓', '❔'],
}
const KEYCAP = (d: string) => `${d}${VS}⃣`

function choices(ch: string): string[] {
	if (/[A-Z]/.test(ch)) return [REGIONAL(ch), ...(ALT[ch] ?? [])]
	if (/[0-9]/.test(ch)) return [KEYCAP(ch)]
	return ALT[ch] ?? []
}

/** Word to a list of emojis. Letters that can't be made go into missing */
function spell(
	word: string,
	taken: Set<string>,
): {
	emojis: string[]
	missing: string[]
	items: Array<{ ch: string; emoji?: string }>
} {
	const used = new Set(taken)
	const emojis: string[] = []
	const missing: string[] = []
	/** In letter order (letters that can't be used have no emoji) */
	const items: Array<{ ch: string; emoji?: string }> = []
	for (const raw of word.toUpperCase()) {
		if (raw === ' ') continue
		const pick = choices(raw).find(e => !used.has(keyOf({ name: e })))
		if (!pick) {
			missing.push(raw)
			items.push({ ch: raw })
			continue
		}
		used.add(keyOf({ name: pick }))
		emojis.push(pick)
		items.push({ ch: raw, emoji: pick })
	}
	return { emojis, missing, items }
}

/** Number of distinct reactions allowed on one message (Discord's limit) */
const MAX_REACTIONS = 20

/**
 * Emojis that can't be used in the word: every reaction already on the message.
 * Tapping a 🇭 someone already added doesn't create a new reaction but bumps that earlier one's count, scrambling the word order
 */
const takenOf = (message: any) =>
	new Set<string>((message?.reactions ?? []).map((r: any) => keyOf(r.emoji)))
/** Number of reactions that can still be added */
const roomOf = (message: any) =>
	Math.max(0, MAX_REACTIONS - (message?.reactions?.length ?? 0))

/** The letter if it's 🇦–🇿 */
function regionalLetter(e: string): string | undefined {
	const cp = e.codePointAt(0) ?? 0
	return cp >= 0x1f1e6 && cp <= 0x1f1ff
		? String.fromCharCode(65 + cp - 0x1f1e6)
		: undefined
}

/** One preview cell: letter emojis as blue squares like Discord reactions (the phone font shows them as plain letters) */
function PreviewChar({
	emoji,
	ch,
	bad,
}: {
	emoji?: string
	ch: string
	bad?: boolean
	key?: number
}) {
	const letter = emoji ? regionalLetter(emoji) : undefined
	if (bad || !emoji)
		return (
			<View
				style={{
					width: 34,
					height: 34,
					borderRadius: 6,
					borderWidth: 1.5,
					borderColor: 'rgba(242,63,67,0.7)',
					alignItems: 'center',
					justifyContent: 'center',
				}}
			>
				<RNText
					style={{
						fontSize: 18,
						fontWeight: '700',
						color: '#F23F43',
						textDecorationLine: 'line-through',
					}}
				>
					{ch}
				</RNText>
			</View>
		)
	if (letter)
		return (
			<View
				style={{
					width: 34,
					height: 34,
					borderRadius: 6,
					backgroundColor: '#55ACEE',
					alignItems: 'center',
					justifyContent: 'center',
				}}
			>
				<RNText style={{ fontSize: 20, fontWeight: '800', color: '#FFFFFF' }}>
					{letter}
				</RNText>
			</View>
		)
	return (
		<View
			style={{
				width: 34,
				height: 34,
				alignItems: 'center',
				justifyContent: 'center',
			}}
		>
			<RNText style={{ fontSize: 26, lineHeight: 32 }}>{emoji}</RNText>
		</View>
	)
}

function WordInput({
	message,
	onChange,
	onSubmit,
}: {
	message: any
	onChange: (v: string) => void
	onSubmit: () => void
}) {
	const { TextInput, Text } = D()
	const [v, setV] = useState('')
	const { items } = spell(v, takenOf(message))
	const room = roomOf(message)
	// Letters beyond the limit can't be added (only up to room from the start)
	let n = 0
	const shown = items.map(it => {
		if (!it.emoji) return { ...it, bad: true, why: 'used' as const }
		n++
		return n > room
			? { ...it, bad: true, why: 'full' as const }
			: { ...it, bad: false, why: undefined }
	})
	const used = shown.some(it => it.why === 'used')
	const full = shown.some(it => it.why === 'full')
	return (
		// The sheet centers its contents, so the input only grew to its text width: make it fill the width
		<View style={{ gap: 12, alignSelf: 'stretch', width: '100%' }}>
			<View style={{ alignSelf: 'stretch', width: '100%' }}>
				<TextInput
					value={v}
					placeholder="Type a word"
					autoFocus
					autoCapitalize="characters"
					onChange={(t: string) => {
						setV(t)
						onChange(t)
					}}
					returnKeyType="send"
					onSubmitEditing={onSubmit}
					isClearable
				/>
			</View>
			{/* Preview: removed when nothing is typed. Unusable letters get a red outline in place, with the reason on one line below */}
			{shown.length ? (
				<View style={{ alignSelf: 'stretch', gap: 8 }}>
					<View
						style={{
							flexDirection: 'row',
							flexWrap: 'wrap',
							justifyContent: 'center',
							alignItems: 'center',
							gap: 6,
						}}
					>
						{shown.map((it, i) => (
							<PreviewChar key={i} emoji={it.emoji} ch={it.ch} bad={it.bad} />
						))}
					</View>
					{used || full ? (
						<Text
							variant="text-sm/medium"
							color="text-muted"
							style={{ textAlign: 'center' }}
						>
							{[
								used
									? 'Red letters are already on the message or have no other look left'
									: '',
								full
									? `Only ${room} more reaction${room === 1 ? '' : 's'} fit (${MAX_REACTIONS} max)`
									: '',
							]
								.filter(Boolean)
								.join('. ')}
						</Text>
					) : null}
				</View>
			) : null}
		</View>
	)
}

function openWordDialog(message: any, channel: any) {
	const { AlertModal, AlertActionButton } = D()
	const key = `reaction-words-${seq++}`
	let word = ''
	let sent = false
	const go = () => {
		if (sent) return
		Keyboard.dismiss()
		const emojis = spell(word, takenOf(message)).emojis.slice(
			0,
			roomOf(message),
		)
		if (!emojis.length) return toast('Type a word first')
		sent = true
		run(
			'React with a word',
			emojis.map(
				name => () =>
					react(channel.id, message.id, { id: null, name, animated: false }),
			),
		)
	}
	const close = () => {
		try {
			;(AlertActionCreators as any).dismissAlert?.(key)
		} catch {}
	}
	// With the keyboard open, the first tap in the sheet only dismisses the keyboard and doesn't reach the button (the Discord sheet's ScrollView).
	// So the View wrapping the button watches the finger down/up itself and presses it instead if the keyboard was open at that time
	const firstTap = (action: () => void, child: any) => {
		let kb = false
		return (
			<View
				key={child.key}
				onTouchStart={() => {
					kb =
						typeof (Keyboard as any).isVisible === 'function'
							? (Keyboard as any).isVisible()
							: false
				}}
				onTouchEnd={() => {
					if (!kb) return // Without the keyboard, the button presses on its own
					kb = false
					action()
				}}
			>
				{child}
			</View>
		)
	}
	AlertActionCreators.openAlert(
		key,
		<AlertModal
			title="React with a word"
			content={
				<WordInput
					message={message}
					onChange={v => (word = v)}
					onSubmit={() => {
						// The keyboard's send key
						go()
						if (sent) close()
					}}
				/>
			}
			actions={[
				firstTap(
					() => {
						go()
						if (sent) close()
					},
					<AlertActionButton
						key="go"
						text="React"
						variant="primary"
						onPress={go}
					/>,
				),
				firstTap(
					() => {
						Keyboard.dismiss()
						close()
					},
					<AlertActionButton
						key="no"
						text="Cancel"
						variant="secondary"
						onPress={() => Keyboard.dismiss()}
					/>,
				),
			]}
		/>,
	)
}

// ── Adding a row to the message long-press sheet ───────────────────────────────

const nameOf = (t: any): string =>
	t?.name ||
	t?.displayName ||
	t?.type?.name ||
	t?.type?.displayName ||
	t?.render?.name ||
	''
function isGroup(n: any) {
	if (!n || typeof n !== 'object' || Array.isArray(n)) return false
	const G = D().ActionSheetRow?.Group
	return (G && n.type === G) || /ActionSheetRowGroup$/.test(nameOf(n.type))
}
const flat = (c: any): any[] => (Array.isArray(c) ? c.flatMap(flat) : [c])

function addRow(
	node: any,
	message: any,
	channel: any,
	close: () => void,
	depth = 0,
): any {
	if (!node || typeof node !== 'object' || depth > 12) return node
	if (Array.isArray(node)) {
		let changed = false
		const out = node.map(n => {
			const r = addRow(n, message, channel, close, depth + 1)
			if (r !== n) changed = true
			return r
		})
		return changed ? out : node
	}
	const props = node.props
	if (!props) return node
	const kids = flat(props.children)
	const groupAt = kids.findIndex(isGroup)
	if (groupAt >= 0) {
		if (kids.some((k: any) => k?.key === 'reaction-words')) return node
		const { ActionSheetRow } = D()
		const Icon: any =
			lookupGeneratedIconComponent('ReactionIcon' as any) ??
			lookupGeneratedIconComponent('EmojiSmileIcon' as any)
		const group = (
			<ActionSheetRow.Group key="reaction-words" hasIcons>
				<ActionSheetRow
					label="React with a word"
					icon={Icon ? <ActionSheetRow.Icon IconComponent={Icon} /> : undefined}
					onPress={() => {
						close()
						setTimeout(() => openWordDialog(message, channel), 350)
					}}
				/>
			</ActionSheetRow.Group>
		)
		const next = [...kids]
		next.splice(groupAt, 0, group)
		return { ...node, props: { ...props, children: next } }
	}
	if (props.children == null || typeof props.children !== 'object') return node
	const c = addRow(props.children, message, channel, close, depth + 1)
	return c === props.children
		? node
		: { ...node, props: { ...props, children: c } }
}

const innerWrapped = new WeakMap<any, any>()
function patchSheet(cleanup: (...f: any[]) => void) {
	const patched = new WeakSet<any>()
	const render = (args: any[], orig: (...a: any[]) => any, self: unknown) => {
		const out = orig.apply(self, args)
		try {
			const p = args[0] ?? {}
			const channel =
				p.channel ??
				S().ChannelStore?.getChannel?.(p.channelId ?? p.message?.channel_id)
			const message =
				p.message ?? S().MessageStore?.getMessage?.(channel?.id, p.messageId)
			if (!message || !channel) return out
			const close = () => {
				try {
					if (typeof p.onClose === 'function') p.onClose()
					else (ActionSheetActionCreators as any).hideActionSheet()
				} catch {}
			}
			const direct = addRow(out, message, channel, close)
			if (direct !== out) return direct
			// If the outer component returns only a single inner component, wrap the inner one
			const type = out?.type
			if (type && typeof type !== 'string') {
				const MEMO = Symbol.for('react.memo')
				const inner = type.$$typeof === MEMO ? type.type : type
				if (typeof inner === 'function') {
					let w = innerWrapped.get(type)
					if (!w) {
						w = function ReactionWordsSheet(props: any) {
							const o = inner(props)
							try {
								return addRow(o, message, channel, close)
							} catch {
								return o
							}
						}
						innerWrapped.set(type, w)
					}
					return { ...out, type: w }
				}
			}
		} catch {}
		return out
	}
	const patchMod = (mod: any) => {
		if (!mod || typeof mod.default !== 'function' || patched.has(mod))
			return mod
		try {
			cleanup(
				instead(
					mod,
					'default',
					function (this: unknown, args: any[], orig: (...a: any[]) => any) {
						return render(args, orig, this)
					},
				),
			)
			patched.add(mod)
			return mod
		} catch {
			const Original = mod.default
			return {
				...mod,
				default: (props: any) => render([props], Original, undefined),
			}
		}
	}
	cleanup(
		instead(
			ActionSheetActionCreators as any,
			'openLazy',
			function (this: unknown, args: any[], orig: (...a: any[]) => any) {
				try {
					const [sheet, key] = args
					if (
						key === 'MessageLongPressActionSheet' &&
						typeof sheet?.then === 'function'
					)
						args[0] = sheet.then((m: any) => patchMod(m))
				} catch {}
				return orig.apply(this, args)
			},
		),
	)
}

// ── Long-pressing the add reaction button ────────────────────────────────────

let eventUtils: any
let storage: any
const DEFAULT_IGNORE = 1000
const DEFAULT_WORD_DELAY = 300
/** Time from one letter to the next when reacting with a word (ms) */
const wordDelay = (): number => {
	const v = Number(storage?.cache?.wordDelay)
	return Number.isFinite(v) && v >= 0 ? v : DEFAULT_WORD_DELAY
}
const ignoreMs = (): number => {
	const v = Number(storage?.cache?.ignoreMs)
	return Number.isFinite(v) && v > 0 ? v : DEFAULT_IGNORE
}
const look = () => ({
	fitSize: storage?.cache?.fitSize !== false,
	wordButton: storage?.cache?.wordButton !== false,
})
const sendLook = () =>
	Promise.resolve(
		(callNativeMethod as any)(`${NATIVE}.setLook`, [
			look().fitSize,
			look().wordButton,
		]),
	).catch(() => {})
const sendIgnoreMs = () =>
	Promise.resolve(
		(callNativeMethod as any)(`${NATIVE}.setIgnoreMs`, [ignoreMs()]),
	).catch(() => {})
/** Whether the Android part is active (only then is a reaction tap briefly held to check) */
let nativeOk = false
const NATIVE = 'yumistra.reaction-words'

/** The counter value if the add reaction button was just long-pressed (the same value until the simulated long press ends), else 0 */
async function addPending(): Promise<
	{ seq: number; kind: string } | undefined
> {
	if (!nativeOk) return undefined
	try {
		const r = await (callNativeMethod as any)(`${NATIVE}.addPending`, [])
		// "counter:kind" (all = react with everything, word = word reaction dialog)
		const m = typeof r === 'string' ? /^(\d+):(\w+)$/.exec(r) : null
		return m ? { seq: Number(m[1]), kind: m[2] } : undefined
	} catch {
		return undefined
	}
}
/** Long-press counter values already handled by react-all */
let handledSeq = 0

/**
 * When a reaction long press/tap arrives, check with Android. If the add reaction button was just long-pressed,
 * drop the original action (open list, toggle) and react with everything only the first time.
 */
function viaPending(inst: any, event: any, orig: (e: any) => void) {
	let d: any
	let copy: any = event
	try {
		eventUtils ??= find('getNativeSyntheticEventData')
		d =
			eventUtils?.getNativeSyntheticEventData?.(event) ??
			event?.nativeEvent ??
			event
		// If the event is reused while waiting the original action fails, so pass a copy of its contents
		if (event?.nativeEvent)
			copy = {
				...event,
				nativeEvent: JSON.parse(JSON.stringify(event.nativeEvent)),
			}
	} catch {}
	addPending().then(p => {
		note(
			`event message=${d?.messageId ?? '?'} pending=${p ? `${p.seq}:${p.kind}` : 'none'} handled=${handledSeq}`,
		)
		if (!p) return orig(copy)
		if (p.seq === handledSeq || !d?.messageId) return
		handledSeq = p.seq
		try {
			const result = inst.getMessageData?.(d.messageId)
			if (!result?.message || !result.messageChannel) return
			note(`do ${p.kind} on ${d.messageId}`)
			if (p.kind === 'word')
				openWordDialog(result.message, result.messageChannel)
			else reactWithAll(result.message, result.messageChannel)
		} catch {}
	})
}

/**
 * When the add reaction button is long-pressed, Android notifies Discord via a long press on the first reaction.
 * So when a reaction long press (or a tap, if the order changes) arrives, check with Android,
 * and if it matches, react with everything instead of the original action (open the reaction list, toggle the reaction).
 */
function wrapInstance(inst: any) {
	for (const name of ['handleTapReaction', 'handleLongPressReaction']) {
		const orig = inst?.[name]
		if (typeof orig !== 'function' || orig.__reactionWords) continue
		const wrapped = function (this: unknown, event: any) {
			if (!nativeOk) return orig.apply(this, arguments as any)
			const self = this
			viaPending(inst, event, e => orig.call(self, e))
		}
		;(wrapped as any).__reactionWords = true
		inst[name] = wrapped
	}
}

function patchHandlers(cleanup: (...f: any[]) => void) {
	cleanup(
		getModules(withProps('MessagesHandlers') as any, (mod: any) => {
			const Orig = mod?.MessagesHandlers
			if (typeof Orig !== 'function' || Orig.__reactionWords) return
			// Wrap the instance created when the chat screen does new MessagesHandlers(...)
			const Patched: any = function (this: unknown, ...args: any[]) {
				const inst = Reflect.construct(Orig, args, Patched)
				wrapInstance(inst)
				return inst
			}
			Patched.prototype = Orig.prototype
			Patched.__reactionWords = true
			Object.setPrototypeOf(Patched, Orig)
			try {
				mod.MessagesHandlers = Patched
			} catch {
				return
			}
			cleanup(() => {
				if (mod.MessagesHandlers === Patched) mod.MessagesHandlers = Orig
			})
		}) as any,
	)
}

// ── Log ────────────────────────────────────────────────────────

const VERSION = '1.0.5'
/** Recent events (for copying the log) */
const jlog: string[] = []
function note(msg: string) {
	const d = new Date()
	const t = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`
	jlog.push(`${t} ${msg}`)
	if (jlog.length > 60) jlog.shift()
}

async function buildLog(): Promise<string> {
	const lines: string[] = []
	const add = (k: string, v: unknown) =>
		lines.push(`${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
	lines.push('Reaction+ log')
	add('Time', new Date().toISOString())
	add('Plugin', VERSION)
	if (failedPatches.length) add('Patches', failedPatches)
	try {
		const C: any = Platform.constants ?? {}
		add('Platform', `${Platform.OS} ${Platform.Version}`)
		add(
			'Device',
			`${C.Manufacturer ?? '?'} ${C.Model ?? '?'} (${C.Brand ?? '?'})`,
		)
		add(
			'React Native',
			C.reactNativeVersion
				? `${C.reactNativeVersion.major}.${C.reactNativeVersion.minor}.${C.reactNativeVersion.patch}`
				: '?',
		)
	} catch {}
	try {
		add('Theme', S().ThemeStore?.theme ?? '?')
		add('Nitro', isNitro())
	} catch {}
	add('Settings', storage?.cache ?? {})
	add('Native ok (ping)', nativeOk)
	add(
		'Reaction module',
		typeof reactions()?.addReaction === 'function' ? 'found' : 'missing',
	)
	add('Event utils', eventUtils ? 'found' : 'not used yet')
	add('Handled long press seq', handledSeq)
	try {
		const st = await (callNativeMethod as any)(`${NATIVE}.status`, [])
		lines.push('')
		lines.push('Android part:')
		for (const [k, v] of Object.entries(st ?? {}))
			if (k !== 'log') add(`  ${k}`, v)
		if (st?.log) {
			lines.push('')
			lines.push('Android recent:')
			lines.push(String(st.log))
		}
	} catch (e: any) {
		lines.push('')
		lines.push(
			`Android part: not reachable (${String(e?.stack ?? e?.message ?? e).slice(0, 800)})`,
		)
	}
	lines.push('')
	lines.push('JS recent:')
	lines.push(jlog.length ? jlog.join('\n') : '(nothing yet)')
	// Detailed state and history for each add reaction button
	try {
		const dump = await (callNativeMethod as any)(`${NATIVE}.dump`, [])
		lines.push('')
		lines.push('Buttons (detailed):')
		lines.push(String(dump ?? '(empty)'))
	} catch (e: any) {
		lines.push('')
		lines.push(
			`Buttons (detailed): not reachable (${String(e?.message ?? e).slice(0, 300)})`,
		)
	}
	return lines.join('\n')
}

// ── Settings screen ───────────────────────────────────────────────────

/** Theme color (as CSS) */
function col(names: string[], fallback: string) {
	try {
		const t: any = (Tokens as any).default ?? Tokens
		const theme = S().ThemeStore?.theme ?? 'dark'
		for (const n of names) {
			const key = t.colors?.[n]
			if (!key) continue
			const c = t.internal.resolveSemanticColor(theme, key)
			if (typeof c === 'string' && c) return c
		}
	} catch {}
	return fallback
}
const C = () => ({
	card: col(
		['CARD_PRIMARY_BG', 'BACKGROUND_SECONDARY', 'BACKGROUND_BASE_LOWER'],
		'#1e1f22',
	),
	border: col(
		['BORDER_SUBTLE', 'BACKGROUND_MODIFIER_ACCENT'],
		'rgba(128,128,128,0.25)',
	),
	pill: col(
		[
			'BACKGROUND_MOD_SUBTLE',
			'BACKGROUND_SECONDARY_ALT',
			'BACKGROUND_MODIFIER_HOVER',
		],
		'rgba(128,128,128,0.16)',
	),
	pillBorder: col(
		['BORDER_SUBTLE', 'BACKGROUND_MODIFIER_ACCENT'],
		'rgba(128,128,128,0.25)',
	),
	tile: col(
		['BACKGROUND_MOD_NORMAL', 'BACKGROUND_TERTIARY'],
		'rgba(128,128,128,0.24)',
	),
	icon: col(['INTERACTIVE_NORMAL', 'TEXT_MUTED'], '#b5bac1'),
})

/** A card like the Semantic Types illustration: bold title, dim description, content below */
function SectionCard({
	title,
	desc,
	children,
}: {
	title: string
	desc?: string
	children: any
}) {
	const { Text } = D()
	const c = C()
	return (
		<View
			style={{
				backgroundColor: c.card,
				borderColor: c.border,
				borderWidth: 1,
				borderRadius: 16,
				padding: 16,
				gap: 10,
			}}
		>
			<Text variant="heading-lg/bold">{title}</Text>
			{desc ? (
				<Text variant="text-md/normal" color="text-muted">
					{desc}
				</Text>
			) : null}
			{children}
		</View>
	)
}

/** Small illustrations like the add reaction button and Aa button */
function Tile({ kind }: { kind: 'add' | 'aa' | 'msg'; key?: number }) {
	const { Text } = D()
	const c = C()
	const name = kind === 'add' ? 'ReactionIcon' : 'ChatIcon'
	const Icon: any =
		kind === 'aa'
			? null
			: (lookupGeneratedIconComponent(name as any) ??
				lookupGeneratedIconComponent('EmojiSmileIcon' as any))
	return (
		<View
			style={{
				width: 30,
				height: 30,
				borderRadius: 8,
				backgroundColor: c.tile,
				alignItems: 'center',
				justifyContent: 'center',
			}}
		>
			{kind === 'aa' ? (
				<RNText style={{ color: c.icon, fontWeight: '700', fontSize: 13 }}>
					Aa
				</RNText>
			) : Icon ? (
				<Icon size="sm" color={c.icon} />
			) : (
				<Text variant="text-sm/bold">{kind === 'add' ? '☺' : '…'}</Text>
			)}
		</View>
	)
}

/** A row styled like a button in the illustration (image + text) */
function Pill({
	tiles,
	text,
}: {
	tiles: Array<'add' | 'aa' | 'msg'>
	text: string
}) {
	const { Text } = D()
	const c = C()
	return (
		<View
			style={{
				flexDirection: 'row',
				alignItems: 'center',
				gap: 12,
				backgroundColor: c.pill,
				borderColor: c.pillBorder,
				borderWidth: 1,
				borderRadius: 12,
				paddingVertical: 10,
				paddingHorizontal: 12,
			}}
		>
			<View style={{ flexDirection: 'row', gap: 6 }}>
				{tiles.map((t, i) => (
					<Tile key={i} kind={t} />
				))}
			</View>
			<Text variant="text-md/semibold" style={{ flex: 1 }}>
				{text}
			</Text>
		</View>
	)
}

/** One of two cells (a pair) */
function Half({ children }: { children: any }) {
	const c = C()
	return (
		<View
			style={{
				flex: 1,
				backgroundColor: c.pill,
				borderColor: c.pillBorder,
				borderWidth: 1,
				borderRadius: 12,
				padding: 12,
				gap: 10,
			}}
		>
			{children}
		</View>
	)
}

function ToggleHalf({
	tiles,
	label,
	value,
	onChange,
}: {
	tiles: Array<'add' | 'aa' | 'msg'>
	label: string
	value: boolean
	onChange: (v: boolean) => void
}) {
	const { Text } = D()
	const Sw: any = D().FormSwitch ?? D().Switch ?? RNSwitch
	return (
		<Half>
			{/* Illustration and switch on one line, name below */}
			<View
				style={{
					flexDirection: 'row',
					alignItems: 'center',
					justifyContent: 'space-between',
				}}
			>
				<View style={{ flexDirection: 'row', gap: 6 }}>
					{tiles.map((t, i) => (
						<Tile key={i} kind={t} />
					))}
				</View>
				<Sw value={value} onValueChange={onChange} />
			</View>
			<Text variant="text-md/semibold" numberOfLines={1}>
				{label}
			</Text>
		</Half>
	)
}

/** Number field (saved shortly after typing) */
function NumberHalf({
	label,
	value,
	min,
	max,
	onSave,
}: {
	label: string
	value: number
	min: number
	max: number
	onSave: (v: number) => void
}) {
	const { Text, TextInput } = D()
	const [draft, setDraft] = useState(String(value))
	const timer = useRef<any>(undefined)
	useEffect(() => () => clearTimeout(timer.current), [])
	const change = (v: string) => {
		const clean = v.replace(/[^0-9]/g, '')
		setDraft(clean)
		clearTimeout(timer.current)
		timer.current = setTimeout(() => {
			if (clean === '') return
			const n = Math.min(max, Math.max(min, Math.round(Number(clean))))
			if (String(n) !== clean) setDraft(String(n))
			onSave(n)
		}, 700)
	}
	return (
		<Half>
			{/* Names are two lines tall so both inputs sit at the same height */}
			<Text
				variant="text-md/semibold"
				numberOfLines={2}
				style={{ minHeight: 40 }}
			>
				{label}
			</Text>
			<View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
				<View style={{ flex: 1 }}>
					<TextInput
						value={draft}
						placeholder={String(value)}
						keyboardType="number-pad"
						onChange={change}
						returnKeyType="done"
					/>
				</View>
				<Text variant="text-md/medium" color="text-muted">
					ms
				</Text>
			</View>
		</Half>
	)
}

function SettingsPage() {
	const { Stack, Button } = D()
	storage?.use?.()
	const set = (patch: Record<string, unknown>) => {
		storage?.set?.({ ...(storage?.cache ?? {}), ...patch }, true)
		if (storage?.cache) Object.assign(storage.cache, patch)
	}
	const copyLog = async () => {
		try {
			Clipboard.setString(await buildLog())
		} catch {}
	}
	return (
		<ScrollView
			style={{ flex: 1 }}
			contentContainerStyle={{ padding: 16, paddingBottom: 120 }}
			keyboardShouldPersistTaps="handled"
		>
			<Stack spacing={16}>
				<SectionCard
					title="How to use"
					desc="Two buttons sit after the reactions of a message."
				>
					<Pill tiles={['add']} text="Hold to react with every emoji" />
					<Pill tiles={['aa']} text="Tap to react with a word" />
					<Pill
						tiles={['msg']}
						text="Or hold a message, then React with a word"
					/>
				</SectionCard>
				<SectionCard title="Buttons">
					<View style={{ flexDirection: 'row', gap: 10 }}>
						<ToggleHalf
							tiles={['aa']}
							label="Aa button"
							value={look().wordButton}
							onChange={v => {
								set({ wordButton: v })
								sendLook()
							}}
						/>
						<ToggleHalf
							tiles={['add', 'aa']}
							label="Square"
							value={look().fitSize}
							onChange={v => {
								set({ fitSize: v })
								sendLook()
							}}
						/>
					</View>
				</SectionCard>
				<SectionCard title="Timing">
					<View style={{ flexDirection: 'row', gap: 10 }}>
						<NumberHalf
							label="Between reactions"
							value={wordDelay()}
							min={0}
							max={3000}
							onSave={n => set({ wordDelay: n })}
						/>
						<NumberHalf
							label="Ignore taps after hold"
							value={ignoreMs()}
							min={100}
							max={5000}
							onSave={n => {
								set({ ignoreMs: n })
								sendIgnoreMs()
							}}
						/>
					</View>
				</SectionCard>
				<Button
					text="Copy log"
					variant="secondary"
					size="lg"
					onPress={copyLog}
				/>
			</Stack>
		</ScrollView>
	)
}

export default plugin({
	jsonStorage: {
		load: true,
		default: {
			ignoreMs: DEFAULT_IGNORE,
			wordDelay: DEFAULT_WORD_DELAY,
			fitSize: true,
			wordButton: true,
		},
	},
	start({ cleanup, jsonStorage }: any) {
		storage = jsonStorage
		;(callNativeMethod as any)(`${NATIVE}.ping`, [])
			.then((r: any) => {
				nativeOk = r === 'pong'
				if (nativeOk) {
					sendIgnoreMs()
					sendLook()
				}
			})
			.catch(() => (nativeOk = false))
		patchHandlers(cleanup)
		patchSheet(cleanup)
	},
	SettingsComponent: SettingsPage,
} as any)
