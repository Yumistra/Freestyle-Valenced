import { getModules } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { isSpringy, springFor, zetaOf } from '../effects'
import { active, onSettingsChange, report, status } from '../settings'
import { ensureReanimated, reaEasing } from './worklets'

/**
 * Overrides animation settings Discord keeps as module constants.
 *  - Values read from the module at draw time (SUBTLE_SPRING, TRANSITION_PHYSICS, SIDE_PANEL_*_DURATION_MS) are replaced wholesale on the export
 *  - Values the module captured into locals when first loaded (panel config objects) are patched property by property.
 *    Reanimated caches a copy when first sent to the UI thread, so a restart is needed for these to reliably change.
 * Original values are remembered and restored on "Default" or when the plugin is disabled.
 */

interface Target {
	mod: any
	originals: Record<string, any>
}

const motion: Target[] = []
const guilds: Target[] = []
const panels: Target[] = []

const PANEL_KEYS = [
	'swipeSidePanelOpen',
	'swipeSidePanelClose',
	'nonSwipeSidePanelOpen',
	'nonSwipeSidePanelClose',
] as const

function remember(list: Target[], mod: any, keys: readonly string[]) {
	if (!mod || list.some(t => t.mod === mod)) return
	const originals: Record<string, any> = {}
	for (const k of keys) originals[k] = mod[k]
	list.push({ mod, originals })
}

/** Replace an exported value. Silently skips non-writable properties */
function setExport(mod: any, key: string, value: any) {
	try {
		if (mod[key] === value) return
		mod[key] = value
	} catch (e) {
		report(`constants.${key}`, e)
	}
}

function timingOrSpring(duration: number, easing: any) {
	if (isSpringy(easing)) return springFor(duration, zetaOf(easing))
	const fn = ensureReanimated() ? reaEasing(easing) : undefined
	if (!fn) return springFor(duration, 1)
	return { duration, easing: fn }
}

export function applyConstants() {
	// Subtle motion: Discord's shared spring
	const subtle = active('subtle')
	for (const t of motion)
		setExport(
			t.mod,
			'SUBTLE_SPRING',
			subtle
				? springFor(subtle.duration, zetaOf(subtle.easing))
				: t.originals.SUBTLE_SPRING,
		)

	// Server folders: height change while expanding
	const folder = active('folder')
	for (const t of guilds)
		setExport(
			t.mod,
			'TRANSITION_PHYSICS',
			folder
				? springFor(folder.duration, zetaOf(folder.easing))
				: t.originals.TRANSITION_PHYSICS,
		)

	// Channel panel slide
	const panel = active('panel')
	for (const t of panels) {
		const open = panel
			? timingOrSpring(panel.duration, panel.easing)
			: undefined
		const close = panel
			? timingOrSpring(Math.round(panel.duration * 0.85), panel.easing)
			: undefined
		for (const key of [
			'ANDROID_PANELS_ANIMATION_CONFIG',
			'DEFAULT_PANELS_ANIMATION_CONFIG',
		]) {
			const cfg = t.mod[key]
			const orig = t.originals[key]
			if (!cfg || !orig) continue
			for (const k of PANEL_KEYS) {
				try {
					cfg[k] = panel ? (k.endsWith('Open') ? open : close) : orig[k]
				} catch (e) {
					report('constants.panel', e)
				}
			}
		}
		setExport(
			t.mod,
			'SIDE_PANEL_OPEN_DURATION_MS',
			panel ? panel.duration : t.originals.SIDE_PANEL_OPEN_DURATION_MS,
		)
		setExport(
			t.mod,
			'SIDE_PANEL_CLOSE_DURATION_MS',
			panel
				? Math.round(panel.duration * 0.85)
				: t.originals.SIDE_PANEL_CLOSE_DURATION_MS,
		)
	}
}

function found(name: string) {
	if (!status.constants.includes(name)) status.constants.push(name)
}

export function patchConstants(
	cleanup: (...fns: Array<() => unknown>) => void,
) {
	cleanup(
		getModules(
			withProps('SUBTLE_SPRING') as any,
			(mod: any) => {
				remember(motion, mod, ['SUBTLE_SPRING'])
				found('subtle')
				applyConstants()
			},
			{ max: 3 } as any,
		) as any,
		getModules(
			withProps('FOLDER_SPRING_PHYSICS', 'TRANSITION_PHYSICS') as any,
			(mod: any) => {
				remember(guilds, mod, ['TRANSITION_PHYSICS'])
				found('folder')
				applyConstants()
			},
			{ max: 3 } as any,
		) as any,
		getModules(
			withProps(
				'ANDROID_PANELS_ANIMATION_CONFIG',
				'DEFAULT_PANELS_ANIMATION_CONFIG',
			) as any,
			(mod: any) => {
				// Object properties are patched, so copy the original properties separately
				if (panels.some(t => t.mod === mod)) return
				panels.push({
					mod,
					originals: {
						ANDROID_PANELS_ANIMATION_CONFIG: {
							...mod.ANDROID_PANELS_ANIMATION_CONFIG,
						},
						DEFAULT_PANELS_ANIMATION_CONFIG: {
							...mod.DEFAULT_PANELS_ANIMATION_CONFIG,
						},
						SIDE_PANEL_OPEN_DURATION_MS: mod.SIDE_PANEL_OPEN_DURATION_MS,
						SIDE_PANEL_CLOSE_DURATION_MS: mod.SIDE_PANEL_CLOSE_DURATION_MS,
					},
				})
				found('panel')
				applyConstants()
			},
			{ max: 3 } as any,
		) as any,
		onSettingsChange(applyConstants) as any,
		// Restore original values when the plugin is disabled
		() => {
			for (const list of [motion, guilds])
				for (const t of list)
					for (const k in t.originals) setExport(t.mod, k, t.originals[k])
			for (const t of panels) {
				for (const key of [
					'ANDROID_PANELS_ANIMATION_CONFIG',
					'DEFAULT_PANELS_ANIMATION_CONFIG',
				]) {
					const cfg = t.mod[key]
					const orig = t.originals[key]
					if (cfg && orig) for (const k of PANEL_KEYS) cfg[k] = orig[k]
				}
				setExport(
					t.mod,
					'SIDE_PANEL_OPEN_DURATION_MS',
					t.originals.SIDE_PANEL_OPEN_DURATION_MS,
				)
				setExport(
					t.mod,
					'SIDE_PANEL_CLOSE_DURATION_MS',
					t.originals.SIDE_PANEL_CLOSE_DURATION_MS,
				)
			}
		},
	)
}
