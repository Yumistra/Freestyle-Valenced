import { getModules } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { beforeJSX } from '@valenced/react/jsx-runtime'
import { ReactNavigationNative } from '@valenced/externals/react-navigation'
import {
	createContext,
	createElement,
	useContext,
	useEffect,
	useState,
} from 'react'
import { Animated, Dimensions, Easing } from 'react-native'
import * as RN from 'react-native'
import { caskStyleOf } from '../effects'
import { active, report, status } from '../settings'

/**
 * Cask 3 (iOS list scroll animations) for JS lists (VirtualizedList/FlatList, FlashList, LegendList).
 * Wraps the list's renderItem result in CaskCell to play the effect on rows newly drawn while scrolling.
 * (Native lists are handled by Cask.kt)
 */

// ── Whether a list is scrolling ───────────────────────────────────────────────

let dragging = false
let until = 0
const scrolling = () => dragging || Date.now() < until

// ── Effects ────────────────────────────────────────────────────────

const decel = Easing.out(Easing.quad)
const spring = (decay: number, freq: number) => (t: number) =>
	t >= 1 ? 1 : 1 - Math.exp(-decay * t) * Math.cos(freq * t)

/** p: animation running from 0 → 1 */
export function caskRun(style: string, p: Animated.Value, duration: number) {
	const timing = (easing: (t: number) => number, to = 1) =>
		Animated.timing(p, { toValue: to, duration, easing, useNativeDriver: true })
	switch (style) {
		case 'bounce':
			return timing(spring(5, 14))
		case 'glitch':
			return timing(spring(2, 30))
		case 'zoom':
		case 'shake':
		case 'swing':
			return timing(Easing.linear)
		case 'jiggle':
			return timing(Easing.inOut(Easing.ease))
		case 'permanentColor':
			return Animated.loop(
				Animated.sequence([timing(Easing.linear, 1), timing(Easing.linear, 0)]),
			)
		default:
			return timing(decel)
	}
}

const lerp = (p: any, from: any, to: any) =>
	p.interpolate({ inputRange: [0, 1], outputRange: [from, to] })
const frames = (p: any, times: number[], values: any[]) =>
	p.interpolate({
		inputRange: times,
		outputRange: values,
		extrapolate: 'clamp',
	})

/** Row style and (for color effects) overlay opacity */
export function caskVisual(
	style: string,
	p: any,
	width: number,
): { style?: any; overlay?: any } {
	switch (style) {
		case 'fade':
			return { style: { opacity: p } }
		case 'flip':
			return {
				style: {
					transform: [
						{ perspective: 800 },
						{ rotateX: lerp(p, '180deg', '0deg') },
					],
				},
			}
		case 'bounce':
		case 'stretch':
			return { style: { transform: [{ scaleX: lerp(p, 0.01, 1) }] } }
		case 'glitch':
			return {
				style: {
					transform: [{ scaleX: lerp(p, 0.3, 1) }, { scaleY: lerp(p, 0.5, 1) }],
				},
			}
		case 'helix':
			return {
				style: {
					transform: [
						{ perspective: 800 },
						{ rotateY: lerp(p, '180deg', '0deg') },
					],
				},
			}
		case 'rotate':
			// The original springs back from 360 radians (≈ 106°)
			return { style: { transform: [{ rotate: lerp(p, '106deg', '0deg') }] } }
		case 'zoom':
			return { style: { transform: [{ scale: lerp(p, 5, 1) }] } }
		case 'drop':
			return { style: { transform: [{ translateY: lerp(p, -150, 0) }] } }
		case 'slide':
			return { style: { transform: [{ translateX: lerp(p, width, 0) }] } }
		case 'shake':
			return {
				style: {
					transform: [
						{
							translateX: frames(
								p,
								[0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1],
								[0, 10, -10, 10, -5, 5, -5, 0, 0],
							),
						},
					],
				},
			}
		case 'swing':
			return {
				style: {
					transform: [
						{
							translateX: frames(
								p,
								[0, 0.16, 0.5, 0.83, 1],
								[0, 40, -50, 30, 0],
							),
						},
					],
				},
			}
		case 'jiggle': {
			const d = 0.075 * 57.29578
			return {
				style: {
					transform: [
						{
							rotate: frames(
								p,
								[0, 0.2, 0.4, 0.6, 0.8, 1],
								['0deg', `${-d}deg`, `${d}deg`, `${-d}deg`, `${d}deg`, '0deg'],
							),
						},
					],
				},
			}
		}
		case 'color':
			return { overlay: lerp(p, 1, 0) }
		case 'permanentColor':
			return { overlay: lerp(p, 0.6, 0) }
		default:
			return {}
	}
}

