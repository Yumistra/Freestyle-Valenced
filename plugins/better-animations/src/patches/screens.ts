import { getModules, lookupModules } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { beforeJSX } from '@valenced/react/jsx-runtime'
import {
	createContext,
	createElement,
	isValidElement,
	useContext,
	useEffect,
	useState,
} from 'react'
import {
	Animated,
	BackHandler,
	DeviceEventEmitter,
	Dimensions,
	Easing,
} from 'react-native'
import { easingFrom, effectOf, exitEffectOf, springFor } from '../effects'
import { makeCardInterpolator } from '../interpolate'
import { nativeScreens } from '../native'
import { active, report, settings, status } from '../settings'

/**
 * Discord screens like settings, profiles and search use the Android native stack (react-native-screens).
 *
 * 1. Native transitions only offer fixed types, so we change the screen element's (RNSScreen) stackAnimation.
 * 2. When a custom effect is chosen under "Screen transition", the content of each newly pushed screen is wrapped
 *    in an Animated.View that plays the effect on enter. (Exit uses the native transition, fade by default)
 *    The stack index is passed via context so the first screen in a stack (e.g. the settings home) doesn't animate.
 * Screens Discord deliberately set to "none" are left alone.
 */

const IndexContext = createContext(-1)

/**
 * Whether this is a stack nested inside a screen (0 = outermost stack).
 * The main tabs (server/DM/you tab stacks, chat panel stack) are stacks inside the outermost screen.
 * Picking a channel there makes Discord slide the panel while swapping the screen inside it;
 * if we change that transition too, the panel fails to open or opens and snaps back. So inner stacks are left alone.
 */
const NestContext = createContext(0)

/** Whether the element being created belongs to a nested stack. Outside of render (unreadable) counts as outer */
function nested(): boolean {
	try {
		// useContext doesn't take a slot in the hook list (readContext), so calling it conditionally doesn't break hook order
		return useContext(NestContext) > 0
	} catch {
		return false
	}
}

const one = new Animated.Value(1)

/** Whether to intercept back and play the exit effect in JS (off; see Enter below) */
const JS_BACK_EXIT = false

/** Full-screen modals (settings etc.). Transparent modals and form sheets are windows/sheets, so excluded */
const FULL_MODALS = new Set([
	'modal',
	'fullScreenModal',
	'containedModal',
	'pageSheet',
])

/** Whether to use the "Screen transition" effect on this screen */
/**
 * Discord's legacy modals (Navigation.push → the root 'modal' route) open as transparent modals
 * but are actually full screens (plugin screens mostly use these). Their screen key starts with 'modal-'
 */
const isLegacyModal = (presentation: string | undefined, screenId: unknown) =>
	presentation === 'transparentModal' &&
	typeof screenId === 'string' &&
	screenId.startsWith('modal-')

function stackFor(presentation: string | undefined, screenId?: unknown) {
	const m = active('stack')
	if (!m) return
	const pres = presentation ?? 'push'
	if (pres === 'push') return m
	if (
		(FULL_MODALS.has(pres) || isLegacyModal(pres, screenId)) &&
		m.modals !== false
	)
		return m
}

/**
 * How to apply the "Screen transition" effect on full screens.
 * If the Android transition and our effect move the screen at the same time it looks doubled, so only one moves.
 *  - Effects that slide the whole screen (slide, drawer, from bottom) use the Android transition (and reverse naturally on close)
 *  - For the rest, Android only fades (crossfade) and we animate position/scale/rotation without opacity
 */
interface Plan {
	native: string
	enter: boolean
}

function planFor(m: { effect: string; direction?: string }): Plan {
	if (m.effect === 'none') return { native: 'none', enter: false }
	// When native code handles screen transitions: it sees this marker (ios_from_right) and replaces open, close and the screen behind with our effect
	if (nativeScreens()) return { native: 'ios_from_right', enter: false }
	const d = m.direction ?? 'auto'
	if (m.effect === 'slide' || m.effect === 'drawer') {
		const ios = m.effect === 'drawer'
		if (d === 'auto' || d === 'left')
			return {
				native: ios ? 'ios_from_right' : 'slide_from_right',
				enter: false,
			}
		if (d === 'right')
			return { native: ios ? 'ios_from_left' : 'slide_from_left', enter: false }
		if (d === 'up') return { native: 'slide_from_bottom', enter: false }
	}
	if (m.effect === 'slideUp' && (d === 'auto' || d === 'up'))
		return { native: 'slide_from_bottom', enter: false }
	return { native: 'fade', enter: true }
}

