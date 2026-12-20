import {
	ActionSheetActionCreators,
	ToastActionCreators,
} from '@valenced/discord/actions'
import { Tokens } from '@valenced/discord/common/tokens'
import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import { Dispatcher } from '@valenced/discord/common/flux'
import { RootNavigationRef } from '@valenced/discord/modules/main_tabs_v2'
import {
	getModuleWithImportedPath,
	lookupModuleWithImportedPath,
	waitForModuleWithImportedPath,
} from '@valenced/discord/utils/modules/finders'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { instead } from '@valenced/patcher'
import { lookupGeneratedIconComponent } from '@valenced/utils/discord'
import {
	Component,
	createElement,
	memo,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import {
	Animated,
	BackHandler,
	Dimensions,
	Image,
	Keyboard,
	LayoutAnimation,
	UIManager,
	PanResponder,
	Platform,
	Pressable,
	ScrollView,
	StatusBar,
	Text as RNText,
	View,
} from 'react-native'
import { getModules, lookupModule } from '@valenced/modules/finders'
import { beforeJSX } from '@valenced/react/jsx-runtime'
import { withProps } from '@valenced/modules/finders/filters'

/**
 * Mini Chat: opens channels in floating windows (popups) or a bottom split pane inside Discord to watch several channels at once.
 *
 * Inside the window we render the real channel screen Discord uses for forums and threads (StandaloneChannelScreen).
 * Its props are remembered from when Discord rendered a channel screen, with only the channel ID swapped.
 * (Experimental: what works and what doesn't is logged in detail via Copy log)
 */

const VERSION = '1.2.8'
const SCREEN_PATH =
	'modules/main_tabs_v2/native/channel/StandaloneChannelScreen.tsx'
const TOAST_PATH = 'modules/toast/native/AppToastContainer.tsx'
const SHEET_PATH = 'modules/channel/native/ChannelLongPressActionSheet.tsx'
const MARK = '__miniChat'

const S = () => Stores as any
const D = () => Design as any

// ── Settings ────────────────────────────────────────────────────────
type Host = 'global' | 'screen'
/** Where windows are actually drawn: the app root (where split screen happens), the toast layer (global), inside the chat screen (screen) */
type Place = Host | 'root' | 'stack'
interface Settings {
	/** Where to draw windows: global = above the whole app (toast layer), screen = inside the chat screen */
	host: Host
	/** Chat screen module number (remembered once seen loaded, so next launch can load it directly without opening a channel) */
	screenModuleId?: number
	/** Split divider position (fraction from the top) */
	splitRatio?: number
	/** Put Mini Chat at the bottom in split screen */
	splitSwap?: boolean
}
const DEFAULTS: Settings = { host: 'global' }
let storage: any
const settings = (): Settings => ({ ...DEFAULTS, ...(storage?.cache ?? {}) })
async function save(patch: Partial<Settings>) {
	if (storage && !storage.cache) await storage.get?.().catch?.(() => {})
	await storage?.set?.({ ...settings(), ...patch }, true)
	emit()
}

// ── Log ────────────────────────────────────────────────────────
const logs: string[] = []
function note(msg: string) {
	const d = new Date()
	const t = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`
	logs.push(`${t} ${msg}`)
	if (logs.length > 200) logs.shift()
}
const status = {
	screenFound: false,
	screenRenders: 0,
	ourRenders: 0,
	toastHost: false,
	toastHostRenders: 0,
	screenHostRenders: 0,
	sheetRows: 0,
	errors: 0,
}

let seq = 0
function toast(text: string) {
	try {
		;(ToastActionCreators as any).open(`mini-chat-${Date.now()}-${seq++}`, {
			text,
		})
	} catch {}
}

// ── Window state ─────────────────────────────────────────────────────
interface Win {
	id: number
	channelId: string
	x: number
	y: number
	w: number
	h: number
	minimized: boolean
	docked: boolean
	/** Fullscreen */
	maximized?: boolean
	/** Semi-transparent */
	transparent?: boolean
	/** Bubble position (when minimized) */
	bx?: number
	by?: number
	/** Stacking order (higher is in front) */
	z: number
	/** Share taken in split screen (equal if absent) */
	share?: number
	/** Order from the top in split screen */
	slot?: number
}
let wins: Win[] = []
/** Whether the component drawing the windows is mounted */
let hostMounted = false
let nextId = 1
const listeners = new Set<() => void>()
function emit() {
	for (const l of listeners) {
		try {
			l()
		} catch {}
	}
}
function useStore() {
	const [, set] = useState(0)
	useEffect(() => {
		const f = () => set(n => n + 1)
		listeners.add(f)
		return () => void listeners.delete(f)
	}, [])
}
function setWin(id: number, patch: Partial<Win>) {
	wins = wins.map(w => (w.id === id ? { ...w, ...patch } : w))
	emit()
}
// ── Focused window (the one that receives back) ─────────────────────────────────
/** The last pressed Mini Chat. null means the Discord side was pressed */
let focusId: number | null = null
let backSub: any
function setFocus(id: number | null) {
	if (focusId === id) {
		if (id != null) armBack()
		return
	}
	focusId = id
	if (id != null) armBack()
	emit()
}
/** The most recently added back handler receives back first: re-add it on every window press so it gets back before Discord */
function armBack() {
	try {
		backSub?.remove?.()
		backSub = (BackHandler as any).addEventListener('hardwareBackPress', onBack)
	} catch (e: any) {
		note(`back handler failed: ${e?.message ?? e}`)
	}
}
function onBack(): boolean {
	const w = wins.find(x => x.id === focusId && !x.minimized)
	if (!w || hiddenByOverlay()) return false
	smooth()
	if (w.maximized) {
		// If fullscreen, return to normal size
		setWin(w.id, { maximized: false })
		note(`back: window ${w.id} restored`)
	} else {
		// Otherwise shrink to a bubble (not closed)
		setWin(w.id, { minimized: true, docked: false })
		focusId = null
		note(`back: window ${w.id} minimized`)
		emit()
	}
	return true
}

function closeWin(id: number) {
	if (focusId === id) focusId = null
	wins = wins.filter(w => w.id !== id)
	note(`close window ${id}`)
	emit()
}
/** Bring to front (reordering re-mounts the window and loses input focus, so only the stacking value is raised) */
let zTop = 1
function bringToFront(id: number) {
	const w = wins.find(x => x.id === id)
	setFocus(id)
	if (!w || w.z === zTop) return
	setWin(id, { z: ++zTop })
}
export function openChannel(channelId: string) {
	if (!channelId) return
	// If opened from the channel long-press sheet, that sheet has closed
	sheetOpen = false
	const existing = wins.find(w => w.channelId === channelId)
	if (existing) {
		setWin(existing.id, { minimized: false })
		bringToFront(existing.id)
		return
	}
	const { width, height } = Dimensions.get('window')
	const n = wins.length
	const w = Math.round(width * 0.86)
	const h = Math.round(height * 0.5)
	const win: Win = {
		id: nextId++,
		channelId,
		x: Math.round((width - w) / 2) + (n % 4) * 18,
		y: Math.round(height * 0.12) + (n % 4) * 28,
		w,
		h,
		minimized: false,
		docked: false,
		z: ++zTop,
	}
	wins = [...wins, win]
	focusId = win.id
	armBack()
	note(
		`open window ${win.id} channel=${channelId} (${channelName(channelId)}) host=${settings().host} propsCaptured=${!!lastProps} hostRenders=${status.toastHostRenders}/${status.screenHostRenders}`,
	)
	emit()
	ack(channelId, 'opened')
	// The slot where windows are drawn (the toast slot) is already rendered before the plugin starts, so windows don't appear until it re-renders.
	// Showing a toast re-renders that slot (after that the windows re-render on their own)
	if (settings().host === 'global' && !hostMounted)
		toast(`Opening ${channelName(channelId)}`)
}

// ── Channel info ───────────────────────────────────────────────────
function channelName(id: string, plain = false): string {
	try {
		const ch = S().ChannelStore?.getChannel?.(id)
		if (!ch) return id
		if (ch.name) return plain ? ch.name : `#${ch.name}`
		const rid = ch.recipients?.[0] ?? ch.rawRecipients?.[0]?.id
		const u = rid ? S().UserStore?.getUser?.(rid) : undefined
		const n = u
			? `${u.globalName ?? u.global_name ?? u.username}`
			: 'Direct message'
		return plain ? n : `@${n}`
	} catch {
		return id
	}
}
const guildOf = (id: string): string | null => {
	try {
		return S().ChannelStore?.getChannel?.(id)?.guild_id ?? null
	} catch {
		return null
	}
}

// ── The real channel screen ──────────────────────────────────────────────
let Screen: any
/** The props Discord last passed when rendering the channel screen */
let lastProps: any
let lastChannel: string | undefined
let lastGuild: string | null | undefined
let propsSummary = '(not seen yet)'

const isPlain = (v: any) =>
	v != null &&
	typeof v === 'object' &&
	!Array.isArray(v) &&
	(Object.getPrototypeOf(v) === Object.prototype ||
		Object.getPrototypeOf(v) === null) &&
	!v.$$typeof

/** Finds the channel ID in props (directly, or one level in like route.params) */
function findChannelId(p: any): string | undefined {
	if (!p || typeof p !== 'object') return
	if (typeof p.channelId === 'string') return p.channelId
	if (typeof p.channel?.id === 'string') return p.channel.id
	for (const k of Object.keys(p)) {
		const v = p[k]
		if (isPlain(v)) {
			if (typeof v.channelId === 'string') return v.channelId
			if (isPlain(v.params) && typeof v.params.channelId === 'string')
				return v.params.channelId
		}
	}
}

function describe(v: any, depth = 0): string {
	if (v === null) return 'null'
	if (v === undefined) return 'undefined'
	const t = typeof v
	if (t === 'string') return v.length > 40 ? `"${v.slice(0, 40)}…"` : `"${v}"`
	if (t === 'number' || t === 'boolean') return String(v)
	if (t === 'function') return `fn ${v.name || ''}`.trim()
	if (Array.isArray(v)) return `array(${v.length})`
	if (v.$$typeof) return 'element'
	if (depth >= 2)
		return isPlain(v)
			? `{${Object.keys(v).slice(0, 8).join(',')}}`
			: `${v.constructor?.name ?? 'object'}`
	if (!isPlain(v))
		return `${v.constructor?.name ?? 'object'}{${Object.keys(v).slice(0, 10).join(',')}}`
	return `{ ${Object.keys(v)
		.slice(0, 20)
		.map(k => `${k}: ${describe(v[k], depth + 1)}`)
		.join(', ')} }`
}

