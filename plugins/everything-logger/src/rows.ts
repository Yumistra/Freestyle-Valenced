import { Tokens } from '@valenced/discord/common/tokens'
import { decoratePills, sameEmoji } from './reactors'
import { Stores } from '@valenced/discord/flux'
import { processColor } from 'react-native'
import { takeChanged } from './logger'
import { removedReactions } from './events'
import { formatClock } from './time'
import { logs, settings } from './store'

const MESSAGE_ROW = 1
const UPDATE = 2

/** Opacity of the mention background (matched to Discord's mention rows when seen) */
let bgAlpha = 0x1f
let seenMention = false

function argb(color: number | null | undefined, alpha: number) {
	if (typeof color !== 'number') return undefined
	return ((alpha & 0xff) << 24) | (color & 0xffffff)
}

function themeColor(name: string, fallback: string) {
	try {
		const theme = (Stores as any).ThemeStore?.theme ?? 'dark'
		const t: any = Tokens
		const c = t.default.internal.resolveSemanticColor(
			theme,
			t.default.colors[name],
		)
		return processColor(c ?? fallback) as number
	} catch {
		return processColor(fallback) as number
	}
}

/**
 * The marker characters below (\uE000…) are turned into decorations by this plugin's native part (Markers.kt).
 * On devices without the native part (installs that can't use native plugins etc.) the markers would show
 * as odd CJK-looking glyphs, so they're only used after native code answers; before that nothing is decorated.
 */
let native = false
export function setNative(v: boolean) {
	native = v
}
/** Whether the native part can draw a red (n) on chat reaction buttons */
let pills = false
export function setPills(v: boolean) {
	pills = v
}

/** Color chosen in settings (#rrggbb), or the theme color */
function picked(hex: string | undefined, token: string, fallback: string) {
	return chosen(hex) ?? themeColor(token, fallback)
}
/** Color chosen in settings (#rrggbb), or undefined */
function chosen(hex: string | undefined): number | undefined {
	if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return undefined
	const c = processColor(hex)
	return typeof c === 'number' ? c : undefined
}
const red = () =>
	picked(settings().deletedColor, 'TEXT_FEEDBACK_CRITICAL', '#f23f43')

/** Text color of deleted messages (follows the highlight unless chosen) */
const redText = () => chosen(settings().deletedTextColor) ?? red()

/** Deleted highlight color (chosen in settings, else the current theme's red) as a CSS color string, alpha 0–1 */
export const redCss = (alpha = 1) => css(red(), alpha)
/** Deleted text color as a CSS color string */
export const redTextCss = () => css(redText(), 1)
function css(c: number, alpha: number) {
	if (typeof c !== 'number')
		return alpha >= 1 ? '#f23f43' : `rgba(242,63,67,${alpha})`
	return `rgba(${(c >> 16) & 0xff},${(c >> 8) & 0xff},${c & 0xff},${alpha})`
}
const gray = () => picked(settings().editedColor, 'TEXT_MUTED', '#949ba4')

const text = (content: string) => ({ type: 'text', content })

/** This message with different content (no edited marker) */
function withContent(rec: any, content: string) {
	let next =
		typeof rec?.set === 'function'
			? rec.set('content', content)
			: Object.assign(Object.create(Object.getPrototypeOf(rec)), rec, {
					content,
				})
	try {
		if (typeof next?.set === 'function')
			next = next.set('editedTimestamp', null)
		else next.editedTimestamp = null
	} catch {}
	return next
}

function contentOf(
	content: string,
	args: any,
	generate: (a: any) => any,
): any[] | undefined {
	try {
		const c = generate({ ...args, message: withContent(args.message, content) })
			?.message?.content
		if (Array.isArray(c) && c.length) return stripHistory(c)
	} catch {}
}

/**
 * Strips edit history already attached (lines starting with our marker).
 * When this plugin is hooked twice, like right after an update, history attached by the inner layer gets mixed in.
 */
