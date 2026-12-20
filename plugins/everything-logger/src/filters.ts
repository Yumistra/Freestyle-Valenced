import { Stores } from '@valenced/discord/flux'
import { setSettings, settings } from './store'

/**
 * Blacklist and whitelist.
 * Lists mix user, channel and server IDs. A message matches if its author, channel (or parent channel for threads) or server is listed.
 * The whitelist wins over the blacklist (e.g. block a server but still log one channel in it).
 */

const S = () => Stores as any

export type Kind = 'user' | 'channel' | 'server' | 'unknown'

function channelOf(id?: string) {
	try {
		return id ? S().ChannelStore?.getChannel?.(id) : undefined
	} catch {}
}

/** IDs related to a message (author, channel, parent channel, server) */
function idsOf(m: any): string[] {
	const out: string[] = []
	const author = m?.author?.id
	const cid = m?.channel_id ?? m?.channelId
	if (author) out.push(String(author))
	if (cid) out.push(String(cid))
	const ch = channelOf(cid ? String(cid) : undefined)
	if (ch?.parent_id) out.push(String(ch.parent_id))
	const gid = m?.guild_id ?? m?.guildId ?? ch?.guild_id
	if (gid) out.push(String(gid))
	return out
}

/** Server of a message (or anything with a channel ID) */
export function guildOf(m: any): string | undefined {
	const cid = m?.channel_id ?? m?.channelId
	const gid =
		m?.guild_id ??
		m?.guildId ??
		channelOf(cid ? String(cid) : undefined)?.guild_id
	return gid ? String(gid) : undefined
}

/** Whether this message may be logged */
export function allowed(m: any): boolean {
	const s = settings()
	const allow = s.allow ?? []
	const block = s.block ?? []
	const ids = idsOf(m)
	if (ids.some(id => allow.includes(id))) return true
	// DMs off, selected servers only (DMs are unaffected by the server selection)
	const gid = guildOf(m)
	if (!gid && s.logDms === false) return false
	if (gid && s.onlyServersOn && !(s.onlyServers ?? []).includes(gid))
		return false
	if (!allow.length && !block.length && !s.allowOnly && !s.friendsOnly)
		return true
	if (s.allowOnly) return false
	if (s.friendsOnly && !isFriend(m?.author?.id)) return false
	return !ids.some(id => block.includes(id))
}

/** Whether it's a friend (RelationshipStore) */
export function isFriend(id?: string): boolean {
	if (!id) return false
	try {
		const R = S().RelationshipStore
		if (typeof R?.isFriend === 'function') return !!R.isFriend(String(id))
		return R?.getRelationshipType?.(String(id)) === 1
	} catch {}
	return false
}

export function kindOf(id: string): Kind {
	try {
		if (S().UserStore?.getUser?.(id)) return 'user'
		if (channelOf(id)) return 'channel'
		if (S().GuildStore?.getGuild?.(id)) return 'server'
	} catch {}
	return 'unknown'
}

export function nameOf(id: string): string {
	try {
		const u = S().UserStore?.getUser?.(id)
		if (u) return u.globalName ?? u.global_name ?? u.username ?? id
		const c = channelOf(id)
		if (c) {
			if (c.name) return `#${c.name}`
			const r = c.recipients?.[0]
			const ru = r ? S().UserStore?.getUser?.(r) : undefined
			return ru ? `DM, ${ru.globalName ?? ru.username}` : 'DM'
		}
		const g = S().GuildStore?.getGuild?.(id)
		if (g) return g.name ?? id
	} catch {}
	return id
}

export const KIND_LABEL: Record<Kind, string> = {
	user: 'User',
	channel: 'Channel',
	server: 'Server',
	unknown: 'ID',
}

export function inList(list: 'allow' | 'block', id: string) {
	return (settings()[list] ?? []).includes(id)
}

export function addTo(list: 'allow' | 'block', id: string) {
	id = id.trim()
	if (!/^\d{5,25}$/.test(id)) return false
	const other = list === 'allow' ? 'block' : 'allow'
	const s = settings()
	const next = [...new Set([...(s[list] ?? []), id])]
	// Keep the same ID from being in both lists
	setSettings({
		[list]: next,
		[other]: (s[other] ?? []).filter(x => x !== id),
	} as any)
	return true
}

export function removeFrom(list: 'allow' | 'block', id: string) {
	setSettings({ [list]: (settings()[list] ?? []).filter(x => x !== id) } as any)
}