/** Replaces the channel ID and server ID in remembered props with the new channel (down to plain objects one level deep) */
function swap(
	v: any,
	channelId: string,
	guildId: string | null,
	depth: number,
): any {
	if (typeof v === 'string' && v === lastChannel) return channelId
	if (!isPlain(v) || depth > 3) return v
	const out: any = {}
	for (const k of Object.keys(v)) {
		const x = v[k]
		if (/guild_?id$/i.test(k) && (typeof x === 'string' || x == null))
			out[k] = guildId
		else if (
			k === 'channel' &&
			x &&
			typeof x === 'object' &&
			typeof x.id === 'string'
		)
			out[k] = S().ChannelStore?.getChannel?.(channelId) ?? x
		else out[k] = swap(x, channelId, guildId, depth + 1)
	}
	return out
}

/** Shape of the props Discord gives the channel screen (when none are remembered) */
const BASE_PROPS = {
	isActive: true,
	isNavigationTTIVisible: true,
	showCreateThread: false,
	isNavigationScreen: false,
	frame: null,
	screenIndex: 0,
}

function makeProps(win: Win) {
	// DMs use "@me" instead of a server ID (otherwise a "no text channels" screen appears)
	const guildId = guildOf(win.channelId) ?? '@me'
	const p = lastProps
		? swap(lastProps, win.channelId, guildId, 0)
		: { ...BASE_PROPS }
	p.channelId = win.channelId
	p.guildId = guildId
	p.isNavigationTTIVisible = true
	// Must be treated as the focused screen for read state to update
	p.isActive = true
	// Treating it as a navigation screen adds a back arrow on top (which doesn't work in a window)
	p.isNavigationScreen = false
	p[MARK] = win.id
	return p
}

let treeLogged = false
let startCleanup: ((...f: any[]) => void) | undefined
let loadTried = false
/** Loads the screen module directly (when no channel has been opened yet) */
function rememberScreenId() {
	try {
		const m: any = lookupModuleWithImportedPath(SCREEN_PATH)
		const id = Array.isArray(m) ? m[1] : undefined
		if (typeof id === 'number' && settings().screenModuleId !== id) {
			void save({ screenModuleId: id })
			note(`remembered screen module #${id}`)
		}
	} catch {}
}

function loadScreen(why: string) {
	if (Screen || loadTried || !startCleanup) return
	loadTried = true
	try {
		const m: any = lookupModuleWithImportedPath(SCREEN_PATH)
		let exports = Array.isArray(m) ? m[0] : m
		// If the module has never been called yet, call it directly by id
		const r = (globalThis as any).__r
		if (
			!exports &&
			Array.isArray(m) &&
			m[1] != null &&
			typeof r === 'function'
		) {
			exports = r(m[1])
			note(`required screen module #${m[1]}`)
		}
		// If this path hasn't been called yet, its id is unknown: call by the previously remembered id and check that it really is the chat screen
		const saved = settings().screenModuleId
		if (!exports && typeof saved === 'number' && typeof r === 'function') {
			try {
				r(saved)
				const again: any = lookupModuleWithImportedPath(SCREEN_PATH)
				const ok =
					Array.isArray(again) && again[1] === saved ? again[0] : undefined
				note(
					`required saved screen module #${saved}: ${ok ? 'matches' : 'not the screen (Discord updated?)'}`,
				)
				if (ok) exports = ok
			} catch (e: any) {
				note(`saved module #${saved} failed: ${e?.message ?? e}`)
			}
		}
		note(`load screen (${why}): ${exports ? 'ok' : 'not available'}`)
		if (exports && !Screen) {
			patchScreen(exports, startCleanup)
			setTimeout(emit, 0)
			rememberScreenId()
		}
	} catch (e: any) {
		note(`load screen failed: ${e?.message ?? e}`)
	}
}
/** Shape of the rendered output (component names and prop names) */
function tree(n: any, depth: number): string {
	if (n == null || typeof n !== 'object') return ''
	if (Array.isArray(n))
		return n
			.map(x => tree(x, depth))
			.filter(Boolean)
			.join(', ')
	if (!n.props) return ''
	const t = n.type
	const name =
		typeof t === 'string'
			? t
			: t?.displayName ||
				t?.name ||
				t?.type?.displayName ||
				t?.type?.name ||
				t?.render?.name ||
				(t?.$$typeof ? String(t.$$typeof.description ?? '?') : '?')
	const keys = Object.keys(n.props)
		.filter(k => k !== 'children')
		.slice(0, 12)
		.join(',')
	const kids = depth < 7 ? tree(n.props.children, depth + 1) : ''
	return `${name}(${keys})${kids ? `[${kids}]` : ''}`
}

function patchScreen(exports: any, cleanup: (...f: any[]) => void) {
	const memo = exports?.default
	if (typeof memo?.type !== 'function') {
		note(`screen module found but default is ${describe(memo)}`)
		return
	}
	Screen = memo
	status.screenFound = true
	note('screen found')
	cleanup(
		instead(
			memo,
			'type',
			function (this: unknown, args: any[], orig: (...a: any[]) => any) {
				const props = args[0]
				if (props?.[MARK]) {
					status.ourRenders++
					const out = orig.apply(this, args)
					if (!treeLogged) {
						treeLogged = true
						try {
							note(`window screen tree: ${tree(out, 0)}`)
						} catch {}
					}
					return out
				}
				status.screenRenders++
				try {
					const ch = findChannelId(props)
					if (ch && (props !== lastProps || ch !== lastChannel)) {
						const first = !lastProps
						lastProps = props
						lastChannel = ch
						lastGuild = guildOf(ch)
						propsSummary = describe(props)
						if (first) note(`captured screen props: ${propsSummary}`)
					}
				} catch (e: any) {
					note(`capture failed: ${e?.message ?? e}`)
				}
				const out = orig.apply(this, args)
				// When set to draw inside the chat screen, put the windows on the bottom chat screen (screenIndex 0)
				if (settings().host === 'screen' && (props?.screenIndex ?? 0) === 0) {
					status.screenHostRenders++
					return (
						<View style={{ flex: 1 }}>
							{out}
							<Windows host="screen" />
						</View>
					)
				}
				return out
			},
		),
	)
}

// ── Error boundary ───────────────────────────────────────────────────
class Boundary extends Component<
	{ win: Win; children: any },
	{ error?: any; stack?: string }
> {
	state: { error?: any; stack?: string } = {}
	static getDerivedStateFromError(error: any) {
		return { error }
	}
	componentDidCatch(error: any, info: any) {
		status.errors++
		const stack = String(info?.componentStack ?? '')
			.split('\n')
			.filter(Boolean)
			.slice(0, 12)
			.join(' < ')
		this.setState({ stack })
		note(
			`window ${this.props.win.id} crashed: ${error?.message ?? error}\n  js: ${String(
				error?.stack ?? '',
			)
				.split('\n')
				.slice(0, 6)
				.join(' | ')}\n  components: ${stack}`,
		)
	}
	render() {
		if (!this.state.error) return this.props.children
		const { Text, Button } = D()
		return (
			<ScrollView
				style={{ flex: 1 }}
				contentContainerStyle={{ padding: 12, gap: 8 }}
			>
				<Text variant="text-md/semibold" color="text-danger">
					This channel could not be shown here
				</Text>
				<Text variant="text-sm/normal" color="text-muted">
					{String(this.state.error?.message ?? this.state.error)}
				</Text>
				{Button ? (
					<Button
						text="Copy log"
						size="sm"
						variant="secondary"
						onPress={copyLog}
					/>
				) : null}
			</ScrollView>
		)
	}
}

// ── Window ──────────────────────────────────────────────────────────
function color(name: string, fallback: string) {
	try {
		const t: any = (Tokens as any).default ?? Tokens
		const theme = S().ThemeStore?.theme ?? 'dark'
		const c = t.internal.resolveSemanticColor(theme, t.colors[name])
		return typeof c === 'string' ? c : fallback
	} catch {
		return fallback
	}
}

const TITLE_H = 40
const MIN_W = 200
const MIN_H = 160

/** Discord icon (whichever of several names exists, else text) */
function DIcon({
	names,
	fallback,
	c,
	size = 20,
}: {
	names: string[]
	fallback: string
	c: string
	size?: number
}) {
	let C: any
	for (const n of names) C ??= icon(n)
	if (C) return <C size="sm" color={c} style={{ width: size, height: size }} />
	return (
		<RNText style={{ color: c, fontSize: 18, fontWeight: '700' }}>
			{fallback}
		</RNText>
	)
}

function IconButton({
	names,
	fallback,
	onPress,
}: {
	names: string[]
	fallback: string
	onPress: () => void
}) {
	return (
		<Pressable
			onPress={onPress}
			hitSlop={6}
			style={{
				width: 36,
				height: TITLE_H,
				alignItems: 'center',
				justifyContent: 'center',
			}}
		>
			<DIcon
				names={names}
				fallback={fallback}
				c={color('INTERACTIVE_NORMAL', '#ddd')}
			/>
		</Pressable>
	)
}

const MIN_ICON = ['MinusIcon', 'WindowMinimizeIcon', 'MinimizeIcon']
const DOCK_ICON = [
	'WindowMaximizeIcon',
	'MaximizeIcon',
	'ScreenIcon',
	'FullscreenEnterIcon',
]
const UNDOCK_ICON = ['WindowLaunchIcon', 'FullscreenExitIcon', 'MinimizeIcon']
const CLOSE_ICON = ['XSmallIcon', 'XLargeIcon', 'CloseSmallIcon']

/** Channel type icon */
function channelIconNames(id: string): string[] {
	try {
		const t = S().ChannelStore?.getChannel?.(id)?.type
		switch (t) {
			case 1:
				return ['AtIcon', 'UserIcon']
			case 3:
				return ['GroupIcon', 'UserIcon']
			case 2:
			case 13:
				return ['VoiceNormalIcon']
			case 5:
				return ['AnnouncementsIcon', 'TextIcon']
			case 10:
			case 11:
			case 12:
				return ['ThreadIcon', 'TextIcon']
			case 15:
				return ['ForumIcon', 'TextIcon']
			default:
				return ['TextIcon']
		}
	} catch {
		return ['TextIcon']
	}
}