export function stripHistory(nodes: any[]): any[] {
	if (!Array.isArray(nodes)) return nodes
	// If it starts with the edit history background marker, take everything up to its end marker
	if (
		typeof nodes[0]?.content === 'string' &&
		nodes[0].content.startsWith(BG_START)
	) {
		const end = nodes.findIndex(
			(n: any) => n?.type === 'text' && n.content === BG_END,
		)
		return end >= 0 ? stripHistory(nodes.slice(end + 1)) : nodes.slice(1)
	}
	if (nodes[0]?.content !== FADE_START) return nodes
	let cut = -1
	for (let i = 0; i < nodes.length; i++) {
		const c = nodes[i]?.content
		if (nodes[i]?.type === 'text' && c === '\n') {
			cut = i
			// The divider line after the history is part of the history too
			if (nodes[i + 1]?.content === DIVIDER && nodes[i + 2]?.content === '\n') {
				cut = i + 2
				i += 2
			}
			// Continue if the next line is history too, otherwise stop here
			if (nodes[cut + 1]?.content !== FADE_START) break
		}
	}
	return cut >= 0 ? nodes.slice(cut + 1) : nodes
}

// Must match Kotlin (Markers.kt)
const FADE_START = '\uE000'
const FADE_END = '\uE001'
const LABEL_START = '\uE002'
const LABEL_SEPARATOR = '\uE003'
const LABEL_END = '\uE004'
const BG_START = '\uE005'
const BG_SEPARATOR = '\uE006'
const BG_END = '\uE007'
/** A line containing only this character → a divider (like an embed separator). Separates edit history entries, current content, and the deleted marker */
const DIVIDER = '\uE008'

/** Small text like Discord's "(edited)" (color applied by native) */
const label = (color: number | null | undefined, content: string) =>
	text(
		`${LABEL_START}${typeof color === 'number' ? color : ''}${LABEL_SEPARATOR}${content}${LABEL_END}`,
	)

/** The time text that would show next to a message sent at this time (exactly as Discord makes it) */
function timeOf(
	at: number,
	args: any,
	generate: (a: any) => any,
	fallback?: string,
) {
	// If seconds or 12-hour format was chosen, use our own format
	const custom = formatClock(at)
	if (custom) return custom
	try {
		const rec = args.message
		const ts = rec?.timestamp
		const moved =
			ts && typeof ts.clone === 'function' && typeof ts.valueOf === 'function'
				? ts.clone().add(at - ts.valueOf(), 'ms')
				: new Date(at)
		const next =
			typeof rec?.set === 'function'
				? rec.set('timestamp', moved)
				: Object.assign(Object.create(Object.getPrototypeOf(rec)), rec, {
						timestamp: moved,
					})
		const t = generate({ ...args, message: next })?.message?.timestamp
		if (typeof t === 'string' && t) return t
	} catch {}
	return fallback ?? new Date(at).toLocaleString()
}

/** Old content line by line: "old content (edited) time" (old content dimmed, the rest in Discord's edited marker and time style) */
function history(
	edits: Array<{ t: string; at: number }>,
	edited: string,
	row: any,
	args: any,
	generate: (a: any) => any,
	full: (a: any) => any,
	deleted: boolean,
) {
	const out: any[] = []
	const withTime = settings().showEditTime !== false
	// On a deleted message everything uses the deleted colors
	const color = deleted ? undefined : chosen(settings().editedTextColor)
	for (const { t, at } of edits) {
		if (!native) {
			// Unstyled: "old content (edited) time"
			out.push(
				...(contentOf(t, args, generate) ?? [text(t)]),
				text(` ${edited}${withTime ? ` ${timeOf(at, args, full)}` : ''}`),
				text('\n'),
			)
			continue
		}
		out.push(
			text(FADE_START),
			...(contentOf(t, args, generate) ?? [text(t)]),
			text(FADE_END),
			text(' '),
			label(color ?? row.message.editedColor, edited),
		)
		if (withTime)
			out.push(
				text(' '),
				label(color ?? row.message.timestampColor, timeOf(at, args, full)),
			)
		out.push(text('\n'), text(DIVIDER), text('\n'))
	}
	return out
}

/**
 * One line of removed reactions on this message: "Removed reactions: 👍 Alice, :cat: Bob"
 * Emoji still on the message show in red in the reaction list sheet (reactors.tsx), so they're left out here;
 * only emoji fully removed from the message are listed.
 */
