export interface Settings {
	/** Send every message silently */
	alwaysSilent: boolean
	/** Recipients (user IDs) or channel IDs to send to silently */
	silentList: string[]
	/** Chat input button position */
	button: 'none' | 'left' | 'right'
}

export const DEFAULTS: Settings = {
	alwaysSilent: false,
	silentList: [],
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
