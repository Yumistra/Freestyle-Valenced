import { Dispatcher } from '@valenced/discord/common/flux'
import { Stores } from '@valenced/discord/flux'
import { getModuleWithImportedPath } from '@valenced/discord/utils/modules/finders'
import { instead } from '@valenced/patcher'
import { beforeJSX } from '@valenced/react/jsx-runtime'
import { createElement, useEffect, useRef, useState } from 'react'
import { Animated, Dimensions, Easing, LayoutAnimation } from 'react-native'
import {
	applyMove,
	decodeEasing,
	easingFrom,
	effectOf,
	exitPoseOf,
	isCustomEasing,
	springFor,
	zetaOf,
	type Normalized,
} from '../effects'
import { partsFor } from '../interpolate'
import { nativeGuildOut } from '../native'
import { hideCollapsing, markExpanded, restoreCollapsed } from './channels'
import { active, report, status, type ModuleSettings } from '../settings'

/**
 * Discord re-renders the list without animation for channel category collapse/expand and server switching.
 * Setting a LayoutAnimation when the Flux action causing it passes through
 * makes rows appearing, disappearing and shifting on the very next render animate smoothly.
 * (Corresponds to BetterDiscord's Channel List module)
 *
 * For server switching the list cells are recycled so LayoutAnimation has no effect. Instead the whole channel list
 * (RedesignChannelList) is wrapped in an Animated.View and the effect plays when the selected server changes.
 * (BetterDiscord's Servers module)
 *
 * Old list exit effect: when the server switch action (CHANNEL_SELECT) passes, we first tell native
 * "snapshot the current list and cover it" before the action. Native snapshots before JS renders the new list, so the old list is captured;
 * that snapshot is cleared with the exit effect while the new list appears beneath it.
 * (Holding the action makes Discord loop forever trying to sync selection state, so we don't hold it)
 */

/** Server channel list, DM list */
const LIST_PATHS = [
	'modules/channel_list_v2/native/RedesignChannelList.tsx',
	'modules/main_tabs_v2/native/tabs/messages/MessagesFastestList.tsx',
]
/** If wrapping fails, fall back to LayoutAnimation */
let wrapped = false
/** Last seen server (so changes are detected even if the channel list is recreated per server) */
let seenGuild: string | null | undefined

const guildStore = () => (Stores as any).SelectedGuildStore

function currentGuild(): string | null | undefined {
	try {
		return guildStore()?.getGuildId?.() ?? null
	} catch {
		return undefined
	}
}

function play(value: Animated.Value, m: ModuleSettings, done?: () => void) {
	value.setValue(0)
	const run =
		m.easing === 'spring'
			? Animated.spring(value, {
					toValue: 1,
					...springFor(m.duration, 0.7),
					useNativeDriver: true,
				} as any)
			: Animated.timing(value, {
					toValue: 1,
					duration: m.duration,
					easing: easingFrom(Easing, m.easing),
					useNativeDriver: true,
				})
	run.start(() => done?.())
	status.layouts++
}

interface Instance {
	nativeId: string
	kind: 'guild' | 'dm'
}
const instances = new Set<Instance>()
let instanceSeq = 0

/**
 * Vertical direction of this server switch. 1 = to a server above (moves up: old list goes up, new list comes from below),
 * -1 = to a server below (moves down). Effects are described as "upward", so -1 flips only the vertical axis
 */
let switchSign = 1

/** Order in the server list (DMs = top) */
function orderOf(id: string | null): number | undefined {
	if (id === null) return -1
	try {
		const ids: string[] | undefined = (
			Stores as any
		).SortedGuildStore?.getFlattenedGuildIds?.()
		const i = ids?.indexOf(id) ?? -1
		return i >= 0 ? i : undefined
	} catch {
		return undefined
	}
}

function signFor(from: string | null, to: string | null) {
	const a = orderOf(from)
	const b = orderOf(to)
	if (a === undefined || b === undefined || a === b) return 1
	return b < a ? 1 : -1
}

function vertical(h: Normalized, m: ModuleSettings): Normalized {
	if (switchSign > 0 || m.follow === false) return h
	return { ...h, ty: -h.ty, tyH: -h.tyH, rx: -h.rx }
}

function enterPose(m: ModuleSettings, W: number, H: number) {
	return vertical(
		applyMove(
			effectOf('servers', m.effect).hidden,
			{ direction: m.direction, position: m.position },
			W,
			H,
		),
		m,
	)
}

