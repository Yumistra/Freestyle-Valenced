import { onFluxEventDispatched, Stores } from '@valenced/discord/flux'
import { callNativeMethod } from '@valenced/modules/native'
import { api, later } from './api'
import { allowed, guildOf, isFriend } from './filters'
import {
	buried,
	bury,
	events,
	EVENTS_MAX,
	keepMs,
	profiles,
	save,
	seen,
	settings,
	type Event,
	type UserSnap,
} from './store'

/**
 * Records other than messages:
 *  - removed reactions (who added and then removed which reaction)
 *  - channel and thread deletions (name and last messages)
 *  - profile changes of friends and DM partners (username, display name, avatar, status)
 * Plus phone notifications when your DMs or messages mentioning you are deleted.
 */

const S = () => Stores as any
const NOTIFY = 'yumistra.everything-logger.notify'

const myId = (): string | undefined => {
	try {
		return S().AuthenticationStore?.getId?.()
	} catch {}
}

let seq = 0
const eid = () => `${Date.now().toString(36)}${(seq++).toString(36)}`

function push(e: Event) {
	const all = events()
	all.push(e)
	if (all.length > EVENTS_MAX) all.splice(0, all.length - EVENTS_MAX)
	save()
}

/** Delete records past the retention period */
export function pruneEvents() {
	const all = events()
	const limit = Date.now() - keepMs()
	// Also clear old leftover hidden channel records
	const keep = all.filter(
		e => e.at >= limit && !(e.k === 'c' && hiddenName((e as any).name)),
	)
	if (keep.length !== all.length) {
		all.splice(0, all.length, ...keep)
		save()
	}
}

/** Key identifying deleted reaction records (so records the user deleted aren't re-added if Discord Watch sends them again) */
export const reactionKey = (e: {
	m: string
	u: string
	em: { id?: string; name: string }
}) => `r:${e.m}:${e.u}:${e.em.id || e.em.name}`

export function removeEvent(id: string) {
	const all = events()
	const i = all.findIndex(e => e.id === id)
	if (i >= 0) {
		const e = all[i]
		if (e.k === 'r') bury(reactionKey(e))
		all.splice(i, 1)
		save(true)
	}
}

// ── Reactions ────────────────────────────────────────────────────────────────
type ReactionEvent = Extract<Event, { k: 'r' }>
const NONE: ReactionEvent[] = []
/**
 * Index of removed reactions per message. Called every time a chat row renders, so the whole record isn't scanned each time.
 * Rebuilt when the record list changes (different array, length, first, last).
 */
let index:
	| {
			ref: Event[]
			len: number
			first?: Event
			last?: Event
			by: Map<string, ReactionEvent[]>
	  }
	| undefined
/** Reactions removed from this message (for display under the chat, oldest first) */
export function removedReactions(messageId: string): ReactionEvent[] {
	const all = events()
	if (
		!index ||
		index.ref !== all ||
		index.len !== all.length ||
		index.first !== all[0] ||
		index.last !== all[all.length - 1]
	) {
		const by = new Map<string, ReactionEvent[]>()
		for (const e of all) {
			if (e.k !== 'r') continue
			const list = by.get(e.m)
			if (list) list.push(e)
			else by.set(e.m, [e])
		}
		index = {
			ref: all,
			len: all.length,
			first: all[0],
			last: all[all.length - 1],
			by,
		}
	}
	return index.by.get(messageId) ?? NONE
}

function onReactionRemove(p: any) {
	if (!settings().logReactions || p?.optimistic) return
	const u = p.userId ? String(p.userId) : ''
	if (!p.messageId || !p.channelId || (u && u === myId())) return
	if (settings().ignoreBots && u && S().UserStore?.getUser?.(u)?.bot) return
	if (
		!allowed({
			channel_id: p.channelId,
			guild_id: p.guildId,
			author: { id: u },
		})
	)
		return
	const em = p.emoji ?? {}
	const un = u ? snapOf(u) : undefined
	push({
		k: 'r',
		id: eid(),
		c: String(p.channelId),
		g: p.guildId ?? guildOf({ channel_id: p.channelId }),
		m: String(p.messageId),
		u,
		em: {
			id: em.id ?? undefined,
			name: String(em.name ?? '?'),
			animated: !!em.animated,
		},
		at: Date.now(),
		...(un ? { un } : {}),
	})
}

