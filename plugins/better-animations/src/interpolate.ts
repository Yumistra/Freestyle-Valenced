import { Animated, Easing } from 'react-native'
import {
	applyMove,
	easingFrom,
	normalize,
	springFor,
	type Effect,
	type EasingKey,
	type MoveOptions,
	type Normalized,
} from './effects'

/**
 * Builds a @react-navigation/stack cardStyleInterpolator from an effect definition (hidden/under/dim).
 * The settings preview uses the same function.
 *
 * If there is a separate exit effect, enter and exit values are blended using the closing value
 * react-navigation passes (1 while closing). Both are Animated nodes, so they run on the native driver.
 */

const clamp = 'clamp' as const
const lerp = (node: any, from: any, to: any) =>
	node.interpolate({
		inputRange: [0, 1],
		outputRange: [from, to],
		extrapolate: clamp,
	})
const toDeg = (node: any) =>
	node.interpolate({
		inputRange: [-720, 720],
		outputRange: ['-720deg', '720deg'],
	})

function isIdentity(h: Normalized) {
	return (
		h.o === 1 &&
		!h.tx &&
		!h.ty &&
		!h.txW &&
		!h.tyH &&
		h.s === 1 &&
		h.sy === 1 &&
		!h.r &&
		!h.rx &&
		!h.ry
	)
}

/** progress 0 → hidden, 1 → original. With hx/closing, hx is used while closing */
export function partsFor(
	progress: any,
	h: Normalized,
	W: number,
	H: number,
	inverted: any,
	hx?: Normalized,
	closing?: any,
) {
	const blend = (from: number, fromX: number, to: number) => {
		if (!hx || !closing || from === fromX) return lerp(progress, from, to)
		return Animated.add(
			Animated.multiply(
				lerp(progress, from, to),
				Animated.subtract(1, closing),
			),
			Animated.multiply(lerp(progress, fromX, to), closing),
		)
	}
	const x = hx ?? h
	const transform: any[] = []
	const tx = h.tx + h.txW * W
	const ty = h.ty + h.tyH * H
	const txX = x.tx + x.txW * W
	const tyX = x.ty + x.tyH * H
	if (tx || txX) {
		const v = blend(tx, txX, 0)
		transform.push({
			translateX: inverted ? Animated.multiply(v, inverted) : v,
		})
	}
	if (ty || tyX) transform.push({ translateY: blend(ty, tyX, 0) })
	if (h.s !== 1 || x.s !== 1) transform.push({ scale: blend(h.s, x.s, 1) })
	if (h.sy !== 1 || x.sy !== 1) transform.push({ scaleY: blend(h.sy, x.sy, 1) })
	const deg = (from: number, fromX: number) =>
		!hx || !closing || from === fromX
			? lerp(progress, `${from}deg`, '0deg')
			: toDeg(blend(from, fromX, 0))
	if (h.r || x.r) transform.push({ rotate: deg(h.r, x.r) })
	if (h.rx || x.rx) transform.push({ rotateX: deg(h.rx, x.rx) })
	if (h.ry || x.ry) transform.push({ rotateY: deg(h.ry, x.ry) })
	const opacity = h.o !== 1 || x.o !== 1 ? blend(h.o, x.o, 1) : undefined
	return { transform, opacity }
}

export interface CardOptions {
	/** Exit effect (if missing or the same, the enter effect reversed) */
	exit?: Effect
	move?: MoveOptions
}

export function makeCardInterpolator(effect: Effect, opts?: CardOptions) {
	const under = effect.under ? normalize(effect.under) : undefined
	const dim = effect.dim ?? 0
	const exit = opts?.exit && opts.exit.id !== effect.id ? opts.exit : undefined
	return ({ current, next, inverted, layouts, closing }: any) => {
		const W = layouts?.screen?.width ?? 400
		const H = layouts?.screen?.height ?? 800
		const h = applyMove(effect.hidden, opts?.move, W, H)
		const hx = exit ? applyMove(exit.hidden, opts?.move, W, H) : undefined
		const enter = partsFor(current.progress, h, W, H, inverted, hx, closing)
		// How this screen changes when a new screen covers it (next): next 0 → original, 1 → under
		const cover =
			under && next
				? partsFor(Animated.subtract(1, next.progress), under, W, H, inverted)
				: undefined
		const transform = [
			{ perspective: 1000 },
			...enter.transform,
			...(cover?.transform ?? []),
		]
		const opacity =
			enter.opacity && cover?.opacity
				? Animated.multiply(enter.opacity, cover.opacity)
				: (enter.opacity ?? cover?.opacity ?? undefined)
		const cardStyle: any = { transform }
		if (opacity !== undefined) cardStyle.opacity = opacity
		const out: any = { cardStyle }
		if (dim) out.overlayStyle = { opacity: lerp(current.progress, 0, dim) }
		return out
	}
}

export const noAnimation = () => ({})

export function transitionSpecFor(duration: number, easing: EasingKey) {
	if (easing === 'spring')
		return { animation: 'spring', config: springFor(duration, 0.7) }
	return {
		animation: 'timing',
		config: { duration, easing: easingFrom(Easing, easing) },
	}
}

export const isStatic = (effect: Effect) =>
	isIdentity(normalize(effect.hidden)) && !effect.under
