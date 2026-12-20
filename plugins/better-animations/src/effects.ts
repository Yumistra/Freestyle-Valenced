/**
 * Animation type definitions.
 *
 * An effect only describes the "hidden" state. The visible state is always the original look (opacity 1, no offset, scale 1, no rotation).
 * Entering animates hidden → original; exiting animates original → the exit effect's hidden state.
 * Screen transitions may also describe how the screen underneath changes (under) and how much it is dimmed (dim).
 */

export type ModuleKey =
	| 'messages'
	| 'lists'
	| 'stack'
	| 'push'
	| 'modal'
	| 'panel'
	| 'channelList'
	| 'servers'
	| 'folder'
	| 'sheet'
	| 'menu'
	| 'alert'
	| 'backdrop'
	| 'toast'
	| 'notice'
	| 'subtle'
	| 'media'
	| 'press'

export interface Hidden {
	/** Opacity */
	o?: number
	/** Offset (px) */
	tx?: number
	ty?: number
	/** Offset (fraction of width/height) */
	txW?: number
	tyH?: number
	/** Scale / vertical scale */
	s?: number
	sy?: number
	/** Rotation (deg) / X-axis flip (deg) / Y-axis flip (deg) */
	r?: number
	rx?: number
	ry?: number
	/** Popup menu: grows and shrinks from the corner nearest the press */
	anchor?: boolean
	/** Toast/folder: comes in from outside the screen (or folder) edge */
	edge?: boolean
}

export interface Effect {
	id: string
	label: string
	hidden?: Hidden
	under?: Hidden
	dim?: number
	/** Back swipe direction */
	gesture?: 'horizontal' | 'vertical'
	/** With "same on exit", leaves through the opposite side it came in from (enters from below, exits upward) */
	through?: boolean
}

export const DEFAULT_ID = 'default'
/** Exit uses the same effect as enter */
export const SAME_ID = 'same'
/** Exit continues through to the opposite side */
export const THROUGH_ID = 'through'

export const NORMAL: Required<Omit<Hidden, 'anchor' | 'edge'>> = {
	o: 1,
	tx: 0,
	ty: 0,
	txW: 0,
	tyH: 0,
	s: 1,
	sy: 1,
	r: 0,
	rx: 0,
	ry: 0,
}

export type Normalized = ReturnType<typeof normalize>

export function normalize(h: Hidden | undefined) {
	return { ...NORMAL, anchor: false, edge: false, ...(h ?? {}) }
}

// ── Messages (native; when a message appears or is deleted in chat) ─────────────────
// The real values live in native code (Kotlin) under the same names. hidden here is for the preview (px ≈ dp)
export const MESSAGE_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{ id: 'rise', label: 'Rise', hidden: { o: 0, ty: 28 } },
	{ id: 'fade', label: 'Fade', hidden: { o: 0 } },
	{ id: 'slip', label: 'Slip', hidden: { o: 0, tx: 40 } },
	{ id: 'slide', label: 'Slide', hidden: { txW: 1 } },
	{ id: 'side', label: 'From left', hidden: { o: 0, tx: -48 } },
	{ id: 'scale', label: 'Scale', hidden: { o: 0, s: 0.9 } },
	{ id: 'pop', label: 'Pop', hidden: { o: 0, s: 0.6 } },
	{ id: 'point', label: 'Point', hidden: { o: 0, s: 0.2 } },
	{ id: 'drop', label: 'Drop', hidden: { o: 0, ty: 40, s: 0.92 } },
	{ id: 'flip', label: 'Flip', hidden: { o: 0, rx: 70 } },
	{ id: 'blur', label: 'Blur', hidden: { o: 0, s: 1.04 } },
	{ id: 'circle', label: 'Circle', hidden: { o: 0.3, s: 0.4 } },
	{
		id: 'outOfBounds',
		label: 'Out of bounds',
		hidden: { txW: 0.9, s: 1.25, r: 4 },
	},
	{ id: 'wave', label: 'Wave', hidden: { o: 0, ty: 22, r: -5 } },
	{ id: 'none', label: 'None' },
]

