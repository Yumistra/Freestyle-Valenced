import { Stores } from '@valenced/discord/flux'
import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'

export const S = () => Stores as any

export function find(prop: string, ...props: string[]): any {
	try {
		return lookupModule(withProps(prop, ...props))[0]
	} catch {}
}

let perms: any
/** Discord's permission values (hand-computed values if not found) */
const FALLBACK = {
	VIEW_CHANNEL: 1n << 10n,
	CONNECT: 1n << 20n,
	VIEW_AUDIT_LOG: 1n << 7n,
}
export function perm(name: keyof typeof FALLBACK): any {
	// If not loaded yet, look again next time
	perms ??= find('Permissions', 'ChannelTypes')?.Permissions
	return perms?.[name] ?? FALLBACK[name]
}

/** Skip unread hiding while the lock screen reads the real read state */
export const reads = { real: false }

export function samePerm(a: unknown, name: keyof typeof FALLBACK) {
	const b = perm(name)
	if (a === b) return true
	try {
		return BigInt(a as any) === BigInt(b)
	} catch {
		return false
	}
}

/** Server channels you can't view. With connect, also voice channels you can view but can't join */
export function isHidden(channel: any, connect = false): boolean {
	try {
		if (!channel?.guild_id || channel.id == null) return false
		if (
			typeof channel.isDM === 'function' &&
			(channel.isDM() || channel.isGroupDM?.())
		)
			return false
		const ps = S().PermissionStore
		if (!ps?.can) return false
		if (!ps.can(perm('VIEW_CHANNEL'), channel)) return true
		return (
			connect &&
			(channel.type === 2 || channel.type === 13) &&
			!ps.can(perm('CONNECT'), channel)
		)
	} catch {
		return false
	}
}

export function channelOf(id: unknown) {
	return typeof id === 'string' ? S().ChannelStore?.getChannel?.(id) : undefined
}