function Title({ win, text }: { win: Win; text: string }) {
	return (
		<View
			style={{
				flex: 1,
				flexDirection: 'row',
				alignItems: 'center',
				gap: 6,
				minWidth: 0,
			}}
		>
			<DIcon
				names={channelIconNames(win.channelId)}
				fallback="#"
				c={color('INTERACTIVE_MUTED', '#999')}
				size={18}
			/>
			<RNText
				numberOfLines={1}
				style={{ flexShrink: 1, color: text, fontWeight: '700' }}
			>
				{channelName(win.channelId, true)}
			</RNText>
		</View>
	)
}

// ── Keyboard ──────────────────────────────────────────────────────
let keyboard = 0
function useKeyboard() {
	const [h, setH] = useState(keyboard)
	useEffect(() => {
		const a = Keyboard.addListener('keyboardDidShow', (e: any) => {
			const next = e?.endCoordinates?.height ?? 0
			if (next !== keyboard)
				note(
					`keyboard ${Math.round(next)} (top ${Math.round(e?.endCoordinates?.screenY ?? -1)}, screen ${Math.round(Dimensions.get('screen').height)}, window ${Math.round(Dimensions.get('window').height)}, nav ${Math.round(navBarHeight())})`,
				)
			keyboard = next
			setH(keyboard)
		})
		const b = Keyboard.addListener('keyboardDidHide', () => {
			keyboard = 0
			setH(0)
		})
		return () => {
			a.remove()
			b.remove()
		}
	}, [])
	return h
}

// ── Removing top/bottom screen insets (status bar area) ──────────────────────
let insetsCtx: any
let insetsLooked = false
function insetsContext() {
	if (insetsLooked) return insetsCtx
	insetsLooked = true
	try {
		const r: any = lookupModule(withProps('SafeAreaInsetsContext') as any)
		const m = Array.isArray(r) ? r[0] : r
		insetsCtx = m?.SafeAreaInsetsContext
	} catch {}
	note(`safe area context: ${insetsCtx ? 'found' : 'missing'}`)
	return insetsCtx
}
const ZERO = { top: 0, bottom: 0, left: 0, right: 0 }

// ── Samsung popup look ──────────────────────────────────────────────
const HANDLE_H = 22
const BUBBLE = 54
const OPACITY_ICON = ['EyeIcon', 'EyeSlashIcon']
const SPLIT_ICON = ['WindowMaximizeIcon', 'ScreenIcon', 'ScreenArrowIcon']
const MAX_ICON = ['FullscreenEnterIcon', 'MaximizeIcon', 'ArrowsOutwardIcon']
const RESTORE_ICON = ['FullscreenExitIcon', 'MinimizeIcon', 'WindowLaunchIcon']

/** Image for the bubble when minimized (server icon or the DM partner's avatar) */
function bubbleImage(channelId: string): string | undefined {
	try {
		const ch = S().ChannelStore?.getChannel?.(channelId)
		if (!ch) return
		if (ch.guild_id) {
			const g = S().GuildStore?.getGuild?.(ch.guild_id)
			if (g?.icon)
				return `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=96`
			return
		}
		if (ch.icon)
			return `https://cdn.discordapp.com/channel-icons/${ch.id}/${ch.icon}.png?size=96`
		const rid = ch.recipients?.[0] ?? ch.rawRecipients?.[0]?.id
		const u = rid ? S().UserStore?.getUser?.(rid) : undefined
		if (u?.avatar)
			return `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=96`
	} catch {}
}