// ── Cask 3 (iOS list scroll animations) ─────────────────────────────
// The 15 effects from https://github.com/ryannair05/Cask-3. ids are "cask.<name>"
// hidden is an approximation for previews and removal. The real motion is drawn as in the original by native (Cask.kt) and JS (CaskCell)
export const CASK_STYLES: Array<{
	name: string
	label: string
	hidden: Hidden
}> = [
	{ name: 'fade', label: 'Fade', hidden: { o: 0 } },
	{ name: 'flip', label: 'Flip', hidden: { rx: 180 } },
	{ name: 'bounce', label: 'Bounce', hidden: { s: 1, sy: 1, o: 0.2 } },
	{ name: 'color', label: 'Color', hidden: { o: 0.6 } },
	{ name: 'permanentColor', label: 'Permanent color', hidden: { o: 0.6 } },
	{ name: 'glitch', label: 'Glitch', hidden: { s: 0.4 } },
	{ name: 'helix', label: 'Helix', hidden: { ry: 180 } },
	{ name: 'rotate', label: 'Rotate', hidden: { r: 106 } },
	{ name: 'zoom', label: 'Zoom', hidden: { s: 5 } },
	{ name: 'drop', label: 'Drop', hidden: { ty: -150 } },
	{ name: 'stretch', label: 'Stretch', hidden: { o: 0.2 } },
	{ name: 'slide', label: 'Slide', hidden: { txW: 1 } },
	{ name: 'shake', label: 'Shake', hidden: { tx: 10 } },
	{ name: 'swing', label: 'Swing', hidden: { tx: 40 } },
	{ name: 'jiggle', label: 'Jiggle', hidden: { r: 4 } },
]

const caskEffects = (prefix: string): Effect[] =>
	CASK_STYLES.map(c => ({
		id: `cask.${c.name}`,
		label: `${prefix}${c.label}`,
		hidden: c.hidden,
	}))

export const caskStyleOf = (id: string | undefined) =>
	id?.startsWith('cask.') ? id.slice(5) : undefined

// ── List scroll (rows newly revealed by scrolling) ─────────────────────────────
export const LIST_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	...caskEffects(''),
]

// ── Settings/menu screens (Discord's inner screen transitions) ─────────────────────────────
export const STACK_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{
		id: 'slip',
		label: 'Slip',
		hidden: { o: 0, txW: 0.25 },
		under: { txW: -0.08 },
	},
	{
		id: 'slide',
		label: 'Slide',
		hidden: { txW: 1 },
		under: { txW: -0.3 },
		dim: 0.25,
	},
	{
		id: 'drawer',
		label: 'Drawer',
		hidden: { txW: 1 },
		under: { s: 0.9, o: 0.5 },
		dim: 0.35,
	},
	{ id: 'fade', label: 'Fade', hidden: { o: 0 } },
	{
		id: 'scale',
		label: 'Scale',
		hidden: { o: 0, s: 0.86 },
		under: { s: 1.06, o: 0 },
	},
	{
		id: 'zoom',
		label: 'Zoom',
		hidden: { o: 0, s: 1.18 },
		under: { s: 0.9, o: 0 },
	},
	{
		id: 'point',
		label: 'Point',
		hidden: { o: 0, s: 0.15 },
		under: { o: 0.4, s: 0.96 },
	},
	{
		id: 'circleScale',
		label: 'Circle scale',
		hidden: { o: 0, s: 0.01 },
		under: { s: 0.92 },
		dim: 0.3,
	},
	{
		id: 'slideUp',
		label: 'From bottom',
		hidden: { tyH: 1 },
		under: { s: 0.94 },
		dim: 0.3,
		gesture: 'vertical',
	},
	{
		id: 'rise',
		label: 'Rise',
		hidden: { o: 0, tyH: 0.12 },
		under: { o: 0.4 },
		gesture: 'vertical',
	},
	{
		id: 'flip',
		label: 'Flip',
		hidden: { o: 0, ry: 75 },
		under: { o: 0, ry: -75 },
	},
	{
		id: 'rotate',
		label: 'Rotate',
		hidden: { o: 0, r: 10, tyH: 0.12, s: 0.92 },
		under: { o: 0.3, s: 0.96 },
	},
	{
		id: 'outOfBounds',
		label: 'Out of bounds',
		hidden: { txW: 1.15, s: 1.3, r: 6 },
		under: { txW: -0.2, s: 0.92 },
		dim: 0.2,
	},
	{ id: 'none', label: 'None' },
]

// ── Full screens (channels, profiles etc., Android native transitions) ──────────────────────
// ids are react-native-screens stackAnimation values as is. hidden/under are approximations for the preview
export const NATIVE_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{ id: 'fade', label: 'Fade', hidden: { o: 0 } },
	{ id: 'fade_from_bottom', label: 'Fade up', hidden: { o: 0, tyH: 0.08 } },
	{
		id: 'slide_from_right',
		label: 'From right',
		hidden: { txW: 1 },
		under: { txW: -1 },
	},
	{
		id: 'slide_from_left',
		label: 'From left',
		hidden: { txW: -1 },
		under: { txW: 1 },
	},
	{ id: 'slide_from_bottom', label: 'From bottom', hidden: { tyH: 1 } },
	{
		id: 'ios_from_right',
		label: 'iOS right',
		hidden: { txW: 1 },
		under: { txW: -0.3 },
		dim: 0.2,
	},
	{
		id: 'ios_from_left',
		label: 'iOS left',
		hidden: { txW: -1 },
		under: { txW: 0.3 },
		dim: 0.2,
	},
	{ id: 'none', label: 'None' },
]

