import {
	ActionSheetActionCreators,
	AlertActionCreators,
	ToastActionCreators,
} from '@valenced/discord/actions'
import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import {
	getModuleWithImportedPath,
	lookupModuleWithImportedPath,
	waitForModuleWithImportedPath,
} from '@valenced/discord/utils/modules/finders'
import { instead } from '@valenced/patcher'
import { lookupGeneratedIconComponent } from '@valenced/utils/discord'
import { memo, useCallback, useMemo, useRef, useState } from 'react'
import {
	Dimensions,
	FlatList,
	Image,
	Pressable,
	ScrollView,
	Text as RNText,
	View,
} from 'react-native'
import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { EMOJI_COLORS } from './colors'
import { EmojiTile } from './redesign'
import { settings, update } from './store'

/**
 * Adds an "Emoji" row at the top of the channel long-press sheet (ChannelLongPressActionSheet).
 * Tapping it opens the emoji picker (a plugin sheet) and the chosen emoji becomes that channel's icon (visible only to you).
 * For changed channels a "Reset emoji" row is added too.
 */

const SHEET = 'modules/channel/native/ChannelLongPressActionSheet.tsx'

const firstFn = (m: any, name: string) =>
	typeof m?.[name] === 'function'
		? m[name]
		: typeof m?.default === 'function'
			? m.default
			: undefined

function bindOne(
	cleanup: (...f: any[]) => void,
	path: string,
	set: (m: any) => void,
) {
	cleanup(
		getModuleWithImportedPath(path, (m: any) => {
			if (m) set(m)
			else
				cleanup(waitForModuleWithImportedPath(path, (x: any) => set(x)) as any)
		}) as any,
	)
}

/** Chosen emoji → stored text (unicode as is, server emoji as <:name:ID>) */
function emojiValue(e: any): string | undefined {
	if (!e) return
	if (e.id && /^\d+$/.test(String(e.id)))
		return `<${e.animated ? 'a' : ''}:${e.name ?? 'emoji'}:${e.id}>`
	return e.surrogates ?? e.optionallyDiverseSequence ?? undefined
}

let seq = 0
function toast(text: string) {
	try {
		;(ToastActionCreators as any).open(`bcl-${Date.now()}-${seq++}`, { text })
	} catch {}
}

const UNICODE = Object.keys(EMOJI_COLORS)

/** One cell of the emoji picker */
type Cell = { key: string; value: string; id?: string; text?: string }
/** One list row: a group title or a row of emojis */
type Row = { key: string; header?: string; cells?: Cell[] }
/** One button in the bottom bar (server icon or standard emoji category) */
type Tab = {
	key: string
	label: string
	icon?: string
	emoji?: string
	row: number
}

const SHEET_KEY = 'bcl-emoji-sheet'
const COLS = 8
const HEADER_H = 34

/** Standard emoji categories (starting positions in Unicode order) */
const CATEGORIES: Array<[string, string, string]> = [
	['People', '😀', '😀'],
	['Nature', '🐵', '🐶'],
	['Food', '🍇', '🍔'],
	['Travel', '🌍', '🚗'],
	['Activities', '🎃', '⚽'],
	['Objects', '👓', '💡'],
	['Symbols', '🏧', '❤️'],
	['Flags', '🏁', '🏳️'],
]

/** Server and emoji lists are built once instead of on every open */
let unicodeSections: Array<[string, string, Cell[]]> | undefined
function unicode() {
	if (unicodeSections) return unicodeSections
	const keys = Object.keys(EMOJI_COLORS)
	const starts = CATEGORIES.map(([, first]) => keys.indexOf(first))
	unicodeSections = CATEGORIES.map(([name, , icon], i) => {
		const from = Math.max(0, starts[i])
		const to =
			i + 1 < starts.length && starts[i + 1] > from
				? starts[i + 1]
				: keys.length
		return [
			name,
			icon,
			keys.slice(from, to).map(u => ({ key: u, value: u })),
		] as [string, string, Cell[]]
	}).filter(s => s[2].length)
	return unicodeSections
}

