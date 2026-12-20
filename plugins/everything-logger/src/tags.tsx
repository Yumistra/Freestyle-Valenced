import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import { lookupGeneratedIconComponent } from '@valenced/utils/discord'
import { iconComponent } from './icons'
import { useState } from 'react'
import {
	Image,
	LayoutAnimation,
	Pressable,
	TextInput as RNTextInput,
	View,
} from 'react-native'
import { ChipRow, dayMs, DM, palette, toggle, type Item } from './logs'
import { version } from './store'

/**
 * Tags are computed once per item per group (the filter panel looks at every group of every item on each render).
 * Recomputed when the log changes (version)
 */
let tagCache = new WeakMap<object, Map<string, Tag[]>>()
let tagVer = -1
export function tagsOf<T>(g: Group<T>, x: T): Tag[] {
	if (tagVer !== version()) {
		tagVer = version()
		tagCache = new WeakMap()
	}
	if (typeof x !== 'object' || x === null) return g.of(x)
	let m = tagCache.get(x as any)
	if (!m) tagCache.set(x as any, (m = new Map()))
	let t = m.get(g.key)
	if (!t) m.set(g.key, (t = g.of(x)))
	return t
}

/**
 * Tag filters for the log viewer (like the message tab's filters).
 * Each Group returns the tags a record has, and records are filtered by the selected tags.
 * "Or" within a group, "and" across groups. Counts are after applying selections from other groups.
 */
export interface Tag {
	v: string
	label: string
	img?: string
}
export interface Group<T> {
	key: string
	title: string
	/** Prefix shown before the pill in the search field (e.g. "emoji") */
	pill: string
	of(x: T): Tag[]
}
export type Selected = Record<string, string[]>

const S = () => Stores as any
const DAY = 86400_000

// ── Tags shared by several tabs ─────────────────────────────────────────────
/** When: today, yesterday, last 7 days, last 30 days, older (overlapping: today also counts as last 7 days) */
export function whenTags(t: number): Tag[] {
	const today = new Date()
	today.setHours(0, 0, 0, 0)
	const start = today.getTime()
	const out: Tag[] = []
	if (t >= start) out.push({ v: 'today', label: 'Today' })
	else if (t >= start - DAY) out.push({ v: 'yesterday', label: 'Yesterday' })
	if (t >= start - 6 * DAY) out.push({ v: '7d', label: 'Last 7 days' })
	if (t >= start - 29 * DAY) out.push({ v: '30d', label: 'Last 30 days' })
	else out.push({ v: 'older', label: 'Older' })
	// Time of day: night, morning, afternoon, evening
	const h = new Date(t).getHours()
	out.push(
		h < 6
			? { v: 'night', label: 'Night (0-6)' }
			: h < 12
				? { v: 'morning', label: 'Morning (6-12)' }
				: h < 18
					? { v: 'afternoon', label: 'Afternoon (12-18)' }
					: { v: 'evening', label: 'Evening (18-24)' },
	)
	return out
}

/** Server or DM */
export function placeTag(c: string, g?: string): Tag[] {
	let guild = g
	try {
		guild = guild ?? S().ChannelStore?.getChannel?.(c)?.guild_id ?? undefined
	} catch {}
	if (!guild) return [{ v: DM, label: 'DMs' }]
	let gs: any
	try {
		gs = S().GuildStore?.getGuild?.(guild)
	} catch {}
	return [
		{
			v: String(guild),
			label: gs?.name ?? 'Server',
			img: gs?.icon
				? `https://cdn.discordapp.com/icons/${guild}/${gs.icon}.png?size=64`
				: undefined,
		},
	]
}

/** Channel */
export function channelTag(c: string, fallback?: string): Tag[] {
	let ch: any
	try {
		ch = S().ChannelStore?.getChannel?.(c)
	} catch {}
	const label = ch?.name
		? `#${ch.name}`
		: ch
			? 'DM'
			: fallback
				? `#${fallback}`
				: c
	return [{ v: String(c), label }]
}

/** Person (name, avatar) */
export function userTag(id: string | undefined, u: any): Tag[] {
	if (!id) return []
	const name = u?.globalName ?? u?.global_name ?? u?.username ?? 'Unknown'
	const img = u?.avatar
		? `https://cdn.discordapp.com/avatars/${id}/${u.avatar}.png?size=64`
		: undefined
	return [{ v: String(id), label: name, img }]
}

/** Relationship: friend, blocked, bot etc. */
export function relationTags(id: string | undefined, u: any): Tag[] {
	if (!id) return []
	const out: Tag[] = []
	try {
		const R = S().RelationshipStore
		if (R?.isFriend?.(id)) out.push({ v: 'friend', label: 'Friends' })
		else out.push({ v: 'notfriend', label: 'Not friends' })
		if (R?.isBlocked?.(id)) out.push({ v: 'blocked', label: 'Blocked' })
	} catch {}
	if (u?.bot) out.push({ v: 'bot', label: 'Bots' })
	try {
		if (String(S().UserStore?.getCurrentUser?.()?.id) === String(id))
			out.push({ v: 'me', label: 'Me' })
	} catch {}
	return out
}

