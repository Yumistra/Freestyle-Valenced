import { ReactNavigationStack } from '@valenced/externals/react-navigation'
import { beforeJSX } from '@valenced/react/jsx-runtime'
import { effectOf, exitEffectOf } from '../effects'
import {
	makeCardInterpolator,
	noAnimation,
	transitionSpecFor,
} from '../interpolate'
import { active, report, settings, status, version } from '../settings'

/**
 * Inner screens like Discord settings and server settings go through the JS stack (@react-navigation/stack).
 * Animations can be fully customized here, so we put our cardStyleInterpolator / transitionSpec
 * into each screen's options passed to StackView.
 */

let cache: { key: string; options: any } | undefined

const NONE_SPEC = { animation: 'timing', config: { duration: 0 } }
/** No animations: zero screen transition time (transparent modals too) */
const NONE = {
	cardStyleInterpolator: noAnimation,
	transitionSpec: { open: NONE_SPEC, close: NONE_SPEC },
	animationEnabled: false,
}

function overrides() {
	if (settings().noAnimations) return NONE
	const m = active('stack')
	if (!m) return
	const key = `${version}:${m.effect}:${m.duration}:${m.easing}:${m.exit}:${m.direction}:${m.position}`
	if (cache?.key === key) return cache.options

	let options: any
	if (m.effect === 'none') {
		const spec = { animation: 'timing', config: { duration: 0 } }
		options = {
			cardStyleInterpolator: noAnimation,
			transitionSpec: { open: spec, close: spec },
		}
	} else {
		const effect = effectOf('stack', m.effect)
		const spec = transitionSpecFor(m.duration, m.easing)
		options = {
			cardStyleInterpolator: makeCardInterpolator(effect, {
				exit: exitEffectOf('stack', m.effect, m.exit),
				move: { direction: m.direction, position: m.position },
			}),
			transitionSpec: { open: spec, close: spec },
			gestureDirection: effect.gesture ?? 'horizontal',
			cardOverlayEnabled: !!effect.dim,
		}
	}
	cache = { key, options }
	return options
}

/** Screens where Discord deliberately disabled animation, and transparent modals, are left as is */
function shouldSkip(options: any) {
	return (
		!options ||
		options.animation === 'none' ||
		options.animationEnabled === false ||
		options.presentation === 'transparentModal'
	)
}

export function patchJsStack() {
	const StackView = (ReactNavigationStack as any)?.StackView
	if (typeof StackView !== 'function' && typeof StackView !== 'object')
		throw new Error('StackView not found')
	status.found.stack = true
	return beforeJSX(StackView, (args: any[]) => {
		try {
			const props = args[1]
			const extra = overrides()
			if (!extra || !props?.descriptors) return args as any
			const descriptors: Record<string, any> = {}
			for (const k in props.descriptors) {
				const d = props.descriptors[k]
				descriptors[k] =
					extra !== NONE && shouldSkip(d?.options)
						? d
						: { ...d, options: { ...d.options, ...extra } }
			}
			status.stack++
			return [args[0], { ...props, descriptors }, ...args.slice(2)] as any
		} catch (e) {
			report('stack', e)
			return args as any
		}
	})
}