// ── Bottom sheets (action sheets opened by long press) ───────────────────────────────────
export const SHEET_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{ id: 'custom', label: 'Custom', hidden: { tyH: 1 } },
]

// ── Popup menus (⋯ menus) ────────────────────────────────────────────
export const MENU_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{ id: 'pop', label: 'Pop', hidden: { o: 0, s: 0.05, anchor: true } },
	{ id: 'corner', label: 'Corner', hidden: { o: 0, s: 0.5, anchor: true } },
	{ id: 'point', label: 'Point', hidden: { o: 0, s: 0.15, anchor: true } },
	{ id: 'drop', label: 'Unfold', hidden: { o: 0, sy: 0.2, anchor: true } },
	{ id: 'slip', label: 'Slip', hidden: { o: 0, ty: -18 } },
	{ id: 'slide', label: 'Side', hidden: { o: 0, tx: 60 } },
	{ id: 'fade', label: 'Fade', hidden: { o: 0 } },
	{ id: 'scale', label: 'Scale', hidden: { o: 0, s: 0.85 } },
	{
		id: 'flip',
		label: 'Flip',
		hidden: { o: 0, rx: -80, anchor: true, s: 0.9 },
	},
]

// ── Alerts (centered dialogs) ─────────────────────────────────────
export const ALERT_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{ id: 'zoom', label: 'Scale', hidden: { o: 0, s: 0.7, ty: 50 } },
	{ id: 'pop', label: 'Pop', hidden: { o: 0, s: 0.05 } },
	{ id: 'point', label: 'Point', hidden: { o: 0, s: 0.15 } },
	{ id: 'shrink', label: 'Shrink', hidden: { o: 0, s: 1.3 } },
	{ id: 'fade', label: 'Fade', hidden: { o: 0 } },
	{ id: 'slip', label: 'Slip', hidden: { o: 0, ty: 40 } },
	{ id: 'slideUp', label: 'From bottom', hidden: { o: 0, tyH: 0.55 } },
	{ id: 'slideDown', label: 'From top', hidden: { o: 0, tyH: -0.55 } },
	{ id: 'side', label: 'Side', hidden: { o: 0, txW: 1 } },
	{ id: 'flip', label: 'Flip', hidden: { o: 0, rx: 80, s: 0.9 } },
	{ id: 'rotate', label: 'Rotate', hidden: { o: 0, r: -14, s: 0.6 } },
	{
		id: 'outOfBounds',
		label: 'Out of bounds',
		hidden: { tyH: 1.1, r: -10, s: 1.2 },
	},
]

// ── Backdrop (the scrim dimming what's behind alerts and popup menus) ───────────────────────────
export const BACKDROP_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{ id: 'solid', label: 'Solid' },
	{ id: 'none', label: 'None' },
]

// ── Toasts (small notices at the top/bottom of the screen) ─────────────────────────────────────
export const TOAST_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{ id: 'slide', label: 'Slide in', hidden: { o: 0, edge: true } },
	{ id: 'drop', label: 'Drop', hidden: { o: 0, edge: true, ty: 36, s: 0.9 } },
	{ id: 'slip', label: 'Slip', hidden: { o: 0, ty: 16 } },
	{ id: 'pop', label: 'Pop', hidden: { o: 0, s: 0.05 } },
	{ id: 'point', label: 'Point', hidden: { o: 0, s: 0.15 } },
	{ id: 'zoom', label: 'Scale', hidden: { o: 0, s: 0.6 } },
	{ id: 'fade', label: 'Fade', hidden: { o: 0 } },
	{ id: 'side', label: 'Side', hidden: { o: 0, txW: -1 } },
	{ id: 'flip', label: 'Flip', hidden: { o: 0, rx: 90 } },
	{ id: 'outOfBounds', label: 'Out of bounds', hidden: { txW: 1.1, r: 8 } },
]

