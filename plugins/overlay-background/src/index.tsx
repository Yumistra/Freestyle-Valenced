import { Tokens } from '@valenced/discord/common/tokens'
import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import { getModuleWithImportedPath } from '@valenced/discord/utils/modules/finders'
import { getModules, lookupModules } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { instead as rawInstead } from '@valenced/patcher'

/**
 * If the Valenced patcher fails (e.g. a function another plugin already wrapped, "trap result is not configurable"),
 * replace the function directly so the feature still works. If that fails too, only that patch is skipped.
 */
const failedPatches: string[] = []
function instead(
	obj: any,
	name: string,
	fn: (this: any, args: any[], orig: any) => any,
): () => void {
	try {
		return rawInstead(obj, name, fn)
	} catch (e) {
		const why = String((e as any)?.message ?? e)
		try {
			const prev = obj[name]
			if (typeof prev !== 'function') throw new Error('not a function')
			const wrapped = function (this: any) {
				return fn.call(this, Array.prototype.slice.call(arguments), prev)
			}
			try {
				Object.defineProperty(obj, name, {
					value: wrapped,
					configurable: true,
					writable: true,
					enumerable: true,
				})
			} catch {
				obj[name] = wrapped
			}
			if (obj[name] !== wrapped) throw new Error('could not replace')
			failedPatches.push(`${name}: fallback used (${why})`)
			return () => {
				if (obj[name] !== wrapped) return
				try {
					Object.defineProperty(obj, name, {
						value: prev,
						configurable: true,
						writable: true,
						enumerable: true,
					})
				} catch {
					obj[name] = prev
				}
			}
		} catch (e2) {
			failedPatches.push(
				`${name}: skipped (${why}; ${String((e2 as any)?.message ?? e2)})`,
			)
			return () => {}
		}
	}
}
import {
	cloneElement,
	createContext,
	createElement,
	isValidElement,
	useContext,
	useEffect,
	useState,
} from 'react'
import { LayoutAnimation, ScrollView, StyleSheet, View } from 'react-native'

/**
 * Forums and threads open by stacking one more channel screen (StandaloneChannelScreen) on top of the chat.
 *
 * Mode "screen" (default): the top screen is made semi-transparent so the chat screen right below shows through.
 *  - Remove the background colors the top screen paints itself, and lay a single background layer at the chosen opacity
 *  - Discord hides fully covered screens below (opacity 0 + Freeze). Keep just the one screen directly below visible
 * Mode "image": only the theme background image shows through instead of the screen below (1.1.0 behavior)
 */

const SCREEN_PATH =
	'modules/main_tabs_v2/native/channel/StandaloneChannelScreen.tsx'
const STYLES_PATH =
	'modules/main_tabs_v2/native/panels/useMainTabsChannelScreenStyles.tsx'
const MAX_DEPTH = 8

type Mode = 'screen' | 'image'
interface Settings {
	mode: Mode
	/** Opacity of the top screen's background color (0–1). Higher means less of the screen below shows through */
	alpha: number
}
const DEFAULTS: Settings = { mode: 'screen', alpha: 0 }

let storage: any
let cachedFrom: unknown
let cached: Settings | undefined
/** Called on every screen render, so reuse what was built if the stored data is unchanged */
const settings = (): Settings => {
	const saved = storage?.cache ?? {}
	if (!cached || cachedFrom !== saved) {
		cached = { ...DEFAULTS, ...saved }
		cachedFrom = saved
	}
	return cached
}

interface ScreenProps {
	isNavigationScreen?: boolean
	screenIndex?: number
}

// ../discord_app/modules/client_themes/native/ThemedGradient.tsx
let gradientModule: { default: any } | undefined
/** Context telling whether we're inside a stacked top screen (created in start once React is ready) */
let OverlayContext: any
// ../discord_common/js/packages/design/components/ThemeContextProvider/ThemeContext.tsx
let ThemeContextModule: { ThemeContext: any } | undefined

/**
 * A marker attached to the theme context inside the top screen. When style colors are resolved (getSemanticColorContextFromThemeContext → resolveSemanticColor),
 * the screen background (surface) color becomes transparent if this marker is present
 */