function Enter({
	children,
	presentation,
	screenId,
}: {
	children?: any
	presentation?: string
	screenId?: unknown
}) {
	const index = useContext(IndexContext)
	const [anim] = useState(() => {
		const m = stackFor(presentation, screenId)
		const pres = presentation ?? 'push'
		// The first screen in a stack stays as is. If the index is unknown (-1), only modals (a modal can't be the first screen)
		const first = index === 0 || (index < 0 && pres === 'push')
		if (!m || first || !planFor(m).enter) return undefined
		const { width, height } = Dimensions.get('window')
		const p = new Animated.Value(0)
		// 1 while closing (when playing the exit effect on back)
		const closing = new Animated.Value(0)
		const { opacity, ...style } = makeCardInterpolator(
			effectOf('stack', m.effect),
			{
				exit: exitEffectOf('stack', m.effect, m.exit),
				move: { direction: m.direction, position: m.position },
			},
		)({
			current: { progress: p },
			inverted: one,
			layouts: { screen: { width, height } },
			closing,
		}).cardStyle
		// On enter the Android fade handles opacity (so it doesn't fade twice); on exit we fade it ourselves
		if (opacity)
			(style as any).opacity = Animated.add(
				Animated.multiply(opacity, closing),
				Animated.subtract(1, closing),
			)
		return { m, p, style, closing }
	})
	const [busy, setBusy] = useState(!!anim)
	useEffect(() => {
		// Screens without an effect are tracked too (so back isn't touched when that screen is on top)
		if (!anim) {
			const plain: ExitHandle = { exiting: false }
			mounted.push(plain)
			return () => {
				const i = mounted.indexOf(plain)
				if (i >= 0) mounted.splice(i, 1)
			}
		}
		status.screens++
		const { m, p } = anim
		const run = animate(p, 1, m)
		run.start(() => setBusy(false))
		const handle: ExitHandle = {
			exiting: false,
			exit(done) {
				handle.exiting = true
				run.stop()
				setBusy(true)
				anim.closing.setValue(1)
				// The Android transition takes over closing, so keep it short and start closing early so they overlap
				const duration = Math.max(
					120,
					Math.min(260, Math.round(m.duration * 0.6)),
				)
				let closed = false
				const close = () => {
					if (closed) return
					closed = true
					done()
				}
				const timer = setTimeout(close, Math.round(duration * 0.7))
				animate(p, 0, { ...m, duration }).start(({ finished }: any) => {
					if (finished) close()
					else if (!closed) {
						// Don't close if interrupted (another navigation etc.)
						clearTimeout(timer)
						handle.exiting = false
					}
				})
			},
		}
		// Intercepting back to play the exit effect first was removed. Closing via the root navigator instead
		// closed the wrong screen inside settings (plugin list etc.), leaving a blank gray screen or bouncing back.
		// Now Discord always does the closing and it exits with the Android fade
		if (JS_BACK_EXIT) {
			mounted.push(handle)
			ensureBackHandler()
		}
		return () => {
			run.stop()
			const i = mounted.indexOf(handle)
			if (i >= 0) mounted.splice(i, 1)
		}
	}, [])
	// Render as a GPU texture only while moving to reduce stutter. Stacks inside this screen are "inner"
	return createElement(
		Animated.View,
		{
			style: anim ? [{ flex: 1 }, anim.style] : { flex: 1 },
			collapsable: false,
			renderToHardwareTextureAndroid: busy,
		},
		createElement(NestContext.Provider, { value: 1 }, children),
	)
}

function animate(
	p: Animated.Value,
	to: number,
	m: { duration: number; easing: string },
	speed = 1,
) {
	const duration = Math.round(m.duration * speed)
	return m.easing === 'spring'
		? Animated.spring(p, {
				toValue: to,
				...springFor(duration, 0.7),
				useNativeDriver: true,
			} as any)
		: Animated.timing(p, {
				toValue: to,
				duration,
				easing: easingFrom(Easing, m.easing),
				useNativeDriver: true,
			})
}

// ── Back (Android navigation bar) ─────────────────────────────
// JS can't step in at the moment a native screen closes, so take back first, play the exit effect, then close

interface ExitHandle {
	exiting: boolean
	exit?(done: () => void): void
}

/** Screens currently open with an effect (later ones on top) */
const mounted: ExitHandle[] = []
let backSub: { remove(): void } | undefined
let replaying = false