function Window({
	win,
	dockIndex,
	dockCount,
	kb,
	front,
}: {
	win: Win
	dockIndex: number
	dockCount: number
	kb: number
	front: boolean
}) {
	const { width, height } = Dimensions.get('window')
	const [drag, setDrag] = useState<{
		dx: number
		dy: number
		dw: number
		dh: number
		left?: boolean
	}>({ dx: 0, dy: 0, dw: 0, dh: 0 })
	const [bar, setBar] = useState(false)
	const barTimer = useRef<any>(undefined)
	const winRef = useRef(win)
	winRef.current = win
	// Appear and disappear (both windows and bubbles)
	const appear = useRef(new Animated.Value(0)).current
	useEffect(() => {
		appear.setValue(0)
		Animated.spring(appear, {
			toValue: 1,
			useNativeDriver: true,
			stiffness: 320,
			damping: 26,
			mass: 0.8,
		}).start()
	}, [win.minimized])
	const animateOut = (then: () => void) => {
		Animated.timing(appear, {
			toValue: 0,
			duration: 150,
			useNativeDriver: true,
		}).start(() => then())
	}
	// Button row
	const barAnim = useRef(new Animated.Value(0)).current
	useEffect(() => () => clearTimeout(barTimer.current), [])
	const showBar = (on: boolean) => {
		clearTimeout(barTimer.current)
		if (on) {
			setBar(true)
			barAnim.setValue(0)
			Animated.spring(barAnim, {
				toValue: 1,
				useNativeDriver: true,
				stiffness: 420,
				damping: 24,
				mass: 0.6,
			}).start()
			// Auto-hide after a moment, like Samsung
			barTimer.current = setTimeout(() => barRef.current(false), 4000)
		} else {
			Animated.timing(barAnim, {
				toValue: 0,
				duration: 120,
				useNativeDriver: true,
			}).start(() => setBar(false))
		}
	}
	const barRef = useRef(showBar)
	barRef.current = showBar
	const barOn = useRef(bar)
	barOn.current = bar
	const lastTap = useRef(0)
	// Being dragged upward: shows that releasing will create a split screen
	const [snap, setSnap] = useState(false)

	// Top handle: drag to move, tap to open the button row
	const move = useRef(
		PanResponder.create({
			onStartShouldSetPanResponder: () => true,
			onMoveShouldSetPanResponder: (_e, g) =>
				Math.abs(g.dx) + Math.abs(g.dy) > 4,
			// Even if a pressable inside the bubble grabs the touch first, take it once dragging starts
			onMoveShouldSetPanResponderCapture: (_e, g) =>
				Math.abs(g.dx) + Math.abs(g.dy) > 6,
			onPanResponderGrant: () => bringToFront(winRef.current.id),
			onPanResponderMove: (_e, g) => {
				const w = winRef.current
				if (!w.minimized && w.docked) {
					// Split pane: follows only vertically; releasing past the divider swaps places
					setDrag({ dx: 0, dy: g.dy, dw: 0, dh: 0 })
					return
				}
				if (!w.minimized && w.maximized) return
				setDrag({ dx: g.dx, dy: g.dy, dw: 0, dh: 0 })
				if (!w.minimized)
					setSnap(g.moveY < (StatusBar.currentHeight ?? 24) + SNAP_ZONE)
			},
			onPanResponderRelease: (_e, g) => {
				const w = winRef.current
				setDrag({ dx: 0, dy: 0, dw: 0, dh: 0 })
				setSnap(false)
				if (Math.abs(g.dx) + Math.abs(g.dy) < 6) {
					// Double tap: expand to full screen right away (double tap again to restore)
					const now = Date.now()
					if (!w.minimized && now - lastTap.current < 320) {
						lastTap.current = 0
						barRef.current(false)
						smooth()
						setWin(w.id, { maximized: !w.maximized, docked: false })
						return
					}
					lastTap.current = now
					barRef.current(!barOn.current)
					return
				}
				const { width: W, height: H } = Dimensions.get('window')
				if (w.minimized) {
					// Bubbles snap to the nearest screen edge
					const cx = (w.bx ?? W - BUBBLE - 6) + g.dx + BUBBLE / 2
					smooth()
					setWin(w.id, {
						bx: cx < W / 2 ? 6 : W - BUBBLE - 6,
						by: Math.min(
							Math.max((w.by ?? w.y) + g.dy, StatusBar.currentHeight ?? 0),
							H - BUBBLE - 8,
						),
					})
					return
				}
				if (w.docked) {
					const sg = splitGeom()
					if (sg.swap ? g.moveY < sg.L : g.moveY > sg.L)
						return splitActions.swap()
					// Dropping onto another split pane swaps places with it
					const list = dockLayout()
					const target = list.find(
						r =>
							r.w.id !== w.id &&
							g.moveY >= r.top &&
							g.moveY <= r.top + r.height,
					)
					if (target) swapDocked(w.id, target.w.id)
					return
				}
				if (w.maximized) return
				// Dragging to the very top of the screen makes a split screen
				if (g.moveY < (StatusBar.currentHeight ?? 24) + SNAP_ZONE) {
					smooth()
					setWin(w.id, { docked: true })
					return
				}
				setWin(w.id, {
					x: Math.min(Math.max(w.x + g.dx, -w.w + 80), W - 80),
					y: Math.min(
						Math.max(w.y + g.dy, StatusBar.currentHeight ?? 0),
						H - HANDLE_H - 40,
					),
				})
			},
			onPanResponderTerminate: () => {
				setDrag({ dx: 0, dy: 0, dw: 0, dh: 0 })
				setSnap(false)
			},
		}),
	).current

	// Bottom corners: drag to resize
	const makeResize = (left: boolean) =>
		PanResponder.create({
			onStartShouldSetPanResponder: () => true,
			onMoveShouldSetPanResponder: () => true,
			onPanResponderGrant: () => bringToFront(winRef.current.id),
			onPanResponderMove: (_e, g) =>
				setDrag({ dx: 0, dy: 0, dw: left ? -g.dx : g.dx, dh: g.dy, left }),
			onPanResponderRelease: (_e, g) => {
				const w = winRef.current
				setDrag({ dx: 0, dy: 0, dw: 0, dh: 0 })
				const nw = Math.max(MIN_W, w.w + (left ? -g.dx : g.dx))
				setWin(w.id, {
					w: nw,
					h: Math.max(MIN_H, w.h + g.dy),
					x: left ? w.x + (w.w - nw) : w.x,
				})
			},
			onPanResponderTerminate: () => setDrag({ dx: 0, dy: 0, dw: 0, dh: 0 }),
		})
	const resizeR = useRef(makeResize(false)).current
	const resizeL = useRef(makeResize(true)).current

	const bg = color('BACKGROUND_BASE_LOWER', '#1e1f22')
	const strip = color('BACKGROUND_BASE_LOWEST', '#111214')
	const subtle = color('BORDER_SUBTLE', '#ffffff22')
	const accent = color('TEXT_BRAND', '#5865f2')
	const muted = color('INTERACTIVE_MUTED', '#888')

	// Minimized window: a round bubble (tap to expand, long press to close)
	if (win.minimized) {
		const img = bubbleImage(win.channelId)
		return (
			<Animated.View
				{...move.panHandlers}
				style={{
					opacity: appear,
					transform: [
						{
							scale: appear.interpolate({
								inputRange: [0, 1],
								outputRange: [0.4, 1],
							}),
						},
					],
					position: 'absolute',
					left: (win.bx ?? width - BUBBLE - 6) + drag.dx,
					top: (win.by ?? win.y) + drag.dy,
					width: BUBBLE,
					height: BUBBLE,
					borderRadius: BUBBLE / 2,
					backgroundColor: strip,
					borderWidth: 2,
					borderColor: accent,
					overflow: 'hidden',
					alignItems: 'center',
					justifyContent: 'center',
					elevation: 16,
					zIndex: 1000000,
				}}
			>
				<Pressable
					onPress={() => animateOut(() => setWin(win.id, { minimized: false }))}
					onLongPress={() => animateOut(() => closeWin(win.id))}
					style={{
						width: '100%',
						height: '100%',
						alignItems: 'center',
						justifyContent: 'center',
					}}
				>
					{img ? (
						<Image
							source={{ uri: img }}
							style={{ width: '100%', height: '100%' }}
						/>
					) : (
						<DIcon
							names={channelIconNames(win.channelId)}
							fallback="#"
							c={color('INTERACTIVE_NORMAL', '#ddd')}
							size={26}
						/>
					)}
				</Pressable>
			</Animated.View>
		)
	}

	const minTop = StatusBar.currentHeight ?? 24
	let frame = win.maximized
		? { left: 0, top: minTop, width, height: height - minTop }
		: win.docked
			? (() => {
					// Split: docked windows share the bottom half of the screen
					// Split: windows in the top half, Discord in the bottom half (Discord shrinks down if the app root slot exists)
					const r = dockLayout().find(x => x.w.id === win.id)
					const g = splitGeom()
					return {
						left: 0,
						top: (r?.top ?? g.chatTop) + drag.dy,
						width,
						height: r?.height ?? g.chatBottom - g.chatTop,
					}
				})()
			: {
					left: win.x + drag.dx - (drag.left ? drag.dw : 0),
					top: win.y + drag.dy,
					width: Math.max(MIN_W, win.w + drag.dw),
					height: Math.max(MIN_H, win.h + drag.dh),
				}
	// When the keyboard opens, the channel screen leaves room for it at the bottom (assuming it reaches the screen bottom).
	// So the front window is stretched down to the screen edge and lifted so its original height shows above the keyboard
	// The window size stays the same; only the channel screen inside is extended down by the keyboard height and clipped (NoInsets).
	// (Stretching the window, as before, covered the split pane and Discord below and showed black)
	// Only the window being typed in (last tapped) is lifted above the keyboard when covered, and shrunk if that's not enough
	if (kb > 0 && focusId === win.id && frame.top + frame.height > height - kb) {
		const top = Math.max(minTop, height - kb - frame.height)
		frame = {
			...frame,
			top,
			height: Math.max(80, Math.min(frame.height, height - kb - top)),
		}
	}
	const free = !win.docked && !win.maximized
	const act = (f: () => void) => () => {
		showBar(false)
		f()
	}

	return (
		<>
			{snap ? (
				<View
					pointerEvents="none"
					style={{
						position: 'absolute',
						left: 6,
						right: 6,
						top: minTop + 4,
						height: splitGeom().chatBottom - minTop - 8,
						borderRadius: 16,
						borderWidth: 2,
						borderColor: accent,
						backgroundColor: accent + '33',
						alignItems: 'center',
						justifyContent: 'center',
					}}
				>
					<RNText
						style={{
							color: color('TEXT_NORMAL', '#fff'),
							fontSize: 14,
							fontWeight: '700',
						}}
					>
						Drop here for split screen
					</RNText>
				</View>
			) : null}
			<Animated.View
				onStartShouldSetResponderCapture={() => {
					if (focusId !== winRef.current.id) bringToFront(winRef.current.id)
					return false
				}}
				style={{
					position: 'absolute',
					...frame,
					transform: [
						{
							scale: appear.interpolate({
								inputRange: [0, 1],
								outputRange: [0.86, 1],
							}),
						},
					],
					backgroundColor: bg,
					borderRadius: free ? 16 : 0,
					// The front window is marked with a border color
					borderWidth: free ? (focusId === win.id ? 2 : 1) : 0,
					borderColor: focusId === win.id ? accent : subtle,
					overflow: 'hidden',
					opacity: win.transparent ? Animated.multiply(appear, 0.55) : appear,
					// Stacking order uses zIndex only (on Android, differing elevation would decide the order instead)
					zIndex: win.z,
					elevation: 16,
				}}
			>
				{/* Top handle */}
				<View
					{...move.panHandlers}
					style={{
						height: HANDLE_H,
						alignItems: 'center',
						justifyContent: 'center',
						backgroundColor: strip,
					}}
				>
					<View
						style={{
							width: focusId === win.id ? 46 : 40,
							height: 4,
							borderRadius: 2,
							backgroundColor: focusId === win.id ? accent : muted,
						}}
					/>
				</View>
				<View style={{ flex: 1, overflow: 'hidden' }}>
					<Boundary win={win}>
						<NoInsets kb={kb}>
							<ChannelView
								id={win.id}
								channelId={win.channelId}
								ready={!!Screen}
							/>
						</NoInsets>
					</Boundary>
					{/* Windows behind: Discord handles touches on the chat list inside directly, so we can't tell it was pressed.
                    So a transparent overlay covers background windows, and the first tap only brings them to the front */}
					<Pressable
						pointerEvents={front && focusId === win.id ? 'none' : 'auto'}
						onPressIn={() => bringToFront(win.id)}
						style={{
							position: 'absolute',
							left: 0,
							top: 0,
							right: 0,
							bottom: 0,
						}}
					/>
				</View>
				{/* Button row: appears above when the handle is tapped */}
				{bar ? (
					<Animated.View
						style={{
							opacity: barAnim,
							transform: [
								{
									translateY: barAnim.interpolate({
										inputRange: [0, 1],
										outputRange: [-14, 0],
									}),
								},
								{
									scale: barAnim.interpolate({
										inputRange: [0, 1],
										outputRange: [0.85, 1],
									}),
								},
							],
							position: 'absolute',
							top: 2,
							alignSelf: 'center',
							flexDirection: 'row',
							alignItems: 'center',
							paddingHorizontal: 6,
							height: 38,
							borderRadius: 19,
							backgroundColor: strip,
							borderWidth: 1,
							borderColor: subtle,
							elevation: 4,
						}}
					>
						<BarButton
							names={OPACITY_ICON}
							fallback="◐"
							on={win.transparent}
							accent={accent}
							onPress={act(() =>
								setWin(win.id, { transparent: !win.transparent }),
							)}
						/>
						<BarButton
							names={MIN_ICON}
							fallback="–"
							accent={accent}
							onPress={act(() =>
								animateOut(() => setWin(win.id, { minimized: true })),
							)}
						/>
						<BarButton
							names={SPLIT_ICON}
							fallback="▤"
							on={win.docked}
							accent={accent}
							onPress={act(() => {
								smooth()
								setWin(win.id, { docked: !win.docked, maximized: false })
							})}
						/>
						<BarButton
							names={win.maximized ? RESTORE_ICON : MAX_ICON}
							fallback="⤢"
							on={win.maximized}
							accent={accent}
							onPress={act(() => {
								smooth()
								setWin(win.id, { maximized: !win.maximized, docked: false })
							})}
						/>
						<BarButton
							names={CLOSE_ICON}
							fallback="×"
							accent={accent}
							onPress={act(() => animateOut(() => closeWin(win.id)))}
						/>
					</Animated.View>
				) : null}
				{free ? (
					<>
						<View
							{...resizeR.panHandlers}
							style={{
								position: 'absolute',
								right: 0,
								bottom: 0,
								width: 30,
								height: 30,
							}}
						/>
						<View
							{...resizeL.panHandlers}
							style={{
								position: 'absolute',
								left: 0,
								bottom: 0,
								width: 30,
								height: 30,
							}}
						/>
					</>
				) : null}
			</Animated.View>
		</>
	)
}

/** Animate the next layout change (full screen, split, bubble snap) */
let layoutAnimReady = false
function smooth() {
	try {
		if (!layoutAnimReady) {
			layoutAnimReady = true
			;(UIManager as any).setLayoutAnimationEnabledExperimental?.(true)
		}
		LayoutAnimation.configureNext({
			duration: 220,
			update: { type: 'easeInEaseOut' },
			create: { type: 'easeInEaseOut', property: 'opacity' },
			delete: { type: 'easeInEaseOut', property: 'opacity' },
		})
	} catch {}
}

function BarButton({
	names,
	fallback,
	onPress,
	on,
	accent,
}: {
	names: string[]
	fallback: string
	onPress: () => void
	on?: boolean
	accent: string
}) {
	return (
		<Pressable
			onPress={onPress}
			hitSlop={4}
			style={{
				width: 36,
				height: 34,
				alignItems: 'center',
				justifyContent: 'center',
			}}
		>
			<DIcon
				names={names}
				fallback={fallback}
				c={on ? accent : color('INTERACTIVE_NORMAL', '#ddd')}
				size={18}
			/>
		</Pressable>
	)
}

/** Keeps the channel screen inside a window from reserving space for the status bar and bottom bar */
/** Bottom navigation bar height (the chat screen leaves that much room at the bottom) */
function navBarHeight() {
	try {
		const scr = Dimensions.get('screen').height
		const win = Dimensions.get('window').height
		const h = scr - win - (StatusBar.currentHeight ?? 0)
		return h > 4 && h < 120 ? h : 32
	} catch {
		return 32
	}
}

