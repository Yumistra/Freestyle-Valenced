export interface Settings {
	/** Last message under the channel name */
	lastMessage: boolean
	/** Sender name in role color */
	roleColor: boolean
	/** Display name style (font, color) */
	nameStyle: boolean
	/** Render gradient names as real gradients */
	realGradient: boolean
	/** Marker to turn off realGradient once, which older versions enabled */
	gradientReset?: boolean
	/** Marker to turn realGradient back on once in 1.0.12 */
	splitReset?: boolean
	/** Show sender name */
	showAuthor: boolean
	/** Channel icons as emoji tiles (the original's Redesign) */
	redesign: boolean
	/** Pick from the channel name when Discord has no emoji set */
	autoEmoji: boolean
	/** Strip emoji from channel names (they're shown in the emoji tile) */
	stripNameEmoji?: boolean
	/** Emoji tile size */
	iconSize: 'medium' | 'small' | 'tiny'
	/** Custom channel emoji (channel ID → emoji) */
	icons: Record<string, string>
	/** Server emoji background colors (emoji ID → color) */
	colors?: Record<string, string>
}
export const DEFAULTS: Settings = {
	lastMessage: true,
	roleColor: true,
	nameStyle: true,
	realGradient: true,
	showAuthor: true,
	redesign: true,
	autoEmoji: true,
	iconSize: 'medium',
	icons: {},
}

let storage: any
export const bind = (s: any) => (storage = s)
/**
 * Settings are rebuilt only when the stored value changes (so DEFAULTS isn't spread on every render).
 * version increments by 1 on each change so the preview cache can tell settings changed.
 */
let raw: any
let snap: Settings = { ...DEFAULTS }
export let settingsVersion = 0
export const settings = (): Settings => {
	const cache = storage?.cache
	if (cache !== raw) {
		raw = cache
		snap = { ...DEFAULTS, ...(cache ?? {}) }
		settingsVersion++
	}
	return snap
}
export function useSettings(): Settings {
	storage?.use?.()
	return settings()
}
/**
 * Save. Overwriting the whole file before it has been read would wipe things like custom emoji,
 * so write the whole thing only after reading; otherwise read first, then write.
 */
export async function update(patch: Partial<Settings>) {
	if (!storage) return
	if (!storage.cache) {
		try {
			await storage.get?.()
		} catch {}
	}
	return storage.set({ ...settings(), ...patch }, true)
}