// ── Notification banners (shown at the top when a message arrives in another channel) ──────────────────
export const NOTICE_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{ id: 'slide', label: 'Slide in', hidden: { o: 0, edge: true } },
	{ id: 'drop', label: 'Drop', hidden: { o: 0, edge: true, ty: 30, s: 0.9 } },
	{ id: 'slip', label: 'Slip', hidden: { o: 0, ty: 20 } },
	{ id: 'pop', label: 'Pop', hidden: { o: 0, s: 0.05 } },
	{ id: 'point', label: 'Point', hidden: { o: 0, s: 0.15 } },
	{ id: 'zoom', label: 'Scale', hidden: { o: 0, s: 0.6 } },
	{ id: 'fade', label: 'Fade', hidden: { o: 0 } },
	{ id: 'side', label: 'Side', hidden: { o: 0, txW: -1 } },
	{ id: 'flip', label: 'Flip', hidden: { o: 0, rx: 90 } },
	{ id: 'outOfBounds', label: 'Out of bounds', hidden: { txW: 1.1, r: 8 } },
]

// ── Channel panel slide (channel list ↔ chat) ──────────────────────────────
export const PANEL_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{ id: 'custom', label: 'Custom', hidden: { txW: 0.82 } },
]

// ── Channel list (category collapse/expand) ─────────────────────────────────
export const CHANNEL_LIST_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{ id: 'smooth', label: 'Fade', hidden: { o: 0 } },
	{ id: 'slip', label: 'Slip', hidden: { o: 0, tx: -24 } },
	{ id: 'drop', label: 'Drop', hidden: { o: 0, ty: -14 } },
	{ id: 'scale', label: 'Scale', hidden: { o: 0, s: 0.6 } },
	{ id: 'flip', label: 'Flip', hidden: { o: 0, rx: 70 } },
]

// ── Server switch (when tapping a server changes the channel list) ────────────────────────
export const SERVER_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{
		id: 'rise',
		label: 'Rise through',
		hidden: { o: 0, ty: 36 },
		through: true,
	},
	{ id: 'slip', label: 'Slip', hidden: { o: 0, ty: 28 } },
	{ id: 'fade', label: 'Fade', hidden: { o: 0 } },
	{ id: 'scale', label: 'Scale', hidden: { o: 0, s: 0.92 } },
	{ id: 'zoom', label: 'Zoom', hidden: { o: 0, s: 1.08 } },
	{ id: 'side', label: 'Side', hidden: { o: 0, tx: -40 } },
	{ id: 'slideUp', label: 'From bottom', hidden: { o: 0, tyH: 0.25 } },
	{ id: 'flip', label: 'Flip', hidden: { o: 0, rx: 35 } },
	{ id: 'none', label: 'None' },
]

// ── Opening and closing server folders ──────────────────────────────────────────
export const FOLDER_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{ id: 'drop', label: 'Drop', hidden: { o: 0, edge: true, s: 0.5 } },
	{ id: 'slide', label: 'Slide out', hidden: { o: 0, edge: true } },
	{ id: 'pop', label: 'Pop', hidden: { o: 0, s: 0.05 } },
	{ id: 'fade', label: 'Fade', hidden: { o: 0 } },
	{ id: 'side', label: 'Side', hidden: { o: 0, tx: -48 } },
	{ id: 'flip', label: 'Flip', hidden: { o: 0, rx: 90 } },
	{ id: 'rotate', label: 'Rotate', hidden: { o: 0, r: -120, s: 0.3 } },
	{ id: 'outOfBounds', label: 'Out of bounds', hidden: { tx: -120, s: 1.4 } },
]

// ── Subtle motion (Discord's shared spring for checkboxes, radios, buttons etc.) ─────────────
// ── Photo/video viewer (the tapped photo/video grows open) ─────────────────────
// zoom = grows from the tapped spot like Discord (only speed and easing change)
export const MEDIA_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{ id: 'zoom', label: 'Zoom', hidden: { s: 0.3 } },
	{ id: 'grow', label: 'Smooth zoom', hidden: { s: 0.3 } },
	{ id: 'fade', label: 'Fade', hidden: { o: 0 } },
	{ id: 'scale', label: 'Scale', hidden: { o: 0, s: 0.9 } },
	{ id: 'pop', label: 'Pop', hidden: { o: 0, s: 0.05 } },
	{ id: 'slideUp', label: 'From bottom', hidden: { o: 0, tyH: 0.3 } },
	{ id: 'drop', label: 'Drop', hidden: { o: 0, ty: -60, s: 0.9 } },
	{ id: 'flip', label: 'Flip', hidden: { o: 0, rx: 70 } },
	{ id: 'rotate', label: 'Rotate', hidden: { o: 0, r: -14, s: 0.6 } },
	{
		id: 'outOfBounds',
		label: 'Out of bounds',
		hidden: { tyH: 1.1, r: -10, s: 1.2 },
	},
	{ id: 'none', label: 'None' },
]