function NoInsets({ children, kb }: { children: any; kb: number }) {
	const Ctx = insetsContext()
	// Discord reads the top inset from the device directly (passing it didn't help), so pull up by the status bar height to hide it
	// Also push down to hide the bottom navigation bar space (only without the keyboard)
	const inner = (
		<View
			style={{
				flex: 1,
				marginTop: -(StatusBar.currentHeight ?? 0),
				marginBottom: -(kb + navBarHeight()),
			}}
		>
			{children}
		</View>
	)
	return Ctx?.Provider ? (
		<Ctx.Provider value={ZERO}>{inner}</Ctx.Provider>
	) : (
		inner
	)
}

/**
 * The channel screen inside a window. Re-rendering it whenever the window moves or comes to the front is slow,
 * so it only re-renders when the channel changes (props are rebuilt only then too)
 */
const ChannelView = memo(function ChannelView({
	id,
	channelId,
	ready,
}: {
	id: number
	channelId: string
	ready: boolean
}) {
	const props = useMemo(
		() => (ready ? makeProps({ id, channelId } as Win) : null),
		[id, channelId, ready],
	)
	return <ChannelBody id={id} channelId={channelId} props={props} />
})

function ChannelBody({
	id,
	channelId,
	props,
}: {
	id: number
	channelId: string
	props: any
}) {
	const { Text } = D()
	if (!Screen || !props) {
		loadScreen('window')
		return (
			<View
				style={{
					flex: 1,
					padding: 12,
					paddingTop: 12 + (StatusBar.currentHeight ?? 0),
				}}
			>
				<Text variant="text-sm/normal" color="text-muted">
					Loading Discord's channel screen. If this stays, copy the log from the
					settings.
				</Text>
			</View>
		)
	}
	return createElement(Screen, { key: `mini-${id}-${channelId}`, ...props })
}

function Windows({ host }: { host: Place }) {
	useStore()
	useEffect(() => {
		if (host === 'screen') return
		if (host === 'stack') stackHost = true
		hostMounted = true
		note(`${host} host mounted`)
		emit()
		return () => {
			if (host === 'stack') stackHost = false
			hostMounted = false
		}
	}, [])
	// Hooks always run in the same order (before any early return)
	const kb = useKeyboard()
	if (
		settings().host !==
			(host === 'root' || host === 'stack' ? 'global' : host) ||
		!wins.length
	)
		return null
	// If the screen stack slot exists, don't draw in the toast slot
	if (host === 'global' && stackHost) return null
	const hidden = host !== 'screen' && hiddenByOverlay()
	// While split, Discord's sheets and screens only open within the bottom half and don't cover the split windows above: leave them
	const shown = (w: Win) => !hidden || (rootActive && w.docked && !w.minimized)
	const hiddenCount = wins.filter(w => !shown(w)).length
	const docked = wins.filter(w => w.docked && !w.minimized)
	const open = wins.filter(w => !w.minimized && shown(w))
	const frontId = open.reduce<Win | undefined>(
		(a, w) => (!a || w.z > a.z ? w : a),
		undefined,
	)?.id
	// When hiding, the window isn't removed, only made transparent (removing it reloads the channel screen from scratch and flickers)
	return (
		<View
			pointerEvents="box-none"
			style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0 }}
		>
			{wins.map(w => (
				<View
					key={w.id}
					pointerEvents={shown(w) ? 'box-none' : 'none'}
					style={{
						position: 'absolute',
						left: 0,
						top: 0,
						right: 0,
						bottom: 0,
						opacity: shown(w) ? 1 : 0,
						zIndex: w.z,
					}}
				>
					<Window
						win={w}
						dockIndex={docked.indexOf(w)}
						dockCount={docked.length}
						kb={kb}
						front={w.id === frontId}
					/>
				</View>
			))}
			{host === 'stack' && rootActive && docked.length ? <Divider /> : null}
			{host === 'stack' && rootActive
				? dockLayout()
						.slice(0, -1)
						.map((r, i) => <SubDivider key={`sub-${r.w.id}`} index={i} />)
				: null}
			{hiddenCount ? (
				// While hidden, only a small marker (if it ever stays hidden, tap to show again)
				<Pressable
					onPress={() => {
						forceShow = true
						emit()
					}}
					style={{
						position: 'absolute',
						right: 8,
						top: (StatusBar.currentHeight ?? 24) + 4,
						paddingHorizontal: 10,
						height: 26,
						borderRadius: 13,
						justifyContent: 'center',
						backgroundColor: color('BACKGROUND_BASE_LOWEST', '#111214'),
						opacity: 0.85,
						zIndex: 2000000,
					}}
				>
					<RNText
						style={{
							color: color('TEXT_MUTED', '#aaa'),
							fontSize: 12,
							fontWeight: '700',
						}}
					>{`Mini Chat ${hiddenCount}`}</RNText>
				</Pressable>
			) : null}
		</View>
	)
}

// ── Mark as read ───────────────────────────────────────────────────
/** Marks channels viewed in windows as read (Discord only marks channels viewed on the main screen as read) */
const ackTimers = new Map<string, any>()
function ack(channelId: string, why: string) {
	clearTimeout(ackTimers.get(channelId))
	ackTimers.set(
		channelId,
		setTimeout(() => {
			ackTimers.delete(channelId)
			try {
				const rs = S().ReadStateStore
				const last =
					rs?.lastMessageId?.(channelId) ??
					S().ChannelStore?.getChannel?.(channelId)?.lastMessageId ??
					S().ChannelStore?.getChannel?.(channelId)?.last_message_id
				const unread = rs?.hasUnread?.(channelId)
				if (!last) return
				;(Dispatcher as any).dispatch({
					type: 'BULK_ACK',
					context: 'APP',
					channels: [{ channelId, messageId: last, readStateType: 0 }],
				})
				note(
					`ack ${channelName(channelId)} (${why}) unreadBefore=${unread} after=${rs?.hasUnread?.(channelId)}`,
				)
			} catch (e: any) {
				note(`ack failed: ${e?.message ?? e}`)
			}
		}, 600),
	)
}
function patchAck(cleanup: (...f: any[]) => void) {
	const onMessage = (e: any) => {
		const id = e?.channelId ?? e?.message?.channel_id
		if (!id) return
		if (
			wins.some(w => w.channelId === id && !w.minimized && !hiddenByOverlay())
		)
			ack(id, 'new message')
	}
	try {
		;(Dispatcher as any).subscribe('MESSAGE_CREATE', onMessage)
		cleanup(() => (Dispatcher as any).unsubscribe('MESSAGE_CREATE', onMessage))
	} catch (e: any) {
		note(`message subscribe failed: ${e?.message ?? e}`)
	}
}

// ── Hide windows when another sheet/modal opens ──────────────────
// Windows are drawn above the whole app (toast slot), so they sit above Discord's sheets and modals. Hide them while those are open
let sheetOpen = false
let navCovered = false
let forceShow = false
const hiddenByOverlay = () => !forceShow && (sheetOpen || navCovered)
function setSheet(open: boolean, why: string) {
	if (sheetOpen === open) return
	sheetOpen = open
	if (!open) forceShow = false
	note(`sheet ${open ? 'open' : 'closed'} (${why})`)
	emit()
}
function patchOverlays(cleanup: (...f: any[]) => void) {
	const A: any = ActionSheetActionCreators
	try {
		note(`sheet creators: ${Object.keys(A ?? {}).join(',')}`)
	} catch {}
	for (const k of ['open', 'openLazy']) {
		if (typeof A?.[k] !== 'function') continue
		cleanup(
			instead(
				A,
				k,
				function (this: unknown, args: any[], orig: (...a: any[]) => any) {
					setSheet(true, `${k} ${typeof args[1] === 'string' ? args[1] : ''}`)
					return orig.apply(this, args)
				},
			),
		)
	}
	if (typeof A?.hideActionSheet === 'function')
		cleanup(
			instead(
				A,
				'hideActionSheet',
				function (this: unknown, args: any[], orig: (...a: any[]) => any) {
					setSheet(false, 'hide')
					return orig.apply(this, args)
				},
			),
		)
	// Screens stacked on top (profiles, photo viewer etc.): look at the root navigation state
	let base: string | undefined
	const check = () => {
		try {
			const ref = (RootNavigationRef as any).getRootNavigationRef?.()
			// Asking for state before it's ready makes Discord log an error ("navigation object hasn't been initialized")
			if (ref?.isReady && !ref.isReady()) return
			const st = ref?.getRootState?.() ?? ref?.getState?.()
			const routes: any[] = st?.routes ?? []
			const names = routes.map(r => r?.name).join(' > ')
			base ??= routes[0]?.name
			const top = routes[routes.length - 1]?.name
			const covered =
				routes.length > 1 && top !== base && !/channel/i.test(String(top))
			if (covered !== navCovered || names !== lastNav)
				note(`navigation: ${names}${covered ? ' (hide windows)' : ''}`)
			lastNav = names
			if (covered !== navCovered) {
				navCovered = covered
				if (!covered) forceShow = false
				emit()
			}
		} catch {}
	}
	let lastNav = ''
	let sub: any
	const attach = () => {
		try {
			const ref = (RootNavigationRef as any).getRootNavigationRef?.()
			if (!ref?.addListener || (ref.isReady && !ref.isReady())) return false
			sub = ref.addListener('state', check)
			check()
			return true
		} catch {
			return false
		}
	}
	if (!attach()) {
		const t = setInterval(() => attach() && clearInterval(t), 1000)
		cleanup(() => clearInterval(t))
	}
	cleanup(() => {
		try {
			sub?.()
		} catch {}
	})
}

// ── Split screen: all of Discord into the bottom half ────────────────────
let rootActive = false
let stackHost = false
const DIV = 14
/** Grab area of the divider (wider than the visible line) */
const DIV_TOUCH = 40
const SNAP_ZONE = 40
const clamp = (v: number, a: number, b: number) => Math.min(Math.max(v, a), b)
/** Split screen layout: divider position, Mini Chat area, Discord area */
function splitGeom() {
	const H = Dimensions.get('window').height
	const SB = StatusBar.currentHeight ?? 0
	const st = settings()
	const r = clamp(st.splitRatio ?? 0.5, 0.2, 0.8)
	const L = Math.round(SB + (H - SB) * r)
	const swap = !!st.splitSwap
	return {
		H,
		SB,
		L,
		swap,
		chatTop: swap ? L + DIV / 2 : SB,
		chatBottom: swap ? H : L - DIV / 2,
		discordTop: swap ? SB : L + DIV / 2,
		discordBottom: swap ? L - DIV / 2 : H,
	}
}
const splitLine = () => splitGeom().L
const anyDocked = () => wins.some(w => w.docked && !w.minimized)

