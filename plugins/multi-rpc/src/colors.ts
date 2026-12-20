import { Tokens } from '@valenced/discord/common/tokens'
import { Stores } from '@valenced/discord/flux'
import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'

/**
 * Theme colors. Read with the useToken hook Discord components use, so
 *  - values come straight from the current theme (variants like Midnight and custom themes included)
 *  - the screen re-renders when the theme changes
 */
export const T = (): any => (Tokens as any)?.default ?? {}

let tokenHooks: any
const hooks = () => {
	if (tokenHooks === undefined)
		try {
			tokenHooks =
				(lookupModule(withProps('useToken') as any) as any)?.[0] ?? null
		} catch {
			tokenHooks = null
		}
	return tokenHooks
}

/** Values for use outside hooks (resolved directly by theme name) */
export function tokenColor(names: string[], fallback: string) {
	try {
		const t = T()
		const theme = (Stores as any).ThemeStore?.theme ?? 'dark'
		for (const n of names) {
			const key = t?.colors?.[n]
			if (!key) continue
			const c = t.internal.resolveSemanticColor(theme, key)
			if (typeof c === 'string' && c) return c
		}
	} catch {}
	return fallback
}

/** Theme colors for use inside components (names must be the same on every render) */
export function useColor(names: string[], fallback: string): string {
	const t = T()
	const name = names.find(n => t?.colors?.[n])
	const h = hooks()
	let c: any
	if (name && typeof h?.useToken === 'function')
		try {
			c = h.useToken(t.colors[name])
		} catch {}
	return typeof c === 'string' && c ? c : tokenColor(names, fallback)
}

export function alpha(color: string, a: number) {
	const h = /^#([0-9a-f]{6})/i.exec(color)
	const m = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(color)
	if (h) {
		const n = parseInt(h[1], 16)
		return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`
	}
	if (m) return `rgba(${m[1]},${m[2]},${m[3]},${a})`
	return color
}

function rgb(color: string): [number, number, number] | undefined {
	const h = /^#([0-9a-f]{6})/i.exec(color)
	if (h) {
		const n = parseInt(h[1], 16)
		return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
	}
	const s = /^#([0-9a-f]{3})$/i.exec(color)
	if (s)
		return [0, 1, 2].map(i => parseInt(s[1][i] + s[1][i], 16)) as [
			number,
			number,
			number,
		]
	const m = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(color)
	if (m) return [Number(m[1]), Number(m[2]), Number(m[3])]
}
function luminance(c: [number, number, number]) {
	const [r, g, b] = c.map(v => {
		const x = v / 255
		return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
	})
	return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
/**
 * If the text color is hard to read on the background (e.g. a theme made the background light), switch to black or white.
 * With contrast 4.5 or higher the theme color is used as is.
 */
export function readableOn(bg: string, text: string) {
	const a = rgb(bg)
	const b = rgb(text)
	if (!a) return text
	const la = luminance(a)
	if (b) {
		const lb = luminance(b)
		const ratio = (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
		if (ratio >= 4.5) return text
	}
	return la > 0.4 ? '#000000' : '#ffffff'
}