export const SUBTLE_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{ id: 'custom', label: 'Custom', hidden: { o: 0, s: 0.5 } },
]

// ── Button press (hidden = the pressed look) ─────────────────────────────
export const PRESS_EFFECTS: Effect[] = [
	{ id: 'default', label: 'Default' },
	{ id: 'shrink', label: 'Shrink', hidden: { s: 0.92 } },
	{ id: 'deep', label: 'Deep', hidden: { s: 0.82 } },
	{ id: 'grow', label: 'Grow', hidden: { s: 1.08 } },
	{ id: 'squish', label: 'Squish', hidden: { s: 1.06, sy: 0.84 } },
	{ id: 'sink', label: 'Sink', hidden: { ty: 3, s: 0.96 } },
	{ id: 'tilt', label: 'Tilt', hidden: { rx: 24, s: 0.96 } },
	{ id: 'wobble', label: 'Wobble', hidden: { r: -5, s: 0.94 } },
	{ id: 'dim', label: 'Dim', hidden: { o: 0.5 } },
	{ id: 'none', label: 'None' },
]

MESSAGE_EFFECTS.splice(MESSAGE_EFFECTS.length - 1, 0, ...caskEffects('Cask, '))

export const EFFECTS: Record<ModuleKey, Effect[]> = {
	messages: MESSAGE_EFFECTS,
	lists: LIST_EFFECTS,
	panel: PANEL_EFFECTS,
	channelList: CHANNEL_LIST_EFFECTS,
	servers: SERVER_EFFECTS,
	folder: FOLDER_EFFECTS,
	subtle: SUBTLE_EFFECTS,
	media: MEDIA_EFFECTS,
	press: PRESS_EFFECTS,
	stack: STACK_EFFECTS,
	push: NATIVE_EFFECTS,
	modal: NATIVE_EFFECTS,
	sheet: SHEET_EFFECTS,
	menu: MENU_EFFECTS,
	alert: ALERT_EFFECTS,
	backdrop: BACKDROP_EFFECTS,
	toast: TOAST_EFFECTS,
	notice: NOTICE_EFFECTS,
}

export const effectOf = (module: ModuleKey, id: string): Effect =>
	EFFECTS[module].find(e => e.id === id) ?? EFFECTS[module][0]

/** What can be chosen as an exit effect: "same" + effects other than default/none */
export function exitChoices(module: ModuleKey): Effect[] {
	const through = THROUGH_MODULES.has(module)
		? [{ id: THROUGH_ID, label: 'Through' }]
		: []
	// For photos/videos, Discord's close (swipe to dismiss) can be kept as is
	const keep = module === 'media' ? [{ id: DEFAULT_ID, label: 'Default' }] : []
	return [
		...keep,
		{ id: SAME_ID, label: 'Same' },
		...through,
		...EFFECTS[module].filter(
			e => e.id !== DEFAULT_ID && e.id !== 'none' && e.hidden,
		),
	]
}

/** Where "continue through to the opposite side" can be chosen (places where old and new show together) */
const THROUGH_MODULES = new Set<ModuleKey>(['servers'])

/** The opposite side it came in from (only offset/rotation signs flipped) */
export function mirror(h: Normalized): Normalized {
	return {
		...h,
		tx: -h.tx,
		ty: -h.ty,
		txW: -h.txW,
		tyH: -h.tyH,
		r: -h.r,
		rx: -h.rx,
		ry: -h.ry,
	}
}

/** Exit look (with direction and position resolved) */
export function exitPoseOf(
	module: ModuleKey,
	enter: string,
	exit: string | undefined,
	move: MoveOptions | undefined,
	W: number,
	H: number,
): Normalized {
	const e = effectOf(module, enter)
	if (exit === THROUGH_ID || ((!exit || exit === SAME_ID) && e.through))
		return mirror(applyMove(e.hidden, move, W, H))
	return applyMove(exitEffectOf(module, enter, exit).hidden, move, W, H)
}

/** Effect to use on exit. The enter effect if "same" or unknown */
export function exitEffectOf(
	module: ModuleKey,
	enter: string,
	exit: string | undefined,
): Effect {
	if (!exit || exit === SAME_ID) return effectOf(module, enter)
	return EFFECTS[module].find(e => e.id === exit) ?? effectOf(module, enter)
}

/** Approximation of Discord's default behavior, used when the preview shows "Default" */
export const DEFAULT_PREVIEW: Record<
	ModuleKey,
	{ effect: string; duration: number; easing: EasingKey }
