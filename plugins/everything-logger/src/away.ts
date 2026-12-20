import { callNativeMethod } from '@valenced/modules/native'
import { allowed } from './filters'
import { cmp, markChanged } from './logger'
import {
	addEdit,
	buried,
	keepMs,
	logs,
	save,
	seen,
	SEEN_MAX,
	settings,
	type Entry,
} from './store'

/**
 * Detects messages deleted or edited while you were away (app closed or disconnected).
 *
 * Discord doesn't send deletes/edits as notifications. Instead we remember
 *  1. messages seen while the app was open, and
 *  2. messages that arrived as notifications while it was closed (native Pushes.kt writes them to a file),
 * and when that channel is loaded later, compare with the list the server returns:
 *  - inside the loaded range but missing from the server list → deleted meanwhile (red)
 *  - different content → edited meanwhile (gray + old content; time is the server's edit timestamp)
 */

const EPHEMERAL = 1 << 6
const NATIVE = 'yumistra.everything-logger.takePushed'

/** For the status display in settings */
export const status = {
	native: 'unknown' as 'unknown' | 'ok' | 'missing',
	imported: 0,
	lastPush: 0,
	lastError: '',
}

const unwrap = (r: any) =>
	r && typeof r === 'object' && 'result' in r ? r.result : r

/** Notification text arrives with mentions/emoji turned into @name/:name: and is truncated when long. Only compare when it has none of those */
function pushComparable(pushed: string, server: string) {
	return (
		!server.includes('<') && !pushed.endsWith('…') && !pushed.endsWith('...')
	)
}

/** Only what's needed from a message for comparing and re-showing */
export function slim(m: any) {
	if (!m?.id || !m.channel_id) return
	const a = m.author ?? {}
	return {
		id: String(m.id),
		channel_id: String(m.channel_id),
		...(m.guild_id ? { guild_id: String(m.guild_id) } : {}),
		type: m.type ?? 0,
		flags: (m.flags ?? 0) & ~EPHEMERAL,
		content: typeof m.content === 'string' ? m.content : '',
		timestamp: m.timestamp,
		edited_timestamp: m.edited_timestamp ?? null,
		author: {
			id: a.id,
			username: a.username,
			global_name: a.global_name ?? null,
			avatar: a.avatar ?? null,
			discriminator: a.discriminator ?? '0',
			bot: !!a.bot,
			public_flags: a.public_flags ?? 0,
		},
		attachments: Array.isArray(m.attachments)
			? m.attachments.map((x: any) => ({
					id: x.id,
					filename: x.filename,
					size: x.size,
					url: x.url,
					proxy_url: x.proxy_url,
					content_type: x.content_type,
					width: x.width,
					height: x.height,
				}))
			: [],
		embeds: [],
		mentions: [],
		mention_roles: [],
		mention_everyone: false,
		pinned: false,
		tts: false,
		...(m.message_reference ? { message_reference: m.message_reference } : {}),
		...(Array.isArray(m.sticker_items) && m.sticker_items.length
			? { sticker_items: m.sticker_items }
			: {}),
	}
}

function wanted(m: any, me?: string) {
	if (!m?.id || (m.flags ?? 0) & EPHEMERAL) return false
	const s = settings()
	if (s.ignoreBots && m.author?.bot) return false
	if (s.ignoreSelf && me && m.author?.id === me) return false
	return allowed(m)
}

/** Remember as seen (except ones already recorded as deleted) */
export function remember(messages: any[], me?: string, push = false) {
	const all = seen()
	const kept = logs()
	const now = Date.now()
	let any = false
	for (const m of messages) {
		if (!wanted(m, me) || kept[m.id]?.d) continue
		// What came from the server is more accurate than a notification (never overwrite the other way)
		if (push && all[m.id] && !all[m.id].p) continue
		const x = slim(m)
		if (!x) continue
		all[x.id] = push ? { m: x, s: now, p: 1 } : { m: x, s: now }
		any = true
	}
	if (any) {
		trimSoon()
		save(false, 5000)
	}
}

/** Prune the memory once a minute or when it overflows a lot, not per message (it scans everything) */
let lastTrim = 0
let added = 0
function trimSoon() {
	const now = Date.now()
	if (++added < 200 && now - lastTrim < 60_000) return
	lastTrim = now
	added = 0
	trim()
}

export function forget(id: string) {
	if (seen()[id]) {
		delete seen()[id]
		save()
	}
}

/** Update the memory when a message changes too (edit history is recorded separately by the logger) */
export function updateSeen(u: any) {
	const x = seen()[u?.id]
	if (!x) return
	if (typeof u.content === 'string') x.m.content = u.content
	if (u.edited_timestamp) x.m.edited_timestamp = u.edited_timestamp
	if (Array.isArray(u.attachments))
		x.m.attachments = slim({ ...x.m, attachments: u.attachments })!.attachments
	delete x.p
	save()
}