/** If someone reacts again with the same emoji after removing it, record the re-react time on that record (so they aren't counted as a remover) */
export function onReactionAdd(p: any) {
	if (p?.optimistic || !p?.messageId || !p?.userId) return
	const u = String(p.userId)
	const m = String(p.messageId)
	const em = p.emoji ?? {}
	let changed = false
	for (const e of events()) {
		if (e.k !== 'r' || e.m !== m || e.u !== u || e.back) continue
		const same = em.id
			? String(e.em.id ?? '') === String(em.id)
			: !e.em.id && e.em.name === String(em.name ?? '')
		if (!same) continue
		e.back = Date.now()
		changed = true
	}
	if (changed) save()
}

const sameEmoji = (
	a: { id?: string; name: string },
	b: { id?: string; name?: string },
) =>
	a.id || b.id
		? String(a.id ?? '') === String(b.id ?? '')
		: a.name === String(b.name ?? '')

/**
 * Reaction removals/re-adds Discord Watch saw while Discord was closed.
 *  {"t":"react-","at":ms,"c":channel,"g":guild,"m":message,"u":user,"em":{id,name,animated},"un":{user appearance}}
 *  {"t":"react+", ...same fields} (a removed reaction added back)
 * true if any records changed. Skipped if it overlaps one caught directly while Discord was running (within 2 minutes, same person, same emoji).
 */
export function companionReaction(x: any): boolean {
	const s = settings()
	if (!s.logReactions || !x?.m || !x.c || !x.u || !x.em) return false
	const u = String(x.u)
	const m = String(x.m)
	const at = Number(x.at) || Date.now()
	const em = {
		...(x.em.id ? { id: String(x.em.id) } : {}),
		name: String(x.em.name ?? '?'),
		animated: !!x.em.animated,
	}
	const all = events()
	if (x.t === 'react+') {
		let any = false
		for (const e of all) {
			if (
				e.k !== 'r' ||
				e.m !== m ||
				e.u !== u ||
				e.back ||
				e.at > at + 120_000 ||
				!sameEmoji(e.em, em)
			)
				continue
			e.back = at
			any = true
		}
		return any
	}
	if (x.t !== 'react-' || u === myId()) return false
	if (buried(reactionKey({ m, u, em }), at)) return false
	const un: UserSnap | undefined =
		snapOf(u) ??
		(x.un?.username
			? {
					id: u,
					username: String(x.un.username),
					global_name: x.un.global_name ?? null,
					avatar: x.un.avatar ?? null,
				}
			: undefined)
	if (s.ignoreBots && (S().UserStore?.getUser?.(u)?.bot || x.un?.bot))
		return false
	const g = x.g ? String(x.g) : guildOf({ channel_id: x.c })
	if (!allowed({ channel_id: String(x.c), guild_id: g, author: { id: u } }))
		return false
	if (
		all.some(
			e =>
				e.k === 'r' &&
				e.m === m &&
				e.u === u &&
				Math.abs(e.at - at) < 120_000 &&
				sameEmoji(e.em, em),
		)
	)
		return false
	const e: Event = {
		k: 'r',
		id: eid(),
		c: String(x.c),
		...(g ? { g } : {}),
		m,
		u,
		em,
		at,
		...(un ? { un } : {}),
	}
	// In time order (even if the app sends them late)
	let i = all.length
	while (i > 0 && all[i - 1].at > at) i--
	all.splice(i, 0, e)
	if (all.length > EVENTS_MAX) all.splice(0, all.length - EVENTS_MAX)
	return true
}

/** The user appearance Discord knows now (kept alongside so the name shows even if unknown later) */
export function snapOf(id: string): UserSnap | undefined {
	try {
		const x = S().UserStore?.getUser?.(id)
		if (!x) return
		return {
			id,
			username: x.username,
			global_name: x.globalName ?? x.global_name ?? null,
			avatar: x.avatar ?? null,
		}
	} catch {}
}

// ── Channels, threads ────────────────────────────────────────────────────────
const DM_TYPES = new Set([1, 3])

function lastMessages(channelId: string): any[] {
	let list: any[] = []
	try {
		const ms = S().MessageStore?.getMessages?.(channelId)
		const arr: any[] = ms?.toArray?.() ?? ms?._array ?? []
		list = arr.map(r => ({
			id: r.id,
			content: r.content ?? '',
			author: {
				id: r.author?.id,
				username: r.author?.username,
				global_name: r.author?.globalName ?? r.author?.global_name,
				avatar: r.author?.avatar,
			},
			attachments: (r.attachments ?? []).length,
		}))
	} catch {}
	if (!list.length) {
		list = Object.values(seen())
			.map(x => x.m)
			.filter(m => String(m?.channel_id) === channelId)
			.map(m => ({
				id: m.id,
				content: m.content ?? '',
				author: m.author,
				attachments: (m.attachments ?? []).length,
			}))
	}
	return list.slice(-30)
}