function guildSections(
	firstGuild?: string,
): Array<{ id: string; name: string; icon?: string; cells: Cell[] }> {
	const out: Array<{ id: string; name: string; icon?: string; cells: Cell[] }> =
		[]
	try {
		const S: any = Stores
		let ids: string[] =
			S.SortedGuildStore?.getFlattenedGuildIds?.() ??
			Object.keys(S.GuildStore?.getGuilds?.() ?? {})
		if (firstGuild) ids = [firstGuild, ...ids.filter(i => i !== firstGuild)]
		for (const id of ids) {
			const g = S.GuildStore?.getGuild?.(id)
			const cells: Cell[] = []
			for (const e of S.EmojiStore?.getGuildEmoji?.(id) ?? [])
				if (e?.id && e.available !== false)
					cells.push({
						key: e.id,
						id: e.id,
						text: String(e.name),
						value: `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>`,
					})
			if (!cells.length) continue
			out.push({
				id,
				name: g?.name ?? 'Server',
				icon: g?.icon
					? `https://cdn.discordapp.com/icons/${id}/${g.icon}.png?size=64`
					: undefined,
				cells,
			})
		}
	} catch {}
	return out
}

function chunk(cells: Cell[], prefix: string): Row[] {
	const rows: Row[] = []
	for (let i = 0; i < cells.length; i += COLS)
		rows.push({ key: `${prefix}-${i}`, cells: cells.slice(i, i + COLS) })
	return rows
}

/**
 * One row of emojis. A pressable per cell is heavy, so the whole row takes the touch and the cell is picked by the x position pressed.
 * Standard emojis are drawn one character each, server emojis one image each.
 */
const EmojiRow = memo(function EmojiRow({
	row,
	size,
	onPick,
}: {
	row: Row
	size: number
	onPick: (v: string) => void
}) {
	const { Text } = Design as any
	if (row.header)
		return (
			<View
				style={{
					height: HEADER_H,
					justifyContent: 'flex-end',
					paddingBottom: 6,
					paddingHorizontal: 4,
				}}
			>
				<Text variant="text-xs/semibold" color="text-muted" lineClamp={1}>
					{row.header.toUpperCase()}
				</Text>
			</View>
		)
	const cells = row.cells!
	const img = Math.round(size * 0.66)
	return (
		<Pressable
			onPress={(e: any) => {
				const i = Math.floor((e?.nativeEvent?.locationX ?? 0) / size)
				const c = cells[i]
				if (c) onPick(c.value)
			}}
			style={{ height: size }}
		>
			{/* Cells don't take touches, so the press position (locationX) is relative to the row */}
			<View pointerEvents="none" style={{ flexDirection: 'row', height: size }}>
				{cells.map(c =>
					c.id ? (
						<View
							key={c.key}
							style={{
								width: size,
								height: size,
								alignItems: 'center',
								justifyContent: 'center',
							}}
						>
							<Image
								source={{
									uri: `https://cdn.discordapp.com/emojis/${c.id}.png?size=48`,
								}}
								style={{ width: img, height: img }}
								resizeMode="contain"
								fadeDuration={0}
							/>
						</View>
					) : (
						<RNText
							key={c.key}
							allowFontScaling={false}
							style={{
								width: size,
								height: size,
								fontSize: size * 0.56,
								lineHeight: size,
								textAlign: 'center',
							}}
						>
							{c.value}
						</RNText>
					),
				)}
			</View>
		</Pressable>
	)
})

/** Bottom bar (server list, like Discord's emoji picker). Scrolls sideways; tapping shows only that server's emoji */
const TabBar = memo(function TabBar({
	tabs,
	active,
	onJump,
}: {
	tabs: Tab[]
	active: number
	onJump: (i: number) => void
}) {
	const { Text } = Design as any
	return (
		<ScrollView
			horizontal
			nestedScrollEnabled
			showsHorizontalScrollIndicator={false}
			keyboardShouldPersistTaps="handled"
			style={{
				flexGrow: 0,
				borderTopWidth: 1,
				borderTopColor: 'rgba(128,128,128,0.25)',
			}}
			contentContainerStyle={{ paddingHorizontal: 4, paddingTop: 8, gap: 4 }}
		>
			{tabs.map((t, i) => (
				<Pressable
					key={t.key}
					accessibilityLabel={t.label}
					onPress={() => onJump(i)}
					style={{
						width: 36,
						height: 36,
						borderRadius: 12,
						alignItems: 'center',
						justifyContent: 'center',
						backgroundColor:
							i === active ? 'rgba(128,128,128,0.3)' : 'transparent',
					}}
				>
					{t.icon ? (
						<Image
							source={{ uri: t.icon }}
							style={{ width: 26, height: 26, borderRadius: 13 }}
							fadeDuration={0}
						/>
					) : t.emoji ? (
						<RNText allowFontScaling={false} style={{ fontSize: 20 }}>
							{t.emoji}
						</RNText>
					) : (
						<Text variant="text-xs/bold">{t.label.slice(0, 2)}</Text>
					)}
				</Pressable>
			))}
		</ScrollView>
	)
})

