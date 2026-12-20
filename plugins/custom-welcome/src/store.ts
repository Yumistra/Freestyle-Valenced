export interface Settings {
	/** When on, the Wave button sends the messages and stickers below */
	enabled: boolean
	/** Messages to send (one at random). GIF links work too */
	messages: string[]
	/** Sticker IDs to send (one at random) */
	stickers: string[]
	/** Notify the person when replying (mention) */
	ping: boolean
	/** Message and sticker in one message (together), or one of the two at random (separate) */
	mode: 'together' | 'separate'
	/** Stickers you can't send without Nitro are sent as image links (like FakeNitro) */
	stickerLinks: boolean
	/** Waving in DMs: Discord's default (wave), same as servers (same), or DM-specific (own) */
	dm: 'wave' | 'same' | 'own'
	/** DM messages */
	dmMessages: string[]
	/** DM sticker IDs */
	dmStickers: string[]
	/** Values used by older versions */
	lastSticker?: string
}

export const DEFAULTS: Settings = {
	enabled: true,
	messages: ['Welcome {mention}! 👋'],
	stickers: [],
	ping: true,
	mode: 'together',
	stickerLinks: true,
	dm: 'wave',
	dmMessages: ['Hey {name}! 👋'],
	dmStickers: [],
}

let storage: any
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

export function update(patch: Partial<Settings>) {
	return storage?.set({ ...settings(), ...patch }, true)
}
