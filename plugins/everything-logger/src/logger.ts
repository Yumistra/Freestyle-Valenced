import { Dispatcher } from '@valenced/discord/common/flux'
import { onFluxEventDispatched, Stores } from '@valenced/discord/flux'
import {
	compare,
	forget,
	importPushes,
	remember,
	slim,
	updateSeen,
} from './away'
import { compareNotes } from './tray'
import { removeFiles, saveAll } from './attachments'
import { notifyDeleted, pruneEvents, reactionKey } from './events'
import { allowed } from './filters'
import {
	addEdit,
	bury,
	cleanEdits,
	events,
	keepMs,
	logs,
	pruneGone,
	save,
	seen,
	settings,
	type Entry,
} from './store'

const EPHEMERAL = 1 << 6
const S = () => Stores as any

/** Messages native code must redraw because their log changed */
const changed = new Set<string>()
/** Actions we send to really delete or revert (not caught again) */
const bypassed = new Set<string>()
/** Replacement messages SilentDelete put in place of the original. Not logged when these are deleted */
const placeholders = new Set<string>()

/**
 * Blocks silent deletes and silent edits.
 * SilentDelete/SilentEdit-style tools send a new message with its nonce set to the original message ID.
 * Discord treats a message with a matching nonce as "my pending message arrived" and replaces that slot with the new message,
 * so the original vanishes from the screen and store without a delete event.
 * Messages I'm sending have state SENDING. If the nonce matches an already sent (SENT) real message, it's this trick,
 * so we strip the nonce to let the new message come in separately and keep the original.
 */
function unsilence(p: any) {
	const m = p?.message
	const nonce = m?.nonce
	if (!m || !nonce || String(nonce) === String(m.id) || p.optimistic) return p
	const old = getMessage(m.channel_id, String(nonce))
	if (!old || (old.state && old.state !== 'SENT')) return p
	placeholders.add(String(m.id))
	if (placeholders.size > 500)
		placeholders.delete(placeholders.values().next().value as string)
	const { nonce: _, ...rest } = m
	return { ...p, message: rest }
}

/** Messages known only from notifications: only when the notification text is directly comparable (no mention/emoji markup) */
function pushedComparable(u: any) {
	if (!settings().rememberPushes) return
	const x = seen()[u?.id]
	if (!x?.p || typeof u.content !== 'string' || u.content.includes('<')) return
	const t = x.m.content
	if (!t || t.endsWith('…') || t.endsWith('...')) return
	return x.m
}

export const takeChanged = (id: string) => changed.delete(id)
export const markChanged = (id: string) => changed.add(id)

export { importPushes }

const myId = () => {
	try {
		return S().AuthenticationStore?.getId?.()
	} catch {}
}

function shouldLog(record: any) {
	const s = settings()
	if (s.ignoreBots && record?.author?.bot) return false
	if (s.ignoreSelf && record?.author?.id && record.author.id === myId())
		return false
	return allowed(record)
}

/** Downloads attachments of deleted messages to the device and switches what's shown in chat to the device files */
function keepFiles(id: string) {
	const e = logs()[id]
	if (!settings().saveAttachments || !e?.m?.attachments?.length) return
	saveAll(id, e.m.attachments)
		.then(r => {
			const now = logs()[id]
			if (!r || !now?.m) return removeFiles(r?.paths)
			now.m = { ...now.m, attachments: r.list }
			now.f = [...new Set([...(now.f ?? []), ...r.paths])]
			save()
			// If it's shown in chat, swap just the attachments and redraw (edits we send aren't logged)
			if (!getMessage(now.c, id)) return
			bypassed.add(id)
			changed.add(id)
			try {
				Dispatcher.dispatch({
					type: 'MESSAGE_UPDATE',
					guildId: now.g,
					message: { id, channel_id: now.c, attachments: r.list },
				} as any)
			} catch {
			} finally {
				bypassed.delete(id)
			}
		})
		.catch(() => {})
}

const getMessage = (channelId: string, id: string) => {
	try {
		return S().MessageStore?.getMessage?.(channelId, id)
	} catch {}
}

