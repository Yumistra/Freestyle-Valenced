import { callNativeMethod } from '@valenced/modules/native'
import { cmp, markChanged } from './logger'
import { addEdit, keepMs, logs, save, settings, type Entry } from './store'

/**
 * Reads messages from Discord notifications still in the notification shade (including ones that arrived while the app was closed).
 * Notification messages have no ID, only text, author and time. The time equals the message ID's timestamp,
 * so when a channel loads we match messages with the same time:
 *  - a message with the same time exists but the text differs → edited meanwhile (recorded on that message)
 *  - inside the loaded range but no message at that time → deleted meanwhile (an ID is built from the time and inserted in place)
 */

const NS = 'yumistra.everything-logger'
const EPOCH = 1420070400000
const unwrap = (r: any) =>
	r && typeof r === 'object' && 'result' in r ? r.result : r

export interface Note {
	c: string
	t: number
	text: string
	sender: string
	senderId?: string
	s: number
}

let notesRef: () => Record<string, Note> = () => ({})
export const bindNotes = (fn: () => Record<string, Note>) => {
	notesRef = fn
}

export const trayStatus = {
	notifications: 0,
	messages: 0,
	lastRead: 0,
	native: '',
}

/** Snowflake → milliseconds (precision within 1 ms) */
export function msOf(id: string) {
	try {
		if (typeof BigInt === 'function')
			return Number(BigInt(id) >> BigInt(22)) + EPOCH
	} catch {}
	return Math.floor(Number(id) / 4194304) + EPOCH
}

/** Milliseconds → snowflake for that time (the middle value within that ms) */
export function idAt(ms: number) {
	const base = Math.max(0, Math.floor(ms - EPOCH))
	try {
		if (typeof BigInt === 'function')
			return ((BigInt(base) << BigInt(22)) + BigInt(2097151)).toString()
	} catch {}
	// Multiply as a decimal string
	let digits = String(base).split('').map(Number)
	let carry = 0
	const out: number[] = []
	for (let i = digits.length - 1; i >= 0; i--) {
		const v = digits[i] * 4194304 + carry
		out.unshift(v % 10)
		carry = Math.floor(v / 10)
	}
	while (carry > 0) {
		out.unshift(carry % 10)
		carry = Math.floor(carry / 10)
	}
	digits = out
	let add = 2097151
	for (let i = digits.length - 1; i >= 0 && add > 0; i--) {
		const v = digits[i] + (add % 10)
		add = Math.floor(add / 10)
		digits[i] = v % 10
		add += Math.floor(v / 10)
	}
	if (add > 0) digits.unshift(...String(add).split('').map(Number))
	return digits.join('').replace(/^0+(?=\d)/, '')
}

// Discord builds the notification shortcut ID from the channel ID
const channelOf = (n: any): string | undefined => {
	for (const s of [n?.shortcut, n?.tag, n?.group, n?.key]) {
		const m = typeof s === 'string' ? s.match(/\d{17,20}/) : null
		if (m) return m[0]
	}
}

export async function readTray() {
	if (!settings().rememberPushes) return 0
	let list: any[] = []
	try {
		const r: any = await (callNativeMethod as any)(`${NS}.tray`, [])
		list = JSON.parse(String(unwrap(r) ?? '[]'))
	} catch {
		return 0
	}
	const notes = notesRef()
	const now = Date.now()
	let n = 0
	for (const no of Array.isArray(list) ? list : []) {
		const c = channelOf(no)
		if (!c || !Array.isArray(no.messages)) continue
		trayStatus.notifications++
		for (const m of no.messages) {
			const t = Number(m?.time)
			const text = typeof m?.text === 'string' ? m.text : ''
			// Things like my replies from notifications have no sender
			if (!t || !text || !m.sender) continue
			const key = `${c}:${t}`
			if (notes[key]) continue
			notes[key] = {
				c,
				t,
				text,
				sender: String(m.sender),
				...(m.senderKey && /^\d{5,}$/.test(m.senderKey)
					? { senderId: m.senderKey }
					: {}),
				s: now,
			}
			n++
		}
	}
	trayStatus.messages += n
	trayStatus.lastRead = now
	if (n) save()
	return n
}

export async function nativeStatus() {
	try {
		const r: any = await (callNativeMethod as any)(`${NS}.status`, [])
		trayStatus.native = String(unwrap(r) ?? '')
	} catch (e: any) {
		trayStatus.native = `error: ${e?.message ?? e}`
	}
	return trayStatus.native
}