const MARK = '__yumistraOverlay'
const markedContexts = new WeakMap<object, object>()
function markContext(ctx: any) {
	if (!ctx || typeof ctx !== 'object') return ctx
	let marked = markedContexts.get(ctx)
	if (!marked) {
		// The key must differ so createStyles caches separately and colors are re-resolved
		marked = { ...ctx, key: `${ctx.key ?? ''}:overlay`, [MARK]: true }
		markedContexts.set(ctx, marked)
	}
	return marked
}

/** Wraps the inside of the top screen in the marked theme context */
function OverlayTheme({ children }: { children: any }) {
	const Ctx = ThemeContextModule?.ThemeContext
	// The hook is always called once (if the context isn't found, ours is used instead)
	const ctx: any = useContext(Ctx ?? OverlayContext)
	if (!Ctx || !ctx || typeof ctx !== 'object') return children
	return createElement(Ctx.Provider, { value: markContext(ctx) }, children)
}

const SURFACES = [
	'BACKGROUND_BASE_LOWER',
	'BACKGROUND_BASE_LOW',
	'BACKGROUND_BASE_LOWEST',
	'CHANNEL_BACKGROUND_DEFAULT',
	'STANDALONE_CHANNEL_CONTENT_BACKGROUND',
	'BG_BASE_PRIMARY',
	'BG_BASE_SECONDARY',
]
const TRANSPARENT = '#00000000'
const rgbOf = (c: unknown) =>
	typeof c === 'string' && /^#[0-9a-f]{6}/i.test(c)
		? c.slice(1, 7).toLowerCase()
		: undefined
let ScreenMemo: any

// screenIndex of the channel screens currently shown (mount count)
const mounted = new Map<number, number>()
const topIndex = () => {
	let max = -1
	for (const [i, n] of mounted) if (n > 0 && i > max) max = i
	return max
}

// Status shown in the settings screen
const status = {
	contextPatched: false,
	surfacesCleared: 0,
	gradientsHidden: 0,
	revealed: 0,
	screenPatched: false,
	stylesPatched: false,
	stylesCalls: 0,
	coveredCleared: 0,
	freezePatched: 0,
	freezeCalls: 0,
	overlays: 0,
	stripped: 0,
	frozenSeen: 0,
	unfrozen: 0,
	lastError: '',
}

// The bottom chat is screenIndex 0. Only screens stacked above it are touched
const isOverlayScreen = (props: ScreenProps | undefined) =>
	(props?.screenIndex ?? 0) > 0

function hasBackground(style: unknown) {
	if (!style) return false
	try {
		const bg = (StyleSheet.flatten(style as any) as any)?.backgroundColor
		return bg != null && bg !== 'transparent'
	} catch {
		return false
	}
}

const CLEAR = { backgroundColor: 'transparent' }

/** Removes background colors from the elements this screen creates (not inside child components) */
function stripBackgrounds(node: any, depth: number): any {
	if (depth > MAX_DEPTH || node == null || typeof node !== 'object') return node
	if (Array.isArray(node)) {
		let changed = false
		const next = node.map(child => {
			const c = stripBackgrounds(child, depth)
			if (c !== child) changed = true
			return c
		})
		return changed ? next : node
	}
	if (!isValidElement(node)) return node

	const props: any = node.props
	const patch: any = {}
	let changed = false
	if (hasBackground(props.style)) {
		patch.style = [props.style, CLEAR]
		status.stripped++
		changed = true
	}
	const children = props.children
	if (children != null && typeof children !== 'function') {
		const next = stripBackgrounds(children, depth + 1)
		if (next !== children) {
			patch.children = next
			changed = true
		}
	}
	return changed ? cloneElement(node, patch) : node
}

