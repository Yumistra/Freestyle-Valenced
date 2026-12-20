import { ToastActionCreators } from '@valenced/discord/actions'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { Design } from '@valenced/discord/design'
import { callNativeMethod } from '@valenced/modules/native'
import { getModuleWithImportedPath } from '@valenced/discord/utils/modules/finders'
import { instead } from '@valenced/patcher'
import { cloneElement, createElement, useState } from 'react'
import { ScrollView } from 'react-native'

/**
 * Better Font Scale: sets chat text sizes per kind (original: Aliucord's RazerTexz/BetterFontScale).
 * Native (Android) code changes the sizes; settings are sent from here (JS). 0 means Discord's default size.
 */

const NATIVE = 'yumistra.better-font-scale'
const native = (name: string, args: any[] = []) =>
	Promise.resolve((callNativeMethod as any)(`${NATIVE}.${name}`, args))

const FIELDS: Array<[key: string, label: string]> = [
	['messages', 'Messages'],
	['chatbox', 'Chatbox'],
	['username', 'Username'],
	['timestamp', 'Timestamp'],
	['reply', 'Reply'],
	['tags', 'Tags (bot, role, server)'],
	['embeds', 'Embeds'],
	['reactions', 'Reactions'],
	['chatOther', 'Other chat text'],
	['aboutMe', 'About Me'],
	['gameStatus', 'Game Status'],
	['profileStatus', 'Profile Status'],
	['category', 'Channel Category Name'],
	['channel', 'Channel Name'],
	['voice', 'Voice Channel Name'],
	['thread', 'Channel Thread Name'],
]

// ── Places drawn with React Native: find text elements in that screen element's output and change their size ──
/** Path, kind, text to change (all text in that element if none). Only patches a single default function */
const RN_TARGETS: Array<{
	path: string
	key: string
	name?: (props: any) => string | undefined
}> = [
	{ path: 'modules/profile_customization/native/BioText.tsx', key: 'aboutMe' },
	{
		path: 'modules/user_profile/native/UserProfileCustomStatusBubble.tsx',
		key: 'profileStatus',
	},
	{
		path: 'modules/activity_status/native/ActivityStatusText.tsx',
		key: 'gameStatus',
	},
	{
		path: 'modules/channel_list_v2/native/items/RedesignCategory.tsx',
		key: 'category',
		name: p => p?.category?.name ?? p?.channel?.name,
	},
]

const rnStatus: Record<string, string> = {}

const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

/** The element's text (if children is text or an array of a few strings) */
function textOf(node: any): string | undefined {
	const c = node?.props?.children
	if (typeof c === 'string') return c
	if (
		Array.isArray(c) &&
		c.length &&
		c.every(x => typeof x === 'string' || typeof x === 'number')
	)
		return c.join('')
}

/** Walks the result tree and changes the size of text elements. Number changed */
function resize(
	node: any,
	size: number,
	name: string | undefined,
	depth = 0,
): number {
	if (!node || typeof node !== 'object' || depth > 14) return 0
	if (Array.isArray(node))
		return node.reduce((n, x) => n + resize(x, size, name, depth + 1), 0)
	const props = node.props
	if (!props) return 0
	const t = textOf(node)
	if (t != null && (name == null || norm(t) === norm(name))) {
		props.style = [
			props.style,
			{ fontSize: size, lineHeight: Math.round(size * 1.3) },
		]
		return 1
	}
	// Text inside a text element (About Me mixed with emojis, mentions etc.) is handled via the outer text element
	if (
		name == null &&
		props.variant &&
		props.children != null &&
		typeof props.children === 'object'
	) {
		props.style = [
			props.style,
			{ fontSize: size, lineHeight: Math.round(size * 1.3) },
		]
		return 1
	}
	return resize(props.children, size, name, depth + 1)
}

/** Class components can't just be called */
const isPlainFunction = (f: any) =>
	typeof f === 'function' &&
	!f.prototype?.isReactComponent &&
	!/^class\b/.test(Function.prototype.toString.call(f))

/**
 * Slots with value 0 aren't touched at all (merely wrapping them broke the profile screen layout).
 * Called initially and on every value change, patching only the non-zero slots at that point.
 */