> = {
	messages: { effect: 'none', duration: 0, easing: 'linear' },
	lists: { effect: 'none', duration: 0, easing: 'linear' },
	stack: { effect: 'slide', duration: 350, easing: 'out' },
	push: { effect: 'fade_from_bottom', duration: 300, easing: 'out' },
	modal: { effect: 'slide_from_bottom', duration: 350, easing: 'out' },
	sheet: { effect: 'custom', duration: 400, easing: 'out' },
	menu: { effect: 'corner', duration: 250, easing: 'out' },
	alert: { effect: 'zoom', duration: 400, easing: 'spring' },
	backdrop: { effect: 'solid', duration: 300, easing: 'out' },
	toast: { effect: 'slide', duration: 250, easing: 'linear' },
	notice: { effect: 'zoom', duration: 300, easing: 'out' },
	panel: { effect: 'custom', duration: 250, easing: 'out' },
	channelList: { effect: 'none', duration: 0, easing: 'linear' },
	servers: { effect: 'none', duration: 0, easing: 'linear' },
	folder: { effect: 'drop', duration: 350, easing: 'smooth' },
	subtle: { effect: 'custom', duration: 220, easing: 'smooth' },
	media: { effect: 'zoom', duration: 300, easing: 'out' },
	press: { effect: 'shrink', duration: 250, easing: 'spring' },
}

// ── Direction · position (BetterDiscord's Direction / Position) ─────────────────

export type Direction =
	'auto' | 'up' | 'down' | 'left' | 'right' | 'toward' | 'away'
export type Position =
	'auto' | 'tl' | 't' | 'tr' | 'l' | 'c' | 'r' | 'bl' | 'b' | 'br'

export const DIRECTIONS: Array<{ id: Direction; label: string }> = [
	{ id: 'auto', label: 'Auto' },
	{ id: 'up', label: 'Up' },
	{ id: 'down', label: 'Down' },
	{ id: 'left', label: 'Left' },
	{ id: 'right', label: 'Right' },
	{ id: 'toward', label: 'Toward' },
	{ id: 'away', label: 'Away' },
]

export const POSITIONS: Array<{ id: Position; label: string }> = [
	{ id: 'auto', label: 'Auto' },
	{ id: 'tl', label: '↖' },
	{ id: 't', label: '↑' },
	{ id: 'tr', label: '↗' },
	{ id: 'l', label: '←' },
	{ id: 'c', label: 'Center' },
	{ id: 'r', label: '→' },
	{ id: 'bl', label: '↙' },
	{ id: 'b', label: '↓' },
	{ id: 'br', label: '↘' },
]

const POS_XY: Record<Exclude<Position, 'auto'>, [number, number]> = {
	tl: [-1, -1],
	t: [0, -1],
	tr: [1, -1],
	l: [-1, 0],
	c: [0, 0],
	r: [1, 0],
	bl: [-1, 1],
	b: [0, 1],
	br: [1, 1],
}

export interface MoveOptions {
	direction?: Direction
	position?: Position
}

/**
 * Applies direction and position settings on top of an effect's hidden state.
 *  - Direction: turns the effect's offset (or flip) toward the chosen side. "Up" = appears rising from below.
 *    Effects without offset (fade etc.) get a little offset added. Approach/recede use scale.
 *  - Position: the pivot for growing and shrinking. (W, H) is the size of the animated target
 */
export function applyMove(
	hidden: Hidden | undefined,
	opts: MoveOptions | undefined,
	W: number,
	H: number,
): Normalized {
	const h = normalize(hidden)
	const dir = opts?.direction ?? 'auto'
	const pos = opts?.position ?? 'auto'
	if (dir !== 'auto') {
		if (dir === 'toward' || dir === 'away') {
			const d = Math.abs(1 - h.s) || 0.15
			h.s = dir === 'toward' ? Math.max(0.01, 1 - d) : 1 + d
		} else {
			const flip = (h.rx || h.ry) && !h.tx && !h.ty && !h.txW && !h.tyH
			if (flip) {
				const m = Math.max(Math.abs(h.rx), Math.abs(h.ry))
				h.rx = dir === 'up' ? m : dir === 'down' ? -m : 0
				h.ry = dir === 'left' ? -m : dir === 'right' ? m : 0
			} else {
				// Offsets written as fractions stay fractions; offsets in px stay px
				const fr = Math.max(Math.abs(h.txW), Math.abs(h.tyH))
				const px = Math.max(Math.abs(h.tx), Math.abs(h.ty)) || (fr ? 0 : 30)
				const vertical = dir === 'up' || dir === 'down'
				// To appear "upward", start from below (+)
				const sign = dir === 'up' || dir === 'left' ? 1 : -1
				h.txW = vertical ? 0 : sign * fr
				h.tyH = vertical ? sign * fr : 0
				h.tx = vertical ? 0 : sign * px
				h.ty = vertical ? sign * px : 0
			}
		}
	}
	if (pos !== 'auto') {
		// Scaling by s around (px, py) = scaling by s around the center + an offset of (px, py)·(1 - s)
		const [ox, oy] = POS_XY[pos]
		h.tx += ((ox * W) / 2) * (1 - h.s)
		h.ty += ((oy * H) / 2) * (1 - h.s * h.sy)
		h.anchor = false
	}
	return h
}