const iso = (t: any) => {
	if (!t) return undefined
	if (typeof t === 'string') return t
	try {
		return t.toISOString?.() ?? new Date(t.valueOf()).toISOString()
	} catch {
		return undefined
	}
}

/** MessageRecord → API-shaped message (to inject into LOAD_MESSAGES_SUCCESS after a restart) */
function rawOf(r: any, guildId?: string) {
	const a = r.author ?? {}
	const ref = r.messageReference
	return {
		id: r.id,
		channel_id: r.channel_id,
		...(guildId ? { guild_id: guildId } : {}),
		type: r.type ?? 0,
		flags: (r.flags ?? 0) & ~EPHEMERAL,
		content: r.content ?? '',
		timestamp: iso(r.timestamp) ?? new Date().toISOString(),
		edited_timestamp: iso(r.editedTimestamp) ?? null,
		author: {
			id: a.id,
			username: a.username,
			global_name: a.globalName ?? a.global_name ?? null,
			avatar: a.avatar ?? null,
			discriminator: a.discriminator ?? '0',
			bot: !!a.bot,
			public_flags: a.publicFlags ?? a.public_flags ?? 0,
		},
		attachments: Array.isArray(r.attachments) ? r.attachments : [],
		embeds: [],
		mentions: [],
		mention_roles: [],
		mention_everyone: false,
		pinned: false,
		tts: false,
		...(ref
			? {
					message_reference: {
						message_id: ref.message_id,
						channel_id: ref.channel_id,
						guild_id: ref.guild_id,
					},
				}
			: {}),
		...(Array.isArray(r.stickerItems) && r.stickerItems.length
			? { sticker_items: r.stickerItems }
			: {}),
	}
}

function entryOf(record: any, guildId?: string): Entry {
	const all = logs()
	let e = all[record.id]
	if (!e) {
		e = { c: record.channel_id, at: Date.now() }
		if (guildId) e.g = guildId
		all[record.id] = e
	}
	return e
}

/**
 * Logs a deleted message. Returns 'store' if the message is on screen, 'seen' if not on screen but remembered (e.g. while viewing another channel), otherwise false
 */
function keepDeleted(
	channelId: string,
	id: string,
	guildId?: string,
): 'store' | 'seen' | false {
	if (bypassed.has(id)) return false
	if (placeholders.has(id)) {
		placeholders.delete(id)
		return false
	}
	const record = getMessage(channelId, id)
	const sx = record ? undefined : seen()[id]
	// Messages known only from notifications are logged only with "Remember notifications" on
	const remembered =
		sx && (!sx.p || settings().rememberPushes) ? sx.m : undefined
	if (!record && !remembered) return false
	// Deletes I make come once more when the gateway confirms them
	if (logs()[id]?.d) return logs()[id].h ? false : record ? 'store' : 'seen'
	const r = record ?? remembered
	// Unsent and ephemeral messages are dismissed, not deleted
	if ((record?.state && record.state !== 'SENT') || (r.flags ?? 0) & EPHEMERAL)
		return false
	if (!shouldLog(r)) return false
	const e = entryOf(
		{ id, channel_id: channelId },
		guildId ?? remembered?.guild_id,
	)
	e.d = Date.now()
	e.at = e.d
	e.m = record ? rawOf(record, guildId) : remembered
	// Notifications need the mention list (rawOf is cleared)
	notifyDeleted(
		{ ...e.m, mentions: record?.mentions ?? remembered?.mentions ?? [] },
		e.g,
	)
	changed.add(id)
	forget(id)
	save()
	// After the dispatch finishes (downloading takes time)
	Promise.resolve().then(() => keepFiles(id))
	return record ? 'store' : 'seen'
}

/** A fake edit that only rebuilds the row (native redraws only with the changed flag) */
const rerender = (channelId: string, id: string, guildId?: string) => ({
	type: 'MESSAGE_UPDATE',
	guildId,
	message: { id, channel_id: channelId },
})

export function rerenderLater(channelId: string, id: string, guildId?: string) {
	changed.add(id)
	if (!getMessage(channelId, id)) return
	Promise.resolve().then(() => {
		try {
			Dispatcher.dispatch(rerender(channelId, id, guildId) as any)
		} catch {}
	})
}