export const randomColor = () =>
	`rgb(${Math.floor(Math.random() * 256)},${Math.floor(Math.random() * 256)},${Math.floor(Math.random() * 256)})`

const fill = {
	position: 'absolute' as const,
	top: 0,
	bottom: 0,
	left: 0,
	right: 0,
}

/** The screen this row is on (to replay the effect when it becomes visible again) */
const FallbackNav = createContext<any>(undefined)
const NavContext: any =
	(ReactNavigationNative as any)?.NavigationContext ?? FallbackNav

function CaskCell({
	children,
	scrolled,
	reveal,
	index = 0,
}: {
	children?: any
	scrolled?: boolean
	reveal?: boolean
	index?: number
}) {
	const navigation = useContext(NavContext) as any
	const [st] = useState(() => {
		const m = active('lists')
		const style = caskStyleOf(m?.effect)
		// reveal: rows that replay every time they appear on screen, like the server list
		const play =
			!!m && !!style && (m.always || scrolling() || !!scrolled || !!reveal)
		return {
			play,
			live: play || (!!reveal && !!style),
			style: style ?? '',
			duration: m?.duration ?? 500,
			p: new Animated.Value(play ? 0 : 1),
			color: randomColor(),
		}
	})
	useEffect(() => {
		if (!st.live) return
		let run: any
		let timer: any
		// When appearing, from the top down in sequence
		const start = (stagger: boolean) => {
			run?.stop()
			clearTimeout(timer)
			st.p.setValue(0)
			status.listCells++
			const go = () => {
				run = caskRun(st.style, st.p, st.duration)
				run.start()
			}
			const delay = stagger ? Math.min(index, 10) * 18 : 0
			if (delay) timer = setTimeout(go, delay)
			else go()
		}
		if (st.play) start(!!reveal && !scrolled)
		// Replay right away when the covering screen starts closing (back swipe starts).
		// Replaying after fully returning (focus) would make the already visible list move late and look odd, so not then
		const mountedAt = Date.now()
		const subs: any[] = []
		if (reveal) {
			let nav = navigation
			for (let i = 0; i < 4 && typeof nav?.addListener === 'function'; i++) {
				subs.push(
					nav.addListener('transitionStart', (e: any) => {
						if (e?.data?.closing === false && Date.now() - mountedAt > 400)
							start(true)
					}),
				)
				nav = typeof nav.getParent === 'function' ? nav.getParent() : undefined
			}
		}
		return () => {
			run?.stop()
			clearTimeout(timer)
			for (const off of subs) if (typeof off === 'function') off()
		}
	}, [])
	if (!st.live) return children
	const v = caskVisual(st.style, st.p, Dimensions.get('window').width)
	return createElement(
		Animated.View,
		{ style: v.style },
		children,
		v.overlay
			? createElement(Animated.View, {
					pointerEvents: 'none',
					style: [fill, { backgroundColor: st.color, opacity: v.overlay }],
				})
			: null,
	)
}

// ── Wrapping lists ──────────────────────────────────────────────────

const renderCache = new WeakMap<Function, Function>()
const handlerCache = new WeakMap<Function, Function>()
const noop = () => {}

function keyOf(info: any) {
	const item = info?.item
	const k = item?.id ?? item?.key ?? item?.channel?.id ?? info?.index
	return k == null ? undefined : String(k)
}

function wrapRenderItem(orig: any) {
	if (typeof orig !== 'function') return orig
	let w = renderCache.get(orig)
	if (!w) {
		w = function (this: unknown, info: any) {
			const el = orig.apply(this, arguments as any)
			try {
				if (!el || !active('lists')) return el
				// FlashList also calls renderItem for measuring and sticky headers
				if (info?.target && info.target !== 'Cell') return el
				return createElement(CaskCell, { key: keyOf(info) }, el)
			} catch (e) {
				report('lists', e)
				return el
			}
		}
		renderCache.set(orig, w)
	}
	return w
}

function wrapHandler(orig: any, before: () => void) {
	if (orig !== undefined && typeof orig !== 'function') return orig
	const base = orig ?? noop
	let w = handlerCache.get(base)
	if (!w || orig === undefined) {
		w = function (this: unknown) {
			before()
			return base.apply(this, arguments as any)
		}
		if (orig !== undefined) handlerCache.set(base, w)
	}
	return w
}

const begin = () => {
	dragging = true
}
const endDrag = () => {
	dragging = false
	until = Date.now() + 800
}
const settle = () => {
	until = 0
}

/**
 * Whether FastList's scroll position (shared value) changed recently. The server list doesn't pass scroll events to JS,
 * so whether it's scrolling is inferred from whether the position moved when new rows render
 */
