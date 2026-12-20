import { Tokens } from '@valenced/discord/common/tokens'
import { Dispatcher } from '@valenced/discord/common/flux'
import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import { getModuleWithImportedPath } from '@valenced/discord/utils/modules/finders'
import { instead } from '@valenced/patcher'
import { cloneElement, Component, forwardRef, useEffect, useState } from 'react'
import {
	LayoutAnimation,
	Pressable,
	ScrollView,
	Text,
	View,
} from 'react-native'
import {
	patchBaseChannelItem,
	activePosts,
	channelEmoji,
	ChannelTypes,
	EmojiTile,
	extraHeight,
	redesignTree,
	SIZES,
	status as rstatus,
} from './redesign'
import { patchSheet } from './sheet'
import { find } from './find'
import {
	bind,
	DEFAULTS,
	settings,
	settingsVersion,
	update,
	useSettings,
} from './store'

/**
 * Better Channel List (a port of BetterDiscord's BetterChannelList).
 * Shows the last message under each channel name in the server channel list.
 *  - Opening a server asks the gateway for each channel's last message (requestLastMessages, which Discord also uses)
 *  - Received messages (MESSAGE_PREVIEWS_LOADED) are put into the message store (same approach as the original)
 *  - Drawn in the subtitle slot of channel rows (guild_sidebar/native/ChannelItem)
 * The original's "new mobile design" is dropped because mobile Discord already has it.
 */

const S = () => Stores as any

/** Settings screen status */
const status = {
	variant: '',
	names: 'Not found yet',
	split: 'Not found yet',
	hook: 'Not found yet',
	rows: 0,
	withMessage: 0,
	asked: 0,
	received: 0,
	lastError: '',
}

// ── Notify only changed channels ─────────────────────────────────────────────────────
/**
 * If every channel row watched the whole MessageStore, every row would re-read on any message change (rows × changes).
 * So listeners register per channel and only the channel a message event points to is notified.
 */
const watchers = new Map<string, Set<() => void>>()
function watch(channelId: string, fn: () => void) {
	let set = watchers.get(channelId)
	if (!set) watchers.set(channelId, (set = new Set()))
	set.add(fn)
	return () => {
		set!.delete(fn)
		if (!set!.size) watchers.delete(channelId)
	}
}
function notify(channelId: string | undefined) {
	if (!channelId) return
	const set = watchers.get(channelId)
	if (!set?.size) return
	// Read after the message store has finished handling this event
	setTimeout(() => set.forEach(f => f()), 0)
}

/** Incremented when guild members or user info change (names and colors in previews may change) */
let memberVersion = 0

/** Messages made to look deleted by hiding plugins (HideMessages etc.). Not re-added */
const localDeleted = new Set<string>()

// ── Fetching last messages ────────────────────────────────────────────────
function socket(): any {
	return (
		S().GatewayConnectionStore?.getSocket?.() ??
		find('getSocket')?.getSocket?.()
	)
}

function selectable(guildId: string): string[] {
	try {
		const ids =
			S().GuildChannelStore?.getSelectableChannelIds?.(guildId) ??
			find('getSelectableChannelIds')?.getSelectableChannelIds?.(guildId)
		return Array.isArray(ids) ? ids : []
	} catch {
		return []
	}
}

const asked = new Map<string, number>()
function request(
	guildId: string | null | undefined,
	channelIds?: string[],
	force = false,
) {
	if (!guildId || !settings().lastMessage) return
	// Don't ask about the same server repeatedly in a short time
	const last = asked.get(guildId) ?? 0
	if (!force && !channelIds && Date.now() - last < 60_000) return
	const ids = channelIds ?? selectable(guildId)
	if (!ids.length) return
	try {
		const sock = socket()
		if (typeof sock?.requestLastMessages !== 'function')
			status.lastError = 'No gateway socket'
		sock?.requestLastMessages?.(guildId, ids)
		status.asked++
		if (!channelIds) asked.set(guildId, Date.now())
	} catch (e: any) {
		status.lastError = String(e?.message ?? e)
	}
}

/** Makes the channel list re-render (when a last message changed) */
let redrawTimer: any
function redraw() {
	clearTimeout(redrawTimer)
	redrawTimer = setTimeout(() => {
		try {
			const store =
				S().ChannelListStore ??
				find('getGuild', 'getGuildWithoutChangingCommunityRows')
			store?.emitChange?.()
		} catch {}
	}, 150)
}

function onPreviews({ messages }: any) {
	if (!Array.isArray(messages)) return
	status.received += messages.length
	for (const m of messages) {
		try {
			if (
				!m?.channel_id ||
				localDeleted.has(m.id) ||
				S().MessageStore?.getMessage?.(m.channel_id, m.id)
			)
				continue
			Dispatcher.dispatch({
				type: 'LOAD_MESSAGES_SUCCESS',
				channelId: m.channel_id,
				hasMoreAfter: false,
				hasMoreBefore: true,
				isAfter: true,
				isBefore: false,
				isStale: true,
				limit: 1,
				messages: [m],
			} as any)
		} catch {}
	}
	redraw()
}