/** Prune old and overflowing entries */
export function trim() {
	const all = seen()
	const limit = keepMs()
	const now = Date.now()
	for (const [id, x] of Object.entries(all))
		if (now - x.s > limit) delete all[id]
	const ids = Object.keys(all)
	if (ids.length <= SEEN_MAX) return
	ids.sort((a, b) => all[a].s - all[b].s)
	for (const id of ids.slice(0, ids.length - SEEN_MAX)) delete all[id]
}

/** Notification data → API-shaped message */
function fromPush(o: any) {
	const at = Number(o.sent_at_ms) || Number(o.received_at) || Date.now()
	return {
		id: String(o.id),
		channel_id: String(o.channel_id),
		...(o.guild_id ? { guild_id: String(o.guild_id) } : {}),
		type: Number(o.message_type_) || 0,
		flags: Number(o.message_flags) || 0,
		content: typeof o.message_content === 'string' ? o.message_content : '',
		timestamp: new Date(at).toISOString(),
		author: {
			id: o.user_id,
			username: o.user_username,
			global_name: o.user_global_name ?? null,
			avatar: o.user_avatar ?? null,
			discriminator: o.user_discriminator ?? '0',
		},
		attachments: [],
	}
}

/** Fetches the notification messages native code wrote down */
export async function importPushes(me?: string) {
	if (!settings().rememberPushes) {
		// When off, drop notifications accumulated meanwhile (so turning it on later doesn't bring in what arrived while off)
		try {
			await (callNativeMethod as any)(NATIVE, [])
		} catch {}
		return 0
	}
	let text = ''
	try {
		const r: any = await (callNativeMethod as any)(NATIVE, [])
		if (r && typeof r === 'object' && 'error' in r && !('result' in r))
			throw new Error(String(r.error?.message ?? r.error))
		text = String(unwrap(r) ?? '')
		status.native = 'ok'
	} catch (e: any) {
		status.native = 'missing'
		status.lastError = String(e?.message ?? e)
		return 0
	}
	const messages: any[] = []
	for (const line of text.split('\n')) {
		if (!line.trim()) continue
		try {
			const o = JSON.parse(line)
			if (o?.id && o.channel_id && o.is_from_current_user !== 'true') {
				messages.push(fromPush(o))
				status.lastPush = Math.max(status.lastPush, Number(o.received_at) || 0)
			}
		} catch {}
	}
	if (messages.length) remember(messages, me, true)
	status.imported += messages.length
	return messages.length
}

/**
 * When a channel is loaded: compare with what we remembered and log what was deleted or edited meanwhile.
 * Then remember the loaded messages.
 */
export function compare(payload: any, me?: string) {
	const channelId = payload?.channelId
	const messages: any[] = payload?.messages
	if (!channelId || !Array.isArray(messages)) return
	const s = settings()
	if (s.detectAway && messages.length) {
		const byId = new Map<string, any>(messages.map(m => [String(m.id), m]))
		const ids = [...byId.keys()].sort(cmp)
		const min = ids[0]
		const max = ids[ids.length - 1]
		// Outside the list is only checked when the server clearly says "this is really the end" (otherwise it may just not be loaded yet)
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
		// Recorded as deleted but the server still sent it → false positive, revert
		for (const id of byId.keys()) {
			const e = all[id]
			if (!e?.d) continue
			delete e.d
			delete e.m
			delete e.away
			if (!e.e?.length) delete all[id]
			markChanged(id)
			any = true
		}
		for (const [id, x] of Object.entries(seen())) {
			if (x.m.channel_id !== channelId || all[id]?.d || buried(id, x.s))
				continue
			const inRange =
				(cmp(id, min) >= 0 || oldest) && (cmp(id, max) <= 0 || newest)
			if (!inRange) continue
			const now_ = byId.get(id)
			if (!now_) {
				if (!s.logDeletes) continue
				// Deleted meanwhile
				const e: Entry = (all[id] ??= { c: channelId, at: now })
				if (x.m.guild_id) e.g = x.m.guild_id
				e.d = now
				e.at = now
				e.m = x.m
				e.away = 1
				markChanged(id)
				delete seen()[id]
				any = true
			} else if (
				s.logEdits &&
				x.m.content &&
				typeof now_.content === 'string' &&
				now_.content !== x.m.content &&
				(!x.p || pushComparable(x.m.content, now_.content))
			) {
				// Edited meanwhile (the server provides the edit time)
				const at = Date.parse(now_.edited_timestamp) || now
				const e: Entry = (all[id] ??= { c: channelId, at: now })
				if (x.m.guild_id) e.g = x.m.guild_id
				if (!addEdit(e, x.m.content, at, now_.content)) {
					if (!e.e?.length && !e.d) delete all[id]
					continue
				}
				e.at = now
				markChanged(id)
				any = true
			}
		}
		if (any) save()
	}
	remember(messages, me)
}
