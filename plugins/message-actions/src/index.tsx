import {
	AlertActionCreators,
	ToastActionCreators,
} from '@valenced/discord/actions'
import { Constants } from '@valenced/discord/common/constants'
import { Tokens } from '@valenced/discord/common/tokens'
import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import {
	getModuleWithImportedPath,
	lookupModuleWithImportedPath,
} from '@valenced/discord/utils/modules/finders'
import {
	getModules,
	lookupModule,
	lookupModules,
} from '@valenced/modules/finders'
import { withDependencies, withProps } from '@valenced/modules/finders/filters'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { callNativeMethod } from '@valenced/modules/native'
import { instead } from '@valenced/patcher'
import { useState } from 'react'
import { Image, LayoutAnimation, ScrollView, View } from 'react-native'

/**
 * Double-tapping your own message (default: add reaction) instead offers edit/delete in a small centered dialog.
 *
 * The Android chat list is native, so JS only learns "which message was double-tapped".
 * We wrap handleDoubleTapMessage on the MessagesHandlers instance created for each chat screen.
 * The dialog is Discord's AlertModal, so it follows theme colors.
 *
 * A hard swipe left on your own message (Discord: edit right away) can instead show edit/delete buttons under that message.
 * The swipe arrives as handleEdit(message, channel, chatInputRef, 'message_swipe', true),
 * and native code (plugin.jar) shows the buttons under the message row the finger touched.
 */

const NATIVE_ID = 'yumistra.message-actions'

type Mode = 'buttons' | 'dialog' | 'default'
interface Settings {
	/** Hard swipe: buttons = buttons below, default = edit right away (Discord default) */
	swipe: 'buttons' | 'default'
	/** Double tap: dialog = centered dialog, buttons = buttons below, default = add reaction (Discord default) */
	doubleTap: Mode
	/** Delete in the buttons below needs a second tap */
	confirmDelete: boolean
	/** (Merged from Edit Before Delete) Edit your message to this content before deleting it */
	editBeforeDelete: boolean
	text: string
	/** Wait between the edit and the delete (ms) */
	delay: number
}
const DEFAULTS: Settings = {
	swipe: 'buttons',
	doubleTap: 'dialog',
	confirmDelete: true,
	editBeforeDelete: true,
	text: '** **',
	delay: 300,
}
let storage: any
const settings = (): Settings => ({ ...DEFAULTS, ...(storage?.cache ?? {}) })

const D = () => Design as any
const PREVIEW_PATH =
	'modules/messages/native/long_press/LongPressMessageChatItemPreview.tsx'
/** Message preview Discord uses on long press and in the delete confirmation (avatar, name, time, content, theme colors) */
let ChatItemPreview: any

const PREVIEW_NAME = 'LongPressMessageChatItemPreview'
// Module numbers this module imports. 21, 587, 558, 576 and 2 were the same in 350.8 and 351.9;
// the rest are resolved by path (anything allowed if unknown), then double-checked by name
const CREATE_STYLES_PATH = 'design/components/Styles/native/createStyles.tsx'
const ROW_GENERATOR_PATH = 'modules/messages/native/renderer/RowGenerator.tsx'
const CHAT_ITEM_PATH = 'components_native/chat/ChatItem.tsx'
const idOf = (path: string) => {
	try {
		return (lookupModuleWithImportedPath(path) as any)[1] ?? null
	} catch {
		return null
	}
}

function usePreviewExports(exports: any) {
	const C = exports?.default ?? exports
	if (C && (typeof C === 'function' || typeof C === 'object'))
		ChatItemPreview = C
}

/** Makes sure the preview component is ready (loads it ourselves if Discord hasn't yet) */
function loadPreview() {
	if (ChatItemPreview) return
	try {
		const [exports] = lookupModuleWithImportedPath(PREVIEW_PATH) as any
		if (exports) return usePreviewExports(exports)
	} catch {}
	try {
		const deps = [
			21,
			idOf(CREATE_STYLES_PATH),
			587,
			idOf(ROW_GENERATOR_PATH),
			558,
			576,
			idOf(CHAT_ITEM_PATH),
			2,
		]
		for (const [exports] of lookupModules(
			withDependencies(deps) as any,
		) as any) {
			const C = exports?.default
			if (typeof C === 'function' && C.name === PREVIEW_NAME) {
				ChatItemPreview = C
				break
			}
		}
	} catch {}
}
let seq = 0
const toast = (text: string) => {
	try {
		ToastActionCreators.open(`message-actions-${Date.now()}-${seq++}`, { text })
	} catch {}
}