function exitPose(m: ModuleSettings, W: number, H: number) {
	return vertical(
		exitPoseOf(
			'servers',
			m.effect,
			m.exit,
			{ direction: m.direction, position: m.position },
			W,
			H,
		),
		m,
	)
}

function GuildSwitch({
	__type,
	__props,
	__kind,
}: {
	__type: any
	__props: any
	__kind: 'guild' | 'dm'
}) {
	const [value] = useState(() => new Animated.Value(1))
	const [busy, setBusy] = useState(false)
	const [nativeId] = useState(() => `better-animations-guild-${instanceSeq++}`)
	const last = useRef<string | null | undefined>(undefined)
	const [run, setRun] = useState(0)
	useEffect(() => {
		if (!run) return
		const m = active('servers')
		if (!m || m.effect === 'none') {
			value.setValue(1)
			setBusy(false)
			return
		}
		play(value, m, () => setBusy(false))
	}, [run])
	useEffect(() => {
		const inst: Instance = { nativeId, kind: __kind }
		instances.add(inst)
		const check = () => {
			const g = currentGuild()
			if (g === undefined || g === last.current) return
			const changed =
				last.current !== undefined ||
				(seenGuild !== undefined && seenGuild !== g)
			last.current = g
			seenGuild = g
			const m = active('servers')
			if (changed && m && m.effect !== 'none') {
				// Start moving after re-rendering in the new direction (hidden until then)
				value.setValue(0)
				setBusy(true)
				setRun(n => n + 1)
			}
		}
		check()
		const store = guildStore()
		store?.addChangeListener?.(check)
		return () => {
			instances.delete(inst)
			store?.removeChangeListener?.(check)
		}
	}, [])
	const m = active('servers')
	let style: any = { flex: 1 }
	if (m && m.effect !== 'none') {
		const { width, height } = Dimensions.get('window')
		const h = enterPose(m, width, height)
		const parts = partsFor(value, h, width, height, undefined)
		style = [
			{ flex: 1 },
			{
				transform: parts.transform,
				...(parts.opacity ? { opacity: parts.opacity } : {}),
			},
		]
	}
	return createElement(
		Animated.View,
		{
			style,
			nativeID: nativeId,
			collapsable: false,
			renderToHardwareTextureAndroid: busy,
		},
		createElement(__type, __props),
	)
}

// ── Sending the old list out ──────────────────────────────────────────────

/** For a server-changing action, tell native (before the action) to snapshot the old list and clear it */
function guildOut(action: any) {
	const type = action?.type
	if (
		(type !== 'CHANNEL_SELECT' && type !== 'GUILD_SELECT') ||
		!action ||
		!('guildId' in action)
	)
		return
	const next = action.guildId ?? null
	const cur = currentGuild()
	if (cur === undefined || next === cur) return
	switchSign = signFor(cur, next)
	if (!instances.size) return
	const m = active('servers')
	if (!m || m.effect === 'none') return
	const { width, height } = Dimensions.get('window')
	const pose = exitPose(m, width, height)
	const all = [...instances]
	const visible = all.filter(i => i.kind === (cur === null ? 'dm' : 'guild'))
	const ids = [...visible, ...all.filter(i => !visible.includes(i))].map(
		i => i.nativeId,
	)
	nativeGuildOut({
		ids,
		pose,
		duration: m.duration,
		easing: m.easing,
		position: m.position ?? 'auto',
		deadline: Date.now() + 400,
	}).then(r => {
		if (r === 'ok') status.layouts++
		else if (r !== 'noview' && r !== 'nonative')
			report('servers', `native ${r}`)
	})
}

export function patchServerSwitch(
	cleanup: (...fns: Array<() => unknown>) => void,
) {
	const done = new Set<any>()
	for (const path of LIST_PATHS) {
		cleanup(
			getModuleWithImportedPath(path, (exports: any) => {
				const List = exports?.default ?? exports
				if (!List || done.has(List)) return
				done.add(List)
				wrapped = true
				status.found.servers = true
				cleanup(
					beforeJSX(List, (args: any[]) => {
						try {
							if (!active('servers')) return args as any
							const kind = path.includes('MessagesFastestList') ? 'dm' : 'guild'
							// If another plugin wrapped the list with a column beside it (the Server Folders column), leave that column and move only the inner list
							const outer = args[0] as any
							if (outer?.__innerList && args[1]?.__type) {
								const inner = args[1]
								return [
									outer,
									{
										...inner,
										__type: GuildSwitch,
										__props: {
											__type: inner.__type,
											__props: inner.__props,
											__kind: kind,
										},
									},
									...args.slice(2),
								] as any
							}
							return [
								GuildSwitch,
								{ __type: args[0], __props: args[1], __kind: kind },
								...args.slice(2),
							] as any
						} catch (e) {
							report('servers', e)
							return args as any
						}
					}),
				)
			}) as any,
		)
	}
}