// ── Snowflake comparison (string length → lexicographic) ───────────────────────
export const cmp = (a: string, b: string) =>
	a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0

/** Puts logged deleted messages back in place when channel messages load (after a restart) */
function withDeleted(payload: any) {
	const channelId = payload?.channelId
	const messages: any[] = payload?.messages
	if (!channelId || !Array.isArray(messages)) return payload
	const have = new Set(messages.map(m => m?.id))
	const ids = messages.map(m => String(m.id)).sort(cmp)
	const min = ids[0]
	const max = ids[ids.length - 1]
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
	const extra: any[] = []
	for (const [id, e] of Object.entries(logs())) {
		if (!e.d || !e.m || e.h || e.c !== channelId || have.has(id)) continue
		const inRange =
			!ids.length ||
			((cmp(id, min) >= 0 || oldest) && (cmp(id, max) <= 0 || newest))
		if (inRange) extra.push(e.m)
	}
	if (!extra.length) return payload
	// Newest first
	const all = [...messages, ...extra].sort((a, b) =>
		cmp(String(b.id), String(a.id)),
	)
	return { ...payload, messages: all }
}

/**
 * Puts logged deleted messages into already loaded chats.
 * On restart Discord sometimes fills messages via background sync (BACKGROUND_SYNC_CHANNEL_MESSAGES) or its cache
 * instead of LOAD_MESSAGES_SUCCESS, and the companion app hands records over a few seconds late → missed chances are handled here.
 * mergeDelta on Discord's channel message list (ChannelMessages) inserts new messages in time order.
 */
export function showLateDeleted(channelIds: Iterable<string>) {
	if (!settings().logDeletes) return 0
	const store = (Stores as any).MessageStore
	let n = 0
	for (const c of new Set(channelIds)) {
		try {
			const cm = store?.getMessages?.(c)
			if (!cm || typeof cm.mergeDelta !== 'function') continue
			const arr: any[] =
				typeof cm.toArray === 'function' ? cm.toArray() : (cm._array ?? [])
			if (!arr.length && cm.ready !== true) continue
			const ids = arr.map(m => String(m.id)).sort(cmp)
			const min = ids[0]
			const max = ids[ids.length - 1]
			const extra: any[] = []
			for (const [id, e] of Object.entries(logs())) {
				if (!e.d || !e.m || e.h || e.c !== c) continue
				if (typeof cm.has === 'function' ? cm.has(id) : ids.includes(id))
					continue
				const afterOldest =
					!min || cmp(id, min) >= 0 || cm.hasMoreBefore === false
				const beforeNewest =
					!max || cmp(id, max) <= 0 || cm.hasMoreAfter !== true
				if (afterOldest && beforeNewest) extra.push(e.m)
			}
			if (!extra.length) continue
			const next = cm.mergeDelta(extra, [], [])
			const CM = cm.constructor
			if (next && typeof CM?.commit === 'function') CM.commit(next)
			// No need to recheck a list we just filled (so we don't keep retrying the same list if something couldn't be inserted)
			if (c === watched.channel) watched.cm = store?.getMessages?.(c)
			n += extra.length
			for (const m of extra) changed.add(String(m.id))
		} catch {}
	}
	if (n) {
		try {
			store?.emitChange?.()
		} catch {}
	}
	return n
}

/**
 * Whenever the viewed channel's message list changes (filled from Discord's cache, newly fetched, or after a restart),
 * re-insert logged deleted messages that are missing. Only checked when the list object changes, at most every 0.25 s.
 */