const find = (...props: string[]) => {
	try {
		return (lookupModule(withProps(...(props as [string])) as any) as any)[0]
	} catch {}
}

let snowflakeUtils: any
let editUtils: any
let messageActions: any
const mods = () => {
	snowflakeUtils ??= find('getNativeSyntheticEventData')
	editUtils ??= find('handleEdit', 'longPressMessageOptionHandler')
	messageActions ??=
		find('deleteMessage', 'startEditMessageRecord') ??
		find('deleteMessage', 'sendMessage')
}

const MESSAGE_TYPES_EDITABLE = new Set([0, 19])

function isMine(message: any) {
	const me = (Stores as any).UserStore?.getCurrentUser?.()
	return !!me && message?.author?.id === me.id
}

/** Whether others' messages can be deleted in this channel (Manage Messages permission; not possible in DMs) */
function canManageMessages(channel: any) {
	try {
		if (
			!channel?.id ||
			channel.isPrivate?.() === true ||
			channel.type === 1 ||
			channel.type === 3
		)
			return false
		const flag = (Constants as any)?.Permissions?.MANAGE_MESSAGES
		if (flag == null) return false
		const ps = (Stores as any).PermissionStore
		if (typeof ps?.can === 'function') return !!ps.can(flag, channel)
		if (typeof ps?.canWithPartialContext === 'function')
			return !!ps.canWithPartialContext(flag, { channelId: channel.id })
	} catch {}
	return false
}

/** Messages to show buttons/dialogs for: my messages, or others' messages I have permission to delete */
const actionable = (message: any, channel: any) =>
	isMine(message) || canManageMessages(channel)

function previewOf(message: any) {
	const text = String(message?.content ?? '').trim()
	if (text) return text.length > 300 ? `${text.slice(0, 300)}…` : text
	const files = message?.attachments?.length ?? 0
	if (files) return `(${files} attachment${files === 1 ? '' : 's'})`
	if (message?.stickerItems?.length || message?.sticker_items?.length)
		return '(sticker)'
	return '(empty)'
}

/** handleEdit calls we make ourselves aren't intercepted */
let bypass = 0

function edit(
	handlers: any,
	message: any,
	channel: any,
	chatInputRef = handlers?.params?.chatInputRef,
	source = 'double_tap',
	extra: any[] = [],
) {
	mods()
	try {
		if (editUtils?.handleEdit && chatInputRef) {
			bypass++
			try {
				editUtils.handleEdit(message, channel, chatInputRef, source, ...extra)
			} finally {
				bypass--
			}
			return
		}
	} catch {}
	try {
		messageActions.startEditMessageRecord(channel.id, message)
		chatInputRef?.current?.openSystemKeyboard?.()
	} catch (e: any) {
		toast(`Couldn't edit: ${e?.message ?? e}`)
	}
}

async function remove(message: any, channel: any) {
	mods()
	try {
		await messageActions.deleteMessage(channel.id, message.id, false)
	} catch (e: any) {
		toast(`Couldn't delete${e?.body?.message ? `: ${e.body.message}` : ''}`)
	}
}

/** When Discord's preview isn't loaded yet: avatar · name · content */
function FallbackPreview({ message, channel }: { message: any; channel: any }) {
	const { Text } = D()
	const author = message?.author
	let avatar: string | undefined
	try {
		avatar = author?.getAvatarURL?.(channel?.guild_id, 64)
	} catch {}
	const name =
		author?.globalName ?? author?.global_name ?? author?.username ?? ''
	return (
		<View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
			{avatar ? (
				<Image
					source={{ uri: avatar }}
					style={{ width: 36, height: 36, borderRadius: 18 }}
				/>
			) : null}
			<View style={{ flex: 1, gap: 2 }}>
				<Text variant="text-md/semibold" color="text-strong" numberOfLines={1}>
					{name}
				</Text>
				<Text variant="text-md/normal" color="text-default" numberOfLines={6}>
					{previewOf(message)}
				</Text>
			</View>
		</View>
	)
}

