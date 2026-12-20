import {
	AlertActionCreators,
	ToastActionCreators,
} from '@valenced/discord/actions'
import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import {
	getModuleWithImportedPath,
	waitForModuleWithImportedPath,
} from '@valenced/discord/utils/modules/finders'
import { getModules, lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'
import { useState } from 'react'
import { View } from 'react-native'

/**
 * Silent Leave (SilentLeave from il1ll/RevengePlugins, ported to Valenced)
 *
 * Valenced has no command API, so our command is appended to the result of getBuiltInCommands,
 * which returns Discord's built-in commands (/shrug etc.).
 * Running it leaves the group DM silently via DELETE /channels/:id?silent=true.
 *
 * A "Leave without notifying other members" checkbox is also added to the leave-group confirmation.
 *  - That dialog is shown via show({ title, body, confirmText, cancelText, onConfirm }) in actions/native/AlertActionCreators.tsx
 *  - If the title matches Discord's "Leave '{name}'" string (an intl template, language independent), our dialog is shown instead
 *  - Checking it and pressing Yes turns on silent in closePrivateChannel(id, unselect, silent), which Discord's onConfirm calls
 */

const GROUP_DM = 3
const CHAT = 1
const COMMAND_ID = '-73917'

let seq = 0
function toast(text: string) {
	try {
		ToastActionCreators.open(`silent-leave-${Date.now()}-${seq++}`, { text })
	} catch {}
}

function enumValue(name: string, key: string, fallback: any) {
	try {
		const [mod] = lookupModule(withProps(name) as any) as any
		return mod?.[name]?.[key] ?? fallback
	} catch {
		return fallback
	}
}

let http: any
function HTTP() {
	if (!http)
		[http] = lookupModule(withProps('getAPIBaseURL', 'del') as any) as any
	return http
}

let command: any
function silentLeaveCommand() {
	if (command) return command
	command = {
		id: COMMAND_ID,
		untranslatedName: 'leave-silent',
		displayName: 'leave-silent',
		type: CHAT,
		inputType: enumValue('ApplicationCommandInputType', 'BUILT_IN_TEXT', 1),
		applicationId: '-1',
		untranslatedDescription: 'Leave this group DM silently',
		displayDescription: 'Leave this group DM silently',
		options: [],
		predicate(ctx: any) {
			const id = ctx?.channel?.id
			const channel = id
				? (Stores as any).ChannelStore?.getChannel(id)
				: undefined
			return channel?.type === GROUP_DM
		},
		async execute(_args: unknown, ctx: any) {
			const id = ctx?.channel?.id
			const channel = id
				? (Stores as any).ChannelStore?.getChannel(id)
				: undefined
			if (channel?.type !== GROUP_DM) {
				toast('Only works in group DMs')
				return
			}
			try {
				const api = HTTP()
				if (!api) throw new Error('HTTP module not found')
				await api.del({ url: `/channels/${id}`, query: { silent: true } })
				toast('Left silently')
			} catch (e: any) {
				toast(
					`Couldn't leave${e?.body?.message ? `: ${e.body.message}` : e?.message ? `: ${e.message}` : ''}`,
				)
			}
		},
	}
	return command
}

const ALERT_PATH = 'actions/native/AlertActionCreators.tsx'
/** Discord string keys: leave group title, leave managed group title */
const LEAVE_TITLE_KEYS = ['hJ5Ap4', 'hVGjEW']
const MARK = '\u0001'

let intlMod: any
function leaveTitles(): Array<[string, string]> {
	const out: Array<[string, string]> = []
	try {
		intlMod ??= (lookupModule(withProps('intl', 't') as any) as any)?.[0]
		const intl = intlMod?.intl
		const t = intlMod?.t
		for (const key of LEAVE_TITLE_KEYS) {
			const msg = t?.[key]
			if (!msg || typeof intl?.formatToPlainString !== 'function') continue
			const text = String(intl.formatToPlainString(msg, { name: MARK }))
			const at = text.indexOf(MARK)
			if (at >= 0) out.push([text.slice(0, at), text.slice(at + MARK.length)])
		}
	} catch {}
	return out
}
function isLeaveAlert(props: any): boolean {
	const title = props?.title
	if (typeof title !== 'string' || typeof props?.onConfirm !== 'function')
		return false
	const forms = leaveTitles()
	if (forms.length)
		return forms.some(
			([a, b]) =>
				title.length > a.length + b.length &&
				title.startsWith(a) &&
				title.endsWith(b),
		)
	return /^Leave ['‘"]/i.test(title)
}

/** Make the next single closePrivateChannel silent (only right after Yes) */
let silentUntil = 0

let alertSeq = 0
function SilentCheck({ onChange }: { onChange: (v: boolean) => void }) {
	const { TableCheckboxRow } = Design as any
	const [checked, setChecked] = useState(false)
	return (
		<View style={{ alignSelf: 'stretch', marginTop: 12 }}>
			<TableCheckboxRow
				label="Leave without notifying other members"
				checked={checked}
				start
				end
				onPress={() => {
					const next = !checked
					setChecked(next)
					onChange(next)
				}}
			/>
		</View>
	)
}

function openLeaveAlert(props: any) {
	const { AlertModal, AlertActionButton, Text } = Design as any
	let silent = false
	const body = props.body
	AlertActionCreators.openAlert(
		`silent-leave-${alertSeq++}`,
		<AlertModal
			title={props.title}
			content={
				body == null || typeof body === 'string' ? (
					body
				) : (
					<Text
						variant="text-md/medium"
						color="text-default"
						style={{ textAlign: 'center' }}
					>
						{body}
					</Text>
				)
			}
			extraContent={<SilentCheck onChange={v => (silent = v)} />}
			actions={
				<>
					<AlertActionButton
						text={props.confirmText ?? 'Yes'}
						variant="primary"
						onPress={() => {
							if (silent) silentUntil = Date.now() + 5000
							try {
								props.onConfirm?.()
							} finally {
								// If onConfirm didn't call closePrivateChannel right away, keep it from spilling into the next one
								setTimeout(() => (silentUntil = 0), 5000)
							}
						}}
					/>
					<AlertActionButton
						text={props.cancelText ?? 'No'}
						variant="secondary"
						onPress={() => props.onCancel?.()}
					/>
				</>
			}
		/>,
	)
}

function patchAlerts(cleanup: (...f: any[]) => void) {
	const done = new WeakSet<object>()
	const apply = (m: any) => {
		const target =
			typeof m?.show === 'function'
				? m
				: typeof m?.default?.show === 'function'
					? m.default
					: undefined
		if (!target || done.has(target)) return
		done.add(target)
		cleanup(
			instead(
				target,
				'show',
				function (this: unknown, args: any[], orig: (...a: any[]) => any) {
					try {
						if (isLeaveAlert(args[0])) {
							openLeaveAlert(args[0])
							return
						}
					} catch {}
					return orig.apply(this, args)
				},
			),
		)
	}
	cleanup(
		getModuleWithImportedPath(ALERT_PATH, (m: any) => {
			if (m) apply(m)
			else
				cleanup(
					waitForModuleWithImportedPath(ALERT_PATH, (x: any) =>
						apply(x),
					) as any,
				)
		}) as any,
	)
}

function patchClose(cleanup: (...f: any[]) => void) {
	const done = new WeakSet<object>()
	cleanup(
		getModules(withProps('closePrivateChannel') as any, (mod: any) => {
			if (typeof mod?.closePrivateChannel !== 'function' || done.has(mod))
				return
			done.add(mod)
			cleanup(
				instead(
					mod,
					'closePrivateChannel',
					function (this: unknown, args: any[], orig: (...a: any[]) => any) {
						if (silentUntil > Date.now()) {
							silentUntil = 0
							const [id, unselect] = args
							return orig.call(this, id, unselect ?? false, true)
						}
						return orig.apply(this, args)
					},
				),
			)
		}) as any,
	)
}

export default plugin({
	start({ cleanup }: any) {
		patchAlerts(cleanup)
		patchClose(cleanup)
		cleanup(
			getModules(withProps('getBuiltInCommands') as any, (mod: any) => {
				cleanup(
					instead(
						mod,
						'getBuiltInCommands',
						function (this: unknown, args: any[], orig: (...a: any[]) => any) {
							const result = orig.apply(this, args)
							try {
								const types = args?.[0]
								const wantsChat = Array.isArray(types)
									? types.includes(CHAT)
									: types == null || types === CHAT
								if (
									!wantsChat ||
									!Array.isArray(result) ||
									result.some((c: any) => c?.id === COMMAND_ID)
								)
									return result
								return [...result, silentLeaveCommand()]
							} catch {
								return result
							}
						},
					),
				)
			}) as any,
		)
	},
} as any)
