import { Stores } from '@valenced/discord/flux'
import { getModules } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { Animated, LayoutAnimation } from 'react-native'
import { onSettingsChange, report, settings } from '../settings'

/**
 * "No animations": removes all of Discord's motion, like the phone's "Remove animations".
 *  - Make Discord's "Reduce motion" (AccessibilityStore.useReducedMotion) appear on
 *  - Turn on Reanimated's reduced motion (ReducedMotionManager) so worklet animations finish immediately
 *  - Make React Native Animated.timing, spring and decay finish immediately; skip LayoutAnimation
 *  - The Android side (screen transitions, ValueAnimator) is turned off by native code reading the same setting
 * Turning it off restores everything.
 */

const on = () => {
	const s = settings()
	return !!s.noAnimations
}

function patchAnimated(): () => void {
	const A: any = Animated
	const timing = A.timing
	const spring = A.spring
	const decay = A.decay
	const configureNext = (LayoutAnimation as any).configureNext
	A.timing = function (value: any, config: any) {
		return timing.call(
			this,
			value,
			on() ? { ...config, duration: 0, delay: 0 } : config,
		)
	}
	A.spring = function (value: any, config: any) {
		if (!on()) return spring.call(this, value, config)
		return timing.call(this, value, {
			toValue: config?.toValue,
			duration: 0,
			delay: 0,
			useNativeDriver: !!config?.useNativeDriver,
			isInteraction: false,
		})
	}
	A.decay = function (value: any, config: any) {
		if (!on()) return decay.call(this, value, config)
		// Decaying motion stops where it is
		return timing.call(this, value, {
			toValue: value?.__getValue?.() ?? 0,
			duration: 0,
			useNativeDriver: !!config?.useNativeDriver,
			isInteraction: false,
		})
	}
	;(LayoutAnimation as any).configureNext = function (...args: any[]) {
		if (on()) {
			// Still call the completion callback
			try {
				args[1]?.()
			} catch {}
			return
		}
		return configureNext.apply(this, args)
	}
	return () => {
		A.timing = timing
		A.spring = spring
		A.decay = decay
		;(LayoutAnimation as any).configureNext = configureNext
	}
}

/** Make Discord's "Reduce motion" setting appear on (most animations in Discord check it) */
function patchReducedMotion(): () => void {
	const store: any = (Stores as any).AccessibilityStore
	if (!store) return () => {}
	let proto: any = Object.getPrototypeOf(store)
	let desc: PropertyDescriptor | undefined
	while (
		proto &&
		!(desc = Object.getOwnPropertyDescriptor(proto, 'useReducedMotion'))
	)
		proto = Object.getPrototypeOf(proto)
	const own = Object.getOwnPropertyDescriptor(store, 'useReducedMotion')
	const original = () =>
		desc?.get ? desc.get.call(store) : own ? own.value : desc?.value
	try {
		Object.defineProperty(store, 'useReducedMotion', {
			configurable: true,
			enumerable: true,
			get: () => on() || !!original(),
		})
	} catch (e) {
		report('noAnimations.store', e)
		return () => {}
	}
	const changed = () => {
		try {
			store.emitChange?.()
		} catch {}
	}
	const off = onSettingsChange(changed)
	changed()
	return () => {
		off()
		try {
			if (own) Object.defineProperty(store, 'useReducedMotion', own)
			else delete store.useReducedMotion
		} catch {}
		changed()
	}
}

/** Reanimated: with reduced motion on, worklet animations like withTiming and withSpring finish immediately */
function patchReanimated(cleanup: (...f: Array<() => void>) => void) {
	let manager: any
	let before: boolean | undefined
	const apply = () => {
		if (!manager) return
		const want = on()
		try {
			before ??= !!manager.jsValue
			const next = want || before
			if (typeof manager.setEnabled === 'function') manager.setEnabled(next)
			else {
				manager.jsValue = next
				if (manager.uiValue && 'value' in manager.uiValue)
					manager.uiValue.value = next
			}
		} catch (e) {
			report('noAnimations.reanimated', e)
		}
	}
	cleanup(
		getModules(withProps('ReducedMotionManager') as any, (mod: any) => {
			if (manager || !mod?.ReducedMotionManager) return
			manager = mod.ReducedMotionManager
			apply()
		}) as any,
		onSettingsChange(apply) as any,
		() => {
			if (!manager || before === undefined) return
			try {
				if (typeof manager.setEnabled === 'function') manager.setEnabled(before)
				else manager.jsValue = before
			} catch {}
		},
	)
}

/** Only patch while enabled. When off, Discord isn't touched at all (so turning it off can never break navigation) */
function install(): () => void {
	const undo: Array<() => void> = []
	const add = (...f: Array<() => void>) =>
		undo.push(...f.filter(x => typeof x === 'function'))
	for (const [name, fn] of [
		['animated', patchAnimated],
		['store', patchReducedMotion],
	] as const) {
		try {
			add(fn())
		} catch (e) {
			report(`noAnimations.${name}`, e)
		}
	}
	try {
		patchReanimated(add)
	} catch (e) {
		report('noAnimations.reanimated', e)
	}
	return () => {
		for (const f of undo.reverse())
			try {
				f()
			} catch {}
	}
}

export function patchNoAnimations(cleanup: (...f: Array<() => void>) => void) {
	let uninstall: (() => void) | undefined
	const sync = () => {
		const want = !!settings().noAnimations
		if (want && !uninstall) uninstall = install()
		else if (!want && uninstall) {
			uninstall()
			uninstall = undefined
		}
	}
	sync()
	cleanup(onSettingsChange(sync) as any, () => {
		uninstall?.()
		uninstall = undefined
	})
}