// ── Easing curves ────────────────────────────────────────────
// Presets: out, expo, smooth, linear, back, spring, bounce, elastic
// Custom: "c:<kind>:<direction>:<shape>:<strength>"  (same structure as BetterDiscord Easing)
export type EasingKey = string

export const EASINGS: Array<{ id: EasingKey; label: string }> = [
	{ id: 'out', label: 'Ease out' },
	{ id: 'expo', label: 'Expo' },
	{ id: 'smooth', label: 'Smooth' },
	{ id: 'linear', label: 'Linear' },
	{ id: 'back', label: 'Back' },
	{ id: 'spring', label: 'Spring' },
	{ id: 'bounce', label: 'Bounce' },
	{ id: 'elastic', label: 'Elastic' },
]

export type EasingType = 'linear' | 'ease' | 'back' | 'elastic' | 'steps'
export type EasingBezier = 'in' | 'out' | 'inOut'
export type EasingStyle =
	'sine' | 'quad' | 'cubic' | 'quart' | 'quint' | 'circ' | 'expo' | 'bounce'

export interface CustomEasing {
	type: EasingType
	bezier: EasingBezier
	style: EasingStyle
	/** back: overshoot amount, elastic: wobble, steps: number of steps */
	amount: number
}

export const EASING_TYPES: Array<{ id: EasingType; label: string }> = [
	{ id: 'linear', label: 'Linear' },
	{ id: 'ease', label: 'Curve' },
	{ id: 'back', label: 'Back' },
	{ id: 'elastic', label: 'Elastic' },
	{ id: 'steps', label: 'Steps' },
]
export const EASING_BEZIERS: Array<{ id: EasingBezier; label: string }> = [
	{ id: 'in', label: 'In' },
	{ id: 'out', label: 'Out' },
	{ id: 'inOut', label: 'In Out' },
]
export const EASING_STYLES: Array<{ id: EasingStyle; label: string }> = [
	{ id: 'sine', label: 'Sine' },
	{ id: 'quad', label: 'Quad' },
	{ id: 'cubic', label: 'Cubic' },
	{ id: 'quart', label: 'Quart' },
	{ id: 'quint', label: 'Quint' },
	{ id: 'circ', label: 'Circ' },
	{ id: 'expo', label: 'Expo' },
	{ id: 'bounce', label: 'Bounce' },
]

export const AMOUNT_RANGE: Record<
	'back' | 'elastic' | 'steps',
	{ min: number; max: number; step: number; def: number }
> = {
	back: { min: 0.5, max: 4, step: 0.1, def: 1.7 },
	elastic: { min: 0.3, max: 3, step: 0.1, def: 1 },
	steps: { min: 2, max: 20, step: 1, def: 5 },
}

export const isCustomEasing = (key: EasingKey) =>
	typeof key === 'string' && key.startsWith('c:')

export function encodeEasing(c: CustomEasing): EasingKey {
	return `c:${c.type}:${c.bezier}:${c.style}:${Math.round(c.amount * 100) / 100}`
}

/** Expands presets into the custom form too (initial values for the editor) */
export function decodeEasing(key: EasingKey): CustomEasing {
	if (isCustomEasing(key)) {
		const [, type, bezier, style, amount] = key.split(':')
		return {
			type: (EASING_TYPES.some(t => t.id === type)
				? type
				: 'ease') as EasingType,
			bezier: (EASING_BEZIERS.some(b => b.id === bezier)
				? bezier
				: 'out') as EasingBezier,
			style: (EASING_STYLES.some(s => s.id === style)
				? style
				: 'cubic') as EasingStyle,
			amount: Number(amount) || 1,
		}
	}
	switch (key) {
		case 'linear':
			return { type: 'linear', bezier: 'out', style: 'cubic', amount: 1 }
		case 'smooth':
			return { type: 'ease', bezier: 'inOut', style: 'cubic', amount: 1 }
		case 'expo':
			return { type: 'ease', bezier: 'out', style: 'expo', amount: 1 }
		case 'back':
			return { type: 'back', bezier: 'out', style: 'cubic', amount: 1.7 }
		case 'bounce':
			return { type: 'ease', bezier: 'out', style: 'bounce', amount: 1 }
		case 'elastic':
			return { type: 'elastic', bezier: 'out', style: 'cubic', amount: 1.1 }
		default:
			return { type: 'ease', bezier: 'out', style: 'cubic', amount: 1 }
	}
}

