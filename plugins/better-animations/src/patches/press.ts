import { instead } from '@valenced/patcher'
import { createElement, forwardRef, useMemo, useRef, useState } from 'react'
import {
	Animated,
	Dimensions,
	Easing,
	Pressable,
	StyleSheet,
} from 'react-native'
import { easingFrom, effectOf, normalize, springFor } from '../effects'
import { active, report, status, version } from '../settings'

/**
 * Button press: give the same effect to buttons that had no motion (every button built with RN Pressable).
 *
 * Buttons Discord already shrinks use a Reanimated worklet (useButtonScaleStyles), handled by worklets.ts.
 * Those are also Pressable inside, but Reanimated passes collapsable: false, so they are skipped.
 * Other Pressables are drawn as the same Pressable (inner forwardRef) wrapped in Animated.
 * Large buttons (list rows etc.) move less according to their size.
 *
 * The swap happens at draw time (render of Pressable's inner forwardRef). element.type stays Pressable,
 * so other plugins that check "is this a Pressable" or modify its children still work (e.g. File Size on Picker).
 */

/** Buttons wider than this fraction of the screen get no press effect */
const WIDE = 0.7

/** Marker added when the Animated wrapper renders the original Pressable */
const MARK = '__baPressInner'

const inner: any = (Pressable as any)?.type ?? Pressable
const AnimatedPressable: any =
	inner && inner !== Pressable
		? Animated.createAnimatedComponent(inner)
		: undefined

function poseFor(effect: string) {
	return normalize(effectOf('press', effect).hidden)
}

function run(p: Animated.Value, to: number) {
	const m = active('press')
	if (!m) return
	const cfg =
		m.easing === 'spring'
			? Animated.spring(p, {
					toValue: to,
					useNativeDriver: true,
					...springFor(m.duration, 0.45),
				})
			: Animated.timing(p, {
					toValue: to,
					duration: m.duration,
					easing: easingFrom(Easing, m.easing as any),
					useNativeDriver: true,
				})
	cfg.start()
}

const PressAnim = forwardRef(function BetterAnimationsPressable(
	props: any,
	ref: any,
) {
	const p = useRef<Animated.Value>(null as any)
	if (!p.current) p.current = new Animated.Value(0)
	const [size, setSize] = useState(0)
	const [pressed, setPressed] = useState(false)
	const m = active('press')
	const effect = m?.effect ?? 'none'
	const fnStyle = typeof props.style === 'function'

	const anim = useMemo(() => {
		const h = poseFor(effect)
		// Large buttons move less (scaled down by however much the longer side exceeds 120px).
		// Rows close to screen width (e.g. a channel list row) don't move: if the row transforms while pressed,
		// Discord re-measures the press point and it conflicts with the panel-open gesture
		const k =
			size <= 0
				? 1
				: size >= Dimensions.get('window').width * WIDE
					? 0
					: Math.min(1, 120 / size)
		if (k === 0) return { t: [] as any[], o: undefined }
		const ip = (to: number) =>
			p.current.interpolate({ inputRange: [0, 1], outputRange: [0, to] })
		const t: any[] = []
		if (h.rx) t.push({ perspective: 600 })
		if (h.tx) t.push({ translateX: ip(h.tx * k) })
		if (h.ty) t.push({ translateY: ip(h.ty * k) })
		if (h.s !== 1)
			t.push({
				scale: p.current.interpolate({
					inputRange: [0, 1],
					outputRange: [1, 1 + (h.s - 1) * k],
				}),
			})
		if (h.sy !== 1)
			t.push({
				scaleY: p.current.interpolate({
					inputRange: [0, 1],
					outputRange: [1, 1 + (h.sy - 1) * k],
				}),
			})
		if (h.r)
			t.push({
				rotate: p.current.interpolate({
					inputRange: [0, 1],
					outputRange: ['0deg', `${h.r * k}deg`],
				}),
			})
		if (h.rx)
			t.push({
				rotateX: p.current.interpolate({
					inputRange: [0, 1],
					outputRange: ['0deg', `${h.rx * k}deg`],
				}),
			})
		return {
			t,
			o:
				h.o !== 1
					? p.current.interpolate({ inputRange: [0, 1], outputRange: [1, h.o] })
					: undefined,
		}
	}, [effect, size, version])

	const base = fnStyle ? props.style({ pressed, hovered: false }) : props.style
	let style: any = base
	if (anim.t.length || anim.o) {
		const flat: any = StyleSheet.flatten(base) ?? {}
		const extra: any = {}
		if (anim.t.length)
			extra.transform = Array.isArray(flat.transform)
				? [...flat.transform, ...anim.t]
				: anim.t
		if (anim.o)
			extra.opacity =
				typeof flat.opacity === 'number'
					? Animated.multiply(anim.o, flat.opacity)
					: anim.o
		style = [base, extra]
	}

	return createElement(AnimatedPressable, {
		...props,
		[MARK]: true,
		ref,
		style,
		onLayout(e: any) {
			const l = e?.nativeEvent?.layout
			if (l) {
				const s = Math.round(Math.max(l.width, l.height))
				if (s !== size) setSize(s)
			}
			props.onLayout?.(e)
		},
		onPressIn(e: any) {
			run(p.current, 1)
			status.presses++
			if (fnStyle) setPressed(true)
			props.onPressIn?.(e)
		},
		onPressOut(e: any) {
			run(p.current, 0)
			if (fnStyle) setPressed(false)
			props.onPressOut?.(e)
		},
	})
})

export function patchPress() {
	if (!AnimatedPressable || typeof inner?.render !== 'function') {
		report('press', 'Pressable not found')
		return
	}
	status.found.press = true
	return instead(
		inner,
		'render',
		function (this: unknown, args: any[], orig: (...a: any[]) => any) {
			const [props, ref] = args
			// The original Pressable inside the Animated wrapper
			if (props?.[MARK]) {
				const { [MARK]: _, ...rest } = props
				return orig.apply(this, [rest, ...args.slice(1)])
			}
			// Decided once per button on first render (changing it later would break hook order)
			const decided = useRef<boolean | null>(null)
			if (decided.current === null) {
				try {
					const m = active('press')
					// Buttons already animated with Reanimated (Discord's default buttons etc.) are left as is
					decided.current =
						!!props && props.collapsable !== false && !!m && m.effect !== 'none'
				} catch (e) {
					report('press', e)
					decided.current = false
				}
			}
			if (!decided.current) return orig.apply(this, args)
			return createElement(PressAnim, { ...props, ref })
		},
	)
}