const WRAP = '__miniChatInner'
const SKIP = '__miniChatSkip'
const stackKeysSeen = new Set<string>()

/** Whether it's the root screen stack (it contains the "main" screen) */
function isRootStack(props: any): boolean {
	let found = false
	const keys: string[] = []
	const visit = (c: any) => {
		if (Array.isArray(c)) return c.forEach(visit)
		const k = c?.key != null ? String(c.key) : ''
		if (k) keys.push(k)
		if (
			/^main(-|$)/.test(k) ||
			c?.props?.route?.name === 'main' ||
			c?.props?.descriptor?.route?.name === 'main'
		)
			found = true
	}
	visit(props?.children)
	const sig = keys.slice(0, 6).join(',')
	if (sig && !stackKeysSeen.has(sig) && stackKeysSeen.size < 12) {
		stackKeysSeen.add(sig)
		note(`screen stack: ${sig}${found ? ' (root)' : ''}`)
	}
	return found
}

/**
 * Wraps the root screen stack (all Discord screens: main, settings etc.): while split, pushes that stack into the bottom half.
 * The stack is an Android-side screen, so changing only its position makes Discord re-render at that size
 */
function SplitStack(props: any) {
	useStore()
	const { [WRAP]: Inner, ...rest } = props
	const split = settings().host === 'global' && anyDocked()
	const g = splitGeom()
	// Discord screens normally start below the status bar: with Mini Chat on top leave the top free, with Mini Chat at the bottom leave the bottom free
	const top = split && !g.swap ? g.discordTop - g.SB : 0
	const bottom = split && g.swap ? g.H - g.discordBottom : 0
	// Windows are drawn here too (right beside the screen stack, on top). In the toast slot they didn't appear unless it re-rendered
	return (
		<>
			{/* Pressing the Discord side gives back handling to Discord again */}
			<View
				collapsable={false}
				style={{ flex: 1 }}
				onStartShouldSetResponderCapture={() => {
					if (focusId != null) setFocus(null)
					return false
				}}
			>
				{createElement(Inner, {
					...rest,
					[SKIP]: true,
					style: [
						rest.style,
						top || bottom ? { marginTop: top, marginBottom: bottom } : null,
					],
				})}
			</View>
			<Windows host="stack" />
		</>
	)
}

const SWAP_ICON = ['ArrowsUpDownIcon', 'ArrowsVerticalIcon', 'RefreshIcon']
const POPUP_ICON = ['WindowLaunchIcon', 'ScreenArrowIcon', 'FullscreenExitIcon']

/** The frontmost of the split windows */
const frontDocked = () => {
	const list = wins.filter(w => w.docked && !w.minimized)
	return (
		list.find(w => w.id === focusId) ??
		list.reduce<Win | undefined>((a, w) => (!a || w.z > a.z ? w : a), undefined)
	)
}

/** Positions of the split windows (from the top, each by its share, thin lines between) */
function dockLayout(): { w: Win; top: number; height: number }[] {
	const g = splitGeom()
	const list = wins
		.filter(w => w.docked && !w.minimized)
		.sort((a, b) => (a.slot ?? a.id) - (b.slot ?? b.id))
	if (!list.length) return []
	const known = list.filter(w => w.share != null)
	const avg = known.length
		? known.reduce((a, w) => a + (w.share as number), 0) / known.length
		: 1
	const shares = list.map(w => w.share ?? avg)
	const total = shares.reduce((a, b) => a + b, 0)
	const avail = Math.max(0, g.chatBottom - g.chatTop - DIV * (list.length - 1))
	let y = g.chatTop
	return list.map((w, i) => {
		const h = (avail * shares[i]) / total
		const r = { w, top: y, height: h }
		y += h + DIV
		return r
	})
}
/** Swaps the positions of two split windows (sizes follow the positions) */
function swapDocked(a: number, b: number) {
	const list = dockLayout()
	const ia = list.findIndex(r => r.w.id === a)
	const ib = list.findIndex(r => r.w.id === b)
	if (ia < 0 || ib < 0) return
	const slots = list.map((r, i) => i)
	;[slots[ia], slots[ib]] = [slots[ib], slots[ia]]
	const heights = list.map(r => r.height)
	smooth()
	wins = wins.map(w => {
		const i = list.findIndex(r => r.w.id === w.id)
		return i < 0 ? w : { ...w, slot: slots[i], share: heights[slots[i]] }
	})
	note(`split: swap windows ${a} and ${b}`)
	emit()
}

/** The line between split windows: dragging redistributes their sizes */
function SubDivider({ index }: { index: number }) {
	useStore()
	const [dy, setDy] = useState(0)
	const list = dockLayout()
	const a = list[index]
	const b = list[index + 1]
	const pan = useRef(
		PanResponder.create({
			onStartShouldSetPanResponder: () => true,
			onMoveShouldSetPanResponder: () => true,
			onPanResponderMove: (_e, g) => setDy(g.dy),
			onPanResponderRelease: (_e, g) => {
				setDy(0)
				const l = dockLayout()
				const A = l[index]
				const B = l[index + 1]
				if (!A || !B) return
				const sum = A.height + B.height
				const ha = clamp(A.height + g.dy, 0, sum)
				smooth()
				// Shrinking one almost entirely turns it into a bubble
				if (ha < 70 || sum - ha < 70) {
					const gone = ha < 70 ? A.w : B.w
					wins = wins.map(w =>
						w.id === gone.id ? { ...w, docked: false, minimized: true } : w,
					)
					note(`split: window ${gone.id} minimized from divider`)
					emit()
					return
				}
				const heights = new Map(l.map(r => [r.w.id, r.height]))
				heights.set(A.w.id, ha)
				heights.set(B.w.id, sum - ha)
				wins = wins.map(w =>
					heights.has(w.id) ? { ...w, share: heights.get(w.id) } : w,
				)
				emit()
			},
			onPanResponderTerminate: () => setDy(0),
		}),
	).current
	if (!a || !b) return null
	const sum = a.height + b.height
	const ha = clamp(a.height + dy, 0, sum)
	const line = a.top + ha + DIV / 2
	const strip = color('BACKGROUND_BASE_LOWEST', '#111214')
	const accent = color('TEXT_BRAND', '#5865f2')
	const danger = color('TEXT_FEEDBACK_CRITICAL', '#f23f43')
	const closing = dy ? (ha < 70 ? 'a' : sum - ha < 70 ? 'b' : null) : null
	return (
		<>
			{dy ? (
				<>
					<View
						pointerEvents="none"
						style={{
							position: 'absolute',
							left: 0,
							right: 0,
							top: a.top,
							height: ha,
							backgroundColor:
								closing === 'a'
									? danger + '55'
									: color('BACKGROUND_BASE_LOW', '#232428'),
							alignItems: 'center',
							justifyContent: 'center',
							zIndex: 999998,
						}}
					>
						<RNText
							numberOfLines={1}
							style={{
								color: color('TEXT_NORMAL', '#fff'),
								fontSize: 13,
								fontWeight: '700',
							}}
						>
							{channelName(a.w.channelId)}
						</RNText>
					</View>
					<View
						pointerEvents="none"
						style={{
							position: 'absolute',
							left: 0,
							right: 0,
							top: a.top + ha + DIV,
							height: sum - ha,
							backgroundColor:
								closing === 'b'
									? danger + '55'
									: color('BACKGROUND_BASE_LOW', '#232428'),
							alignItems: 'center',
							justifyContent: 'center',
							zIndex: 999998,
						}}
					>
						<RNText
							numberOfLines={1}
							style={{
								color: color('TEXT_NORMAL', '#fff'),
								fontSize: 13,
								fontWeight: '700',
							}}
						>
							{channelName(b.w.channelId)}
						</RNText>
					</View>
				</>
			) : null}
			<View
				pointerEvents="none"
				style={{
					position: 'absolute',
					left: 0,
					right: 0,
					top: line - DIV / 2,
					height: DIV,
					backgroundColor: strip,
					zIndex: 999999,
					elevation: 18,
				}}
			/>
			<View
				{...pan.panHandlers}
				style={{
					position: 'absolute',
					left: 0,
					right: 0,
					top: line - DIV_TOUCH / 2,
					height: DIV_TOUCH,
					alignItems: 'center',
					justifyContent: 'center',
					zIndex: 999999,
					elevation: 18,
				}}
			>
				<View
					style={{
						width: 28,
						height: 4,
						borderRadius: 2,
						backgroundColor: dy ? accent : color('INTERACTIVE_MUTED', '#888'),
					}}
				/>
			</View>
		</>
	)
}

/** Split screen actions (divider button, menu) */
const splitActions = {
	swap() {
		const st = settings()
		smooth()
		// Swapping positions keeps each one's size
		save({
			splitSwap: !st.splitSwap,
			splitRatio: 1 - clamp(st.splitRatio ?? 0.5, 0.2, 0.8),
		})
		note(`split swap -> chat ${!st.splitSwap ? 'bottom' : 'top'}`)
	},
	full() {
		const w = frontDocked()
		if (!w) return
		smooth()
		setWin(w.id, { docked: false, maximized: true })
		bringToFront(w.id)
		note(`split: window ${w.id} full screen`)
	},
	popup() {
		smooth()
		wins = wins.map(w =>
			w.docked ? { ...w, docked: false, maximized: false } : w,
		)
		note('split: back to pop-up')
		emit()
	},
	minimize() {
		smooth()
		wins = wins.map(w =>
			w.docked && !w.minimized ? { ...w, docked: false, minimized: true } : w,
		)
		note('split: minimized to bubble')
		emit()
	},
	close() {
		const w = frontDocked()
		if (w) closeWin(w.id)
	},
}

/**
 * Divider: a band with a button in the middle.
 * Dragging changes the ratio; dragging to the end closes (to a bubble) or expands one side. Tap for the menu, double-tap for fullscreen right away.
 */