function openActions(
	handlers: any,
	message: any,
	channel: any,
	chatInputRef?: any,
	source?: string,
	extra?: any[],
) {
	loadPreview()
	const { AlertModal, AlertActionButton } = D()
	const editable = isMine(message) && editableOf(message)
	AlertActionCreators.openAlert(
		`message-actions-${seq++}`,
		<AlertModal
			title="Message"
			content={
				ChatItemPreview ? (
					// Native message views only draw text once their width is set (width 0 inside a centered parent leaves them blank)
					<View
						style={{
							alignSelf: 'stretch',
							width: '100%',
							minWidth: 240,
							marginTop: 4,
						}}
					>
						<ChatItemPreview message={message} />
					</View>
				) : (
					<FallbackPreview message={message} channel={channel} />
				)
			}
			actions={
				<>
					{editable && (
						<AlertActionButton
							text="Edit"
							variant="primary"
							onPress={() =>
								edit(
									handlers,
									message,
									channel,
									chatInputRef ?? handlers?.params?.chatInputRef,
									source,
									extra,
								)
							}
						/>
					)}
					<AlertActionButton
						text="Delete"
						variant="destructive"
						onPress={() => remove(message, channel)}
					/>
					<AlertActionButton text="Cancel" variant="secondary" />
				</>
			}
		/>,
	)
}

const editableOf = (message: any) =>
	MESSAGE_TYPES_EDITABLE.has(message?.type ?? 0) &&
	message?.state !== 'SEND_FAILED' &&
	message?.state !== 'SENDING'

/** Theme color (#rrggbbaa → Android #aarrggbb) */
function themeColor(names: string[], fallback: string) {
	try {
		const tokens: any = Tokens
		const theme = (Stores as any).ThemeStore?.theme ?? 'dark'
		for (const name of names) {
			const key = tokens.default.colors[name]
			if (!key) continue
			const c = tokens.default.internal.resolveSemanticColor(theme, key)
			if (typeof c !== 'string') continue
			const hex = c.trim()
			if (/^#[0-9a-f]{6}$/i.test(hex)) return hex
			if (/^#[0-9a-f]{8}$/i.test(hex))
				return `#${hex.slice(7, 9)}${hex.slice(1, 7)}`
			const m = hex.match(
				/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+%?))?\s*\)$/i,
			)
			if (m) {
				const h = (n: number) =>
					Math.round(Math.max(0, Math.min(255, n)))
						.toString(16)
						.padStart(2, '0')
				const a =
					m[4] === undefined
						? 1
						: m[4].endsWith('%')
							? Number.parseFloat(m[4]) / 100
							: Number(m[4])
				return `#${h(a * 255)}${h(+m[1])}${h(+m[2])}${h(+m[3])}`
			}
		}
	} catch {}
	return fallback
}

/** Colors per Discord button variant (same tokens as Button's variant) */
const VARIANTS: Record<string, string> = {
	primary: 'CONTROL_PRIMARY',
	secondary: 'CONTROL_SECONDARY',
	'critical-primary': 'CONTROL_CRITICAL_PRIMARY',
	'critical-secondary': 'CONTROL_CRITICAL_SECONDARY',
}
const FALLBACK: Record<string, [string, string]> = {
	primary: ['#5865f2', '#ffffff'],
	secondary: ['#4e5058', '#ffffff'],
	'critical-primary': ['#da373c', '#ffffff'],
	'critical-secondary': ['#4e5058', '#f23f43'],
}
function variantColors(variant: string) {
	const p = VARIANTS[variant] ?? VARIANTS.secondary
	const [bg, fg] = FALLBACK[variant] ?? FALLBACK.secondary
	const bgc = themeColor([`${p}_BACKGROUND_DEFAULT`], bg)
	const border = themeColor([`${p}_BORDER_DEFAULT`], '#00000000')
	return {
		bg: bgc,
		bgActive: themeColor([`${p}_BACKGROUND_ACTIVE`], bgc),
		border,
		borderActive: themeColor([`${p}_BORDER_ACTIVE`], border),
		fg: themeColor([`${p}_TEXT_DEFAULT`], fg),
	}
}

/** Discord button text (text-sm/semibold: follows font-changing plugins too) */
function buttonFont() {
	try {
		const style = D().TextStyleSheet?.['text-sm/semibold']
		if (style?.fontFamily)
			return {
				family: String(style.fontFamily),
				size: Number(style.fontSize) || 14,
			}
	} catch {}
	return { family: 'ggsans-Semibold', size: 14 }
}

function buttonRadius() {
	try {
		const t: any = (Tokens as any).default
		const r = t?.modules?.button?.BORDER_RADIUS ?? t?.radii?.sm
		if (typeof r === 'number' && r >= 0) return Math.min(r, 999)
	} catch {}
	return 8
}

const ICON = (name: string) =>
	`design_components_icon_native_redesign_generated_images_${name}`