function reactionLine(id: string, row: any): any[] {
	let list = removedReactions(id)
	if (!list.length) return []
	// If the reaction button can show a red (n), skip the text line (only fully removed records without people go into text)
	if (pills && native) {
		try {
			decoratePills(row.message, redText())
		} catch {}
		list = list.filter(r => !r.u)
		if (!list.length) return []
	}
	let left: any[] = []
	try {
		const msg = (Stores as any).MessageStore?.getMessage?.(list[0].c, id)
		left = Array.isArray(msg?.reactions) ? msg.reactions : []
	} catch {}
	list = list.filter(
		r =>
			!left.some((x: any) => (x?.count ?? 1) > 0 && sameEmoji(r.em, x?.emoji)),
	)
	if (!list.length) return []
	const who = (u: string) => {
		if (!u) return 'everyone'
		try {
			const x = (Stores as any).UserStore?.getUser?.(u)
			return x?.globalName ?? x?.username ?? 'someone'
		} catch {
			return 'someone'
		}
	}
	const parts = list
		.slice(-6)
		.map(r => `${r.em.id ? `:${r.em.name}:` : r.em.name} ${who(r.u)}`)
	const more = list.length > 6 ? `, +${list.length - 6}` : ''
	const body = `Removed reaction${list.length > 1 ? 's' : ''}: ${parts.join(', ')}${more}`
	return native
		? [text('\n'), label(row.message.timestampColor, body)]
		: [text(`\n${body}`)]
}

export function styleRow(
	row: any,
	args: any,
	generate: (a: any) => any,
	full: (a: any) => any = generate,
) {
	if (row?.type !== MESSAGE_ROW || !row.message?.id) return
	const id = row.message.id
	// Learn the background alpha of ping rows
	if (
		!seenMention &&
		typeof row.backgroundHighlight?.backgroundColor === 'number'
	) {
		bgAlpha = (row.backgroundHighlight.backgroundColor >>> 24) & 0xff || bgAlpha
		seenMention = true
	}
	if (takeChanged(id)) row.changeType = UPDATE
	const e = logs()[id]
	// Removed reactions attach even to messages without history
	const reactions = reactionLine(id, row)
	if (reactions.length && (!e || e.h)) {
		row.message.content = [
			...(Array.isArray(row.message.content) ? row.message.content : []),
			...reactions,
		]
		return
	}
	if (!e || e.h) return
	const s = settings()
	if (e.e?.length && s.showHistoryInChat !== false) {
		// The "(edited)" text Discord puts next to messages, as is
		const raw =
			typeof row.message.edited === 'string' && row.message.edited.trim()
				? row.message.edited.trim()
				: 'edited'
		const edited = raw.startsWith('(') ? raw : `(${raw})`
		const lines = history(e.e, edited, row, args, generate, full, !!e.d)
		// If not deleted, a gray ping-like background only on the edit history lines (current content as is)
		if (!e.d && native) {
			const g = gray()
			const t = chosen(s.editedTextColor)
			lines.unshift(
				text(
					`${BG_START}${argb(g, bgAlpha)},${argb(g, 0xff)}${t === undefined ? '' : `,${argb(t, 0xff)}`}${BG_SEPARATOR}`,
				),
			)
			lines.push(text(BG_END))
		}
		row.message.content = [
			...lines,
			...stripHistory(
				Array.isArray(row.message.content) ? row.message.content : [],
			),
		]
	}
	const tail: any[] = []
	if (e.d && s.showDeleteTime !== false) {
		const t = `deleted ${timeOf(e.d, args, full)}`
		tail.push(native ? label(redText(), t) : text(t))
	}
	if (tail.length || reactions.length) {
		const body = Array.isArray(row.message.content) ? row.message.content : []
		// The deleted marker goes right next to the content (no divider)
		row.message.content = [
			...body,
			...(tail.length ? [text(body.length ? ' ' : ''), ...tail] : []),
			...reactions,
		]
	}
	if (!e.d) return
	// Deleted messages get a red background on the whole row + red text too (body and time)
	const highlight = red()
	row.backgroundHighlight = {
		backgroundColor: argb(highlight, bgAlpha),
		gutterColor: argb(highlight, 0xff),
	}
	const color = redText()
	row.message.textColor = color
	row.message.timestampColor = color
	if (s.colorDeletedNames) {
		row.message.usernameColor = color
		if ('roleColor' in row.message) row.message.roleColor = color
	}
}
