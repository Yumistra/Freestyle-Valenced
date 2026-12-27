/** all: every hidden channel, voice: voice and stage only, connected: voice and stage with someone in them */
export type ChannelFilter = 'all' | 'voice' | 'connected'

export interface Settings {
	/** Which hidden channels to show */
	channelFilter: ChannelFilter
	/** Name shown for hidden channels (Discord sends ___hidden___ instead of the real name and the app shows "No access") */
	name: string
	/** Hide unread markers on hidden channels */
	hideUnreads: boolean
	/** lock: Discord as is (icon with a lock), muted: dimmed + eye icon on the right */
	showMode: 'lock' | 'muted'
	/** Whether the lock screen's allowed roles and users lists start expanded */
	rolesOpen: boolean
}

export const DEFAULTS: Settings = {
	channelFilter: 'all',
	name: 'hidden',
	hideUnreads: true,
	showMode: 'lock',
	rolesOpen: true,
}

let storage: any
const listeners = new Set<() => void>()

export function bind(s: any) {
	storage = s
}

export function settings(): Settings {
	return { ...DEFAULTS, ...(storage?.cache ?? {}) }
}

export function useSettings(): Settings {
	storage?.use?.()
	return settings()
}

export function onChange(f: () => void) {
	listeners.add(f)
	return () => void listeners.delete(f)
}

export function update(patch: Partial<Settings>) {
	const r = storage?.set({ ...settings(), ...patch }, true)
	listeners.forEach(f => {
		try {
			f()
		} catch {}
	})
	return r
}