/** null without native or if the message row can't be found */
const VERSION = '1.0.9'

/** If the buttons can't be shown, copy the error log and say so */
function reportFailure(reason: string) {
	const log = [
		'Message Actions error log',
		`Plugin ${VERSION}`,
		`Reason: ${reason}`,
	].join('\n')
	try {
		Clipboard.setString(log)
		toast('Message Actions: buttons failed, error log copied')
	} catch {
		toast(`Message Actions: buttons failed. ${reason}`)
	}
}

/** Android inserts buttons under the message. The pressed button id, "" when closed, null on failure (error log copied) */
async function showButtons(message: any): Promise<string | null> {
	const buttons: any[] = []
	if (isMine(message) && editableOf(message))
		buttons.push({
			id: 'edit',
			label: 'Edit',
			icon: ICON('pencilicon'),
			colors: variantColors('secondary'),
		})
	buttons.push({
		id: 'delete',
		label: 'Delete',
		icon: ICON('trashicon'),
		colors: variantColors('critical-secondary'),
		confirm: settings().confirmDelete
			? { label: 'Delete?', colors: variantColors('critical-primary') }
			: undefined,
	})
	const opts = {
		buttons,
		font: buttonFont(),
		radius: buttonRadius(),
		inset: 68,
	}
	try {
		const r = await Promise.resolve(
			(callNativeMethod as any)(`${NATIVE_ID}.showActions`, [
				JSON.stringify(opts),
			]),
		)
		if (typeof r !== 'string') {
			reportFailure(`Unexpected reply from Android: ${JSON.stringify(r)}`)
			return null
		}
		// The old Android part returns only this, without a reason
		if (r === 'norow' || r === 'notouch' || r === 'nochat') {
			reportFailure(`${r} (older Android part, no details)`)
			return null
		}
		if (r.startsWith('err:')) {
			reportFailure(r.slice(4))
			return null
		}
		return r
	} catch (e: any) {
		reportFailure(
			`Android part not reachable: ${String(e?.stack ?? e?.message ?? e)}`,
		)
		return null
	}
}

/** Let the user choose with buttons below. Falls back to a centered dialog if they can't be shown */
async function inlineActions(
	handlers: any,
	message: any,
	channel: any,
	chatInputRef?: any,
	source?: string,
	extra?: any[],
) {
	const choice = await showButtons(message)
	if (choice === null) return
	if (choice === 'edit')
		edit(handlers, message, channel, chatInputRef, source, extra)
	else if (choice === 'delete') remove(message, channel)
}

/** Wraps the double-tap handling of a MessagesHandlers instance */
function wrapInstance(inst: any) {
	const orig = inst?.handleDoubleTapMessage
	if (typeof orig !== 'function' || orig.__messageActions) return
	const wrapped = function (this: unknown, event: any) {
		try {
			mods()
			const data =
				snowflakeUtils?.getNativeSyntheticEventData?.(event) ??
				event?.nativeEvent ??
				event
			const result = data?.messageId
				? inst.getMessageData?.(data.messageId)
				: undefined
			const mode = settings().doubleTap
			if (
				mode !== 'default' &&
				result?.message &&
				result.messageChannel &&
				actionable(result.message, result.messageChannel)
			) {
				if (mode === 'buttons')
					inlineActions(inst, result.message, result.messageChannel)
				else openActions(inst, result.message, result.messageChannel)
				return
			}
		} catch {}
		return orig.apply(this, arguments as any)
	}
	;(wrapped as any).__messageActions = true
	inst.handleDoubleTapMessage = wrapped

	// Hard swipe (edit): Discord only passes my own messages to edit. For others' messages I can delete, use the buttons below
	const origEdit = inst?.handleInitiateEdit
	if (typeof origEdit === 'function' && !origEdit.__messageActions) {
		const wrappedEdit = function (this: unknown, event: any) {
			try {
				mods()
				if (settings().swipe === 'buttons') {
					const data =
						snowflakeUtils?.getNativeSyntheticEventData?.(event) ??
						event?.nativeEvent ??
						event
					const result = data?.messageId
						? inst.getMessageData?.(data.messageId)
						: undefined
					const message = result?.message
					const channel = result?.messageChannel
					if (
						message &&
						channel &&
						!isMine(message) &&
						canManageMessages(channel)
					) {
						inlineActions(
							inst,
							message,
							channel,
							inst.params?.chatInputRef,
							'message_swipe',
						)
						return
					}
				}
			} catch {}
			return origEdit.apply(this, arguments as any)
		}
		;(wrappedEdit as any).__messageActions = true
		inst.handleInitiateEdit = wrappedEdit
	}
}