const patchedKeys = new Set<string>()
let pluginCleanup: ((...f: any[]) => void) | null = null
function patchRn(cleanup: (...f: any[]) => void) {
	pluginCleanup = cleanup
	ensurePatched()
}
function ensurePatched() {
	const cleanup = pluginCleanup
	if (!cleanup) return
	const s = sizes()
	for (const t of RN_TARGETS) {
		const short = t.path.split('/').pop()!
		if (!s[t.key]) {
			if (!patchedKeys.has(t.key)) rnStatus[short] = 'off (0)'
			continue
		}
		if (patchedKeys.has(t.key)) continue
		patchedKeys.add(t.key)
		rnStatus[short] = 'not loaded yet'
		let hits = 0
		cleanup(
			getModuleWithImportedPath(t.path, (mod: any) => {
				const d = mod?.default
				const spot: [any, string] | null = isPlainFunction(d)
					? [mod, 'default']
					: isPlainFunction(d?.type)
						? [d, 'type']
						: isPlainFunction(d?.render)
							? [d, 'render']
							: null
				if (!spot) {
					rnStatus[short] = 'nothing to patch'
					return
				}
				cleanup(
					instead(
						spot[0],
						spot[1],
						function (this: any, args: any[], orig: any) {
							const out = orig.apply(this, args)
							try {
								const size = sizes()[t.key]
								if (!size) return out
								const n = resize(out, size, t.name?.(args?.[0]))
								if (n) rnStatus[short] = `patched, ${(hits += n)} changed`
								else if (!hits) rnStatus[short] = 'patched, no text found'
							} catch (e: any) {
								rnStatus[short] = `error: ${e?.message ?? e}`
							}
							return out
						},
					),
				)
				rnStatus[short] = 'patched'
			}) as any,
		)
	}
	if (s.channel || s.voice || s.thread) {
		if (!patchedKeys.has('channelNames')) {
			patchedKeys.add('channelNames')
			patchChannelNames(cleanup)
		}
	} else if (!patchedKeys.has('channelNames'))
		rnStatus['channel names'] = 'off (0)'
}

/**
 * Channel names: BaseChannelItem doesn't draw the name itself but receives it as a name element (a dedicated name component).
 * The size is sent along with that element, and the size of the text the name component draws is changed. Channel type splits channel, voice and thread.
 */
const SIZE_PROP = '__bfsSize'
const patchedNameTypes = new WeakSet<any>()
function patchNameType(type: any, cleanup: (...f: any[]) => void) {
	if (!type || patchedNameTypes.has(type)) return
	const spot: [any, string] | null = isPlainFunction(type)
		? null
		: isPlainFunction(type?.type)
			? [type, 'type']
			: isPlainFunction(type?.render)
				? [type, 'render']
				: null
	patchedNameTypes.add(type)
	if (!spot) return false
	cleanup(
		instead(spot[0], spot[1], function (this: any, args: any[], orig: any) {
			const out = orig.apply(this, args)
			const size = args?.[0]?.[SIZE_PROP]
			if (size) {
				try {
					if (resize(out, size, undefined))
						rnStatus['channel names'] = 'patched, changing'
				} catch {}
			}
			return out
		}),
	)
	return true
}
function patchChannelNames(cleanup: (...f: any[]) => void) {
	rnStatus['channel names'] = 'not loaded yet'
	cleanup(
		getModuleWithImportedPath(
			'modules/guild_sidebar/native/BaseChannelItem.tsx',
			(mod: any) => {
				if (!isPlainFunction(mod?.default)) {
					rnStatus['channel names'] = 'nothing to patch'
					return
				}
				rnStatus['channel names'] = 'patched'
				cleanup(
					instead(
						mod,
						'default',
						function (this: unknown, args: any[], orig: (...a: any[]) => any) {
							try {
								const p = args[0]
								const channel = p?.icon?.props?.channel ?? p?.channel
								const key = [2, 13].includes(channel?.type)
									? 'voice'
									: [10, 11, 12].includes(channel?.type)
										? 'thread'
										: 'channel'
								const size = sizes()[key]
								const name = p?.name
								if (size && name && typeof name === 'object' && name.props) {
									// If the name component is a function, wrap it and fix its output; if memo or forwardRef, patch inside it
									if (isPlainFunction(name.type)) {
										const el = createElement(wrapName(name.type), {
											...name.props,
											key: name.key,
											[SIZE_PROP]: size,
										})
										return orig.apply(this, [
											{ ...p, name: el },
											...args.slice(1),
										])
									}
									patchNameType(name.type, cleanup)
									return orig.apply(this, [
										{ ...p, name: cloneElement(name, { [SIZE_PROP]: size }) },
										...args.slice(1),
									])
								}
							} catch {}
							return orig.apply(this, args)
						},
					),
				)
			},
		) as any,
	)
}

/** Wrappers for function name components (one per component; the same one must be reused so it isn't recreated) */
const wrapped = new WeakMap<any, any>()
function wrapName(Inner: any) {
	let W = wrapped.get(Inner)
	if (!W) {
		W = (props: any) => {
			const out = Inner(props)
			const size = props?.[SIZE_PROP]
			if (size) {
				try {
					if (resize(out, size, undefined))
						rnStatus['channel names'] = 'patched, changing'
				} catch {}
			}
			return out
		}
		wrapped.set(Inner, W)
	}
	return W
}

