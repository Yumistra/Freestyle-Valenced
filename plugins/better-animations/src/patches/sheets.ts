import { BottomSheet } from '@valenced/externals/gorhom'
import { beforeJSX } from '@valenced/react/jsx-runtime'
import { springFor } from '../effects'
import { active, report, settings, status, version } from '../settings'
import { ensureReanimated, reaEasing } from './worklets'

/**
 * Bottom sheets (action sheets) are @gorhom/bottom-sheet. With animationConfigs:
 *  - duration/easing present → withTiming,
 *  - otherwise → withSpring for open/close.
 * We pass our settings instead of Discord's values.
 */

let cache: { key: string; config: any } | undefined
/** Zero duration (gorhom uses withTiming when duration is set) */
const NONE = { duration: 0 }

function config() {
	const m = active('sheet')
	if (!m) return
	const key = `${version}:${m.duration}:${m.easing}`
	if (cache?.key === key) return cache.config
	let cfg: any
	if (m.easing === 'spring') {
		// gorhom treats it as timing if duration is present, so only pass physics values
		cfg = springFor(m.duration, 0.7)
	} else {
		const easing = ensureReanimated() ? reaEasing(m.easing) : undefined
		if (!easing) return
		cfg = { duration: m.duration, easing }
	}
	cache = { key, config: cfg }
	return cfg
}

export function patchSheets() {
	const lib: any = BottomSheet
	const targets = new Set<any>(
		[lib?.default, lib?.BottomSheetModal].filter(Boolean),
	)
	if (!targets.size) throw new Error('bottom-sheet component not found')
	status.found.sheets = true
	const unpatches = [...targets].map(type =>
		beforeJSX(type, (args: any[]) => {
			try {
				// No animations: open and close instantly (no sliding). Even on first open it doesn't move, just appears in place
				if (settings().noAnimations && args[1]) {
					status.sheets++
					return [
						args[0],
						{ ...args[1], animationConfigs: NONE, animateOnMount: false },
						...args.slice(2),
					] as any
				}
				const cfg = config()
				if (!cfg || !args[1]) return args as any
				status.sheets++
				return [
					args[0],
					{ ...args[1], animationConfigs: cfg },
					...args.slice(2),
				] as any
			} catch (e) {
				report('sheets', e)
				return args as any
			}
		}),
	)
	return () => {
		for (const u of unpatches) u()
	}
}