/** A channel I can't see (hidden): its name is masked, missing, or I lack view permission */
export function hiddenName(raw: any): boolean {
	const name = String(raw ?? '').trim()
	return !name || name === '___hidden___' || /^\d{15,}$/.test(name)
}

export function hiddenChannel(ch: any): boolean {
	if (hiddenName(ch?.name)) return true
	try {
		const can = S().PermissionStore?.can
		// 1 << 10 = view channel
		if (
			typeof can === 'function' &&
			can.call(S().PermissionStore, BigInt(1024), ch) === false
		)
			return true
	} catch {}
	return false
}

function onChannelDelete(p: any) {
	const ch = p?.channel
	if (!settings().logChannels || !ch?.id || DM_TYPES.has(ch.type)) return
	if (hiddenChannel(ch)) return
	if (!allowed({ channel_id: ch.id, guild_id: ch.guild_id ?? ch.guildId }))
		return
	const e: Event = {
		k: 'c',
		id: eid(),
		c: String(ch.id),
		g: ch.guild_id ?? ch.guildId ?? undefined,
		name: String(ch.name ?? ''),
		type: Number(ch.type ?? 0),
		parent: ch.parent_id ?? ch.parentId ?? undefined,
		msgs: lastMessages(String(ch.id)),
		at: Date.now(),
	}
	push(e)
	checkChannel(e)
}

/**
 * Discord sends "channel deleted" not only when a channel is deleted but also when I can no longer see it
 * (roles or permissions changed, left the server). Ask the server once to tell them apart:
 *  exists → not deleted, delete the record. No view permission (403) → "no longer visible". Missing (404) → really deleted
 */
export function channelStatus(
	res: any,
	err: any,
): 'exists' | 'lost' | 'deleted' | 'unknown' {
	const status =
		Number(res?.status ?? err?.status ?? err?.body?.status ?? 0) ||
		(res && !err ? 200 : 0)
	const code = Number(err?.body?.code ?? 0)
	if (status >= 200 && status < 300) return 'exists'
	if (status === 404 || code === 10003) return 'deleted'
	if (status === 403 || code === 50001 || code === 50013) return 'lost'
	return 'unknown'
}
function checkChannel(e: Event & { k: 'c' }) {
	later(1500, async () => {
		let res: any, err: any
		try {
			const get = api()?.get
			if (typeof get !== 'function') return
			res = await get.call(api(), { url: `/channels/${e.c}` })
		} catch (x) {
			err = x
		}
		const st = channelStatus(res, err)
		if (st === 'exists') {
			const all = events()
			const i = all.indexOf(e)
			if (i >= 0) all.splice(i, 1)
			save()
		} else if (st === 'lost' || st === 'deleted') {
			e.lost = st === 'lost'
			e.checked = true
			save()
		}
	})
}

/** Old records (left over from before checking) are also checked, up to 30 of the most recent */
export function recheckChannels() {
	const todo = events()
		.filter((e): e is Event & { k: 'c' } => e.k === 'c' && !e.checked)
		.slice(-30)
		.reverse()
	for (const e of todo) checkChannel(e)
}

// ── Profiles ──────────────────────────────────────────────────────────────
function watched(id: string): boolean {
	if (!id || id === myId()) return false
	if (isFriend(id)) return true
	try {
		return !!S().ChannelStore?.getDMFromUserId?.(id)
	} catch {
		return false
	}
}

function customStatus(activities: any[] | undefined): string | undefined {
	if (!Array.isArray(activities)) return
	const a = activities.find(x => x?.type === 4)
	if (!a) return ''
	return [a.emoji?.name, a.state].filter(Boolean).join(' ')
}

/** Only changed fields are recorded. For someone seen for the first time, only their current look is remembered */
/** If the same field of the same person changes again within this time, merge into one record */
export const MERGE_MS = 10 * 60_000

/**
 * Profile change records. So people who change status often (statuses cycling every few dozen seconds etc.) don't flood the list,
 * changes to the same field within 10 minutes only update the "after" value of the previous record. If it changed back, the record is deleted.
 */
