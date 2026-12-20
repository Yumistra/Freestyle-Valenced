import { Stores } from '@valenced/discord/flux'

const DM = 1
const GROUP_DM = 3

const S = () => Stores as any

export const channel = (id: string | undefined) =>
	id ? S().ChannelStore?.getChannel?.(id) : undefined

/**
 * What the button toggles: for 1:1 DMs the other user (applies to them in any DM), otherwise that channel.
 * (Same rule as the original plugin's /silent)
 */
export function targetOf(channelId: string | undefined): string | undefined {
	const ch = channel(channelId)
	if (!ch) return channelId
	if (ch.type === DM && Array.isArray(ch.recipients) && ch.recipients[0])
		return String(ch.recipients[0])
	return String(ch.id)
}

/** IDs checked to decide whether messages to this channel are sent silently */
export function idsFor(channelId: string, mentions: any[] = []): string[] {
	const ch = channel(channelId)
	const ids = new Set<string>([channelId])
	if (ch) {
		if (ch.parent_id) ids.add(String(ch.parent_id))
		if (
			(ch.type === DM || ch.type === GROUP_DM) &&
			Array.isArray(ch.recipients)
		)
			for (const r of ch.recipients) ids.add(String(r))
	}
	for (const m of mentions) {
		const id = typeof m === 'string' ? m : m?.id
		if (id) ids.add(String(id))
	}
	return [...ids]
}

/** Human-readable name for a list entry */
export function labelOf(id: string): string {
	try {
		const user = S().UserStore?.getUser?.(id)
		if (user) return `@${user.globalName ?? user.global_name ?? user.username}`
		const ch = channel(id)
		if (ch) {
			if (ch.name) return `#${ch.name}`
			if (Array.isArray(ch.recipients))
				return ch.recipients
					.map((r: string) => S().UserStore?.getUser?.(r)?.username ?? r)
					.join(', ')
		}
	} catch {}
	return id
}

export function currentChannelId(): string | undefined {
	try {
		return S().SelectedChannelStore?.getChannelId?.() ?? undefined
	} catch {
		return undefined
	}
}