// ── Filtering ──────────────────────────────────────────────────────────────
function has<T>(x: T, g: Group<T>, picked: string[]) {
	if (!picked?.length) return true
	const tags = tagsOf(g, x)
	return tags.some(t => picked.includes(t.v))
}

export function dateOk(t: number, from?: string, to?: string) {
	const a = dayMs(from)
	const b = dayMs(to, true)
	return (a === undefined || t >= a) && (b === undefined || t < b)
}

/** Filters by the selected tags (excluding the skip group) */
export function applyTags<T>(
	items: T[],
	groups: Group<T>[],
	sel: Selected,
	skip?: string,
) {
	const on = groups.filter(g => g.key !== skip && sel[g.key]?.length)
	if (!on.length) return items
	return items.filter(x => on.every(g => has(x, g, sel[g.key])))
}

/** Selectable tags and counts for one group (after applying other groups' selections, most first; selected ones kept even at 0) */
export function tagCounts<T>(
	items: T[],
	groups: Group<T>[],
	sel: Selected,
	key: string,
	limit = 60,
): Item[] {
	const g = groups.find(x => x.key === key)
	if (!g) return []
	const pool = applyTags(items, groups, sel, key)
	const m = new Map<string, Item>()
	for (const x of pool)
		for (const t of tagsOf(g, x)) {
			const it = m.get(t.v)
			if (it) it.n++
			else m.set(t.v, { v: t.v, label: t.label, img: t.img, n: 1 })
		}
	for (const v of sel[key] ?? [])
		if (!m.has(v)) m.set(v, { v, label: labelOf(items, g, v), n: 0 })
	return [...m.values()].sort((a, b) => b.n - a.n).slice(0, limit)
}

function labelOf<T>(items: T[], g: Group<T>, v: string) {
	for (const x of items) {
		const t = tagsOf(g, x).find(t => t.v === v)
		if (t) return t.label
	}
	return v
}

export const selectedCount = (sel: Selected) =>
	Object.values(sel).reduce((n, l) => n + (l?.length ?? 0), 0)

// ── UI ────────────────────────────────────────────────────────────────
/** Search field: selected tags appear as pills (tap to remove), with a filter button (selected count) on the right */
export function TagSearchBox<T>({
	value,
	onChange,
	placeholder,
	items,
	groups,
	sel,
	setSel,
	open,
	setOpen,
	dates,
}: {
	value: string
	onChange(v: string): void
	placeholder: string
	items: T[]
	groups: Group<T>[]
	sel: Selected
	setSel(s: Selected): void
	open: boolean
	setOpen(v: boolean): void
	dates: number
}) {
	const { Text } = Design as any
	const P = palette()
	const SearchIcon: any = lookupGeneratedIconComponent(
		'MagnifyingGlassIcon' as any,
	)
	const XIcon: any =
		lookupGeneratedIconComponent('XSmallIcon' as any) ??
		lookupGeneratedIconComponent('CloseSmallIcon' as any)
	const [focused, setFocused] = useState(false)
	const anim = () =>
		LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut)
	const pills: Array<{
		key: string
		label: string
		img?: string
		drop(): void
	}> = []
	for (const g of groups)
		for (const v of sel[g.key] ?? []) {
			let tag: Tag | undefined
			for (const x of items) {
				tag = tagsOf(g, x).find(t => t.v === v)
				if (tag) break
			}
			pills.push({
				key: g.key + v,
				label: `${g.pill}: ${tag?.label ?? v}`,
				img: tag?.img,
				drop: () =>
					setSel({ ...sel, [g.key]: (sel[g.key] ?? []).filter(x => x !== v) }),
			})
		}
	const active = selectedCount(sel) + dates
	return (
		<View style={{ flexDirection: 'row', alignItems: 'center' }}>
			<View
				style={{
					flex: 1,
					minHeight: 44,
					flexDirection: 'row',
					flexWrap: 'wrap',
					alignItems: 'center',
					paddingVertical: 4,
					paddingLeft: 10,
					paddingRight: 6,
					borderRadius: 12,
					backgroundColor: P.input,
					borderWidth: 1,
					borderColor: focused ? P.brand : 'transparent',
				}}
			>
				{SearchIcon ? (
					<SearchIcon size="sm" color={P.muted} style={{ marginRight: 6 }} />
				) : null}
				{pills.map(pl => (
					<Pressable
						key={pl.key}
						onPress={() => (anim(), pl.drop())}
						style={{
							flexDirection: 'row',
							alignItems: 'center',
							height: 26,
							marginVertical: 3,
							marginRight: 6,
							paddingLeft: pl.img ? 3 : 10,
							paddingRight: 6,
							borderRadius: 13,
							backgroundColor: P.brandSoft,
						}}
					>
						{pl.img ? (
							<Image
								source={{ uri: pl.img }}
								style={{
									width: 20,
									height: 20,
									borderRadius: 10,
									marginRight: 5,
								}}
							/>
						) : null}
						<Text
							variant="text-sm/medium"
							numberOfLines={1}
							style={{ color: P.text, maxWidth: 160 }}
						>
							{pl.label}
						</Text>
						{XIcon ? (
							<XIcon size="xs" color={P.muted} style={{ marginLeft: 3 }} />
						) : (
							<Text
								variant="text-sm/bold"
								style={{ color: P.muted, marginLeft: 4 }}
							>
								×
							</Text>
						)}
					</Pressable>
				))}
				<RNTextInput
					value={value}
					placeholder={pills.length ? '' : placeholder}
					placeholderTextColor={P.muted}
					onChangeText={onChange}
					onFocus={() => setFocused(true)}
					onBlur={() => setFocused(false)}
					onKeyPress={(ev: any) => {
						if (
							ev?.nativeEvent?.key === 'Backspace' &&
							!value &&
							pills.length
						) {
							anim()
							pills[pills.length - 1].drop()
						}
					}}
					autoCorrect={false}
					autoCapitalize="none"
					returnKeyType="search"
					style={{
						flexGrow: 1,
						minWidth: 90,
						paddingVertical: 6,
						fontSize: 16,
						color: P.text,
					}}
				/>
				{value || pills.length ? (
					<Pressable
						onPress={() => (anim(), onChange(''), setSel({}))}
						hitSlop={8}
						style={{ padding: 4 }}
					>
						{XIcon ? (
							<XIcon size="sm" color={P.muted} />
						) : (
							<Text variant="text-md/bold" style={{ color: P.muted }}>
								×
							</Text>
						)}
					</Pressable>
				) : null}
			</View>
			<Pressable
				accessibilityLabel="filters"
				onPress={() => (anim(), setOpen(!open))}
				hitSlop={8}
				style={{
					marginLeft: 8,
					width: 44,
					height: 44,
					borderRadius: 12,
					alignItems: 'center',
					justifyContent: 'center',
					backgroundColor: open || active ? P.brandSoft : P.input,
				}}
			>
				{(() => {
					const C = iconComponent('FiltersHorizontalIcon')
					return C ? <C size="md" color={P.text} /> : null
				})()}
				{active ? (
					<View
						style={{
							position: 'absolute',
							top: 4,
							right: 4,
							minWidth: 16,
							height: 16,
							borderRadius: 8,
							paddingHorizontal: 4,
							backgroundColor: P.brand,
							alignItems: 'center',
							justifyContent: 'center',
						}}
					>
						<Text variant="text-xs/bold" style={{ color: P.onBrand }}>
							{String(active)}
						</Text>
					</View>
				) : null}
			</Pressable>
		</View>
	)
}