/**
 * Emoji picker sheet (slides up from the bottom with a dimmed backdrop).
 * Grouped by server like Discord's emoji picker; tapping a server or emoji category in the bottom bar jumps there.
 * The text field accepts the phone's emoji keyboard or paste, and typing English searches server emoji.
 */
function EmojiSheet({ channel, alertKey }: { channel: any; alertKey: string }) {
	const { ActionSheet, TextInput, Button, Text } = Design as any
	const [text, setText] = useState('')
	const listRef = useRef<any>(null)
	// Inner width of the center sheet (minus outer margins and inner padding)
	const width = Math.min(Dimensions.get('window').width - 64, 420) - 32
	const size = Math.floor(width / COLS)

	const guilds = useMemo(() => guildSections(channel?.guild_id), [])
	// Row list, bottom bar buttons and each row's position (row height is fixed, so we can jump straight there)
	// Rows for the server (or default emoji category) behind one bottom bar button. Only the selected one is drawn in the list
	const { tabs, pages } = useMemo(() => {
		const tabs: Tab[] = []
		const pages: Row[][] = []
		for (const g of guilds) {
			tabs.push({ key: g.id, label: g.name, icon: g.icon, row: 0 })
			pages.push([
				{ key: `h-${g.id}`, header: g.name },
				...chunk(g.cells, g.id),
			])
		}
		for (const [name, icon, cells] of unicode()) {
			tabs.push({ key: `u-${name}`, label: name, emoji: icon, row: 0 })
			pages.push([{ key: `h-${name}`, header: name }, ...chunk(cells, name)])
		}
		return { tabs, pages }
	}, [guilds, size])
	// Start with this channel's server (the first slot if it has no server emojis)
	const [tab, setTab] = useState(0)
	const rows = pages[tab] ?? []

	const q = text.trim().toLowerCase()
	const typed = !!q && !/^[a-z0-9_ ]+$/i.test(q)
	const searchRows = useMemo(() => {
		if (!q || typed) return undefined
		const hits: Cell[] = []
		for (const g of guilds)
			for (const c of g.cells)
				if (c.text!.toLowerCase().includes(q)) hits.push(c)
		return chunk(hits.slice(0, 400), 's')
	}, [q, typed, guilds])

	const pick = useCallback((v: string) => {
		setIcon(channel.id, v)
		close(alertKey)
	}, [])

	const data = searchRows ?? rows
	const layout = useCallback(
		(_: any, index: number) => {
			if (searchRows) return { length: size, offset: size * index, index }
			// Only the topmost row is a title
			return index === 0
				? { length: HEADER_H, offset: 0, index }
				: { length: size, offset: HEADER_H + size * (index - 1), index }
		},
		[searchRows, size],
	)
	const jump = useCallback((i: number) => {
		setText('')
		setTab(i)
		try {
			listRef.current?.scrollToOffset?.({ offset: 0, animated: false })
		} catch {}
	}, [])
	const renderItem = useCallback(
		({ item }: { item: Row }) => (
			<EmojiRow row={item} size={size} onPick={pick} />
		),
		[size, pick],
	)
	const keyOf = useCallback((r: Row) => r.key, [])

	return (
		<View style={{ alignSelf: 'stretch', gap: 8 }}>
			<TextInput
				value={text}
				placeholder="Type an emoji, or search server emojis"
				onChange={setText}
				isClearable
			/>
			{typed ? (
				<Button
					text={`Use ${text.trim()}`}
					variant="primary"
					size="md"
					onPress={() => pick(text.trim())}
				/>
			) : null}
			<FlatList
				ref={listRef}
				data={data}
				keyExtractor={keyOf}
				getItemLayout={layout}
				renderItem={renderItem}
				style={{
					height: Math.min(
						HEADER_H + size * 6,
						Math.round(Dimensions.get('window').height * 0.42),
					),
					width: size * COLS,
					alignSelf: 'center',
				}}
				keyboardShouldPersistTaps="handled"
				nestedScrollEnabled
				initialNumToRender={10}
				maxToRenderPerBatch={6}
				updateCellsBatchingPeriod={40}
				windowSize={3}
				removeClippedSubviews
				ListEmptyComponent={
					<Text
						variant="text-sm/medium"
						color="text-muted"
						style={{ padding: 16, textAlign: 'center' }}
					>
						No server emojis found
					</Text>
				}
			/>
			{searchRows ? null : <TabBar tabs={tabs} active={tab} onJump={jump} />}
		</View>
	)
}

