import { Stores } from '@valenced/discord/flux'
import { getModules } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'
import { createElement, useEffect, useState } from 'react'
import { Animated, Easing } from 'react-native'
import { applyMove, easingFrom, effectOf, springFor } from '../effects'
import { partsFor } from '../interpolate'
import { active, report, status, type ModuleSettings } from '../settings'

/**
 * Channel list category collapse/expand (BetterDiscord's Channel List).
 *
 * The channel list recycles rows, so LayoutAnimation alone doesn't show rows appearing and disappearing.
 * So we wrap the result of renderChannelListItem (which draws channel rows) in our ChannelRow.
 *  - Expanding: rows of the category just expanded appear one after another as they render.
 *  - Collapsing: hold the collapse action briefly, fade out that category's rows first, then actually collapse.
 *    (Selected and unread channels stay after collapsing, so they are left alone)
 */

interface Row {
	parent: string | null
	stays(): boolean
	hide(m: ModuleSettings): void
	show(m: ModuleSettings): void
	hidden: boolean
}

const rows = new Set<Row>()
const expandedAt = new Map<string, number>()
const ALL = '*'

export function markExpanded(categoryId: string | undefined) {
	expandedAt.set(categoryId ?? ALL, Date.now())
}

/** Fades out the rows that will collapse and returns how long to wait (ms). 0 collapses immediately */
export function hideCollapsing(
	categoryId: string | undefined,
	m: ModuleSettings,
) {
	let n = 0
	for (const row of rows) {
		if (!row.parent || (categoryId && row.parent !== categoryId)) continue
		if (row.stays()) continue
		row.hide(m)
		n++
	}
	return n ? Math.min(600, Math.round(m.duration * 0.8)) : 0
}

/**
 * Makes rows that are still in the list after collapsing visible again.
 * Discord keeps the selected channel, unread channels, the joined voice channel and so on after collapsing;
 * this is a safety net so rows we didn't anticipate don't get stuck transparent.
 */
export function restoreCollapsed(m: ModuleSettings) {
	const check = () => {
		for (const row of rows) if (row.hidden) row.show(m)
	}
	// Discord removes rows on the next render after the action, so wait a bit and then handle only the remaining rows
	setTimeout(check, 160)
	setTimeout(check, 600)
}

function justExpanded(parent: string | null) {
	if (!parent) return false
	const t = Math.max(expandedAt.get(parent) ?? 0, expandedAt.get(ALL) ?? 0)
	return Date.now() - t < 700
}

function staysVisible(
	id: string,
	guildId: string | undefined,
	selected: boolean,
) {
	if (selected) return true
	try {
		const s: any = Stores
		// The value from render may be stale, so check the currently selected channel again
		if (s.SelectedChannelStore?.getChannelId?.() === id) return true
		if (s.SelectedChannelStore?.getVoiceChannelId?.() === id) return true
		const unread = s.ReadStateStore?.hasUnread?.(id)
		const muted = guildId
			? s.UserGuildSettingsStore?.isChannelMuted?.(guildId, id)
			: false
		return !!unread && !muted
	} catch {
		return false
	}
}

function run(value: Animated.Value, to: number, m: ModuleSettings, delay = 0) {
	const anim =
		m.easing === 'spring'
			? Animated.spring(value, {
					toValue: to,
					...springFor(m.duration, 0.7),
					useNativeDriver: true,
				} as any)
			: Animated.timing(value, {
					toValue: to,
					duration: m.duration,
					easing: easingFrom(Easing, m.easing),
					useNativeDriver: true,
				})
	;(delay ? Animated.sequence([Animated.delay(delay), anim]) : anim).start()
}

function ChannelRow({
	id,
	parent,
	guildId,
	selected,
	index,
	children,
}: {
	id: string
	parent: string | null
	guildId?: string
	selected: boolean
	index: number
	children: any
}) {
	const [state] = useState(() => {
		const enter = !!active('channelList') && justExpanded(parent)
		return { enter, value: new Animated.Value(enter ? 0 : 1), selected }
	})
	// Always use the latest value so a channel selected after the first render is known when collapsing
	state.selected = selected
	useEffect(() => {
		const row: Row = {
			parent,
			hidden: false,
			stays: () => staysVisible(id, guildId, state.selected),
			hide: m => {
				row.hidden = true
				run(state.value, 0, m)
			},
			show: m => {
				row.hidden = false
				run(state.value, 1, m)
			},
		}
		rows.add(row)
		const m = active('channelList')
		if (state.enter && m) {
			run(state.value, 1, m, Math.min(Math.max(0, index) * 18, 180))
			status.layouts++
		}
		return () => {
			rows.delete(row)
		}
	}, [])
	const m = active('channelList')
	if (!m) return children
	const h = applyMove(
		effectOf('channelList', m.effect).hidden,
		undefined,
		300,
		40,
	)
	const parts = partsFor(state.value, h, 300, 40, undefined)
	const style: any = { transform: parts.transform }
	if (parts.opacity) style.opacity = parts.opacity
	return createElement(Animated.View, { style }, children)
}

export function patchChannelRows(
	cleanup: (...fns: Array<() => unknown>) => void,
) {
	const done = new Set<any>()
	cleanup(
		getModules(
			withProps('renderChannelListItem', 'getChannelListItemSize') as any,
			(mod: any) => {
				if (!mod || done.has(mod)) return
				done.add(mod)
				status.found.channelRows = true
				cleanup(
					instead(
						mod,
						'renderChannelListItem',
						function (this: unknown, args: any[], orig: (...a: any[]) => any) {
							const el = orig.apply(this, args)
							try {
								if (!el || !active('channelList')) return el
								const a = args[0]
								let ch: any
								try {
									ch = a?.guildChannels?.getChannelFromSectionRow?.(
										a.section,
										a.row,
									)?.channel?.record
								} catch {
									// Rows that aren't channels (server menu rows like events and boosts)
									return el
								}
								if (!ch?.id) return el
								return createElement(
									ChannelRow,
									{
										key: ch.id,
										id: ch.id,
										parent: ch.parent_id ?? null,
										guildId: a.guild?.id,
										selected: a.selectedChannelId === ch.id,
										index: a.row ?? 0,
									},
									el,
								)
							} catch (e) {
								report('channelRows', e)
								return el
							}
						},
					),
				)
			},
			{ max: 3 } as any,
		) as any,
	)
}