export function mergeProfile(
	id: string,
	field: string,
	from: string,
	to: string,
	at = Date.now(),
) {
	const all = events()
	for (let i = all.length - 1, n = 0; i >= 0 && n < 300; i--, n++) {
		const e: any = all[i]
		if (e.k !== 'p' || e.u !== id || e.field !== field) continue
		if (at - e.at > MERGE_MS) break
		if (e.from === to) all.splice(i, 1)
		else {
			e.to = to
			e.at = at
			// Move to the end (the most recent record)
			all.splice(i, 1)
			all.push(e)
		}
		save()
		return
	}
	push({ k: 'p', id: eid(), u: id, field: field as any, from, to, at })
}

export function checkUser(u: any, activities?: any[]) {
	const id = u?.id ? String(u.id) : ''
	if (!settings().logProfiles || !watched(id)) return
	// Blacklisted people don't get profile records either
	if ((settings().block ?? []).includes(id)) return
	const now: Record<string, string | undefined> = {}
	if ('username' in (u ?? {}) && u.username != null)
		now.username = String(u.username)
	if ('global_name' in (u ?? {}) || 'globalName' in (u ?? {}))
		now.name = String(u.global_name ?? u.globalName ?? '')
	if ('avatar' in (u ?? {})) now.avatar = String(u.avatar ?? '')
	const st = customStatus(activities)
	if (st !== undefined) now.status = st
	const all = profiles()
	const before = all[id]
	if (!before) {
		all[id] = now
		save()
		return
	}
	let any = false
	for (const field of ['username', 'name', 'avatar', 'status'] as const) {
		const v = now[field]
		if (v === undefined) continue
		const old = (before as any)[field]
		if (old !== undefined && old !== v) {
			mergeProfile(id, field, old, v)
			any = true
		}
		;(before as any)[field] = v
	}
	if (!any) save()
}

// ── Deleted message notifications ────────────────────────────────────────────────────
function mentionsMe(m: any, me: string): boolean {
	const ms: any[] = m?.mentions ?? []
	if (ms.some(x => String(x?.id ?? x) === me)) return true
	return (
		typeof m?.content === 'string' &&
		(m.content.includes(`<@${me}>`) || m.content.includes(`<@!${me}>`))
	)
}

const nameOf = (a: any) =>
	a?.globalName ?? a?.global_name ?? a?.username ?? 'Someone'

/** Phone notification if the deleted message was my DM or mentioned me */
export function notifyDeleted(m: any, guildId?: string) {
	try {
		const me = myId()
		if (
			!settings().notifyDeletes ||
			!me ||
			!m?.id ||
			String(m.author?.id) === me
		)
			return
		const g = guildId ?? guildOf(m)
		if (g && !mentionsMe(m, me)) return
		const ch = S().ChannelStore?.getChannel?.(m.channel_id)
		const where = g ? ` in #${ch?.name ?? 'channel'}` : ''
		const files = (m.attachments ?? []).length
		const text =
			String(m.content ?? '').trim() ||
			(files ? `[${files} attachment${files > 1 ? 's' : ''}]` : '[no text]')
		const url = `https://discord.com/channels/${g ?? '@me'}/${m.channel_id}/${m.id}`
		Promise.resolve(
			(callNativeMethod as any)(NOTIFY, [
				`${nameOf(m.author)} deleted a message${where}`,
				text.slice(0, 500),
				url,
			]),
		).catch(() => {})
	} catch {}
}

export function interceptEvents() {
	const safe = (f: (p: any) => void) => (p: any) => {
		try {
			f(p)
		} catch {}
		return p
	}
	return [
		onFluxEventDispatched('MESSAGE_REACTION_REMOVE', safe(onReactionRemove)),
		onFluxEventDispatched('MESSAGE_REACTION_ADD', safe(onReactionAdd)),
		onFluxEventDispatched(
			'MESSAGE_REACTION_REMOVE_EMOJI',
			safe(p => onReactionRemove({ ...p, userId: '' })),
		),
		onFluxEventDispatched('CHANNEL_DELETE', safe(onChannelDelete)),
		onFluxEventDispatched('THREAD_DELETE', safe(onChannelDelete)),
		onFluxEventDispatched(
			'PRESENCE_UPDATES',
			safe(p => {
				for (const u of p?.updates ?? []) checkUser(u.user, u.activities)
			}),
		),
		onFluxEventDispatched(
			'USER_UPDATE',
			safe(p => checkUser(p?.user)),
		),
		onFluxEventDispatched(
			'RELATIONSHIP_ADD',
			safe(p => checkUser(p?.relationship?.user)),
		),
	]
}