export function trimNotes() {
	const notes = notesRef()
	const limit = keepMs()
	const now = Date.now()
	for (const [k, v] of Object.entries(notes))
		if (now - v.s > limit) delete notes[k]
}

/** Reconciles with notification notes when a channel is loaded (after away.compare) */
export function compareNotes(payload: any) {
	const channelId = payload?.channelId
	const messages: any[] = payload?.messages
	if (!channelId || !Array.isArray(messages) || !messages.length) return
	const s = settings()
	if (!s.detectAway) return
	const notes = notesRef()
	const mine = Object.entries(notes).filter(([, v]) => v.c === channelId)
	const synthetic = Object.values(logs()).some(e => e.c === channelId && e.n)
	if (!mine.length && !synthetic) return
	const times = messages.map(m => ({ m, t: msOf(String(m.id)) }))
	const ids = messages.map(m => String(m.id)).sort(cmp)
	const minT = msOf(ids[0])
	const maxT = msOf(ids[ids.length - 1])
	const newest =
		!payload.isBefore &&
		!payload.isAfter &&
		!payload.jump &&
		payload.hasMoreAfter === false
	const oldest =
		!payload.isAfter &&
		!payload.jump &&
		payload.hasMoreBefore === false &&
		messages.length < (payload.limit ?? 50)
	const all = logs()
	const now = Date.now()
	let any = false
	const norm = (t: string) => t.replace(/\s+/g, ' ').trim()
	// A "deleted message" made from a notification, but a message with the same time exists on the server → a false catch, remove it
	for (const [id, e] of Object.entries(all)) {
		if (e.c !== channelId || !e.d || !e.n) continue
		const text = typeof e.m?.content === 'string' ? norm(e.m.content) : ''
		if (
			times.some(
				x =>
					Math.abs(x.t - msOf(id)) <= 2 ||
					(Math.abs(x.t - msOf(id)) <= 10 * 60_000 &&
						typeof x.m.content === 'string' &&
						norm(x.m.content) === text),
			)
		) {
			delete all[id]
			markChanged(id)
			any = true
		}
	}
	for (const [key, note] of mine) {
		const inRange =
			(note.t >= minT - 2 || oldest) && (note.t <= maxT + 2 || newest)
		if (!inRange) continue
		// A message at the same time (message ID time), or else the same text at a nearby time (when the notification time is the receive time)
		const hit =
			times.find(x => Math.abs(x.t - note.t) <= 2) ??
			times.find(
				x =>
					Math.abs(x.t - note.t) <= 10 * 60_000 &&
					typeof x.m.content === 'string' &&
					norm(x.m.content) === norm(note.text),
			)
		delete notes[key]
		any = true
		if (hit) {
			const server = typeof hit.m.content === 'string' ? hit.m.content : ''
			// Notification text arrives with mentions/emojis transformed, so compare only when it has no such notation
			if (
				s.logEdits &&
				server &&
				server !== note.text &&
				!server.includes('<') &&
				!note.text.endsWith('…')
			) {
				const id = String(hit.m.id)
				const e: Entry = (all[id] ??= { c: channelId, at: now })
				if (
					addEdit(
						e,
						note.text,
						Date.parse(hit.m.edited_timestamp) || now,
						server,
					)
				) {
					e.at = now
					markChanged(id)
				} else if (!e.e?.length && !e.d) delete all[id]
			}
			continue
		}
		if (!s.logDeletes) continue
		// If a message with the same text exists anywhere in range, it wasn't deleted
		if (
			times.some(
				x =>
					typeof x.m.content === 'string' &&
					norm(x.m.content) === norm(note.text),
			)
		)
			continue
		// Skip if a message at the same time was already recorded as deleted by another route (seen messages, push)
		const already = Object.entries(all).some(
			([id, e]) => e.c === channelId && e.d && Math.abs(msOf(id) - note.t) <= 2,
		)
		if (already) continue
		const id = idAt(note.t)
		all[id] = {
			c: channelId,
			at: now,
			d: now,
			away: 1,
			n: 1,
			m: {
				id,
				channel_id: channelId,
				type: 0,
				flags: 0,
				content: note.text,
				timestamp: new Date(note.t).toISOString(),
				edited_timestamp: null,
				author: {
					id: note.senderId ?? '1',
					username: note.sender,
					global_name: note.sender,
					avatar: null,
					discriminator: '0',
					bot: false,
					public_flags: 0,
				},
				attachments: [],
				embeds: [],
				mentions: [],
				mention_roles: [],
				mention_everyone: false,
				pinned: false,
				tts: false,
			},
		}
		markChanged(id)
	}
	if (any) save()
}