/** Allow hard swipes on others' messages too when I can delete them (row data canEdit → swipe kind REPLY_EDIT) */
function swipeRowPatch(args: any[]) {
	const row = args[0]
	if (!row || row.canEdit || !row.canReply || settings().swipe !== 'buttons')
		return args
	const message = row.message
	if (!message || isMine(message)) return args
	const channel = (Stores as any).ChannelStore?.getChannel?.(
		message.channel_id ?? message.getChannelId?.(),
	)
	if (!canManageMessages(channel)) return args
	return [{ ...row, canEdit: true }, ...args.slice(1)]
}

// ── Edit Before Delete ─────────────────────────────

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

function shouldEditFirst(channelId: string, messageId: string, local: unknown) {
	if (local === true) return // Messages that failed or are still sending (not on the server)
	const message = (Stores as any).MessageStore?.getMessage?.(
		channelId,
		messageId,
	)
	if (!message || !isMine(message)) return
	if (message.state && message.state !== 'SENT') return
	if (message.poll) return // Polls can't be edited
	return message
}

// ── Native: icon shown while swiping ────────────────────────────────

function syncNative() {
	try {
		Promise.resolve(
			(callNativeMethod as any)(`${NATIVE_ID}.setSwipeButtons`, [
				settings().swipe === 'buttons',
			]),
		).catch(() => {})
	} catch {}
}

function Choice<T extends string>({
	title,
	value,
	options,
	onChange,
}: {
	title: string
	value: T
	options: [T, string, string?][]
	onChange: (v: T) => void
}) {
	const { TableRadioGroup, TableRadioRow } = D()
	return (
		<TableRadioGroup title={title} value={value} onChange={onChange}>
			{options.map(([v, label]) => (
				<TableRadioRow key={v} value={v} label={label} />
			))}
		</TableRadioGroup>
	)
}

function SettingsPage({ api }: { api: any }) {
	const { Stack, TableRowGroup, TableSwitchRow, TextInput } = D()
	storage ??= api?.jsonStorage
	const [s, setS] = useState<Settings>(settings)
	const save = async (patch: Partial<Settings>) => {
		const next = { ...s, ...patch }
		setS(next)
		try {
			await storage?.get?.()
		} catch {}
		await storage?.set({ ...(storage?.cache ?? {}), ...next }, true)
		syncNative()
	}
	return (
		<ScrollView style={{ flex: 1 }}>
			<Stack spacing={24} style={{ padding: 16, paddingBottom: 48 }}>
				<Choice
					title="Swipe to edit"
					value={s.swipe}
					onChange={swipe => save({ swipe })}
					options={[
						['buttons', 'Buttons'],
						['default', 'Default'],
					]}
				/>
				<Choice
					title="Double tap"
					value={s.doubleTap}
					onChange={doubleTap => save({ doubleTap })}
					options={[
						['dialog', 'Dialog'],
						['buttons', 'Buttons'],
						['default', 'Default'],
					]}
				/>
				<TableRowGroup title="Delete">
					<TableSwitchRow
						label="Confirm"
						value={s.confirmDelete}
						onValueChange={(confirmDelete: boolean) => save({ confirmDelete })}
					/>
					<TableSwitchRow
						label="Edit before delete"
						value={s.editBeforeDelete}
						onValueChange={(editBeforeDelete: boolean) => (
							LayoutAnimation.configureNext(
								LayoutAnimation.Presets.easeInEaseOut,
							),
							save({ editBeforeDelete })
						)}
					/>
				</TableRowGroup>
				{s.editBeforeDelete && (
					<Stack spacing={12}>
						<TextInput
							label="Replace with"
							value={s.text}
							onChange={(text: string) => save({ text })}
							placeholder="** **"
							size="md"
						/>
						<TextInput
							label="Delay (ms)"
							value={String(s.delay)}
							onChange={(v: string) =>
								save({
									delay: Math.max(
										0,
										Math.min(5000, Number(v.replace(/\D/g, '')) || 0),
									),
								})
							}
							placeholder="300"
							keyboardType="number-pad"
							size="md"
						/>
					</Stack>
				)}
			</Stack>
		</ScrollView>
	)
}