const watched: { channel?: string; cm?: any; timer?: any } = {}
function checkSelected() {
	watched.timer = undefined
	try {
		const c = S().SelectedChannelStore?.getChannelId?.()
		if (!c) return
		const cm = S().MessageStore?.getMessages?.(c)
		if (!cm || (c === watched.channel && cm === watched.cm)) return
		watched.channel = String(c)
		watched.cm = cm
		showLateDeleted([String(c)])
	} catch {}
}
const checkSoon = () => {
	if (!watched.timer) watched.timer = setTimeout(checkSelected, 250)
}
/** Recheck the current channel right away (on return, or once storage is fully read) */
export function refreshVisible() {
	watched.cm = undefined
	checkSelected()
}
export function watchSelected() {
	const stores = [S().MessageStore, S().SelectedChannelStore].filter(
		x => typeof x?.addChangeListener === 'function',
	)
	for (const x of stores) x.addChangeListener(checkSoon)
	return () => {
		for (const x of stores)
			try {
				x.removeChangeListener?.(checkSoon)
			} catch {}
		clearTimeout(watched.timer)
		watched.timer = undefined
	}
}

/** Also log messages deleted via background sync (they arrive as deleted_message_ids without MESSAGE_DELETE) */
function keepSynced(p: any) {
	const all = p?.changesByChannelId
	if (!all || typeof all !== 'object' || !settings().logDeletes) return p
	for (const [c, ch] of Object.entries<any>(all)) {
		const ids: any[] = Array.isArray(ch?.deleted_message_ids)
			? ch.deleted_message_ids
			: []
		if (!ids.length) continue
		const keep = new Set<string>()
		for (const id of ids) {
			try {
				if (keepDeleted(c, String(id), ch.guild_id ?? p.guildId) === 'store')
					keep.add(String(id))
			} catch {}
		}
		if (keep.size) {
			ch.deleted_message_ids = ids.filter(id => !keep.has(String(id)))
			for (const id of keep) rerenderLater(c, id)
		}
	}
	return p
}

/** Deletes logs past the retention period. Deleted messages currently shown are really removed */
export function expire() {
	// Clean up bad edit history added by older versions
	let fixed = cleanEdits()
	// Messages older versions kept as received from the companion app: fill in missing user info (so Discord's user lookup doesn't crash)
	for (const e of Object.values(logs())) {
		const a = e.m?.author
		const badMentions =
			Array.isArray(e.m?.mentions) &&
			e.m.mentions.some((x: any) => typeof x !== 'object')
		if (
			a &&
			(a.discriminator === undefined ||
				a.public_flags === undefined ||
				badMentions)
		) {
			const x = slim(e.m)
			if (x) {
				e.m = x
				fixed = true
			}
		}
	}
	if (fixed) save()
	const now = Date.now()
	const limit = keepMs()
	const all = logs()
	let any = false
	for (const [id, e] of Object.entries(all)) {
		if (now - (e.at ?? 0) <= limit) continue
		delete all[id]
		any = true
		removeFiles(e.f)
		reallyRemove(id, e)
	}
	if (pruneGone()) any = true
	if (any) save()
	pruneEvents()
}

/** Removes a log and restores the screen (deleted messages are really removed) */
function reallyRemove(id: string, e: Entry) {
	changed.add(id)
	if (!getMessage(e.c, id)) return
	bypassed.add(id)
	try {
		if (e.d)
			Dispatcher.dispatch({
				type: 'MESSAGE_DELETE',
				id,
				channelId: e.c,
				guildId: e.g,
			} as any)
		else Dispatcher.dispatch(rerender(e.c, id, e.g) as any)
	} catch {
	} finally {
		bypassed.delete(id)
	}
}

/** Removes only from chat (kept in the log viewer): deleted messages leave chat, edit history rows disappear */
export function hideInChat(id: string) {
	const e = logs()[id]
	if (!e || e.h) return
	e.h = 1
	reallyRemove(id, e)
	save(true)
}

/** Deletes a single log (a deleted message also leaves chat; for edit history only the history row goes) */
export function removeOne(id: string) {
	const all = logs()
	const e = all[id]
	if (!e) return
	delete all[id]
	bury(id)
	removeFiles(e.f)
	reallyRemove(id, e)
	save(true)
}

/** Deletes all message logs only (reaction, channel and profile records stay) */
export function clearMessages() {
	const all = logs()
	for (const [id, e] of Object.entries(all)) {
		delete all[id]
		bury(id)
		removeFiles(e.f)
		reallyRemove(id, e)
	}
	save(true)
}