function goBack() {
	try {
		for (const [mod] of lookupModules(
			withProps('getRootNavigationRef') as any,
		) as any) {
			const ref = mod?.getRootNavigationRef?.()
			if (ref?.canGoBack?.()) {
				ref.goBack()
				return
			}
		}
	} catch (e) {
		report('back', e)
	}
	// If not found, let back through once more (we skip it this time)
	replaying = true
	try {
		DeviceEventEmitter.emit('hardwareBackPress')
	} finally {
		replaying = false
	}
}

function onBack() {
	if (replaying) return false
	const top = mounted[mounted.length - 1]
	if (!top?.exit) return false
	if (top.exiting) return true
	try {
		top.exit(goBack)
		status.screenExits++
		return true
	} catch (e) {
		report('back', e)
		return false
	}
}

/** Registered when the screen first opens so it runs before Discord's (react-navigation's) back handling */
function ensureBackHandler() {
	if (backSub) return
	try {
		backSub = BackHandler.addEventListener('hardwareBackPress', onBack) as any
	} catch (e) {
		report('back', e)
	}
}

export function removeBackHandler() {
	backSub?.remove()
	backSub = undefined
	mounted.length = 0
}

/** Native transition types */
function nativeAnimationFor(props: any) {
	const presentation = props.stackPresentation ?? 'push'
	const stack = stackFor(presentation, props.screenId)
	if (stack) return planFor(stack).native
	return presentation !== 'push'
		? active('modal')?.effect
		: active('push')?.effect
}

function wrapStackChildren(children: any) {
	const wrap = (child: any, i: number) =>
		isValidElement(child)
			? createElement(
					IndexContext.Provider,
					{ key: child.key ?? i, value: i },
					child,
				)
			: child
	return Array.isArray(children) ? children.map(wrap) : wrap(children, 0)
}

export function patchNativeScreens(
	cleanup: (...fns: Array<() => unknown>) => void,
) {
	cleanup(removeBackHandler)
	cleanup(
		beforeJSX('RNSScreen' as any, (args: any[]) => {
			try {
				const props = args[1]
				// No animations: make every screen transition cut instantly (inner stacks too)
				if (props && settings().noAnimations)
					return props.stackAnimation === 'none'
						? (args as any)
						: ([
								args[0],
								{ ...props, stackAnimation: 'none' },
								...args.slice(2),
							] as any)
				if (!props || props.stackAnimation === 'none' || nested())
					return args as any
				const next = nativeAnimationFor(props)
				if (!next || next === props.stackAnimation) return args as any
				status.nativeScreens++
				return [
					args[0],
					{ ...props, stackAnimation: next },
					...args.slice(2),
				] as any
			} catch (e) {
				report('screens', e)
				return args as any
			}
		}),
		// Screen index within the stack (the first screen has no effect)
		beforeJSX('RNSScreenStack' as any, (args: any[]) => {
			try {
				const props = args[1]
				if (!props?.children || nested()) return args as any
				return [
					args[0],
					{ ...props, children: wrapStackChildren(props.children) },
					...args.slice(2),
				] as any
			} catch (e) {
				report('screenStack', e)
				return args as any
			}
		}),
	)
	// Wrap the screen content. Header settings come separately via headerConfig, so only children need wrapping
	cleanup(
		getModules(
			withProps('ScreenStackItem', 'ScreenStack') as any,
			(mod: any) => {
				const Item = mod?.ScreenStackItem
				if (!Item) return
				status.found.screens = true
				cleanup(
					beforeJSX(Item, (args: any[]) => {
						try {
							const props = args[1]
							if (props && settings().noAnimations)
								return props.stackAnimation === 'none'
									? (args as any)
									: ([
											args[0],
											{ ...props, stackAnimation: 'none' },
											...args.slice(2),
										] as any)
							if (!props || props.children === undefined || nested())
								return args as any
							const next: any = {
								...props,
								children: createElement(
									Enter,
									{
										presentation: props.stackPresentation,
										screenId: props.screenId,
									},
									props.children,
								),
							}
							// Also change the native transition here (sometimes it never reaches the RNSScreen element)
							if (props.stackAnimation !== 'none') {
								const anim = nativeAnimationFor(props)
								if (anim && anim !== props.stackAnimation) {
									next.stackAnimation = anim
									status.nativeScreens++
								}
							}
							return [args[0], next, ...args.slice(2)] as any
						} catch (e) {
							report('screenItem', e)
							return args as any
						}
					}),
				)
			},
		) as any,
	)
}