function Divider() {
	const g = splitGeom()
	const [dy, setDy] = useState(0)
	const [menu, setMenu] = useState(false)
	const menuAnim = useRef(new Animated.Value(0)).current
	const press = useRef(new Animated.Value(0)).current
	const menuTimer = useRef<any>(undefined)
	const lastTap = useRef(0)
	const menuOn = useRef(menu)
	menuOn.current = menu
	useEffect(() => () => clearTimeout(menuTimer.current), [])

	const showMenu = (on: boolean) => {
		clearTimeout(menuTimer.current)
		if (on) {
			setMenu(true)
			menuAnim.setValue(0)
			Animated.spring(menuAnim, {
				toValue: 1,
				useNativeDriver: true,
				stiffness: 420,
				damping: 24,
				mass: 0.6,
			}).start()
			menuTimer.current = setTimeout(() => menuRef.current(false), 5000)
		} else {
			Animated.timing(menuAnim, {
				toValue: 0,
				duration: 120,
				useNativeDriver: true,
			}).start(() => setMenu(false))
		}
	}
	const menuRef = useRef(showMenu)
	menuRef.current = showMenu

	// Which side is nearly gone while dragging (that side closes on release)
	const edgeOf = (d: number): 'chat' | 'discord' | null => {
		const s = splitGeom()
		const frac = (s.L + d - s.SB) / (s.H - s.SB)
		const chatFrac = s.swap ? 1 - frac : frac
		if (chatFrac < 0.12) return 'chat'
		if (chatFrac > 0.88) return 'discord'
		return null
	}

	const pan = useRef(
		PanResponder.create({
			onStartShouldSetPanResponder: () => true,
			onMoveShouldSetPanResponder: () => true,
			onPanResponderGrant: () => {
				Animated.spring(press, {
					toValue: 1,
					useNativeDriver: true,
					stiffness: 500,
					damping: 26,
				}).start()
			},
			onPanResponderMove: (_e, s) => setDy(s.dy),
			onPanResponderRelease: (_e, s) => {
				Animated.spring(press, {
					toValue: 0,
					useNativeDriver: true,
					stiffness: 400,
					damping: 22,
				}).start()
				setDy(0)
				if (Math.abs(s.dy) < 6 && Math.abs(s.dx) < 10) {
					const now = Date.now()
					if (now - lastTap.current < 320) {
						lastTap.current = 0
						menuRef.current(false)
						splitActions.full()
						return
					}
					lastTap.current = now
					menuRef.current(!menuOn.current)
					return
				}
				menuRef.current(false)
				const edge = edgeOf(s.dy)
				if (edge === 'chat') return splitActions.minimize()
				if (edge === 'discord') return splitActions.full()
				const st = splitGeom()
				const ratio = clamp((st.L + s.dy - st.SB) / (st.H - st.SB), 0.2, 0.8)
				smooth()
				save({ splitRatio: ratio })
				note(`split ratio ${Math.round(ratio * 100)}%`)
			},
			onPanResponderTerminate: () => {
				Animated.spring(press, { toValue: 0, useNativeDriver: true }).start()
				setDy(0)
			},
		}),
	).current

	const strip = color('BACKGROUND_BASE_LOWEST', '#111214')
	const accent = color('TEXT_BRAND', '#5865f2')
	const knob = color('INTERACTIVE_NORMAL', '#ddd')
	const subtle = color('BORDER_SUBTLE', '#ffffff22')
	const danger = color('TEXT_FEEDBACK_CRITICAL', '#f23f43')
	const edge = dy ? edgeOf(dy) : null
	const line = clamp(g.L + dy, g.SB + DIV, g.H - DIV)
	const act = (f: () => void) => () => {
		showMenu(false)
		f()
	}

	// While dragging: like Samsung, cover both sides with panels to show the new sizes (it only actually changes on release)
	const fw = frontDocked()
	const chatPanel = {
		top: g.swap ? line + DIV / 2 : g.SB,
		bottom: g.swap ? g.H : line - DIV / 2,
	}
	const discordPanel = {
		top: g.swap ? g.SB : line + DIV / 2,
		bottom: g.swap ? line - DIV / 2 : g.H,
	}
	const panel = (
		key: string,
		r: { top: number; bottom: number },
		closing: boolean,
		filling: boolean,
		label: string,
		names: string[],
		img?: string,
	) => (
		<View
			key={key}
			pointerEvents="none"
			style={{
				position: 'absolute',
				left: 0,
				right: 0,
				top: r.top,
				height: Math.max(0, r.bottom - r.top),
				backgroundColor: closing
					? danger + '55'
					: filling
						? accent + '33'
						: color('BACKGROUND_BASE_LOW', '#232428'),
				alignItems: 'center',
				justifyContent: 'center',
				overflow: 'hidden',
				zIndex: 999998,
			}}
		>
			<View
				style={{
					width: 48,
					height: 48,
					borderRadius: 24,
					overflow: 'hidden',
					alignItems: 'center',
					justifyContent: 'center',
					backgroundColor: strip,
				}}
			>
				{img ? (
					<Image source={{ uri: img }} style={{ width: 48, height: 48 }} />
				) : (
					<DIcon names={names} fallback="#" c={knob} size={26} />
				)}
			</View>
			<RNText
				numberOfLines={1}
				style={{
					marginTop: 8,
					color: color('TEXT_NORMAL', '#fff'),
					fontSize: 13,
					fontWeight: '700',
				}}
			>
				{label}
			</RNText>
		</View>
	)

	return (
		<>
			{dy
				? [
						panel(
							'chat',
							chatPanel,
							edge === 'chat',
							edge === 'discord',
							dockLayout().length > 1
								? `Mini Chat ${dockLayout().length}`
								: fw
									? channelName(fw.channelId)
									: 'Mini Chat',
							fw ? channelIconNames(fw.channelId) : ['ChatIcon'],
							fw ? bubbleImage(fw.channelId) : undefined,
						),
						panel(
							'discord',
							discordPanel,
							edge === 'discord',
							edge === 'chat',
							'Discord',
							['ClydeIcon', 'DiscordIcon', 'HomeIcon'],
						),
					]
				: null}
			{/* Thin visible line, wide grab area */}
			<View
				pointerEvents="none"
				style={{
					position: 'absolute',
					left: 0,
					right: 0,
					top: line - DIV / 2,
					height: DIV,
					backgroundColor: strip,
					zIndex: 999999,
					elevation: 18,
				}}
			/>
			<View
				{...pan.panHandlers}
				style={{
					position: 'absolute',
					left: 0,
					right: 0,
					top: line - DIV_TOUCH / 2,
					height: DIV_TOUCH,
					alignItems: 'center',
					justifyContent: 'center',
					zIndex: 999999,
					elevation: 18,
				}}
			>
				<Animated.View
					style={{
						width: 12,
						height: 12,
						borderRadius: 6,
						backgroundColor: dy ? accent : knob,
						transform: [
							{
								scale: press.interpolate({
									inputRange: [0, 1],
									outputRange: [1, 1.6],
								}),
							},
						],
					}}
				/>
			</View>
			{menu ? (
				<Animated.View
					style={{
						opacity: menuAnim,
						transform: [
							{
								scale: menuAnim.interpolate({
									inputRange: [0, 1],
									outputRange: [0.6, 1],
								}),
							},
						],
						position: 'absolute',
						top: line - 20,
						alignSelf: 'center',
						flexDirection: 'row',
						alignItems: 'center',
						paddingHorizontal: 4,
						height: 40,
						borderRadius: 20,
						backgroundColor: strip,
						borderWidth: 1,
						borderColor: subtle,
						elevation: 20,
						zIndex: 1000001,
					}}
				>
					<BarButton
						names={SWAP_ICON}
						fallback="⇅"
						accent={accent}
						onPress={act(splitActions.swap)}
					/>
					<BarButton
						names={POPUP_ICON}
						fallback="❐"
						accent={accent}
						onPress={act(splitActions.popup)}
					/>
					<BarButton
						names={MIN_ICON}
						fallback="–"
						accent={accent}
						onPress={act(splitActions.minimize)}
					/>
					<BarButton
						names={MAX_ICON}
						fallback="⤢"
						accent={accent}
						onPress={act(splitActions.full)}
					/>
					<BarButton
						names={CLOSE_ICON}
						fallback="×"
						accent={accent}
						onPress={act(splitActions.close)}
					/>
				</Animated.View>
			) : null}
		</>
	)
}

function patchRoot(cleanup: (...f: any[]) => void) {
	cleanup(
		beforeJSX('RNSScreenStack' as any, (args: any[]) => {
			try {
				const props = args[1]
				if (!props || props[SKIP] || !isRootStack(props)) return args as any
				if (!rootActive) {
					rootActive = true
					note('root screen stack wrapped (split screen ready)')
				}
				return [
					SplitStack,
					{ ...props, [WRAP]: args[0] },
					...args.slice(2),
				] as any
			} catch {
				return args as any
			}
		}),
	)
}

// ── Drawing above the whole app (toast slot) ───────────────────────────
function patchToastHost(cleanup: (...f: any[]) => void) {
	cleanup(
		getModuleWithImportedPath(TOAST_PATH, (mod: any) => {
			if (typeof mod?.default !== 'function') {
				note(`toast host not usable: ${describe(mod)}`)
				return
			}
			status.toastHost = true
			cleanup(
				instead(
					mod,
					'default',
					function (this: unknown, args: any[], orig: (...a: any[]) => any) {
						const out = orig.apply(this, args)
						status.toastHostRenders++
						return (
							<>
								{out}
								<Windows host="global" />
							</>
						)
					},
				),
			)
		}) as any,
	)
}

// ── "Open in Mini Chat" in the channel long-press sheet ─────────────────────
/** A single icon (undefined instead of throwing for unknown names) */
function icon(name: string): any {
	try {
		return lookupGeneratedIconComponent(name as any) ?? undefined
	} catch {
		return undefined
	}
}

const nameOf = (t: any): string =>
	t?.name ||
	t?.displayName ||
	t?.type?.name ||
	t?.type?.displayName ||
	t?.render?.name ||
	''