// ── Building preview text ─────────────────────────────────────────────────────
function nameOf(userId: string, guildId?: string, fallback?: any) {
	try {
		const nick = guildId
			? S().GuildMemberStore?.getNick?.(guildId, userId)
			: undefined
		const u = S().UserStore?.getUser?.(userId) ?? fallback
		return nick ?? u?.globalName ?? u?.global_name ?? u?.username ?? 'Someone'
	} catch {
		return 'Someone'
	}
}

/** Gradient role colors (primary, secondary, tertiary) */
function roleColors(userId: string, guildId?: string): string[] | undefined {
	try {
		const cs = guildId
			? S().GuildMemberStore?.getMember?.(guildId, userId)?.colorStrings
			: undefined
		const list = [
			cs?.primaryColor,
			cs?.secondaryColor,
			cs?.tertiaryColor,
		].filter((x: any) => typeof x === 'string' && x) as string[]
		return list.length > 1 ? list : undefined
	} catch {}
}

function colorOf(userId: string, guildId?: string): string | undefined {
	try {
		const mem = guildId
			? S().GuildMemberStore?.getMember?.(guildId, userId)
			: undefined
		return mem?.colorString || mem?.colorStrings?.primaryColor || undefined
	} catch {}
}

function plain(m: any, guildId?: string): string {
	let text = String(m?.content ?? '')
	text = text
		.replace(/<@!?(\d+)>/g, (_, id) => `@${nameOf(id, guildId)}`)
		.replace(/<@&(\d+)>/g, (_, id) => {
			try {
				const r =
					S().GuildRoleStore?.getRole?.(guildId, id) ??
					S().GuildStore?.getGuild?.(guildId)?.roles?.[id]
				return `@${r?.name ?? 'role'}`
			} catch {
				return '@role'
			}
		})
		.replace(
			/<#(\d+)>/g,
			(_, id) => `#${S().ChannelStore?.getChannel?.(id)?.name ?? 'channel'}`,
		)
		.replace(/<a?:(\w+):\d+>/g, ':$1:')
		.replace(/<t:(\d+)(?::\w)?>/g, (_, t) =>
			new Date(Number(t) * 1000).toLocaleString(),
		)
		.replace(/\|\|[\s\S]*?\|\|/g, '▒▒▒')
		.replace(/[*_~`>#]+/g, '')
		.replace(/\s+/g, ' ')
		.trim()
	if (text)
		return (m?.embeds ?? []).length || (m?.components ?? []).length
			? `${text}, Embed`
			: text
	const files = m?.attachments ?? []
	if (files.length) {
		const first = files[0]
		const kind = String(first?.content_type ?? first?.contentType ?? '')
		if (kind.startsWith('image/'))
			return files.length > 1 ? `${files.length} images` : 'Image'
		if (kind.startsWith('video/')) return 'Video'
		return first?.filename ?? 'Attachment'
	}
	const stickers = m?.stickerItems ?? m?.sticker_items ?? m?.stickers ?? []
	if (stickers.length)
		return `Sticker, ${stickers[0]?.name ?? ''}`.replace(/, $/, '')
	if ((m?.embeds ?? []).length) return 'Embed'
	// Messages built from components (bot cards etc.)
	if ((m?.components ?? []).length) return 'Embed'
	if (m?.poll) return 'Poll'
	return ''
}

const SYSTEM: Record<number, string> = {
	6: 'pinned a message',
	7: 'joined the server',
	8: 'boosted the server',
	18: 'started a thread',
}

// ── Channel list (channel_list_v2/native/renderRedesignChannelListItem) ─────
/**
 * Channel rows are drawn by renderChannelListItem({ guildChannels, section, row, ... }),
 * and row height is decided by getChannelListItemSize({ guildChannels, section, row, ... }).
 * Both draw an extra line under the name, and make the row that much taller, if
 * guildChannels.getChannelFromSectionRow(section, row).channel has a subtitle. So the last message goes there.
 */
const TEXTUAL = new Set([0, 5, 10, 11, 12])

/** Display name style (mobile Discord uses font and color) */
const hexOf = (c: any): string | undefined =>
	typeof c === 'number'
		? `#${(c >>> 0).toString(16).padStart(6, '0').slice(-6)}`
		: typeof c === 'string' && c
			? c.startsWith('#')
				? c
				: `#${c}`
			: undefined

function mix(a: string, b: string, t: number) {
	const p = (h: string) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16))
	const [x, y] = [p(a), p(b)]
	return `#${x
		.map((v, i) =>
			Math.round(v + (y[i] - v) * t)
				.toString(16)
				.padStart(2, '0'),
		)
		.join('')}`
}

/** Shift the color slightly per character to look like a gradient (when a real gradient can't be drawn) */
function CharGradient({
	text: rawText,
	colors: rawColors,
	style,
}: {
	text: string
	colors: string[]
	style: any
}) {
	// Don't stop rendering even if the name or colors are empty
	const text = String(rawText ?? '')
	const colors = Array.isArray(rawColors) ? rawColors : []
	const chars = [...text]
	if (colors.length < 2 || chars.length < 2)
		return <Text style={{ ...style, color: colors[0] }}>{text}</Text>
	const seg = colors.length - 1
	return (
		<Text style={style}>
			{chars.map((ch, i) => {
				const t = (i / (chars.length - 1)) * seg
				const k = Math.min(seg - 1, Math.floor(t))
				return (
					<Text key={i} style={{ color: mix(colors[k], colors[k + 1], t - k) }}>
						{ch}
					</Text>
				)
			})}
		</Text>
	)
}

/**
 * Real gradient: paint a LinearGradient inside the shape of the name text (MaskedView).
 * It's a small View inserted into a line of text, so the font size is matched to the cell's text.
 * If rendering throws, switch to the per-character color approach.
 */
const NAME_TEXT = { fontSize: 14, lineHeight: 18 }

class Boundary extends Component<
	{ fallback: any; children: any },
	{ failed: boolean }
> {
	state = { failed: false }
	static getDerivedStateFromError() {
		return { failed: true }
	}
	componentDidCatch(e: any) {
		status.lastError = `Gradient, ${e?.message ?? e}`
	}
	render() {
		return this.state.failed ? this.props.fallback : this.props.children
	}
}

function Gradient({
	text,
	colors,
	style,
}: {
	text: string
	colors: string[]
	style: any
}) {
	const masked = find('MaskedView')?.MaskedView
	const gradient = find(
		'LinearGradient',
		'LinearGradientNativeComponent',
	)?.LinearGradient
	const fallback = <CharGradient text={text} colors={colors} style={style} />
	// Inside a text line it's always per-character color (the real gradient is drawn by SplitName splitting the line)
	if (true || !masked || !gradient || colors.length < 2) return fallback
	const M = masked
	const G = gradient
	const textStyle = { ...NAME_TEXT, ...style }
	return (
		<Boundary fallback={fallback}>
			<View style={{ marginBottom: -4 }}>
				<M maskElement={<Text style={textStyle}>{text}</Text>}>
					<G colors={colors} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }}>
						<Text style={{ ...textStyle, opacity: 0 }}>{text}</Text>
					</G>
				</M>
			</View>
		</Boundary>
	)
}