export default plugin({
	jsonStorage: { load: true, default: DEFAULTS },
	start({ cleanup, jsonStorage }: any) {
		storage = jsonStorage
		// Tell native after saved settings are fully loaded
		Promise.resolve(jsonStorage?.get?.()).then(syncNative, syncNative)
		cleanup(() => {
			try {
				Promise.resolve(
					(callNativeMethod as any)(`${NATIVE_ID}.setSwipeButtons`, [false]),
				).catch(() => {})
			} catch {}
		})
		// Edit before delete
		cleanup(
			getModules(
				withProps('editMessage', 'deleteMessage') as any,
				(mod: any) => {
					if (
						typeof mod?.deleteMessage !== 'function' ||
						typeof mod?.editMessage !== 'function'
					)
						return
					cleanup(
						instead(
							mod,
							'deleteMessage',
							async function (
								this: unknown,
								args: any[],
								orig: (...a: any[]) => any,
							) {
								const [channelId, messageId, local] = args
								try {
									const { editBeforeDelete, text, delay } = settings()
									const message = editBeforeDelete
										? shouldEditFirst(channelId, messageId, local)
										: undefined
									if (message && text && message.content !== text) {
										await mod.editMessage(channelId, messageId, {
											content: text,
										})
										if (delay > 0) await sleep(delay)
									}
								} catch {
									// Delete even if the edit fails
								}
								return orig.apply(this, args)
							},
						),
					)
				},
			) as any,
		)
		cleanup(
			getModuleWithImportedPath(PREVIEW_PATH, (exports: any) =>
				usePreviewExports(exports),
			) as any,
		)
		// Chat screens open before the plugin was enabled use an already created MessagesHandlers,
		// so the "add default reaction" function called inside it is intercepted too (no input ref there, so the keyboard must be opened directly)
		cleanup(
			getModules(
				withProps('handleAddDefaultDoubleTapReaction') as any,
				(mod: any) => {
					cleanup(
						instead(
							mod,
							'handleAddDefaultDoubleTapReaction',
							function (
								this: unknown,
								args: any[],
								orig: (...a: any[]) => any,
							) {
								try {
									const [message, channel] = args
									const mode = settings().doubleTap
									if (
										mode !== 'default' &&
										message &&
										channel &&
										actionable(message, channel)
									) {
										if (mode === 'buttons')
											inlineActions(undefined, message, channel)
										else openActions(undefined, message, channel)
										return
									}
								} catch {}
								return orig.apply(this, args)
							},
						),
					)
				},
			) as any,
		)
		// Allow hard swipes on others' messages I can delete (swiping → handleInitiateEdit → the buttons below, above)
		cleanup(
			getModules(withProps('generateMessageRowData') as any, (mod: any) => {
				if (typeof mod?.generateMessageRowData !== 'function') return
				cleanup(
					instead(
						mod,
						'generateMessageRowData',
						function (this: unknown, args: any[], orig: (...a: any[]) => any) {
							try {
								args = swipeRowPatch(args)
							} catch {}
							return orig.apply(this, args)
						},
					),
				)
			}) as any,
		)
		// Hard swipe to edit → buttons below
		cleanup(
			getModules(
				withProps('handleEdit', 'longPressMessageOptionHandler') as any,
				(mod: any) => {
					if (typeof mod?.handleEdit !== 'function') return
					editUtils ??= mod
					cleanup(
						instead(
							mod,
							'handleEdit',
							function (
								this: unknown,
								args: any[],
								orig: (...a: any[]) => any,
							) {
								try {
									const [message, channel, chatInputRef, source] = args
									if (
										!bypass &&
										source === 'message_swipe' &&
										settings().swipe === 'buttons' &&
										message &&
										channel &&
										isMine(message)
									) {
										inlineActions(
											undefined,
											message,
											channel,
											chatInputRef,
											source,
											args.slice(4),
										)
										return
									}
								} catch {}
								return orig.apply(this, args)
							},
						),
					)
				},
			) as any,
		)
		cleanup(
			getModules(withProps('MessagesHandlers') as any, (mod: any) => {
				const Orig = mod?.MessagesHandlers
				if (typeof Orig !== 'function' || Orig.__messageActions) return
				// Wrap the instance right when the chat screen does new MessagesHandlers(...)
				const Patched: any = function (this: unknown, ...args: any[]) {
					const inst = Reflect.construct(Orig, args, Patched)
					wrapInstance(inst)
					return inst
				}
				Patched.prototype = Orig.prototype
				Patched.__messageActions = true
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
	},
	SettingsComponent: SettingsPage,
} as any)