function isGroup(n: any) {
	if (!n || typeof n !== 'object' || Array.isArray(n)) return false
	const G = D().ActionSheetRow?.Group
	return (G && n.type === G) || /ActionSheetRowGroup$/.test(nameOf(n.type))
}
const flat = (c: any): any[] => (Array.isArray(c) ? c.flatMap(flat) : [c])

function addRow(node: any, channel: any, close: () => void, depth = 0): any {
	if (!node || typeof node !== 'object' || depth > 10) return node
	if (Array.isArray(node)) {
		let changed = false
		const out = node.map(n => {
			const r = addRow(n, channel, close, depth + 1)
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
		const { ActionSheetRow } = D()
		if (!ActionSheetRow?.Group) return node
		const kids = Array.isArray(props.children)
			? props.children
			: [props.children]
		if (kids.some((k: any) => k?.key === 'mini-chat')) return node
		const Icon: any =
			icon('WindowLaunchIcon') ?? icon('ChatIcon') ?? icon('ChatSmileIcon')
		status.sheetRows++
		const group = (
			<ActionSheetRow.Group key="mini-chat" hasIcons={!!Icon}>
				<ActionSheetRow
					label="Open in Mini Chat"
					icon={Icon ? <ActionSheetRow.Icon IconComponent={Icon} /> : undefined}
					onPress={() => {
						close()
						setTimeout(() => openChannel(channel.id), 250)
					}}
				/>
			</ActionSheetRow.Group>
		)
		return { ...node, props: { ...props, children: [group, ...kids] } }
	}
	if (props.children == null || typeof props.children !== 'object') return node
	const kids = addRow(props.children, channel, close, depth + 1)
	return kids === props.children
		? node
		: { ...node, props: { ...props, children: kids } }
}

/** The long-press sheet for channels, DMs, group DMs, forum posts and people */
const SHEET_KEY =
	/(Channel|DM|PrivateChannel|Group|ForumPost|Thread|User)\w*LongPress|LongPress\w*(Channel|DM|Thread|User)/i

/** The channel the long-press sheet refers to (for a person, the DM with them) */
function sheetChannel(p: any): any {
	try {
		const CS = S().ChannelStore
		const get = (id: any) =>
			typeof id === 'string' ? CS?.getChannel?.(id) : undefined
		const direct =
			p?.channel ??
			p?.thread ??
			p?.privateChannel ??
			get(p?.channelId) ??
			get(p?.threadId) ??
			get(p?.privateChannelId)
		if (direct?.id) return direct
		const userId = p?.userId ?? p?.user?.id
		if (userId) return get(CS?.getDMFromUserId?.(userId))
	} catch {}
}

const wrapped = new WeakMap<any, any>()
function wrapInner(type: any, channel: any, close: () => void) {
	const MEMO = Symbol.for('react.memo')
	const render = type?.$$typeof === MEMO ? type.type : type
	if (typeof render !== 'function') return
	let w = wrapped.get(type)
	if (!w) {
		w = function MiniChatSheet(props: any) {
			const out = render(props)
			try {
				const r = addRow(
					out,
					props?.channel ?? channel,
					typeof props?.onClose === 'function' ? () => props.onClose() : close,
				)
				if (r === out) note('sheet: inner had no row group')
				return r
			} catch (e: any) {
				note(`sheet inner error: ${e?.message ?? e}`)
				return out
			}
		}
		wrapped.set(type, w)
	}
	return w
}

function patchSheet(cleanup: (...f: any[]) => void) {
	const patched = new WeakSet<any>()
	const render = (args: any[], orig: (...a: any[]) => any, self: unknown) => {
		const out = orig.apply(self, args)
		const p = args[0]
		const channel = sheetChannel(p)
		if (!channel) return out
		const close = () => {
			try {
				if (typeof p?.onClose === 'function') p.onClose()
				else (ActionSheetActionCreators as any).hideActionSheet()
			} catch {}
		}
		try {
			const direct = addRow(out, channel, close)
			if (direct !== out) return direct
			if (out?.type && typeof out.type !== 'string') {
				const w = wrapInner(out.type, channel, close)
				if (w) return { ...out, type: w }
			}
			note(`sheet: no place for the row (${describe(out)})`)
		} catch (e: any) {
			note(`sheet error: ${e?.message ?? e}`)
		}
		return out
	}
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
							SHEET_KEY.test(key) &&
							!/Message/i.test(key) &&
							typeof sheet?.then === 'function'
						) {
							note(`sheet opened: ${key}`)
							args[0] = sheet.then((m: any) => patchMod(m))
						}
					} catch {}
					return orig.apply(this, args)
				},
			),
		)
	} catch (e: any) {
		note(`sheet patch failed: ${e?.message ?? e}`)
	}
	cleanup(
		getModuleWithImportedPath(SHEET_PATH, (m: any) => void patchMod(m)) as any,
	)
}

// ── Copy log ───────────────────────────────────────────────────
function buildLog(): string {
	const lines: string[] = ['Mini Chat log']
	lines.push(`Time: ${new Date().toISOString()}`)
	lines.push(`Plugin: ${VERSION}`)
	try {
		const C: any = (Platform as any).constants ?? {}
		lines.push(`Platform: ${Platform.OS} ${Platform.Version}`)
		lines.push(`Device: ${C.Manufacturer ?? '?'} ${C.Model ?? '?'}`)
	} catch {}
	lines.push(`Settings: ${JSON.stringify(settings())}`)
	lines.push(`Status: ${JSON.stringify(status)}`)
	lines.push(
		`Last channel: ${lastChannel ?? 'none'} (${lastChannel ? channelName(lastChannel) : ''}), guild ${lastGuild ?? 'none'}`,
	)
	lines.push(`Screen props: ${propsSummary}`)
	lines.push(
		`Windows: ${wins.length ? wins.map(w => `#${w.id} ${channelName(w.channelId)} ${w.docked ? 'docked' : `${Math.round(w.w)}x${Math.round(w.h)}`}${w.minimized ? ' min' : ''}`).join(', ') : 'none'}`,
	)
	try {
		lines.push(
			`Selected channel: ${S().SelectedChannelStore?.getChannelId?.() ?? 'none'}`,
		)
	} catch {}
	lines.push('')
	lines.push('Recent:')
	lines.push(logs.length ? logs.join('\n') : '(nothing yet)')
	return lines.join('\n')
}
function copyLog() {
	try {
		Clipboard.setString(buildLog())
		toast('Mini Chat log copied')
	} catch {}
}

// ── Settings screen ───────────────────────────────────────────────────
function SettingsPage() {
	useStore()
	storage?.use?.()
	const {
		Stack,
		TableRowGroup,
		TableRow,
		TableRadioGroup,
		TableRadioRow,
		Button,
		Text,
	} = D()
	const s = settings()
	const current = (() => {
		try {
			return S().SelectedChannelStore?.getChannelId?.()
		} catch {
			return undefined
		}
	})()
	return (
		<ScrollView contentContainerStyle={{ padding: 16, gap: 16 }}>
			<Stack spacing={16}>
				<Text variant="text-sm/normal" color="text-muted">
					Long press a channel and pick "Open in Mini Chat". Drag the title bar
					to move a window, drag the corner to resize it, "–" to shrink it into
					a bubble. Double tap the title bar to fill the screen. Drag a window
					to the top edge (or use the split button) for split screen: drag the
					title bar across the middle line (or onto another split window) to
					swap, the back button acts on the Mini Chat you touched last, drag the
					middle dot to change the size, drag it to an edge to close or fill a
					side, tap it for swap, pop-up, minimize, full screen and close, double
					tap it to fill the screen.
				</Text>
				<TableRowGroup title="Open">
					<TableRow
						label="Open the current channel"
						subLabel={current ? channelName(current) : 'No channel open'}
						onPress={() => current && openChannel(current)}
						arrow
					/>
					{wins.length ? (
						<TableRow
							label="Close all windows"
							onPress={() => {
								wins = []
								emit()
							}}
						/>
					) : null}
				</TableRowGroup>
				{TableRadioGroup && TableRadioRow ? (
					<TableRadioGroup
						title="Draw windows"
						defaultValue={s.host}
						onChange={(v: Host) => void save({ host: v })}
					>
						<TableRadioRow
							label="Over the whole app"
							subLabel="Stays open on every screen"
							value="global"
						/>
						<TableRadioRow
							label="Inside the chat screen"
							subLabel="Try this if windows fail to show a channel"
							value="screen"
						/>
					</TableRadioGroup>
				) : null}
				<Button
					text="Copy log"
					variant="secondary"
					size="lg"
					onPress={copyLog}
				/>
			</Stack>
		</ScrollView>
	)
}

export default plugin({
	jsonStorage: { load: true, default: DEFAULTS },
	start({ cleanup, jsonStorage }: any) {
		storage = jsonStorage
		note(`start ${VERSION}`)
		startCleanup = cleanup
		const bind = (exports: any, how: string) => {
			if (!exports || Screen) return
			try {
				note(`screen module ${how}`)
				patchScreen(exports, cleanup)
				emit()
				rememberScreenId()
			} catch (e: any) {
				note(`screen patch failed: ${e?.message ?? e}`)
			}
		}
		cleanup(
			getModuleWithImportedPath(SCREEN_PATH, (exports: any) => {
				if (exports) bind(exports, 'loaded')
				// If no channel has been opened yet, the screen module isn't loaded: wait until it loads
				else
					cleanup(
						waitForModuleWithImportedPath(SCREEN_PATH, (x: any) =>
							bind(x, 'loaded later'),
						) as any,
					)
			}) as any,
		)
		try {
			patchRoot(cleanup)
		} catch (e: any) {
			note(`app root failed: ${e?.message ?? e}`)
		}
		try {
			patchToastHost(cleanup)
		} catch (e: any) {
			note(`toast host failed: ${e?.message ?? e}`)
		}
		try {
			patchSheet(cleanup)
		} catch (e: any) {
			note(`sheet failed: ${e?.message ?? e}`)
		}
		try {
			patchAck(cleanup)
			patchOverlays(cleanup)
		} catch (e: any) {
			note(`overlay/ack failed: ${e?.message ?? e}`)
		}
		cleanup(() => {
			wins = []
			focusId = null
			try {
				backSub?.remove?.()
			} catch {}
			emit()
		})
	},
	SettingsComponent: SettingsPage,
} as any)
