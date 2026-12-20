import { callNativeMethod } from '@valenced/modules/native'
import { ScrollView } from 'react-native'
import TableRowAssetIcon from '@valenced/components/TableRowAssetIcon'
import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import { getModules, lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'
import {
	addPending,
	clearAllPending,
	getPending,
	setStickerModule,
	takePending,
} from './preview'
import {
	addToTray,
	fakeStickerId,
	removeFromTray,
	setTrayStickerModule,
	trayStatus,
} from './tray'

/**
 * Sticker With Text: picking a sticker while text is typed or files are attached sends everything as one message.
 * When a sticker is picked Discord calls sendStickers(channel, [sticker], text, options),
 * but on mobile the text slot is empty. We put the input's text there and clear the input.
 */

interface Settings {
	enabled: boolean
	/** wait: stage it above the input and send it together, now: send right away on pick (with text and files) */
	mode: 'wait' | 'now'
	/** Include attached photos, videos and files too */
	files: boolean
	/** Don't raise the keyboard after picking a sticker */
	/** Keep the sticker picker open like a photo picker (pick several, tap again to remove) */
	keepOpen: boolean
}
const DEFAULTS: Settings = {
	enabled: true,
	mode: 'wait',
	files: true,
	keepOpen: true,
}
let storage: any
const settings = (): Settings => ({ ...DEFAULTS, ...(storage?.cache ?? {}) })

/** Chat message draft (DraftType.ChannelMessage) */
const CHANNEL_MESSAGE = 0

const find = (...props: string[]): any => {
	try {
		return (lookupModule(withProps(...props) as any) as any)?.[0]
	} catch {}
}

function draftOf(channelId: string): string {
	try {
		return String(
			(Stores as any).DraftStore?.getDraft?.(channelId, CHANNEL_MESSAGE) ?? '',
		)
	} catch {
		return ''
	}
}

/** Converts input text to the form Discord sends (mentions and emoji replaced) */
function parse(channelId: string, text: string): any {
	try {
		const P = find('parse', 'unparse')
		const channel = (Stores as any).ChannelStore?.getChannel?.(channelId)
		const m = P?.parse?.(channel, text)
		if (m && typeof m.content === 'string') return m
	} catch {}
	return {
		content: text,
		invalidEmojis: [],
		validNonShortcutEmojis: [],
		tts: false,
	}
}

/** Photos, videos and files attached to the input (not yet sent) */
function uploadsOf(channelId: string): any[] {
	try {
		const u = (Stores as any).UploadAttachmentStore?.getUploads?.(
			channelId,
			CHANNEL_MESSAGE,
		)
		return Array.isArray(u) ? u : []
	} catch {
		return []
	}
}

/** Clears the attached file list (after sending) */
function clearUploads(channelId: string) {
	try {
		find('clearAll', 'addFiles')?.clearAll?.(channelId, CHANNEL_MESSAGE) ??
			find('clearAll', 'popFirstFile')?.clearAll?.(channelId, CHANNEL_MESSAGE)
	} catch {}
}

/** Clears the input and draft after sending */
function clearInput(channelId: string) {
	try {
		find('clearDraft', 'saveDraft')?.clearDraft?.(channelId, CHANNEL_MESSAGE)
	} catch {}
	try {
		const ref = find(
			'getBestActiveInputForChannelId',
		)?.getBestActiveInputForChannelId?.(channelId)
		if (typeof ref?.clearText === 'function') ref.clearText()
		else ref?.setText?.('')
	} catch {}
}

function SettingsPage({ api }: { api?: any }) {
	if (api?.jsonStorage) storage = api.jsonStorage
	storage?.use?.()
	const s = settings()
	const {
		Stack,
		TableRowGroup,
		TableRow,
		TableSwitchRow,
		TableRadioGroup,
		TableRadioRow,
	} = Design as any
	const set = (patch: Partial<Settings>) =>
		storage?.set({ ...settings(), ...patch }, true)
	return (
		<ScrollView
			style={{ flex: 1 }}
			contentContainerStyle={{ padding: 16, paddingBottom: 160 }}
		>
			<Stack spacing={24}>
				<TableRowGroup>
					<TableSwitchRow
						icon={<TableRowAssetIcon name="StickerIcon" />}
						label="Sticker With Text"
						value={s.enabled}
						onValueChange={(enabled: boolean) => set({ enabled })}
					/>
					<TableSwitchRow
						icon={<TableRowAssetIcon name="AttachmentIcon" />}
						label="Include attached files"
						value={s.files}
						onValueChange={(files: boolean) => set({ files })}
					/>
					<TableSwitchRow
						icon={<TableRowAssetIcon name="StickerIcon" />}
						label="Keep the sticker picker open"
						value={s.keepOpen}
						onValueChange={(keepOpen: boolean) => set({ keepOpen })}
					/>
				</TableRowGroup>
				<TableRadioGroup
					title="When you pick a sticker"
					defaultValue={s.mode}
					onChange={(mode: Settings['mode']) => set({ mode })}
				>
					<TableRadioRow label="Put it above the chat bar" value="wait" />
					<TableRadioRow label="Send right away" value="now" />
				</TableRadioGroup>
				<TableRowGroup title="Status">
					<TableRow
						icon={<TableRowAssetIcon name="InfoIcon" />}
						label="Last sticker pick"
						subLabel={
							seenPath.last
								? `Caught through ${seenPath.last}${seenPath.shown ? `. ${seenPath.shown}` : ''}${trayStatus.renderer ? `. Animated sticker drawn by ${trayStatus.renderer}` : ''}`
								: 'No sticker picked yet since Discord started.'
						}
					/>
				</TableRowGroup>
			</Stack>
		</ScrollView>
	)
}

/** Marker on sends we create (so our hook doesn't touch them again) */
const OURS = '__stickerWithText'
const ours = (o: any) => !!o?.[OURS]

/** Diagnostics: which function Discord uses to send when a sticker is picked */
export const seenPath = { last: '', shown: '' }

const emptyMessage = (m: any) =>
	m == null ||
	m === '' ||
	(typeof m === 'string' ? !m.trim() : !String(m?.content ?? '').trim())

/** Discord's send functions (MessageActionCreators) */
let actions: any

/** Typed text + attached files + stickers as one message (same as Discord's chat send: attachmentsToUpload on sendMessage) */
function sendTogether(
	channelId: string,
	ids: string[],
	options: any,
	fallback?: () => any,
) {
	const text = draftOf(channelId)
	const all = settings().files ? uploadsOf(channelId) : []
	const { rest: files, ids: more } = splitFakes(all)
	ids = [...ids, ...more].filter((x, i, a) => a.indexOf(x) === i)
	if (!actions?.sendMessage) return fallback?.()
	// Discord also clears the file list and input before sending
	if (all.length) clearUploads(channelId)
	if (text.trim()) clearInput(channelId)
	const message = text.trim()
		? parse(channelId, text)
		: { content: '', tts: false, invalidEmojis: [], validNonShortcutEmojis: [] }
	const opts: any = {
		...(options ?? {}),
		stickerIds: ids.slice(0, 3),
		[OURS]: true,
	}
	delete opts.attachmentsToUpload
	if (files.length) opts.attachmentsToUpload = files
	return actions.sendMessage(channelId, message, undefined, opts)
}

/** Pulls our stickers out of the upload list as sticker IDs */
function splitFakes(list: any): { rest: any[]; ids: string[] } {
	const rest: any[] = []
	const ids: string[] = []
	for (const u of Array.isArray(list) ? list : []) {
		const id = fakeStickerId(u)
		if (id) ids.push(id)
		else rest.push(u)
	}
	return { rest, ids }
}

/** When a sticker is picked. true if we handled it instead of Discord */
function onPick(
	channelId: string,
	ids: string[],
	options: any,
	held = false,
): Promise<any> | undefined {
	const s = settings()
	if (!s.enabled || !ids.length) return
	const rest = { ...(options ?? {}) }
	delete rest.stickerIds
	if (s.mode === 'wait') {
		// Don't send right away; stage it in the "files to send" row like a photo.
		// If staging fails, keep it in a hidden queue and attach it to the next message.
		;(async () => {
			for (const id of ids) {
				// Like a photo picker: tapping an already staged sticker removes it
				if (held && removeFromTray(channelId, id)) continue
				const ok = await addToTray(channelId, id)
				if (!ok) addPending(channelId, [id], rest)
			}
			seenPath.shown = trayStatus.last
		})()
		return Promise.resolve()
	}
	const files = s.files ? uploadsOf(channelId) : []
	if (draftOf(channelId).trim() || files.length)
		return Promise.resolve(sendTogether(channelId, ids, rest))
}

/** Puts the text back into the input Discord cleared (after the clearing finishes) */
/** Discord's chat input (getBestActiveInputForChannelId) */
const inputOf = (channelId: string): any => {
	try {
		return find(
			'getBestActiveInputForChannelId',
		)?.getBestActiveInputForChannelId?.(channelId)
	} catch {}
}

/**
 * Only at the moment a sticker is picked, make the input's clearText and dismissKeyboard do nothing.
 * Discord calls them in the same flow after sending the sticker, so they're restored on the next tick.
 */
/** Keep the phone's text keyboard from appearing at all right after a sticker is picked (native part) */
function blockIme() {
	try {
		;(callNativeMethod as any)(
			'yumistra.sticker-with-text.suppressIme',
			[1200],
		)?.catch?.(() => {})
	} catch {}
}

/** Leave alone the wave sticker sent by the "Wave" button on the DM start screen */
function isWave(ids: any[], options: any) {
	return (
		ids.length === 1 &&
		(String(ids[0]) === '749054660769218631' ||
			/wave/i.test(String(options?.location ?? '')))
	)
}

/** The moment a sticker is picked (skips Discord's keyboard dismissal) */
let holding = false
/** Whether Discord's text clearing was blocked this pick (if so, the text isn't re-inserted) */
let clearSkipped = false
function holdInput(channelId: string): boolean {
	// ChatInputUtils.dismissKeyboard closes the picker and switches to the text keyboard (SYSTEM). Block it this once
	holding = true
	setTimeout(() => (holding = false), 0)
	// Block clearText and dismissKeyboard on the input (chatInputRef.current) that Discord calls after a sticker pick, this once.
	// If clearText erases and re-inserts the text, the phone keyboard pops up briefly
	clearSkipped = false
	const mod = find('getBestActiveInputForChannelId')
	const refs = new Set<any>()
	const add = (r: any) => {
		if (r && typeof r === 'object') {
			if (
				typeof r.clearText === 'function' ||
				typeof r.dismissKeyboard === 'function'
			)
				refs.add(r)
			if (r.current && typeof r.current === 'object') add(r.current)
		}
	}
	try {
		add(mod?.getBestActiveInputForChannelId?.(channelId))
	} catch {}
	for (const f of [
		'getChatInputRef',
		'getActiveChatInputRef',
		'getChatInputRefForChannelId',
	])
		try {
			add(mod?.[f]?.(channelId))
		} catch {}
	const saved: Array<[any, string, any]> = []
	for (const ref of refs)
		for (const key of ['dismissKeyboard', 'clearText']) {
			if (typeof ref[key] !== 'function') continue
			const fn = ref[key]
			try {
				ref[key] = () => {
					if (key === 'clearText') clearSkipped = true
				}
				if (ref[key] !== fn) saved.push([ref, key, fn])
			} catch {}
		}
	setTimeout(() => {
		for (const [ref, key, fn] of saved)
			try {
				ref[key] = fn
			} catch {}
	}, 0)
	return saved.length > 0 || keyboardPatched
}

let keyboardPatched = false
const heldMods: Record<string, WeakSet<object>> = {}

function restoreText(channelId: string, text: string, held = false) {
	const put = () => {
		try {
			find('saveDraft', 'clearDraft')?.saveDraft?.(
				channelId,
				text,
				CHANNEL_MESSAGE,
			)
		} catch {}
		// If the text is still there, don't re-insert it (re-inserting may raise the phone keyboard)
		if (!(held && clearSkipped))
			try {
				const ref = find(
					'getBestActiveInputForChannelId',
				)?.getBestActiveInputForChannelId?.(channelId)
				if (typeof ref?.setText === 'function') ref.setText(text)
			} catch {}
	}
	setTimeout(put, 0)
	// The keyboard closing may clear it once more, so check again a bit later
	setTimeout(() => {
		if (!draftOf(channelId).trim()) put()
	}, 250)
}

/** Attaches staged stickers when a message is sent */
function withPending(channelId: unknown, options: any) {
	if (typeof channelId !== 'string') return options
	const p = takePending(channelId)
	if (!p) return options
	const ids = [...(options?.stickerIds ?? []), ...p.ids]
		.filter((x, i, a) => a.indexOf(x) === i)
		.slice(0, 3)
	return {
		...(p.options ?? {}),
		...(options ?? {}),
		stickerIds: ids,
		[OURS]: true,
	}
}

/** Send button next to staged stickers (sends text and files too, if any) */
function sendPendingNow(channelId: string) {
	const p = takePending(channelId)
	if (!p) return
	try {
		sendTogether(channelId, p.ids, p.options)
	} catch {}
}

/** One send-function hook: msgAt is the message slot, optAt the options slot */
function sendHook(name: string, msgAt: number, optAt: number) {
	return function (this: unknown, args: any[], orig: (...a: any[]) => any) {
		try {
			const channelId = args[0]
			const opt = args[optAt]
			// Our stickers among the upload files → converted to sticker IDs and sent
			const fakes =
				typeof channelId === 'string' && !ours(opt)
					? splitFakes(opt?.attachmentsToUpload)
					: { rest: [], ids: [] }
			if (fakes.ids.length) {
				const next = [...args]
				const o: any = withPending(channelId, opt) ?? {}
				const ids = [...(o.stickerIds ?? []), ...fakes.ids]
					.map(String)
					.filter((x, i, a) => a.indexOf(x) === i)
					.slice(0, 3)
				const merged: any = { ...o, stickerIds: ids, [OURS]: true }
				if (fakes.rest.length) merged.attachmentsToUpload = fakes.rest
				else delete merged.attachmentsToUpload
				next[optAt] = merged
				return orig.apply(this, next)
			}
			if (typeof channelId === 'string' && !ours(opt) && settings().enabled) {
				const ids: string[] = Array.isArray(opt?.stickerIds)
					? opt.stickerIds.map(String)
					: []
				// Sending only stickers = a sticker was picked
				if (
					ids.length &&
					emptyMessage(args[msgAt]) &&
					!opt?.attachmentsToUpload?.length
				) {
					seenPath.last = name
					const r = onPick(channelId, ids, opt)
					if (r) return r
				} else if (getPending(channelId)) {
					// When sending text or files with the send button, include staged stickers
					const next = [...args]
					next[optAt] = withPending(channelId, opt)
					return orig.apply(this, next)
				}
			}
		} catch {}
		return orig.apply(this, args)
	}
}

export default plugin({
	jsonStorage: { load: true, default: DEFAULTS },
	start({ cleanup, jsonStorage }: any) {
		storage = jsonStorage
		cleanup(() => clearAllPending())
		const done = new WeakSet<object>()
		cleanup(
			getModules(
				withProps('sendStickers', 'sendMessage') as any,
				(mod: any) => {
					if (done.has(mod)) return
					done.add(mod)
					actions ??= mod
					if (typeof mod.sendStickers === 'function')
						cleanup(
							instead(
								mod,
								'sendStickers',
								function (
									this: unknown,
									args: any[],
									orig: (...a: any[]) => any,
								) {
									try {
										const [channelId, stickerIds, content, options] = args
										// When a sticker is picked, Discord calls sendStickers with the input text and then clears the input
										if (
											typeof channelId === 'string' &&
											Array.isArray(stickerIds) &&
											!ours(options) &&
											!isWave(stickerIds, options) &&
											settings().enabled
										) {
											seenPath.last = 'sendStickers'
											const s = settings()
											if (s.mode === 'wait') {
												// Return the text to the input and only stage the sticker
												const text =
													draftOf(channelId) ||
													(typeof content === 'string'
														? content
														: String(content?.content ?? ''))
												// Next Discord clears the input (clearText) and closes the picker (dismissKeyboard). Block it this once
												blockIme()
												const held = s.keepOpen && holdInput(channelId)
												const r = onPick(
													channelId,
													stickerIds.map(String),
													options,
													held,
												)
												if (text.trim()) restoreText(channelId, text, held)
												if (r) return r
											} else {
												// Send right away: Discord already included the text, so only add the attached files
												const all = s.files ? uploadsOf(channelId) : []
												const { rest: files, ids: more } = splitFakes(all)
												if (files.length || more.length) {
													const next = [...args]
													next[1] = [...stickerIds.map(String), ...more]
														.filter((x, i, a) => a.indexOf(x) === i)
														.slice(0, 3)
													const o: any = { ...(options ?? {}), [OURS]: true }
													if (files.length) o.attachmentsToUpload = files
													next[3] = o
													clearUploads(channelId)
													return orig.apply(this, next)
												}
											}
										}
									} catch {}
									return orig.apply(this, args)
								},
							),
						)
					// sendMessage(channel, message, wait, options), _sendMessage(channel, message, options)
					if (typeof mod.sendMessage === 'function')
						cleanup(instead(mod, 'sendMessage', sendHook('sendMessage', 1, 3)))
					if (typeof mod._sendMessage === 'function')
						cleanup(
							instead(mod, '_sendMessage', sendHook('_sendMessage', 1, 2)),
						)
				},
			) as any,
		)
		// Chat input utilities (ChatInputUtils): skip keyboard dismissal at the moment a sticker is picked
		cleanup(
			// After a sticker pick Discord calls the input's dismissKeyboard, and inside it
			// dismissGlobalKeyboard and closeCustomKeyboard open the text keyboard via setKeyboardType(SYSTEM).
			// Skipping these module functions only at the moment of the pick keeps the picker open
			...(
				[
					'setKeyboardType',
					'dismissGlobalKeyboard',
					'closePortalKeyboardRequest',
					'dismissKeyboard',
				] as const
			).map(name =>
				getModules(withProps(name) as any, (mod: any) => {
					if (typeof mod?.[name] !== 'function') return
					const done = (heldMods[name] ??= new WeakSet())
					if (done.has(mod)) return
					done.add(mod)
					keyboardPatched = true
					cleanup(
						instead(
							mod,
							name,
							function (
								this: unknown,
								args: any[],
								orig: (...a: any[]) => any,
							) {
								if (holding && settings().keepOpen) return undefined
								return orig.apply(this, args)
							},
						),
						() => done.delete(mod),
					)
				}),
			),
		)
		// Discord's sticker rendering component ({ default: Sticker, getStickerAssetUrl })
		cleanup(
			getModules(withProps('getStickerAssetUrl') as any, (m: any) => {
				if (typeof m?.default === 'function') {
					setStickerModule(m)
					setTrayStickerModule(m)
				}
			}) as any,
		)
	},
	SettingsComponent: SettingsPage,
} as any)