const COLLAPSE = new Set([
	'CATEGORY_COLLAPSE',
	'CATEGORY_EXPAND',
	'CATEGORY_COLLAPSE_ALL',
	'CATEGORY_EXPAND_ALL',
])

function animFor(easing: string): any {
	if (easing === 'spring' || zetaOf(easing) < 1)
		return {
			type: 'spring',
			springDamping: Math.max(
				0.2,
				Math.min(1, easing === 'spring' ? 0.7 : zetaOf(easing) + 0.2),
			),
		}
	if (easing === 'linear') return { type: 'linear' }
	if (easing === 'smooth') return { type: 'easeInEaseOut' }
	if (isCustomEasing(easing)) {
		const c = decodeEasing(easing)
		if (c.type === 'linear' || c.type === 'steps') return { type: 'linear' }
		return {
			type:
				c.bezier === 'in'
					? 'easeIn'
					: c.bezier === 'inOut'
						? 'easeInEaseOut'
						: 'easeOut',
		}
	}
	return { type: 'easeOut' }
}

export function layoutConfigFor(m: ModuleSettings, rowsHandled = false) {
	const anim = animFor(m.easing)
	const property = m.effect === 'scale' ? 'scaleXY' : 'opacity'
	// Rows appearing and disappearing are handled by ChannelRow, so here only the remaining rows shifting
	if (rowsHandled) return { duration: m.duration, update: anim }
	return {
		duration: m.duration,
		create: { ...anim, property },
		update: anim,
		delete: { ...anim, property },
	}
}

let lastGuild: string | null | undefined

function onAction(action: any) {
	const type = action?.type
	if (!type) return
	if (COLLAPSE.has(type)) {
		const m = active('channelList')
		if (!m) return
		if (type === 'CATEGORY_EXPAND' || type === 'CATEGORY_EXPAND_ALL')
			markExpanded(
				type === 'CATEGORY_EXPAND' ? categoryIdOf(action) : undefined,
			)
		LayoutAnimation.configureNext(layoutConfigFor(m, true) as any)
		status.layouts++
	} else if (
		!wrapped &&
		(type === 'CHANNEL_SELECT' || type === 'GUILD_SELECT')
	) {
		const guild = action.guildId ?? null
		const first = lastGuild === undefined
		if (guild === lastGuild) return
		lastGuild = guild
		const m = active('servers')
		if (!m || first) return
		LayoutAnimation.configureNext(layoutConfigFor(m) as any)
		status.layouts++
	}
}

function categoryIdOf(action: any): string | undefined {
	const id = action?.id ?? action?.categoryId ?? action?.channelId
	return id == null ? undefined : String(id)
}

/** Collapse: make the rows disappear first and defer the real action meanwhile. Delay (ms) */
function collapseDelay(action: any) {
	const type = action?.type
	if (
		action?.__betterAnimations ||
		(type !== 'CATEGORY_COLLAPSE' && type !== 'CATEGORY_COLLAPSE_ALL')
	)
		return 0
	const m = active('channelList')
	if (!m) return 0
	return hideCollapsing(
		type === 'CATEGORY_COLLAPSE' ? categoryIdOf(action) : undefined,
		m,
	)
}

export function patchLayout() {
	const D: any = Dispatcher
	if (typeof D?.dispatch !== 'function') throw new Error('Dispatcher not found')
	status.found.layout = true
	return instead(
		D,
		'dispatch',
		function (this: unknown, args: any[], orig: (...a: any[]) => any) {
			let wait = 0
			try {
				if (!args[0]?.__betterAnimations) guildOut(args[0])
				wait = collapseDelay(args[0])
			} catch (e) {
				report('layout', e)
			}
			if (wait > 0) {
				const self = this
				return new Promise(resolve => {
					setTimeout(() => {
						try {
							onAction(args[0])
						} catch (e) {
							report('layout', e)
						}
						const out = orig.apply(self, args)
						try {
							const m = active('channelList')
							if (m) restoreCollapsed(m)
						} catch (e) {
							report('layout', e)
						}
						resolve(out)
					}, wait)
				})
			}
			try {
				onAction(args[0])
			} catch (e) {
				report('layout', e)
			}
			return orig.apply(this, args)
		},
	)
}