function nameStyle(
	userId: string,
	guildId: string | undefined,
	fallback: any,
): {
	fontFamily?: string
	color?: string
	colors?: string[]
	styled?: boolean
} {
	const out: {
		fontFamily?: string
		color?: string
		colors?: string[]
		styled?: boolean
	} = {}
	try {
		const user = S().UserStore?.getUser?.(userId) ?? fallback
		if (!user) return out
		const fontId = find(
			'getDisplayNameFontIdForMobileUser',
		)?.getDisplayNameFontIdForMobileUser?.(user, guildId)
		const family =
			fontId != null
				? find('DISPLAY_NAME_STYLES_FONT_FAMILY_MAP')
						?.DISPLAY_NAME_STYLES_FONT_FAMILY_MAP?.[fontId]
				: undefined
		if (typeof family === 'string') out.fontFamily = family
		const styles =
			(guildId
				? S().GuildMemberStore?.getMember?.(guildId, userId)?.displayNameStyles
				: undefined) ??
			user.displayNameStyles ??
			user.display_name_styles
		const list = (Array.isArray(styles?.colors) ? styles.colors : [])
			.map(hexOf)
			.filter(Boolean) as string[]
		if (list.length) out.color = list[0]
		if (list.length > 1) out.colors = list
		if (list.length || out.fontFamily) out.styled = true
	} catch {}
	return out
}

interface Preview {
	/** For change comparison */
	key: string
	node: any
	/** Values used when drawing the name and the rest of the text separately (real gradient) */
	split?: {
		name: string
		colors: string[]
		style: any
		rest: string
		userId?: string
		guildId?: string
		real?: boolean
		color?: string
	}
}

/**
 * Putting a real gradient inside a text line misaligns it, so the line is drawn in two parts.
 * Left is the gradient name (View), right is Discord's original text line (": message").
 * Font size uses the variant of Discord's text line as is.
 */
