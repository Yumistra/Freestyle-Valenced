import { ToastActionCreators } from '@valenced/discord/actions'
import { ClientInfoModule, DeviceModule } from '@valenced/discord/native'
import { Stores } from '@valenced/discord/flux'
import { getModules, lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { callNativeMethod, getBridgeInfo } from '@valenced/modules/native'
import { instead } from '@valenced/patcher'
import * as Internal from '@valenced/plugins/_'
import { formatVersion } from '@valenced/plugins/utils'
import { React, ReactNative } from '@valenced/react'
import { API_NAME, MOD, NS, api } from './ns'

/**
 * Commands: the old Vendetta/Revenge built-in commands /plugins, /eval, /debug.
 * There's no command API, so they're appended to Discord's built-in command list (getBuiltInCommands), same as Silent Leave.
 *  - Returning { content } makes Discord send it as a message
 *  - "Only me" uses Discord's bot message (sendBotMessage, visible only to you like Clyde)
 */

const CHAT = 1
const BOOLEAN = 5
const STRING = 3
const MAX = 1950

let seq = 0
const toast = (text: string) => {
	try {
		ToastActionCreators.open(`commands-${Date.now()}-${seq++}`, { text })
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

let bot: any
/** A message only I can see (like Clyde) */
function sendEphemeral(channelId: string, content: string) {
	bot ??= (lookupModule(withProps('sendBotMessage') as any) as any)?.[0]
	if (typeof bot?.sendBotMessage !== 'function') {
		toast(content.slice(0, 200))
		return
	}
	bot.sendBotMessage(channelId, content)
}

const argOf = (args: any[], name: string) =>
	Array.isArray(args) ? args.find(a => a?.name === name)?.value : undefined

function clip(text: string, max = MAX) {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** Splits to fit the 2000 character limit. Chunks separated by blank lines (or blank quote lines "> ") (one plugin each) are kept whole when possible */
function chunks(text: string, max = MAX): string[] {
	const empty = (l: string) => /^\s*>?\s*$/.test(l)
	const groups: string[][] = []
	let g: string[] = []
	for (const line of text.split('\n')) {
		if (empty(line)) {
			if (g.length) groups.push(g)
			groups.push([line])
			g = []
		} else g.push(clip(line, max))
	}
	if (g.length) groups.push(g)
	const size = (a: string[]) => a.join('\n').length
	const out: string[][] = []
	let cur: string[] = []
	for (const grp of groups) {
		if (cur.length && size([...cur, ...grp]) > max) {
			out.push(cur)
			cur = []
		}
		if (size(grp) <= max) cur.push(...grp)
		else
			for (const l of grp) {
				if (cur.length && size([...cur, l]) > max) {
					out.push(cur)
					cur = []
				}
				cur.push(l)
			}
	}
	if (cur.length) out.push(cur)
	// If only a blank quote line ("> ") is left at a split, ">" shows literally: trim it at both ends
	return out
		.map(lines => {
			while (lines.length && empty(lines[0]!)) lines.shift()
			while (lines.length && empty(lines[lines.length - 1]!)) lines.pop()
			return lines.join('\n')
		})
		.filter(Boolean)
}

let sender: any
const SUPPRESS_EMBEDS = 1 << 2
function sendMessage(channelId: string, content: string) {
	sender ??= (
		lookupModule(withProps('sendMessage', 'receiveMessage') as any) as any
	)?.[0]
	// No mention pings, and no previews if there are links
	const options: any = { allowedMentions: { parse: [], replied_user: false } }
	if (/\]\(https?:/.test(content)) options.flags = SUPPRESS_EMBEDS
	sender?.sendMessage?.(
		channelId,
		{ content, invalidEmojis: [], tts: false, validNonShortcutEmojis: [] },
		undefined,
		options,
	)
}

/** Send (default) or show only to me. Long output is split into multiple messages */
function reply(ctx: any, content: string, ephemeral: boolean) {
	const parts = chunks(content)
	const id = ctx?.channel?.id
	if (ephemeral) {
		if (id)
			parts.forEach((t, i) => setTimeout(() => sendEphemeral(id, t), i * 150))
		return
	}
	// If there are mentions or links, send directly: nobody gets pinged and no link previews
	if (id && (/<@!?\d+>/.test(content) || /\]\(https?:/.test(content))) {
		parts.forEach((t, i) => setTimeout(() => sendMessage(id, t), i * 700))
		return
	}
	// The first part as the command result, the rest sent after it
	if (id)
		parts
			.slice(1)
			.forEach((t, i) => setTimeout(() => sendMessage(id, t), 700 + i * 700))
	return { content: parts[0] ?? '' }
}

// ── /plugins ───────────────────────────────────────────────────

interface Info {
	id: string
	name: string
	version: string
	enabled: boolean
	author?: string
	authorRaw?: string
	description?: string
	native?: boolean
	/** The repo URL it was installed from. null means installed directly (sideloaded) */
	repo?: string | null
}

const authorOf = (m: any) =>
	Array.isArray(m?.authors)
		? m.authors.map((a: any) => a?.name ?? a).join(', ')
		: typeof m?.author === 'string'
			? m.author
			: m?.author?.name

/** Valenced author format: `Name <DISCORD_ID> (LINK "LABEL")` (ID and links may be absent or multiple) */
const ContributorEntry =
	/^(?:<(\d{17,20})>|\(((?:https?:\/\/|mailto:)[^()\s]+)(?:\s+"([^"()]+)")?\))\s*/i
function parseContributor(raw: string): {
	name: string
	ids: string[]
	links: { url: string; label?: string }[]
} {
	const start = raw.search(/[<(]/)
	const name = (start === -1 ? raw : raw.slice(0, start)).trim() || raw
	const ids: string[] = []
	const links: { url: string; label?: string }[] = []
	let rest = start === -1 ? '' : raw.slice(start)
	while (rest) {
		const m = ContributorEntry.exec(rest)
		if (!m) return { name: raw.trim(), ids: [], links: [] }
		if (m[1]) ids.push(m[1])
		else links.push({ url: m[2]!, label: m[3] })
		rest = rest.slice(m[0].length)
	}
	return { name, ids, links }
}
/** "Wolfie(<@id>)" and a links line */
function authorText(raw?: string) {
	if (!raw) return { by: '', links: '' }
	const c = parseContributor(raw)
	const by = `${c.name}${c.ids.length ? `(${c.ids.map(id => `<@${id}>`).join(' ')})` : ''}`
	const label = (l: { url: string; label?: string }) =>
		l.label ?? safeHost(l.url)
	// Link previews are suppressed with SUPPRESS_EMBEDS when sending
	const links = c.links.map(l => `"[${label(l)}](<${l.url}>)"`).join(', ')
	return { by, links }
}
function safeHost(url: string) {
	try {
		return url.replace(/^\w+:(\/\/)?/, '').split(/[/?#]/)[0] || url
	} catch {
		return url
	}
}

const unwrap = (r: any) =>
	r && typeof r === 'object' && 'result' in r ? r.result : r

/** Installed plugins (excluding built-in ones). Internal API in developer mode, otherwise the native list */
async function installedPlugins(): Promise<Info[]> {
	try {
		const I: any = Internal
		if (I?.pList) {
			const out: Info[] = []
			for (const p of I.pList.values() as Iterable<any>) {
				const meta = I.getInternalPluginMeta?.(p)
				if (I.isPluginInternal?.(meta)) continue
				out.push({
					id: p.manifest.id,
					name: p.manifest.name,
					version: formatVersion(p.manifest.version),
					enabled: !!I.isPluginEnabledInActiveSlot?.(p),
					author: authorOf(p.manifest),
					authorRaw:
						typeof p.manifest.author === 'string'
							? p.manifest.author
							: undefined,
					description: p.manifest.description,
					native: !!(p.manifest.native ?? p.native ?? p.manifest.dist?.native),
					repo: meta?.source?.repo ?? null,
				})
			}
			return out
		}
	} catch {}
	const list: any[] =
		unwrap(await (callNativeMethod as any)(`${NS}.plugins.list`, [])) ?? []
	let states: any = {}
	let active = 'default'
	try {
		states =
			unwrap(
				await (callNativeMethod as any)(`${NS}.plugins.states.read`, []),
			) ?? {}
		active =
			unwrap(
				await (callNativeMethod as any)(`${NS}.plugins.states.getSlots`, []),
			)?.active ?? active
	} catch {}
	return list
		.filter(p => p?.manifest?.id && !p.internal)
		.map(p => {
			const v = p.manifest.version
			return {
				id: p.manifest.id,
				name: p.manifest.name ?? p.manifest.id,
				version: typeof v === 'string' ? v : v ? formatVersion(v) : '?',
				enabled: !!states?.[active]?.[p.manifest.id]?.enabled,
				author: authorOf(p.manifest),
				authorRaw:
					typeof p.manifest.author === 'string' ? p.manifest.author : undefined,
				description: p.manifest.description,
				native: !!(p.manifest.native ?? p.native ?? p.manifest.dist?.native),
				repo: p.source?.repo ?? null,
			}
		})
}

/** Repo URL → name (from the Valenced repo list) */
async function repoNames(): Promise<Map<string, string>> {
	const map = new Map<string, string>()
	try {
		const repos: any[] =
			unwrap(await (callNativeMethod as any)(`${NS}.plugins.repos.list`, [])) ??
			[]
		for (const r of repos) if (r?.url) map.set(r.url, r.name || safeHost(r.url))
	} catch {}
	return map
}

const sameRepo = (a: string, b: string) =>
	a.replace(/\/+$/, '') === b.replace(/\/+$/, '')

/** Grouped by repo (by name, directly installed ones last) */
async function byRepo(all: Info[]) {
	const names = await repoNames()
	const groups = new Map<
		string,
		{ name: string; url: string | null; plugins: Info[] }
	>()
	for (const p of all) {
		const key = p.repo ?? ''
		if (!groups.has(key)) {
			const known = p.repo
				? [...names.entries()].find(([u]) => sameRepo(u, p.repo!))?.[1]
				: undefined
			groups.set(key, {
				name: p.repo ? (known ?? safeHost(p.repo)) : 'Sideloaded',
				url: p.repo ?? null,
				plugins: [],
			})
		}
		groups.get(key)!.plugins.push(p)
	}
	return [...groups.values()].sort((a, b) =>
		!a.url ? 1 : !b.url ? -1 : a.name.localeCompare(b.name),
	)
}

async function pluginsText(versions: boolean, detailed = false) {
	const all = (await installedPlugins()).sort((a, b) =>
		a.name.localeCompare(b.name),
	)
	const groups = await byRepo(all)
	const onAll = all.filter(p => p.enabled).length
	const head = (g: { name: string; url: string | null; plugins: Info[] }) =>
		g.url ? `[${g.name}](<${g.url}>)` : g.name
	if (detailed) {
		// Detailed: per repo, per plugin: name, version, author, links, ID
		const block = (p: Info) => {
			const a = p.authorRaw
				? authorText(p.authorRaw)
				: { by: p.author ?? '', links: '' }
			return [
				`> **${p.name}** ${p.version}${a.by ? `, by ${a.by}` : ''}`,
				a.links ? `> ${a.links}` : null,
				`> \`${p.id}\``,
			]
				.filter(Boolean)
				.join('\n')
		}
		const lines = [
			`**Installed Plugins (${all.length}), ${onAll} enabled, ${all.length - onAll} disabled**`,
		]
		for (const g of groups) {
			const on = g.plugins.filter(p => p.enabled)
			const off = g.plugins.filter(p => !p.enabled)
			lines.push('', head(g))
			if (on.length)
				lines.push(`**Enabled (${on.length}):**`, on.map(block).join('\n> \n'))
			if (off.length)
				lines.push(
					`**Disabled (${off.length}):**`,
					off.map(block).join('\n> \n'),
				)
		}
		return lines.join('\n')
	}
	const fmt = (p: Info) => (versions ? `${p.name} (${p.version})` : p.name)
	const lines = [`**Installed Plugins (${all.length}):**`]
	for (const g of groups) {
		const on = g.plugins.filter(p => p.enabled)
		const off = g.plugins.filter(p => !p.enabled)
		lines.push('', head(g))
		if (on.length)
			lines.push(`> **Enabled (${on.length}):**`, `> ${on.map(fmt).join(', ')}`)
		if (off.length)
			lines.push(
				`> **Disabled (${off.length}):**`,
				`> ${off.map(fmt).join(', ')}`,
			)
	}
	return lines.join('\n')
}

// ── /debug ─────────────────────────────────────────────────────

function safe<T>(fn: () => T): T | undefined {
	try {
		return fn()
	} catch {}
}

async function debugText(detailed = false) {
	const P: any = (ReactNative as any).Platform?.constants ?? {}
	const client: any =
		safe(() => (ClientInfoModule as any).getConstants?.()) ?? {}
	const device: any = safe(() => (DeviceModule as any).getConstants?.()) ?? {}
	const bridge: any = safe(() => getBridgeInfo())
	const hermes: any =
		safe(() => (globalThis as any).HermesInternal?.getRuntimeProperties?.()) ??
		{}
	const rn = P.reactNativeVersion
	const os = ReactNative.Platform.OS === 'ios' ? 'iOS' : 'Android'
	const lines = [
		`**${MOD} Debug Info**`,
		`> **${MOD}:** ${bridge ? `${bridge.name} (${bridge.version})` : 'unknown'}`,
		`> **Discord:** ${client.Version ?? '?'} (${client.Build ?? '?'})${client.ReleaseChannel ? `, ${client.ReleaseChannel}` : ''}`,
		`> **React:** ${(React as any).version ?? '?'}`,
		`> **React Native:** ${rn ? `${rn.major}.${rn.minor}.${rn.patch}${rn.prerelease ? `-${rn.prerelease}` : ''}` : '?'}`,
		`> **Hermes:** ${hermes['OSS Release Version'] ?? hermes.Build ?? '?'} (bytecode ${hermes['Bytecode Version'] ?? '?'})`,
		`> **System:** ${os} ${P.Release ?? device.systemVersion ?? ReactNative.Platform.Version}${os === 'Android' ? ` (SDK ${ReactNative.Platform.Version})` : ''}`,
		`> **Device:** ${P.Model ?? device.deviceModel ?? '?'}${P.Manufacturer ? ` (${P.Manufacturer})` : ''}${device.deviceCodename ? `, ${device.deviceCodename}` : ''}`,
	]
	if (!detailed) return lines.join('\n')

	// Detailed: screen, language, plugin count, uptime and other values
	const win = safe(() => ReactNative.Dimensions.get('window'))
	const screen = safe(() => ReactNative.Dimensions.get('screen'))
	const scale = safe(() => ReactNative.PixelRatio.get())
	const font = safe(() => ReactNative.PixelRatio.getFontScale())
	const intl = safe(() => Intl.DateTimeFormat().resolvedOptions())
	const plugins = await safe(() => installedPlugins())?.catch?.(() => undefined)
	// performance.now() counts from device boot, so subtract the bundle start time (__BUNDLE_START_TIME__)
	const up = safe(() => {
		const now = (globalThis as any).performance?.now?.()
		const start = (globalThis as any).__BUNDLE_START_TIME__
		return typeof now === 'number' && typeof start === 'number' && now >= start
			? now - start
			: undefined
	})
	const dur = (ms?: number) => {
		if (ms == null) return '?'
		const m = Math.floor(ms / 60000)
		return m >= 60
			? `${Math.floor(m / 60)}h ${m % 60}m`
			: `${m}m ${Math.floor((ms % 60000) / 1000)}s`
	}
	// The theme chosen in Discord, not the phone setting
	const theme =
		safe(() => (Stores as any).ThemeStore?.theme) ??
		safe(() => ReactNative.Appearance.getColorScheme())
	const locale = safe(() => (Stores as any).LocaleStore?.locale) ?? intl?.locale
	// Leave out anything overlapping the basic info above, the time zone, and the build fingerprint (it reveals region and security patch)
	const bridgeExtra = bridge
		? Object.entries(bridge).filter(([k]) => k !== 'name' && k !== 'version')
		: []
	const extra = [
		`> **Screen:** ${screen ? `${Math.round(screen.width * (scale ?? 1))}x${Math.round(screen.height * (scale ?? 1))}` : '?'} px, ${win ? `${Math.round(win.width)}x${Math.round(win.height)}` : '?'} dp, scale ${scale ?? '?'}, font ${font ?? '?'}`,
		`> **Language:** ${locale ?? '?'}`,
		`> **Theme:** ${theme ?? '?'}`,
		`> **Plugins:** ${plugins ? `${plugins.filter(p => p.enabled).length} enabled of ${plugins.length} installed` : '?'}`,
		up != null ? `> **Discord running for:** ${dur(up)}` : null,
		bridgeExtra.length
			? `> **${MOD} bridge:** ${bridgeExtra.map(([k, v]) => `${k} ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', ')}`
			: null,
	].filter(Boolean)
	return [...lines, ...extra].join('\n')
}

// ── /eval ──────────────────────────────────────────────────────

/** Formats a result as readable text (shallow, similar to Node's util.inspect) */
function inspect(
	value: unknown,
	depth = 0,
	seen = new WeakSet<object>(),
): string {
	if (value === null) return 'null'
	const t = typeof value
	if (t === 'undefined') return 'undefined'
	if (t === 'string') return depth ? JSON.stringify(value) : (value as string)
	if (t === 'number' || t === 'boolean' || t === 'bigint') return String(value)
	if (t === 'symbol') return String(value)
	if (t === 'function') {
		const f = value as Function
		return `[Function${f.name ? `: ${f.name}` : ' (anonymous)'}]`
	}
	const o = value as any
	if (seen.has(o)) return '[Circular]'
	if (o instanceof Error) return o.stack ?? `${o.name}: ${o.message}`
	if (depth >= 2)
		return Array.isArray(o)
			? `[Array(${o.length})]`
			: `[${o?.constructor?.name ?? 'Object'}]`
	seen.add(o)
	const pad = '  '.repeat(depth + 1)
	const end = '  '.repeat(depth)
	if (Array.isArray(o)) {
		const items = o.slice(0, 50).map(x => inspect(x, depth + 1, seen))
		if (o.length > 50) items.push(`… ${o.length - 50} more`)
		return items.length ? `[\n${pad}${items.join(`,\n${pad}`)}\n${end}]` : '[]'
	}
	if (o instanceof Map)
		return `Map(${o.size}) ${inspect(Object.fromEntries([...o.entries()].slice(0, 50)), depth, seen)}`
	if (o instanceof Set)
		return `Set(${o.size}) ${inspect([...o].slice(0, 50), depth, seen)}`
	let keys: string[] = []
	try {
		keys = Object.keys(o)
	} catch {}
	const name =
		o?.constructor?.name && o.constructor.name !== 'Object'
			? `${o.constructor.name} `
			: ''
	const shown = keys.slice(0, 50).map(k => {
		let v: unknown
		try {
			v = o[k]
		} catch (e) {
			v = `[Getter threw: ${(e as any)?.message ?? e}]`
		}
		return `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${inspect(v, depth + 1, seen)}`
	})
	if (keys.length > 50) shown.push(`… ${keys.length - 50} more`)
	return shown.length
		? `${name}{\n${pad}${shown.join(`,\n${pad}`)}\n${end}}`
		: `${name}{}`
}

const fence = (s: string) => s.replace(/```/g, '`​``')

/** Try as an expression first, then as statements (return gives the value) */
function compile(code: string) {
	const names = [
		API_NAME,
		'api',
		'React',
		'ReactNative',
		'Stores',
		'findByProps',
		'ctx',
	]
	try {
		return new Function(...names, `return (${code}\n)`)
	} catch {
		return new Function(...names, code)
	}
}

const findByProps = (...props: string[]) =>
	(lookupModule(withProps(...(props as [string])) as any) as any)?.[0]

async function evaluate(code: string, ctx: any, awaitResult: boolean) {
	const started = Date.now()
	let result: unknown
	let failed = false
	try {
		const fn = compile(code)
		const a = api()
		result = fn(a, a, React, ReactNative, Stores, findByProps, ctx)
		if (awaitResult && result && typeof (result as any).then === 'function')
			result = await result
	} catch (e) {
		failed = true
		result = e
	}
	const ms = Date.now() - started
	const body = fence(clip(inspect(result), MAX - 80))
	return `${failed ? '**Error**' : '**Result**'}, ${ms}ms\n\`\`\`js\n${body}\n\`\`\``
}

// ── Commands ────────────────────────────────────────────────────

function option(
	name: string,
	description: string,
	type: number,
	required = false,
) {
	return {
		name,
		displayName: name,
		description,
		displayDescription: description,
		type,
		required,
	}
}

let commands: any[] | undefined
function makeCommands() {
	if (commands) return commands
	const inputType = enumValue('ApplicationCommandInputType', 'BUILT_IN_TEXT', 1)
	const base = (
		id: string,
		name: string,
		description: string,
		options: any[],
		execute: (args: any[], ctx: any) => any,
	) => ({
		id,
		untranslatedName: name,
		displayName: name,
		type: CHAT,
		inputType,
		applicationId: '-1',
		untranslatedDescription: description,
		displayDescription: description,
		options,
		execute,
	})
	commands = [
		base(
			'-73918',
			'plugins',
			'Send list of installed plugins',
			[
				option('ephemeral', 'Only you can see it', BOOLEAN),
				option('versions', 'Show versions', BOOLEAN),
				option(
					'detailed',
					'Show version, author, description and ID of each plugin',
					BOOLEAN,
				),
			],
			async (args, ctx) => {
				try {
					return reply(
						ctx,
						await pluginsText(
							!!argOf(args, 'versions'),
							!!argOf(args, 'detailed'),
						),
						!!argOf(args, 'ephemeral'),
					)
				} catch (e: any) {
					reply(ctx, `Couldn't list plugins: ${e?.message ?? e}`, true)
				}
			},
		),
		base(
			'-73919',
			'eval',
			'Evaluate JavaScript code',
			[
				option('code', 'Code to run', STRING, true),
				option('async', 'Wait for promises', BOOLEAN),
				option('silent', "Don't show the result", BOOLEAN),
			],
			async (args, ctx) => {
				const code = String(argOf(args, 'code') ?? '')
				if (!code.trim()) return
				const text = await evaluate(code, ctx, argOf(args, 'async') !== false)
				if (!argOf(args, 'silent')) reply(ctx, text, true)
			},
		),
		base(
			'-73920',
			'debug',
			'Send debug information',
			[
				option('ephemeral', 'Only you can see it', BOOLEAN),
				option(
					'detailed',
					'Also show screen, language, plugins, uptime and build details',
					BOOLEAN,
				),
			],
			async (args, ctx) =>
				reply(
					ctx,
					await debugText(!!argOf(args, 'detailed')),
					!!argOf(args, 'ephemeral'),
				),
		),
	]
	return commands
}

export default plugin({
	start({ cleanup }: any) {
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
								if (!wantsChat || !Array.isArray(result)) return result
								const ours = makeCommands().filter(
									c => !result.some((r: any) => r?.id === c.id),
								)
								return ours.length ? [...result, ...ours] : result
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