function close(key: string) {
	try {
		;(AlertActionCreators as any).dismissAlert(key)
	} catch {}
}

/** Find one export by name */
function findProp(name: string, ...with_: string[]): any {
	try {
		return (lookupModule(withProps(name, ...with_) as any) as any)?.[0]?.[name]
	} catch {}
}

/** Opens as a centered dialog (same look as Discord's confirm dialog) */
function openSheet(channel: any) {
	const { AlertModal, AlertActionButton } = Design as any
	const key = `${SHEET_KEY}-${seq++}`
	const changed = !!settings().icons?.[channel?.id]
	try {
		;(AlertActionCreators as any).openAlert(
			key,
			<AlertModal
				title={`Emoji for #${channel?.name ?? ''}`}
				extraContent={<EmojiSheet channel={channel} alertKey={key} />}
				actions={[
					changed ? (
						<AlertActionButton
							key="reset"
							text="Reset to default"
							variant="destructive"
							onPress={() => setIcon(channel.id, null)}
						/>
					) : null,
					<AlertActionButton key="cancel" text="Cancel" variant="secondary" />,
				].filter(Boolean)}
			/>,
		)
		return true
	} catch {
		return false
	}
}

let redrawList = () => {}

function setIcon(channelId: string, value: string | null) {
	const icons = { ...(settings().icons ?? {}) }
	if (value) icons[channelId] = value
	else delete icons[channelId]
	update({ icons })
	redrawList()
}

/** Close the sheet (when there's no onClose) */
function hideSheet() {
	try {
		;(ActionSheetActionCreators as any).hideActionSheet()
	} catch {}
}

const nameOf = (t: any): string =>
	t?.name ||
	t?.displayName ||
	t?.type?.name ||
	t?.type?.displayName ||
	t?.render?.name ||
	''
/** Whether it's a row group (ActionSheetRow.Group) */
function isGroup(n: any) {
	if (!n || typeof n !== 'object' || Array.isArray(n)) return false
	const G = (Design as any).ActionSheetRow?.Group
	return (G && n.type === G) || /ActionSheetRowGroup$/.test(nameOf(n.type))
}
const flat = (c: any): any[] => (Array.isArray(c) ? c.flatMap(flat) : [c])