/** Applies opacity to the theme's base background color (BACKGROUND_BASE_LOWER) */
function surfaceColor(alpha: number) {
	let base = '#000000'
	try {
		const tokens: any = Tokens
		const theme = (Stores as any).ThemeStore?.theme ?? 'dark'
		const resolved = tokens.default.internal.resolveSemanticColor(
			theme,
			tokens.default.colors.BACKGROUND_BASE_LOWER,
		)
		if (typeof resolved === 'string' && /^#[0-9a-f]{6}/i.test(resolved))
			base = resolved.slice(0, 7)
	} catch {}
	const a = Math.round(Math.min(1, Math.max(0, alpha)) * 255)
		.toString(16)
		.padStart(2, '0')
	return base + a
}

function useMountedIndex(index: number | undefined) {
	useEffect(() => {
		if (typeof index !== 'number') return
		mounted.set(index, (mounted.get(index) ?? 0) + 1)
		return () => {
			const n = (mounted.get(index) ?? 1) - 1
			if (n > 0) mounted.set(index, n)
			else mounted.delete(index)
		}
	}, [index])
}

function patchScreen(exports: any, cleanup: (...f: Array<() => void>) => void) {
	const Screen = exports?.default
	if (typeof Screen?.type !== 'function') return
	ScreenMemo = Screen
	status.screenPatched = true
	cleanup(
		instead(Screen, 'type', function (this: any, args: any[], orig: any) {
			const props: ScreenProps & { isNavigationTTIVisible?: boolean } = args[0]
			useMountedIndex(props?.screenIndex)
			let callArgs = args
			// 350.8: covered screens get isNavigationTTIVisible=false and NavTTISurfaceProvider (visibilityMode 'prerendered') hides them entirely.
			// The screen directly below the top one is passed as still visible
			if (
				settings().mode === 'screen' &&
				props?.isNavigationTTIVisible === false &&
				typeof props.screenIndex === 'number' &&
				props.screenIndex === topIndex() - 1
			) {
				callArgs = [
					{ ...props, isNavigationTTIVisible: true },
					...args.slice(1),
				]
				status.revealed++
			}
			const el = orig.apply(this, callArgs)
			if (!el || !isOverlayScreen(props)) return el
			status.overlays++
			try {
				const s = settings()
				let stripped = stripBackgrounds(el, 0)
				// The background layer in the chat area (ThemedGradient) draws opaque when there's a theme background and hides the screen below.
				// Mark it so that layer is hidden inside this screen
				if (s.mode === 'screen' && OverlayContext) {
					stripped = createElement(
						OverlayContext.Provider,
						{ value: true },
						stripped,
					)
					// Make even the semi-transparent backgrounds of inner components (chat list, input etc.) transparent (with 0% overlay the screen below shows as is)
					stripped = createElement(OverlayTheme, null, stripped)
				}
				if (s.mode === 'image') {
					if (!gradientModule?.default) return stripped
					return createElement(
						View,
						{ style: { flex: 1 } },
						createElement(gradientModule.default, {
							key: 'overlay-background',
							absolute: true,
							mix: true,
						}),
						stripped,
					)
				}
				// With 0% extra background, only the inner semi-transparent backgrounds remain and it shows through as is
				if (!(s.alpha > 0)) return stripped
				return createElement(
					View,
					{ style: { flex: 1 } },
					createElement(View, {
						key: 'overlay-background',
						pointerEvents: 'none',
						style: [
							StyleSheet.absoluteFill,
							{ backgroundColor: surfaceColor(s.alpha) },
						],
					}),
					stripped,
				)
			} catch (e) {
				status.lastError = String((e as Error)?.message ?? e)
				return el
			}
		}),
	)
}

/** Returns transparent for the surface color (screen background) in the marked context */
function patchSurfaceColors(cleanup: (...f: Array<() => void>) => void) {
	let internal: any
	try {
		internal = (Tokens as any).default.internal
	} catch {}
	if (typeof internal?.resolveSemanticColor !== 'function') return
	const surfaceCache = new Map<string, Set<string>>()
	cleanup(
		instead(
			internal,
			'resolveSemanticColor',
			function (this: any, args: any[], orig: any) {
				const out = orig.apply(this, args)
				const ctx = args[2]
				if (!ctx?.[MARK] || settings().mode !== 'screen') return out
				const rgb = rgbOf(out)
				if (!rgb) return out
				const theme = args[0]
				const cacheKey = `${theme}`
				let surfaces = surfaceCache.get(cacheKey)
				if (!surfaces) {
					surfaces = new Set()
					const plain = { ...ctx }
					delete plain[MARK]
					const colors = (Tokens as any).default.colors
					for (const name of SURFACES) {
						try {
							const c = rgbOf(orig.apply(this, [theme, colors[name], plain]))
							if (c) surfaces.add(c)
						} catch {}
					}
					surfaceCache.set(cacheKey, surfaces)
				}
				if (!surfaces.has(rgb)) return out
				status.surfacesCleared++
				return TRANSPARENT
			},
		),
	)
}

/** Prevents fully covered screens from being hidden with opacity 0 (clears the 4th argument isCompletelyCovered) */
function patchScreenStyles(
	exports: any,
	cleanup: (...f: Array<() => void>) => void,
) {
	if (typeof exports?.useMainTabsChannelScreenStyles !== 'function') return
	status.stylesPatched = true
	cleanup(
		instead(
			exports,
			'useMainTabsChannelScreenStyles',
			function (this: any, args: any[], orig: any) {
				status.stylesCalls++
				if (settings().mode !== 'screen') return orig.apply(this, args)
				if (args[3] != null) status.coveredCleared++
				const next = args.slice()
				next[3] = undefined
				return orig.apply(this, next)
			},
		),
	)
}

/**
 * If what's inside Freeze is a channel screen, find that screen's index.
 * 350.8 structure: Freeze > View > (screen visibility tracking component, props.index) > StandaloneChannelScreen
 */
function screenIndexOf(node: any, depth: number): number | undefined {
	if (depth > 5 || node == null || typeof node !== 'object') return
	if (Array.isArray(node)) {
		for (const child of node) {
			const i = screenIndexOf(child, depth)
			if (i !== undefined) return i
		}
		return
	}
	if (!isValidElement(node)) return
	const props: any = node.props
	if (
		ScreenMemo &&
		node.type === ScreenMemo &&
		typeof props.screenIndex === 'number'
	)
		return props.screenIndex
	if (
		typeof props.index === 'number' &&
		'highestFullyRenderedScreenIndex' in props
	)
		return props.index
	return screenIndexOf(props.children, depth + 1)
}

/** The channel screen directly below the top screen isn't frozen (Freeze, hidden) */
function patchFreeze(
	mod: any,
	cleanup: (...f: Array<() => void>) => void,
	done: Set<unknown>,
) {
	if (typeof mod?.Freeze !== 'function' || done.has(mod)) return
	done.add(mod)
	status.freezePatched++
	cleanup(
		instead(mod, 'Freeze', function (this: any, args: any[], orig: any) {
			const props = args[0]
			status.freezeCalls++
			if (props?.freeze && settings().mode === 'screen') {
				const index = screenIndexOf(props.children, 0)
				if (typeof index === 'number') status.frozenSeen++
				if (typeof index === 'number' && index === topIndex() - 1) {
					status.unfrozen++
					return orig.apply(this, [
						{ ...props, freeze: false },
						...args.slice(1),
					])
				}
			}
			return orig.apply(this, args)
		}),
	)
}

/** A single theme color (fallback color on failure) */
function tokenColor(name: string, fallback: string) {
	try {
		const tokens: any = Tokens
		const theme = (Stores as any).ThemeStore?.theme ?? 'dark'
		const c = tokens.default.internal.resolveSemanticColor(
			theme,
			tokens.default.colors[name],
		)
		return typeof c === 'string' ? c : fallback
	} catch {
		return fallback
	}
}

/** Look of one chat row (avatar + two text bars) */
function FakeMessage({
	name,
	width,
	color,
	muted,
}: {
	name: string
	width: string
	color: string
	muted: string
}) {
	return (
		<View
			style={{
				flexDirection: 'row',
				alignItems: 'center',
				gap: 8,
				marginBottom: 10,
			}}
		>
			<View
				style={{
					width: 22,
					height: 22,
					borderRadius: 11,
					backgroundColor: name,
				}}
			/>
			<View style={{ flex: 1, gap: 4 }}>
				<View
					style={{
						width: '35%',
						height: 6,
						borderRadius: 3,
						backgroundColor: color,
					}}
				/>
				<View
					style={{
						width: width as any,
						height: 6,
						borderRadius: 3,
						backgroundColor: muted,
					}}
				/>
			</View>
		</View>
	)
}

/** Previews a thread covering the chat below */
function Preview({ mode, alpha }: { mode: Mode; alpha: number }) {
	const Gradient = gradientModule?.default
	const brand = tokenColor('TEXT_BRAND', '#c92e5c')
	const text = tokenColor('TEXT_DEFAULT', '#fff7f9')
	const muted = tokenColor('TEXT_MUTED', '#a17882')
	const border = tokenColor('BORDER_SUBTLE', '#ffffff22')
	const showBeneath = mode === 'screen'
	return (
		<View
			style={{
				height: 190,
				borderRadius: 16,
				overflow: 'hidden',
				backgroundColor: tokenColor('BACKGROUND_BASE_LOWER', '#2b0d1c'),
			}}
		>
			{Gradient ? <Gradient absolute /> : null}
			{/* The chat screen below */}
			{showBeneath && (
				<View style={{ position: 'absolute', top: 16, left: 14, right: 14 }}>
					<FakeMessage name={brand} width="80%" color={text} muted={muted} />
					<FakeMessage name={muted} width="55%" color={text} muted={muted} />
					<FakeMessage name={brand} width="70%" color={text} muted={muted} />
					<FakeMessage name={muted} width="45%" color={text} muted={muted} />
				</View>
			)}
			{/* The thread screen on top */}
			<View
				style={{
					position: 'absolute',
					top: 0,
					bottom: 0,
					left: 56,
					right: 0,
					borderLeftWidth: 1,
					borderLeftColor: border,
					backgroundColor:
						mode === 'screen' ? surfaceColor(alpha) : 'transparent',
					paddingTop: 30,
					paddingHorizontal: 12,
				}}
			>
				<View
					style={{
						position: 'absolute',
						top: 10,
						left: 12,
						width: 70,
						height: 8,
						borderRadius: 4,
						backgroundColor: brand,
					}}
				/>
				<FakeMessage name={brand} width="65%" color={text} muted={text} />
				<FakeMessage name={muted} width="85%" color={text} muted={text} />
				<FakeMessage name={brand} width="50%" color={text} muted={text} />
			</View>
		</View>
	)
}

/** A slider that saves on release (only shows the value while dragging) */
function AlphaSlider({
	value,
	onChange,
	onCommit,
}: {
	value: number
	onChange(v: number): void
	onCommit(v: number): void
}) {
	const { Slider, TableRow, Text } = Design as any
	return (
		<TableRow
			label="Tint"
			trailing={
				<Text variant="text-sm/semibold" color="text-muted">
					{value > 0 ? `${Math.round(value * 100)}%` : 'Off'}
				</Text>
			}
			subLabel={
				Slider ? (
					<Slider
						value={value}
						step={0.05}
						// Names differ between Discord versions (351: minimumValue·onSlidingComplete, 352+: minValue·onChangeEnd)
						minimumValue={0}
						maximumValue={0.9}
						minValue={0}
						maxValue={0.9}
						onValueChange={(x: unknown) => typeof x === 'number' && onChange(x)}
						onChange={(x: unknown) => typeof x === 'number' && onChange(x)}
						onSlidingComplete={(x: unknown) =>
							typeof x === 'number' && onCommit(x)
						}
						onChangeEnd={(x: unknown) => typeof x === 'number' && onCommit(x)}
					/>
				) : undefined
			}
		/>
	)
}

function StatusRows() {
	const { TableRow, Text } = Design as any
	const [open, setOpen] = useState(false)
	const working =
		status.screenPatched && status.stylesPatched && !!gradientModule
	const summary = working
		? status.gradientsHidden > 0
			? 'Working'
			: 'Ready'
		: 'Some patches failed'
	const rows: Array<[string, string]> = [
		['Channel screen', status.screenPatched ? 'patched' : 'not found'],
		['Gradients hidden', `${status.gradientsHidden}`],
		[
			'Surfaces',
			`${status.contextPatched ? 'patched' : 'not found'}, ${status.surfacesCleared}`,
		],
		['Revealed', `${status.revealed}`],
		[
			'Styles',
			`${status.stylesPatched ? 'patched' : 'not found'}, ${status.coveredCleared}`,
		],
		['Freeze', `${status.freezePatched}, ${status.unfrozen}`],
		['Overlays', `${status.overlays}, ${status.stripped}`],
	]
	if (status.lastError) rows.push(['Last error', status.lastError])
	for (const f of failedPatches) rows.push(['Patch', f])
	return [
		<TableRow
			key="summary"
			label={summary}
			trailing={<Text variant="text-lg/bold">{working ? '✓' : '!'}</Text>}
			onPress={() => (
				LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut),
				setOpen(!open)
			)}
		/>,
		...(open
			? rows.map(([k, v]) => (
					<TableRow
						key={k}
						label={k}
						trailing={
							<Text variant="text-sm/medium" color="text-muted">
								{v}
							</Text>
						}
					/>
				))
			: []),
	]
}

