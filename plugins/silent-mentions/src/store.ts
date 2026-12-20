export interface Settings {
	/** Suppress mention notifications in every conversation */
	always: boolean
	/** Conversations with mention notifications off (other user's ID for 1:1 DMs, channel ID otherwise) */
	list: string[]
	/** Notifying the replied-to person: keep Discord's setting (keep) or turn off (off) */
	replyPing: 'keep' | 'off'
	/** Chat input button position */
	button: 'none' | 'left' | 'right'
}

export const DEFAULTS: Settings = {
	always: false,
	list: [],
	replyPing: 'keep',
	button: 'left',
}

let storage: any

export function bind(s: any) {
	storage = s
}

export function settings(): Settings {
	return { ...DEFAULTS, ...(storage?.cache ?? {}) }
}

/** So screens re-render on settings changes */
export function useSettings(): Settings {
	storage?.use?.()
	return settings()
}

export function update(patch: Partial<Settings>) {
	// Arrays must be replaced wholesale, so the whole object is swapped
	return storage?.set({ ...settings(), ...patch }, true)
}