function textColor() {
	try {
		const t: any = (Tokens as any).default
		const theme = (Stores as any).ThemeStore?.theme ?? 'dark'
		for (const n of ['TEXT_DEFAULT', 'TEXT_NORMAL', 'HEADER_PRIMARY']) {
			const key = t?.colors?.[n]
			if (!key) continue
			const c = t.internal.resolveSemanticColor(theme, key)
			if (typeof c === 'string' && c) return c
		}
	} catch {}
	return undefined
}

/**
 * Discord's name component renders at chat size, so the rendered size is measured and scaled down to one message line's height.
 * Hidden until measured.
 */
function FitName({
	lineHeight,
	children,
}: {
	lineHeight: number
	children: any
}) {
	const [m, setM] = useState<{ w: number; h: number } | null>(null)
	const k = m && m.h > 0 ? Math.min(1, lineHeight / m.h) : 1
	const w = m ? m.w * k : 0
	return (
		<View
			style={{
				width: w,
				height: lineHeight,
				overflow: 'hidden',
				flexShrink: 0,
			}}
		>
			{/* Placed in a wide box so the name renders at its original size without wrapping */}
			<View
				style={{
					position: 'absolute',
					left: 0,
					top: 0,
					width: 2000,
					flexDirection: 'row',
					alignItems: 'flex-start',
				}}
			>
				<View
					onLayout={(e: any) => {
						const { width, height } = e.nativeEvent.layout
						if (
							!m ||
							Math.abs(m.w - width) > 0.5 ||
							Math.abs(m.h - height) > 0.5
						)
							setM({ w: width, h: height })
					}}
					style={{
						opacity: m ? 1 : 0,
						// It shrinks around the center, so move it back to the top left
						transform: m
							? [
									{ translateX: -(m.w * (1 - k)) / 2 },
									{
										translateY:
											-(m.h * (1 - k)) / 2 + (lineHeight - m.h * k) / 2,
									},
									{ scale: k },
								]
							: [],
					}}
				>
					{children}
				</View>
			</View>
		</View>
	)
}

function SplitName({
	name,
	colors,
	style,
	variant,
	userId,
	guildId,
	real,
	color,
}: {
	name: string
	colors: string[]
	style: any
	variant?: string
	userId?: string
	guildId?: string
	real?: boolean
	color?: string
}) {
	const UWE = usernameWithEffects
	if (real && UWE) {
		const v = variant ?? 'text-sm/medium'
		const ts = find('TextStyleSheet')?.TextStyleSheet?.[v]
		const fontSize = ts?.fontSize ?? 14
		const lineHeight = ts?.lineHeight ?? 18
		status.variant = `${v} ${fontSize}/${lineHeight}`
		// Font size matches the message line; effects slightly exceeding the line height aren't clipped
		// Name style fonts load after rendering and draw wider than the measured slot (it used to overlap the message text after it).
		// So measure the actually rendered size, reserve that much, and clip the overflow. Very long names get at most half the line
		return (
			<View
				style={{
					justifyContent: 'center',
					flexShrink: 1,
					maxWidth: '55%',
					overflow: 'hidden',
				}}
			>
				<FitName lineHeight={lineHeight}>
					<Boundary
						fallback={
							<Text style={{ fontSize, color: color ?? textColor() }}>
								{name}
							</Text>
						}
					>
						<UWE
							userId={userId}
							guildId={guildId}
							userName={name}
							variant={v}
							style={{ fontSize, ...(color ? { color } : null) }}
							lineClamp={1}
							effectDisplayType={1}
						/>
					</Boundary>
				</FitName>
			</View>
		)
	}
	const { Text: DText } = Design as any
	const M = find('MaskedView')?.MaskedView
	const G = find(
		'LinearGradient',
		'LinearGradientNativeComponent',
	)?.LinearGradient
	const label = (extra?: any) => (
		<DText
			variant={variant ?? 'text-sm/medium'}
			color="text-default"
			lineClamp={1}
			maxFontSizeMultiplier={1.75}
			style={{ ...style, ...extra }}
		>
			{name}
		</DText>
	)
	const fallback = (
		<DText
			variant={variant ?? 'text-sm/medium'}
			lineClamp={1}
			maxFontSizeMultiplier={1.75}
		>
			<CharGradient text={name} colors={colors} style={style} />
		</DText>
	)
	if (!M || !G) return fallback
	return (
		<Boundary fallback={fallback}>
			<M maskElement={label()}>
				<G colors={colors} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }}>
					{label({ opacity: 0 })}
				</G>
			</M>
		</Boundary>
	)
}

/** Discord's display name style component (font, gradient, neon and other effects exactly like the real thing) */
let usernameWithEffects: any

/** Component drawn instead of the original TextChannel (the same one per original component, so it isn't recreated) */
const wrappers = new WeakMap<any, any>()

