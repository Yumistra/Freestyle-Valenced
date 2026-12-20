import { callNativeMethod } from '@valenced/modules/native'
import { applyMove, effectOf, exitEffectOf, normalize } from './effects'
import {
	active,
	ready,
	report,
	setExtra,
	status,
	storedExtra,
} from './settings'

declare const __PLUGIN_VERSION__: string
/** Native version shipped with this JS (if it differs, Discord must restart to load the new native code) */
export const VERSION: string =
	typeof __PLUGIN_VERSION__ === 'string' ? __PLUGIN_VERSION__ : ''

/**
 * Native (plugin.jar) part: chat message animations and full-screen transitions.
 * Settings come from the same storage.json. Screen transitions are expanded to full effect definitions in native.stack.
 */

export const NATIVE_ID = 'yumistra.better-animations'

function call(name: string, args: unknown[] = []) {
	try {
		return Promise.resolve(
			(callNativeMethod as any)(`${NATIVE_ID}.${name}`, args),
		)
	} catch (e) {
		return Promise.reject(e)
	}
}

/** Values for native code handling screen transitions. Direction is resolved here; native uses the position as the pivot */
export function nativeStackConfig() {
	const m = active('stack')
	if (!m || m.effect === 'none') return { enabled: false }
	const effect = effectOf('stack', m.effect)
	const exit = exitEffectOf('stack', m.effect, m.exit)
	const move = { direction: m.direction }
	return {
		enabled: true,
		hidden: applyMove(effect.hidden, move, 1, 1),
		exit: applyMove(exit.hidden, move, 1, 1),
		under: effect.under ? normalize(effect.under) : null,
		duration: m.duration,
		easing: m.easing,
		position: m.position ?? 'auto',
	}
}

/** Saves the resolved values and tells native code to re-read them */
export async function syncNative() {
	try {
		// Resolve only after saved settings are fully loaded, so defaults don't overwrite them
		await ready()
		const stack = nativeStackConfig()
		if (JSON.stringify(storedExtra('native')?.stack) !== JSON.stringify(stack))
			await setExtra('native', { stack })
	} catch (e) {
		report('native', e)
	}
	call('reload').catch(() => {})
}

/** Whether native screen transitions can be used (loaded, and screen hooking succeeded) */
export const nativeScreens = () =>
	status.native === true && status.nativeScreenHook

export function pingNative() {
	return call('ping').then(
		(r: any) => {
			status.native = true
			status.nativeScreenHook = !!r?.screens
			if (typeof r?.played === 'number') status.nativePlayed = r.played
			status.nativeVersion = typeof r?.version === 'string' ? r.version : ''
			status.nativeChat = typeof r?.chat === 'boolean' ? r.chat : null
			status.nativeProblems = typeof r?.problems === 'string' ? r.problems : ''
		},
		() => {
			status.native = false
			status.nativeScreenHook = false
		},
	)
}

/**
 * Server switch: snapshot the visible list, cover it with the snapshot, and clear it with the exit effect.
 * 'ok' comes back after covering (switch to the new list only after that, so the old list is captured)
 */
export function nativeGuildOut(opts: unknown): Promise<string> {
	if (status.native !== true) return Promise.resolve('nonative')
	return call('guildOut', [JSON.stringify(opts)]).then(
		(r: any) => String(r),
		() => 'error',
	)
}

/** Closing photos/videos: undo rotation/zoom other plugins applied to the photo with the same duration and curve */
export function nativeMediaUnwind(opts: { duration: number; easing: string }) {
	if (status.native !== true) return
	call('mediaUnwind', [JSON.stringify(opts)]).catch(() => {})
}

export type MediaRect = { x: number; y: number; w: number; h: number }

/** Photo/video viewer: cell positions of the group containing the first tapped thumbnail (window coordinates, dp). index = the first tapped cell */
export function nativeMediaSiblings(
	origin: MediaRect,
): Promise<{ index: number; rects: MediaRect[] } | undefined> {
	if (status.native !== true) return Promise.resolve(undefined)
	return call('mediaSiblings', [JSON.stringify(origin)]).then(
		(r: any) => {
			if (typeof r !== 'string' || !r) return
			const o = JSON.parse(r)
			return typeof o?.index === 'number' && Array.isArray(o.rects)
				? o
				: undefined
		},
		() => undefined,
	)
}