type Sizes = Record<string, number>
let storage: any
const sizes = (): Sizes => ({ ...(storage?.cache ?? {}) })

function sendConfig() {
	native('config', [JSON.stringify(sizes())]).catch(() => {})
}

let seq = 0
const toast = (text: string) => {
	try {
		ToastActionCreators.open(`better-font-scale-${Date.now()}-${seq++}`, {
			text,
		})
	} catch {}
}

function SizeInput({
	label,
	value,
	onSave,
}: {
	label: string
	value: number
	onSave: (v: number) => void
	key?: string
}) {
	const { TextInput } = Design as any
	const [text, setText] = useState(String(value ?? 0))
	const n = Number(text)
	const bad = text.trim() === '' || !Number.isFinite(n) || n < 0 || n > 80
	return (
		<TextInput
			label={label}
			value={text}
			keyboardType="numeric"
			placeholder="0"
			errorMessage={bad ? 'Enter a number from 0 to 80.' : undefined}
			onChange={(v: string) => {
				setText(v)
				const x = Number(v)
				if (v.trim() !== '' && Number.isFinite(x) && x >= 0 && x <= 80)
					onSave(x)
			}}
			size="md"
		/>
	)
}

/** Discord's overall font scale (%) */
function AllInput({
	value,
	onSave,
}: {
	value: number
	onSave: (v: number) => void
}) {
	const { TextInput } = Design as any
	const [text, setText] = useState(String(value || 100))
	const n = Number(text)
	const bad = text.trim() === '' || !Number.isFinite(n) || n < 50 || n > 300
	return (
		<TextInput
			label="All text (%)"
			value={text}
			keyboardType="numeric"
			placeholder="100"
			errorMessage={bad ? 'Enter a number from 50 to 300.' : undefined}
			onChange={(v: string) => {
				setText(v)
				const x = Number(v)
				if (v.trim() !== '' && Number.isFinite(x) && x >= 50 && x <= 300)
					onSave(x)
			}}
			size="md"
		/>
	)
}

function SettingsPage() {
	storage?.use?.()
	const s = sizes()
	const { Stack, Text, Button } = Design as any
	const save = (key: string, v: number) => {
		storage?.set?.({ ...sizes(), [key]: v }, true)
		sendConfig()
		ensurePatched()
	}
	// Copy after 5 seconds: meanwhile go to the chat screen or a profile so that screen's slots are captured
	const copy = () => {
		toast('Go to the screen to check, copying in 5 seconds')
		setTimeout(copyNow, 5000)
	}
	const copyNow = async () => {
		try {
			const list = await native('scan')
			const st = await native('status').catch(() => ({}))
			const rn = Object.entries(rnStatus)
				.map(([k, v]) => `${k}: ${v}`)
				.join('\n')
			Clipboard.setString(
				`Better Font Scale log\nStatus: ${JSON.stringify(st)}\n\nReact Native parts:\n${rn}\n\nText views (id | class | size | type | text):\n${list}`,
			)
			toast('Copied')
		} catch (e: any) {
			toast(`Failed: ${e?.message ?? e}`)
		}
	}
	return (
		<ScrollView
			contentContainerStyle={{ padding: 16, paddingBottom: 48, gap: 16 }}
		>
			<AllInput value={s.all ?? 100} onSave={v => save('all', v)} />
			<Text variant="text-sm/medium" color="text-muted">
				Restart Discord after changing it.
			</Text>
			<Text variant="heading-md/bold">Each part</Text>
			<Text variant="text-sm/medium" color="text-muted">
				0 = default
			</Text>
			<Stack spacing={12}>
				{FIELDS.map(([key, label]) => (
					<SizeInput
						key={key}
						label={label}
						value={s[key] ?? 0}
						onSave={v => save(key, v)}
					/>
				))}
			</Stack>
			<Button size="lg" variant="secondary" text="Copy log" onPress={copy} />
		</ScrollView>
	)
}

export default plugin({
	jsonStorage: { load: true, default: {} },
	start({ cleanup, jsonStorage }: any) {
		storage = jsonStorage
		patchRn(cleanup)
		cleanup(() => {
			pluginCleanup = null
			patchedKeys.clear()
		})
		sendConfig()
		// Loading saved settings can take time, so once more a little later
		const again = [1500, 5000].map(ms =>
			setTimeout(() => {
				sendConfig()
				ensurePatched()
			}, ms),
		)
		cleanup(() => again.forEach(clearTimeout))
	},
	SettingsComponent: SettingsPage,
} as any)