function SettingsPage({ api }: { api: any }) {
	const { Stack, TableRadioGroup, TableRadioRow, TableRowGroup, Text } =
		Design as any
	const [s, setS] = useState<Settings>(settings)
	const [alpha, setAlpha] = useState(s.alpha)
	const save = (patch: Partial<Settings>) => {
		if ('mode' in patch)
			LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut)
		const next = { ...s, ...patch }
		setS(next)
		api.jsonStorage.set({ ...next, v: 2 }, true)
	}
	return (
		<ScrollView style={{ flex: 1 }}>
			<Stack spacing={24} style={{ padding: 16, paddingBottom: 48 }}>
				<Preview mode={s.mode} alpha={alpha} />

				<TableRadioGroup
					title="Show"
					value={s.mode}
					onChange={(mode: Mode) => save({ mode })}
				>
					<TableRadioRow value="screen" label="Chat" />
					<TableRadioRow value="image" label="Background image" />
				</TableRadioGroup>

				{s.mode === 'screen' && (
					<TableRowGroup title="Opacity">
						<AlphaSlider
							value={alpha}
							onChange={setAlpha}
							onCommit={v => save({ alpha: Math.round(v * 100) / 100 })}
						/>
					</TableRowGroup>
				)}

				<TableRowGroup title="Status">{StatusRows()}</TableRowGroup>
			</Stack>
		</ScrollView>
	)
}