/** Finds the subtitle text line (Text) in the rendered output and splits it into name and text */
function splitTree(node: any, sub: any, depth = 0): any {
	if (!node || typeof node !== 'object' || depth > 12) return node
	if (Array.isArray(node)) {
		let changed = false
		const out = node.map(n => {
			const r = splitTree(n, sub, depth + 1)
			if (r !== n) changed = true
			return r
		})
		return changed ? out : node
	}
	const props = node.props
	if (!props) return node
	if (props.children === sub.text) {
		const sp = sub.split
		const rest = String(sp.rest).replace(/^\s+/, '')
		status.split = 'Working'
		return (
			<View
				key={node.key ?? undefined}
				style={{ flexDirection: 'row', alignItems: 'center', minWidth: 0 }}
			>
				<SplitName
					name={sp.name}
					colors={sp.colors}
					style={sp.style}
					variant={props.variant}
					userId={sp.userId}
					guildId={sp.guildId}
					real={sp.real}
					color={sp.color}
				/>
				{/^\s/.test(sp.rest) ? <Text> </Text> : null}
				{cloneElement(node, { style: [props.style, { flexShrink: 1 }] }, rest)}
			</View>
		)
	}
	if (props.children == null) return node
	const kids = splitTree(props.children, sub, depth + 1)
	return kids === props.children
		? node
		: cloneElement(node, undefined, ...(Array.isArray(kids) ? kids : [kids]))
}

/** The channel's last message (ID, edit time). Re-renders only when it changes */
function useLastMessage(channelId: string | undefined) {
	const read = () => {
		if (!channelId) return ''
		try {
			const list = S().MessageStore?.getMessages?.(channelId)
			const m =
				list?.last?.() ?? list?._array?.[(list?._array?.length ?? 0) - 1]
			return m
				? `${m.id}|${m.editedTimestamp ?? m.edited_timestamp ?? ''}|${m.content?.length ?? 0}`
				: ''
		} catch {
			return ''
		}
	}
	const [v, setV] = useState(read)
	useEffect(() => {
		if (!channelId) return
		const f = () => setV(read())
		f()
		return watch(channelId, f)
	}, [channelId])
	return v
}

function wrapperFor(type: any) {
	let w = wrappers.get(type)
	if (w) return w
	const MEMO = Symbol.for('react.memo')
	const FORWARD = Symbol.for('react.forward_ref')
	// The original component is re-read on every render, so that if other plugins (Better Typing Indicators etc.) later
	// patch the original component, it still applies
	const innerOf = () => (type?.$$typeof === MEMO ? type.type : type)
	const inner0 = innerOf()
	// forwardRef components pass the ref through
	const isForward = inner0?.$$typeof === FORWARD
	const renderOf = () => {
		const i = innerOf()
		return i?.$$typeof === FORWARD ? i.render : i
	}
	if (typeof renderOf() !== 'function') return
	// Expose the render function as .type so other plugins can find and patch this row like the original component
	// (looks like a memo component: element.type.type is a function)
	const holder: any = {
		type: function ChannelRowRender(props: any, ref?: any) {
			const r = renderOf()
			return isForward ? r(props, ref) : r(props)
		},
	}
	const body = function BetterChannelRow(props: any, ref?: any) {
		// When the last message changes, re-render just this row right away (without waiting for Discord's list to re-render)
		const ch = props?.channel
		const textual = !!ch && TEXTUAL.has(ch.type)
		useLastMessage(textual ? ch.id : undefined)
		useSettings()
		if (textual && (props.subtitle == null || props.subtitle?.bcl)) {
			const pv = settings().lastMessage ? preview(ch) : undefined
			if (pv)
				props = {
					...props,
					subtitle: {
						type: 'voice',
						text: pv.node,
						key: pv.key,
						split: pv.split,
						bcl: true,
					},
				}
			else if (props.subtitle?.bcl) props = { ...props, subtitle: undefined }
		}
		let out = (w as any).type(props, ref)
		const sub = props?.subtitle
		if (sub?.split)
			try {
				const r = splitTree(out, sub)
				if (r === out) status.split = 'Message line not found'
				out = r
			} catch (e: any) {
				status.lastError = `Split, ${e?.message ?? e}`
			}
		try {
			// Voice channels are handled by patchBaseChannelItem (the inner component isn't wrapped)
			out = redesignTree(out, props?.channel, !!props?.muted)
		} catch (e: any) {
			status.lastError = `Redesign, ${e?.message ?? e}`
		}
		return out
	}
	w = isForward ? forwardRef(body as any) : body
	// React doesn't use .type on forwardRef objects. Same for .type on function components
	;(w as any).type = holder.type
	wrappers.set(type, w)
	return w
}