/** Deletes all records of one kind. Deleting removed reactions also redraws those messages' reaction buttons */
export function clearKind(kind: 'r' | 'c' | 'p') {
	const all = events()
	const gone = all.filter(e => e.k === kind)
	if (!gone.length) return
	// So it doesn't come back if Discord Watch resends the same record
	for (const e of gone) if (e.k === 'r') bury(reactionKey(e))
	all.splice(0, all.length, ...all.filter(e => e.k !== kind))
	save(true)
	if (kind !== 'r') return
	const done = new Set<string>()
	for (const e of gone) {
		if (e.k !== 'r' || done.has(e.m)) continue
		done.add(e.m)
		if (!getMessage(e.c, e.m)) continue
		rerenderLater(e.c, e.m, e.g)
	}
}

/** All logs: messages, removed reactions, deleted channels, profile changes */
export function clearAll() {
	clearMessages()
	for (const k of ['r', 'c', 'p'] as const) clearKind(k)
}

/**
 * Blocks "silent delete" (SilentDelete etc.): if a new message is sent with its nonce set to the ID of the message to erase,
 * Discord mistakes the new message for "my sent message was confirmed" and swaps the original for it.
 * The original then disappears from screen and store, so the logger can't know its content when it's deleted later.
 * When a message arrives whose nonce is the ID of someone else's already sent (SENT) message, the nonce is stripped and it's inserted separately.
 * (Messages I'm sending have state SENDING, so they're left alone)
 */
function keepReplaced(p: any) {
	const m = p?.message
	const n = m?.nonce
	if (
		!settings().logDeletes ||
		!m?.id ||
		typeof n !== 'string' ||
		n === m.id ||
		p.optimistic
	)
		return p
	const old = getMessage(m.channel_id, n)
	if (!old || old.id !== n || (old.state && old.state !== 'SENT')) return p
	if (!shouldLog(old)) return p
	// The original stays and the new message goes in separately. If the original is deleted later it's logged as usual
	return { ...p, message: { ...m, nonce: undefined } }
}

/** Current form (API shape) of an edited message. Accepts either a Discord message object or a remembered API message */
export function snapshot(record: any, u: any, guildId?: string) {
	const a = record?.author ?? {}
	const ts =
		u?.timestamp ??
		(typeof record?.timestamp === 'string'
			? record.timestamp
			: record?.timestamp?.toISOString?.())
	return slim({
		...record,
		id: String(u?.id ?? record?.id),
		channel_id: String(
			u?.channel_id ?? record?.channel_id ?? record?.channelId,
		),
		...(guildId ? { guild_id: String(guildId) } : {}),
		content: typeof u?.content === 'string' ? u.content : record?.content,
		timestamp: ts,
		edited_timestamp: u?.edited_timestamp ?? null,
		attachments: Array.isArray(u?.attachments)
			? u.attachments
			: record?.attachments,
		author: {
			id: a.id,
			username: a.username,
			global_name: a.globalName ?? a.global_name ?? null,
			avatar: a.avatar ?? null,
			discriminator: a.discriminator ?? '0',
			bot: !!a.bot,
			public_flags: a.publicFlags ?? a.public_flags ?? 0,
		},
	})
}