const fastPos = new WeakMap<object, { pos: unknown; at: number }>()
function movedRecently(sv: any) {
	if (!sv || typeof sv !== 'object') return false
	let pos: unknown
	try {
		pos = typeof sv.get === 'function' ? sv.get() : sv.value
	} catch {
		return false
	}
	const st = fastPos.get(sv)
	if (!st) {
		fastPos.set(sv, { pos, at: 0 })
		return false
	}
	if (pos !== st.pos) {
		st.pos = pos
		st.at = Date.now()
	}
	return Date.now() - st.at < 600
}

const fastCache = new WeakMap<Function, WeakMap<object, Function>>()
const NO_SV = {}
const REVEAL = {}

/** Discord FastList (server list etc.): renderItem(section, row, …) */
function wrapFastRenderItem(orig: any, sv: any, reveal: boolean) {
	if (typeof orig !== 'function') return orig
	const svKey = sv && typeof sv === 'object' ? sv : reveal ? REVEAL : NO_SV
	let bySv = fastCache.get(orig)
	if (!bySv) {
		bySv = new WeakMap()
		fastCache.set(orig, bySv)
	}
	let w = bySv.get(svKey)
	if (!w) {
		w = function (this: unknown, section: any, row: any) {
			let el: any
			try {
				el = orig.apply(this, arguments as any)
			} catch (e) {
				// Discord's row rendering sometimes fails on its own (lists inside sheets). Rethrowing would turn the whole screen into an error screen, so only that row is left empty
				report('lists', e)
				return null
			}
			try {
				if (!el || !active('lists')) return el
				return createElement(
					CaskCell,
					{
						key: `${section}:${row}`,
						scrolled: movedRecently(sv),
						reveal,
						index: typeof row === 'number' ? row : 0,
					},
					el,
				)
			} catch (e) {
				report('lists', e)
				return el
			}
		}
		bySv.set(svKey, w)
	}
	return w
}

/** Left server list */
const GUILDS_BAR = 'guilds-bar-fast-list'

/** Treated as scrolling while scroll events keep coming (FastList may not pass drag start/end events) */
const scrolled = () => {
	until = Math.max(until, Date.now() + 250)
}

function patchFastList(type: any) {
	if (!type) return
	status.found['list:FastList'] = true
	return beforeJSX(type, (args: any[]) => {
		try {
			const props = args[1]
			if (!props?.renderItem || !active('lists')) return args as any
			return [
				args[0],
				{
					...props,
					renderItem: wrapFastRenderItem(
						props.renderItem,
						props.scrollPosValue,
						props.nativeID === GUILDS_BAR,
					),
					onScroll:
						typeof props.onScroll === 'function' || props.onScroll === undefined
							? wrapHandler(props.onScroll, scrolled)
							: props.onScroll,
					onScrollBeginDrag: wrapHandler(props.onScrollBeginDrag, begin),
					onScrollEndDrag: wrapHandler(props.onScrollEndDrag, endDrag),
					onMomentumScrollEnd: wrapHandler(props.onMomentumScrollEnd, settle),
				},
				...args.slice(2),
			] as any
		} catch (e) {
			report('lists', e)
			return args as any
		}
	})
}

function patchListType(type: any, name: string) {
	if (!type) return
	status.found[`list:${name}`] = true
	return beforeJSX(type, (args: any[]) => {
		try {
			const props = args[1]
			if (!props?.renderItem || !active('lists')) return args as any
			return [
				args[0],
				{
					...props,
					renderItem: wrapRenderItem(props.renderItem),
					onScrollBeginDrag: wrapHandler(props.onScrollBeginDrag, begin),
					onScrollEndDrag: wrapHandler(props.onScrollEndDrag, endDrag),
					onMomentumScrollEnd: wrapHandler(props.onMomentumScrollEnd, settle),
				},
				...args.slice(2),
			] as any
		} catch (e) {
			report('lists', e)
			return args as any
		}
	})
}

export function patchLists(cleanup: (...fns: Array<() => unknown>) => void) {
	const un = patchListType((RN as any).VirtualizedList, 'VirtualizedList')
	if (un) cleanup(un)
	const done = new Set<any>()
	for (const name of ['FlashList', 'LegendList']) {
		cleanup(
			getModules(
				withProps(name) as any,
				(mod: any) => {
					const type = mod?.[name]
					if (!type || done.has(type)) return
					done.add(type)
					const u = patchListType(type, name)
					if (u) cleanup(u)
				},
				{ max: 3 } as any,
			) as any,
		)
	}
	cleanup(
		getModules(
			withProps('AnimatedFastList', 'FastListComputer') as any,
			(mod: any) => {
				const type = mod?.default
				if (!type || done.has(type)) return
				done.add(type)
				const u = patchFastList(type)
				if (u) cleanup(u)
			},
			{ max: 1 } as any,
		) as any,
	)
}