export default plugin({
	jsonStorage: { load: true, default: DEFAULTS },
	async start({ cleanup, jsonStorage }: any) {
		storage = jsonStorage
		// 1.2.2: the overlay background default changed from 70% → none. Old values are reset once
		try {
			const saved = (await jsonStorage.get()) ?? {}
			if (saved.v !== 2)
				await jsonStorage.set({ ...DEFAULTS, ...saved, alpha: 0, v: 2 }, true)
		} catch {}
		OverlayContext ??= createContext(false)
		patchSurfaceColors(cleanup)
		const freezeDone = new Set<unknown>()
		for (const [mod] of lookupModules(withProps('Freeze')))
			patchFreeze(mod, cleanup, freezeDone)
		cleanup(
			getModules(
				withProps('CustomThemedGradient', 'validateColors'),
				(mod: any) => {
					gradientModule = mod
					if (typeof mod?.default !== 'function') return
					cleanup(
						instead(
							mod,
							'default',
							function (this: any, args: any[], orig: any) {
								const inOverlay = useContext(OverlayContext)
								const out = orig.apply(this, args)
								if (!inOverlay || settings().mode !== 'screen') return out
								status.gradientsHidden++
								// To keep hook order, the original is rendered too but hidden
								return createElement(View, { style: { display: 'none' } }, out)
							},
						),
					)
				},
				{ cached: true } as any,
			),
			getModules(withProps('Freeze'), (mod: any) =>
				patchFreeze(mod, cleanup, freezeDone),
			),
			getModules(
				withProps('ThemeContext', 'useThemeContext'),
				(mod: any) => {
					ThemeContextModule = mod
				},
				{ cached: true } as any,
			),
			getModules(
				withProps('getSemanticColorContextFromThemeContext'),
				(mod: any) => {
					cleanup(
						instead(
							mod,
							'getSemanticColorContextFromThemeContext',
							function (this: any, args: any[], orig: any) {
								const out = orig.apply(this, args)
								return args[0]?.[MARK] && out && typeof out === 'object'
									? { ...out, [MARK]: true }
									: out
							},
						),
					)
					status.contextPatched = true
				},
				{ cached: true } as any,
			),
			getModuleWithImportedPath(SCREEN_PATH, (exports: any) =>
				patchScreen(exports, cleanup),
			),
			getModuleWithImportedPath(STYLES_PATH, (exports: any) =>
				patchScreenStyles(exports, cleanup),
			),
		)
	},
	SettingsComponent: SettingsPage,
} as any)