/** Swaps in the channel component that receives our subtitle in what renderChannelListItem returned */
function wrapRow(el: any, depth = 0): any {
	if (!el || typeof el !== 'object' || depth > 4) return el
	if (Array.isArray(el)) return el.map(e => wrapRow(e, depth + 1))
	const props = el.props
	if (!props) return el
	if (
		(props.subtitle?.split ||
			(props.channel &&
				props.channel.type !== 2 &&
				props.channel.type !== 13)) &&
		el.type &&
		typeof el.type !== 'string'
	) {
		const w = wrapperFor(el.type)
		if (props.channel?.type === 2 || props.channel?.type === 13)
			rstatus.voice = (
				rstatus.voice + ` row${w ? '' : ' (cannot wrap)'}`
			).slice(-160)
		if (w) {
			if (props.subtitle?.split && status.split === 'Not found yet')
				status.split = 'Hooked'
			return { ...el, type: w }
		}
	}
	if (props.children == null || typeof props.children !== 'object') return el
	const kids = wrapRow(props.children, depth + 1)
	return kids === props.children
		? el
		: { ...el, props: { ...props, children: kids } }
}

/**
 * Previews are cached per channel. Building them three times per row (measuring, rendering, the row component) is replaced
 * by reuse when the last message (ID, edit time, text length), settings and member info are unchanged.
 */
const previews = new Map<string, { sig: string; pv: Preview | undefined }>()
function preview(channel: any): Preview | undefined {
	const s = settings()
	if (!s.lastMessage) return
	let m: any
	try {
		const list = S().MessageStore?.getMessages?.(channel.id)
		m = list?.last?.() ?? list?._array?.[(list?._array?.length ?? 0) - 1]
	} catch {}
	if (!m) return
	const sig = `${m.id}|${m.editedTimestamp ?? m.edited_timestamp ?? ''}|${m.content?.length ?? 0}|${settingsVersion}|${memberVersion}|${!!usernameWithEffects}`
	const hit = previews.get(channel.id)
	if (hit?.sig === sig) return hit.pv
	const pv = buildPreview(channel, m, s)
	previews.set(channel.id, { sig, pv })
	return pv
}

function buildPreview(
	channel: any,
	m: any,
	s: ReturnType<typeof settings>,
): Preview | undefined {
	const authorId = m.author?.id
	try {
		if (authorId && S().RelationshipStore?.isBlocked?.(authorId))
			return { key: 'blocked', node: 'Blocked message' }
	} catch {}
	const system = SYSTEM[m.type]
	const body = system ?? plain(m, channel.guild_id)
	if (!body) return
	const name =
		s.showAuthor && authorId ? nameOf(authorId, channel.guild_id, m.author) : ''
	if (!name) return { key: body, node: body }
	// The name is the server nickname, bold in role color (like names in messages)
	const styled = s.nameStyle
		? nameStyle(authorId, channel.guild_id, m.author)
		: {}
	// Role color is read only once
	const role = s.roleColor ? colorOf(authorId, channel.guild_id) : undefined
	const color = styled.color ?? role
	const colors = styled.color
		? styled.colors
		: s.roleColor
			? roleColors(authorId, channel.guild_id)
			: undefined
	const rest = system ? ` ${body}` : `: ${body}`
	const base = styled.fontFamily
		? { fontFamily: styled.fontFamily }
		: { fontWeight: '700' as const }
	return {
		key: `${name}|${color}|${colors?.join(',')}|${styled.fontFamily}|${rest}|${!!usernameWithEffects}`,
		// With a display name style, draw it the same way with the name component Discord uses in the DM list (UsernameWithEffects)
		// The name always uses Discord's name component (role color for people without a style)
		split:
			s.nameStyle && usernameWithEffects
				? {
						name,
						colors: [],
						style: {},
						rest,
						userId: authorId,
						guildId: channel.guild_id,
						real: true,
						color: !styled.styled ? role : undefined,
					}
				: undefined,
		node: (
			<>
				<Text style={{ fontWeight: '700', ...(role ? { color: role } : null) }}>
					{name}
				</Text>
				{rest}
			</>
		),
	}
}

/** Channel rows we added a subtitle to (removed again when disabled) */
const touched = new Set<any>()

/**
 * Puts the subtitle directly into the channel row info.
 * (Wrapping guildChannels made Discord's TextChannel hang while looking up the original object, so the object is kept and only the value set)
 */