export function easingLabel(key: EasingKey) {
	const preset = EASINGS.find(e => e.id === key)
	if (preset) return preset.label
	const c = decodeEasing(key)
	if (c.type === 'linear') return 'Custom, Linear'
	if (c.type === 'steps') return `Custom, Steps ${c.amount}`
	const bez = c.bezier === 'inOut' ? 'In Out' : c.bezier === 'in' ? 'In' : 'Out'
	const name =
		c.type === 'ease'
			? EASING_STYLES.find(s => s.id === c.style)?.label
			: c.type === 'back'
				? 'Back'
				: 'Elastic'
	return `Custom, ${name} ${bez}`
}

/** Converts the chosen easing to a damping ratio where only springs are accepted (smaller wobbles more) */
export function zetaOf(key: EasingKey) {
	if (isCustomEasing(key)) {
		const c = decodeEasing(key)
		if (c.type === 'back') return 0.7
		if (c.type === 'elastic') return Math.max(0.12, 0.3 / c.amount)
		if (c.type === 'ease' && c.style === 'bounce') return 0.35
		return 1
	}
	switch (key) {
		case 'spring':
			return 0.55
		case 'back':
			return 0.7
		case 'bounce':
			return 0.35
		case 'elastic':
			return 0.22
		default:
			return 1
	}
}

/** Whether the easing looks natural only as a spring instead of timing (where only springs are accepted) */
export const isSpringy = (key: EasingKey) =>
	key === 'spring' || zetaOf(key) < 0.5

/** Base curve shape for "ease in" */
function styleIn(E: any, style: EasingStyle) {
	switch (style) {
		case 'sine':
			return E.sin
		case 'quad':
			return E.quad
		case 'quart':
			return E.poly(4)
		case 'quint':
			return E.poly(5)
		case 'circ':
			return E.circle
		case 'expo':
			return E.exp
		case 'bounce':
			// E.bounce bounces at the end (Out), so flip it to get In
			return E.out(E.bounce)
		default:
			return E.cubic
	}
}

function wrap(E: any, bezier: EasingBezier, f: any) {
	return bezier === 'in' ? E.in(f) : bezier === 'inOut' ? E.inOut(f) : E.out(f)
}

/** Step curve. Reanimated needs a worklet, so the factory is passed in */
export type StepsMaker = (n: number) => any
const jsSteps: StepsMaker = n => (t: number) =>
	t >= 1 ? 1 : Math.floor(t * n) / n

/** Builds a curve function with an Easing module (react-native or reanimated). Both libraries have the same API */
export function easingFrom(
	E: any,
	key: EasingKey,
	steps: StepsMaker = jsSteps,
) {
	if (isCustomEasing(key)) {
		const c = decodeEasing(key)
		switch (c.type) {
			case 'linear':
				return E.linear
			case 'steps':
				return steps(Math.max(1, Math.round(c.amount)))
			case 'back':
				return wrap(E, c.bezier, E.back(c.amount))
			case 'elastic':
				// E.elastic wobbles at the end (Out), so flip it to get In
				return wrap(E, c.bezier, E.out(E.elastic(c.amount)))
			default:
				return wrap(E, c.bezier, styleIn(E, c.style))
		}
	}
	switch (key) {
		case 'linear':
			return E.linear
		case 'smooth':
			return E.inOut(E.cubic)
		case 'expo':
			return E.out(E.exp)
		case 'back':
			return E.out(E.back(1.7))
		case 'bounce':
			return E.bounce
		case 'elastic':
			return E.elastic(1.1)
		default:
			return E.out(E.cubic)
	}
}

/**
 * Physics spring values that settle in the given time (ms). The smaller the damping ratio zeta, the more it wobbles.
 * A spring settles after roughly 4 / (zeta * omega) seconds.
 */
export function springFor(duration: number, zeta = 0.55) {
	const t = Math.max(0.08, duration / 1000)
	const omega = 4 / (zeta * t)
	return {
		mass: 1,
		stiffness: Math.round(omega * omega),
		damping: Math.round(2 * zeta * omega * 100) / 100,
		overshootClamping: false,
		restDisplacementThreshold: 0.01,
		restSpeedThreshold: 0.01,
	}
}