export function intercept() {
	return [
		onFluxEventDispatched('MESSAGE_DELETE', (p: any) => {
			const kept = settings().logDeletes
				? keepDeleted(p.channelId, p.id, p.guildId)
				: false
			// If on screen, redraw instead of removing; if not, leave it (it's put in place when the channel opens)
			return kept === 'store'
				? (rerender(p.channelId, p.id, p.guildId) as any)
				: p
		}),
		onFluxEventDispatched('MESSAGE_DELETE_BULK', (p: any) => {
			if (!settings().logDeletes || !Array.isArray(p.ids)) return p
			const kept = new Set<string>(
				p.ids.filter(
					(id: string) => keepDeleted(p.channelId, id, p.guildId) === 'store',
				),
			)
			if (!kept.size) return p
			// Can't dispatch again in the middle of a dispatch
			for (const id of kept) rerenderLater(p.channelId, id, p.guildId)
			const rest = p.ids.filter((id: string) => !kept.has(id))
			return rest.length ? { ...p, ids: rest } : undefined
		}),
		onFluxEventDispatched('MESSAGE_UPDATE', (p: any) => {
			const u = p?.message
			if (u?.id && !bypassed.has(u.id))
				Promise.resolve().then(() => updateSeen(u))
			if (!u?.id || bypassed.has(u.id) || !settings().logEdits) return p
			// Messages in channels not on screen are compared with what was remembered
			const record =
				getMessage(u.channel_id, u.id) ??
				(seen()[u.id] && !seen()[u.id].p ? seen()[u.id].m : undefined) ??
				pushedComparable(u)
			if (!record || !shouldLog(record)) return p
			const before = typeof record.content === 'string' ? record.content : ''
			const textChanged = typeof u.content === 'string' && u.content !== before
			// Edits that remove attachments (dodging logs by sending only an image, editing to text, then deleting): keep the removed files
			const prevFiles: any[] = Array.isArray(record.attachments)
				? record.attachments
				: []
			const removed = Array.isArray(u.attachments)
				? prevFiles.filter(
						a => a?.id && !u.attachments.some((b: any) => b?.id === a.id),
					)
				: []
			if (!textChanged && !removed.length) return p
			const existed = !!logs()[u.id]
			const e = entryOf(record, p.guildId ?? u.guild_id)
			const files = removed.map(a => a.filename ?? 'file').join(', ')
			const label = before || (files ? `[${files}]` : '[no text]')
			// Deleted messages, text identical to the current one, and duplicate records aren't added (addEdit)
			if (
				!addEdit(
					e,
					removed.length && before ? `${before} [${files}]` : label,
					Date.now(),
					removed.length
						? undefined
						: typeof u.content === 'string'
							? u.content
							: undefined,
				)
			) {
				if (!existed) delete logs()[u.id]
				return p
			}
			e.at = Date.now()
			// Also keep the edited content and sender: if that channel isn't reopened, Discord doesn't have the message,
			// so the current content looked empty in the log viewer
			if (!e.d) {
				const x = snapshot(record, u, p.guildId ?? u.guild_id)
				if (x) e.m = x
			}
			changed.add(u.id)
			save()
			if (removed.length) {
				const plain = (a: any) =>
					typeof a?.toJS === 'function' ? a.toJS() : { ...a }
				return {
					...p,
					message: {
						...u,
						attachments: [...u.attachments, ...removed.map(plain)],
					},
				}
			}
			return p
		}),
		onFluxEventDispatched('MESSAGE_CREATE', (p: any) => {
			try {
				if (settings().logDeletes || settings().logEdits) p = unsilence(p)
			} catch {}
			try {
				p = keepReplaced(p)
			} catch {}
			try {
				if (!p?.optimistic && p?.message && !p.isPushNotification)
					remember(
						[{ ...p.message, guild_id: p.message.guild_id ?? p.guildId }],
						myId(),
					)
			} catch {}
			return p
		}),
		onFluxEventDispatched(
			'BACKGROUND_SYNC_CHANNEL_MESSAGES' as any,
			(p: any) => {
				try {
					keepSynced(p)
					const ids = Object.keys(p?.changesByChannelId ?? {})
					if (ids.length) setTimeout(() => showLateDeleted(ids), 300)
				} catch {}
				return p
			},
		),
		onFluxEventDispatched('CHANNEL_SELECT' as any, (p: any) => {
			try {
				if (p?.channelId)
					setTimeout(() => showLateDeleted([String(p.channelId)]), 300)
			} catch {}
			return p
		}),
		...['LOCAL_MESSAGES_LOADED', 'LOAD_MESSAGES_SUCCESS_CACHED'].map(type =>
			onFluxEventDispatched(type as any, (p: any) => {
				try {
					return settings().logDeletes ? withDeleted(p) : p
				} catch {
					return p
				}
			}),
		),
		onFluxEventDispatched('LOAD_MESSAGES_SUCCESS', (p: any) => {
			try {
				// First find what changed while away, then put deleted ones back in place
				compare(p, myId())
				compareNotes(p)
				return settings().logDeletes ? withDeleted(p) : p
			} catch {
				return p
			}
		}),
	]
}