function fillPreviews(args: any[]) {
	const p = args[0]
	const gc = p?.guildChannels
	if (!gc || typeof gc.getChannelFromSectionRow !== 'function') return
	let res: any
	try {
		// Cells that aren't channels (server buttons etc.) throw and get skipped
		res = gc.getChannelFromSectionRow(p.section, p.row)
	} catch {
		return
	}
	const ch = res?.channel
	const rec = ch?.record
	const forum =
		rec?.type === ChannelTypes.FORUM || rec?.type === ChannelTypes.MEDIA
	if (!ch || !rec || (!TEXTUAL.has(rec.type) && !forum)) return
	const ours = touched.has(ch)
	// Subtitles Discord set itself are left alone
	if (!ours && ch.subtitle != null) return
	const s = settings()
	let pv: Preview | undefined
	if (forum) {
		// Like the original plugin, the open post count under forums when Medium
		const n = s.redesign && s.iconSize === 'medium' ? activePosts(rec) : 0
		if (n > 0)
			pv = {
				key: `posts|${n}`,
				node: `${n} active ${n === 1 ? 'post' : 'posts'}`,
			}
	} else pv = s.lastMessage ? preview(rec) : undefined
	try {
		if (pv) {
			// subtitle isn't text but { type, text } (getChannelSubtitleData). The 'voice' type shows text as is on one line
			if (ch.subtitle?.key !== pv.key)
				Object.defineProperty(ch, 'subtitle', {
					value: {
						type: 'voice',
						text: pv.node,
						key: pv.key,
						split: pv.split,
						bcl: true,
					},
					writable: true,
					configurable: true,
					enumerable: true,
				})
			touched.add(ch)
			status.withMessage++
		} else if (ours) {
			delete ch.subtitle
			if (ch.subtitle !== undefined) ch.subtitle = undefined
			touched.delete(ch)
		}
	} catch (e: any) {
		status.lastError = String(e?.message ?? e)
	}
}

function patchChannelList(cleanup: (...f: any[]) => void) {
	status.hook = 'Looking for the channel list'
	cleanup(
		getModuleWithImportedPath(
			'modules/channel_list_v2/native/renderRedesignChannelListItem.tsx',
			(mod: any) => {
				let n = 0
				for (const key of ['renderChannelListItem', 'getChannelListItemSize'])
					if (typeof mod?.[key] === 'function') {
						cleanup(
							instead(
								mod,
								key,
								function (
									this: unknown,
									args: any[],
									orig: (...a: any[]) => any,
								) {
									if (key === 'renderChannelListItem') status.rows++
									try {
										fillPreviews(args)
									} catch (e: any) {
										status.lastError = String(e?.message ?? e)
									}
									const out = orig.apply(this, args)
									if (key === 'getChannelListItemSize') {
										if (
											typeof out !== 'number' ||
											out <= 0 ||
											!settings().redesign
										)
											return out
										try {
											const p = args[0]
											const rec = p?.guildChannels?.getChannelFromSectionRow?.(
												p.section,
												p.row,
											)?.channel?.record
											return extraHeight(rec, out)
										} catch {
											return out
										}
									}
									try {
										return wrapRow(out)
									} catch (e: any) {
										status.lastError = `Split, ${e?.message ?? e}`
										return out
									}
								},
							),
						)
						n++
					}
				status.hook = n === 2 ? 'Hooked' : `Hooked ${n} of 2`
			},
		) as any,
	)
}

function SettingsPage() {
	const {
		Stack,
		TableRowGroup,
		TableSwitchRow,
		TableRow,
		TableRadioGroup,
		TableRadioRow,
	} = Design as any
	const s = useSettings()
	return (
		<ScrollView
			style={{ flex: 1 }}
			contentContainerStyle={{ padding: 16, paddingBottom: 160 }}
		>
			<Stack spacing={24}>
				<TableRowGroup title="Channel list">
					<TableSwitchRow
						label="Last message"
						subLabel="Shows the most recent message under each channel"
						value={s.lastMessage}
						onValueChange={(lastMessage: boolean) => update({ lastMessage })}
					/>
					<TableSwitchRow
						label="Show author"
						subLabel="Shows who sent it before the message"
						value={s.showAuthor}
						onValueChange={(showAuthor: boolean) => update({ showAuthor })}
					/>
					<TableSwitchRow
						label="Name style"
						subLabel="Draws names with Discord's own name style, font, colors and effects"
						value={s.nameStyle}
						onValueChange={(nameStyle: boolean) => update({ nameStyle })}
					/>
					<TableSwitchRow
						label="Role color"
						subLabel="Paints the author's name in their role color"
						value={s.roleColor}
						onValueChange={(roleColor: boolean) => update({ roleColor })}
					/>
				</TableRowGroup>
				<TableRowGroup title="Emoji">
					<TableSwitchRow
						label="Emoji icons"
						subLabel="Shows each channel's emoji in a colored square instead of the channel icon"
						value={s.redesign}
						onValueChange={(redesign: boolean) => update({ redesign })}
					/>
					<TableSwitchRow
						label="Guess emojis"
						subLabel="Channels without a Discord emoji get one from their name, like 💬 for general or 🤖 for bots"
						value={s.autoEmoji}
						disabled={!s.redesign}
						onValueChange={(autoEmoji: boolean) => (
							update({ autoEmoji }), redraw()
						)}
					/>
					<TableSwitchRow
						label="Remove emojis from names"
						subLabel="The emoji only shows in the square"
						value={!!s.stripNameEmoji}
						disabled={!s.redesign}
						onValueChange={(stripNameEmoji: boolean) =>
							update({ stripNameEmoji })
						}
					/>
				</TableRowGroup>
				<TableRadioGroup
					title="Icon size"
					value={s.iconSize}
					onChange={(iconSize: any) => update({ iconSize })}
				>
					{(['medium', 'small', 'tiny'] as const).map(k => (
						<TableRadioRow
							key={k}
							label={k[0].toUpperCase() + k.slice(1)}
							subLabel={
								k === 'medium'
									? 'Also shows active posts under forums'
									: undefined
							}
							value={k}
							disabled={!s.redesign}
						/>
					))}
				</TableRadioGroup>
			</Stack>
		</ScrollView>
	)
}