/** Filter board: a tag row per group, dates below */
export function TagPanel<T>({
	items,
	groups,
	sel,
	setSel,
	from,
	to,
	setDates,
}: {
	items: T[]
	groups: Group<T>[]
	sel: Selected
	setSel(s: Selected): void
	from?: string
	to?: string
	setDates(from?: string, to?: string): void
}) {
	const { Text } = Design as any
	const P = palette()
	const anim = () =>
		LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut)
	const active = selectedCount(sel) + (from ? 1 : 0) + (to ? 1 : 0)
	return (
		<View
			style={{
				marginTop: 10,
				padding: 12,
				paddingTop: 2,
				borderRadius: 12,
				backgroundColor: P.surface,
			}}
		>
			{groups.map(g => (
				<ChipRow
					key={g.key}
					title={g.title}
					items={tagCounts(items, groups, sel, g.key)}
					selected={sel[g.key] ?? []}
					onToggle={v => (
						anim(), setSel({ ...sel, [g.key]: toggle(sel[g.key] ?? [], v) })
					)}
				/>
			))}
			<Text
				variant="text-xs/bold"
				style={{
					color: P.muted,
					marginTop: 10,
					marginBottom: 6,
					letterSpacing: 0.4,
				}}
			>
				DATE
			</Text>
			<View style={{ flexDirection: 'row', gap: 8 }}>
				{(['from', 'to'] as const).map(k => {
					const v = k === 'from' ? from : to
					return (
						<RNTextInput
							key={k}
							value={v ?? ''}
							onChangeText={(x: string) =>
								k === 'from' ? setDates(x, to) : setDates(from, x)
							}
							placeholder={k === 'from' ? 'From YYYY-MM-DD' : 'To YYYY-MM-DD'}
							placeholderTextColor={P.muted}
							keyboardType="numbers-and-punctuation"
							style={{
								flex: 1,
								height: 38,
								borderRadius: 10,
								paddingHorizontal: 10,
								backgroundColor: P.input,
								color: P.text,
								borderWidth: 1,
								borderColor:
									v && dayMs(v) === undefined ? P.danger : 'transparent',
							}}
						/>
					)
				})}
			</View>
			{active ? (
				<Pressable
					onPress={() => (anim(), setSel({}), setDates(undefined, undefined))}
					style={{ marginTop: 12, alignSelf: 'flex-start' }}
				>
					<Text variant="text-sm/semibold" style={{ color: P.link }}>
						Clear filters
					</Text>
				</Pressable>
			) : null}
		</View>
	)
}