/** Inserts our row group at the start of the ActionSheet inside the sheet (the one receiving showGradient) */
function addRows(node: any, channel: any, close: () => void, depth = 0): any {
	if (!node || typeof node !== 'object' || depth > 10) return node
	if (Array.isArray(node)) {
		let changed = false
		const out = node.map(n => {
			const r = addRows(n, channel, close, depth + 1)
			if (r !== n) changed = true
			return r
		})
		return changed ? out : node
	}
	const props = node.props
	if (!props) return node
	if (
		(props.showGradient !== undefined && 'header' in props) ||
		flat(props.children).some(isGroup)
	) {
		const { ActionSheetRow } = Design as any
		if (!ActionSheetRow?.Group) return node
		const Reaction: any =
			lookupGeneratedIconComponent('ReactionIcon' as any) ??
			lookupGeneratedIconComponent('EmojiSmileIcon' as any)
		const Trash: any =
			lookupGeneratedIconComponent('RefreshIcon' as any) ??
			lookupGeneratedIconComponent('TrashIcon' as any)
		const changed = !!settings().icons?.[channel.id]
		const pick = () => {
			close()
			try {
				;(ActionSheetActionCreators as any).hideActionSheet(
					`ChannelLongPress-${channel.id}`,
				)
			} catch {}
			// Open the emoji dialog after the sheet closes
			setTimeout(() => {
				if (!openSheet(channel)) toast('Could not open the emoji picker')
			}, 350)
		}
		const group = (
			<ActionSheetRow.Group key="bcl-emoji" hasIcons>
				<ActionSheetRow
					label="Emoji"
					subLabel="Only you see this"
					icon={<EmojiTile channel={channel} size="tiny" />}
					trailing={
						Reaction ? (
							<ActionSheetRow.Icon IconComponent={Reaction} />
						) : undefined
					}
					onPress={pick}
				/>
				{changed ? (
					<ActionSheetRow
						label="Reset emoji"
						icon={
							Trash ? <ActionSheetRow.Icon IconComponent={Trash} /> : undefined
						}
						onPress={() => {
							setIcon(channel.id, null)
							close()
						}}
					/>
				) : null}
			</ActionSheetRow.Group>
		)
		const kids = Array.isArray(props.children)
			? props.children
			: [props.children]
		if (kids.some((k: any) => k?.key === 'bcl-emoji')) return node
		return { ...node, props: { ...props, children: [group, ...kids] } }
	}
	if (props.children == null || typeof props.children !== 'object') return node
	const kids = addRows(props.children, channel, close, depth + 1)
	return kids === props.children
		? node
		: { ...node, props: { ...props, children: kids } }
}

const wrapped = new WeakMap<any, any>()
function wrapInner(type: any, channel: any, close: () => void) {
	const MEMO = Symbol.for('react.memo')
	const render = type?.$$typeof === MEMO ? type.type : type
	if (typeof render !== 'function') return
	let w = wrapped.get(type)
	if (!w) {
		w = function BetterChannelSheet(props: any) {
			const out = render(props)
			if (!settings().redesign) return out
			try {
				const ch = props?.channel ?? channel
				return addRows(
					out,
					ch,
					typeof props?.onClose === 'function' ? () => props.onClose() : close,
				)
			} catch {
				return out
			}
		}
		wrapped.set(type, w)
	}
	return w
}

export function patchSheet(cleanup: (...f: any[]) => void, redraw: () => void) {
	redrawList = redraw
	const patched = new WeakSet<any>()
	const render = (args: any[], orig: (...a: any[]) => any, self: unknown) => {
		const out = orig.apply(self, args)
		const p = args[0]
		const channel =
			p?.channel ??
			(p?.channelId
				? (Stores as any).ChannelStore?.getChannel?.(p.channelId)
				: undefined)
		if (!channel || !settings().redesign) return out
		const close = () => {
			try {
				if (typeof p?.onClose === 'function') p.onClose()
				else hideSheet()
			} catch {}
		}
		try {
			const direct = addRows(out, channel, close)
			if (direct !== out) return direct
			// If the outer component returns only a single inner component, wrap that inner one
			if (out?.type && typeof out.type !== 'string') {
				const w = wrapInner(out.type, channel, close)
				if (w) return { ...out, type: w }
			}
		} catch {}
		return out
	}
	/** Patches the sheet module's default. If the module can't be patched, returns a patched copy */
	const patchMod = (mod: any) => {
		if (!mod || typeof mod.default !== 'function' || patched.has(mod))
			return mod
		try {
			cleanup(
				instead(
					mod,
					'default',
					function (this: unknown, args: any[], orig: (...a: any[]) => any) {
						return render(args, orig, this)
					},
				),
			)
			patched.add(mod)
			return mod
		} catch {
			const Original = mod.default
			return {
				...mod,
				default: (props: any) => render([props], Original, undefined),
			}
		}
	}
	// Discord opens sheets with ActionSheetActionCreators.openLazy(module Promise, name, props)
	try {
		cleanup(
			instead(
				ActionSheetActionCreators as any,
				'openLazy',
				function (this: unknown, args: any[], orig: (...a: any[]) => any) {
					try {
						const [sheet, key] = args
						if (
							typeof key === 'string' &&
							/ChannelLongPress/i.test(key) &&
							typeof sheet?.then === 'function'
						)
							args[0] = sheet.then((m: any) => patchMod(m))
					} catch {}
					return orig.apply(this, args)
				},
			),
		)
	} catch {}
	bindOne(cleanup, SHEET, (mod: any) => void patchMod(mod))
}