export default plugin({
	jsonStorage: { load: true, default: DEFAULTS },
	start({ cleanup, jsonStorage }: any) {
		bind(jsonStorage)
		// Re-render after the save file is definitely read (so changed emojis show from the start)
		Promise.resolve(jsonStorage?.get?.())
			.then(() => redraw())
			.catch(() => {})
		const bumpMembers = () => {
			memberVersion++
			redraw()
		}
		const subs: Array<[string, (e: any) => void]> = [
			['MESSAGE_PREVIEWS_LOADED', onPreviews],
			[
				'MESSAGE_CREATE',
				(e: any) => {
					notify(e?.channelId ?? e?.message?.channel_id)
					e?.guildId &&
						e.guildId === S().SelectedGuildStore?.getGuildId?.() &&
						redraw()
				},
			],
			[
				'MESSAGE_UPDATE',
				(e: any) => {
					notify(e?.message?.channel_id ?? e?.channelId)
					e?.guildId &&
						e.guildId === S().SelectedGuildStore?.getGuildId?.() &&
						redraw()
				},
			],
			['MESSAGE_DELETE_BULK', (e: any) => notify(e?.channelId)],
			['LOAD_MESSAGES_SUCCESS', (e: any) => notify(e?.channelId)],
			// When names or role colors change, rebuild the previews
			['GUILD_MEMBER_UPDATE', bumpMembers],
			['GUILD_MEMBERS_CHUNK', bumpMembers],
			['GUILD_MEMBER_ADD', bumpMembers],
			['GUILD_ROLE_UPDATE', bumpMembers],
			['USER_UPDATE', bumpMembers],
			['RELATIONSHIP_ADD', bumpMembers],
			['RELATIONSHIP_REMOVE', bumpMembers],
			['RELATIONSHIP_UPDATE', bumpMembers],
			['CHANNEL_SELECT', (e: any) => request(e?.guildId)],
			[
				'CHANNEL_UPDATES',
				(e: any) =>
					e?.channels?.some?.(
						(c: any) => c?.guild_id === S().SelectedGuildStore?.getGuildId?.(),
					) && request(S().SelectedGuildStore?.getGuildId?.(), undefined, true),
			],
			[
				'GUILD_MEMBER_UPDATE',
				(e: any) =>
					e?.user?.id === S().UserStore?.getCurrentUser?.()?.id &&
					request(e?.guildId, undefined, true),
			],
			[
				'MESSAGE_DELETE',
				(e: any) => {
					notify(e?.channelId)
					// Things other plugins only hid on screen (HideMessages, Message Logger etc.): don't refetch and bring them back
					if (e?.otherPluginBypass || e?.mlDeleted) {
						if (e?.id) localDeleted.add(e.id)
						return
					}
					const g = S().ChannelStore?.getChannel?.(e?.channelId)?.guild_id
					if (g && g === S().SelectedGuildStore?.getGuildId?.())
						request(g, [e.channelId])
				},
			],
		]
		for (const [type, fn] of subs) {
			;(Dispatcher as any).subscribe(type, fn)
			cleanup(() => (Dispatcher as any).unsubscribe(type, fn))
		}
		// On server switch, fetch the last messages of that server's channels
		const guildStore = S().SelectedGuildStore
		const onGuild = () => request(guildStore?.getGuildId?.())
		guildStore?.addChangeListener?.(onGuild)
		cleanup(() => guildStore?.removeChangeListener?.(onGuild))
		onGuild()

		patchChannelList(cleanup)
		patchSheet(cleanup, redraw)
		patchBaseChannelItem(cleanup)
		cleanup(
			getModuleWithImportedPath(
				'modules/display_name_styles/native/UsernameWithEffects.tsx',
				(mod: any) => {
					usernameWithEffects = mod?.default ?? mod
					status.names = usernameWithEffects ? 'Found' : 'Not found'
					redraw()
				},
			) as any,
		)
		cleanup(() => {
			for (const ch of touched)
				try {
					delete ch.subtitle
				} catch {}
			touched.clear()
			previews.clear()
			watchers.clear()
			localDeleted.clear()
		})
	},
	SettingsComponent: SettingsPage,
} as any)
