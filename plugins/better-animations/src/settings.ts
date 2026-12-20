import {
	DEFAULT_ID,
	type Direction,
	type EasingKey,
	type ModuleKey,
	type Position,
} from './effects'

export interface ModuleSettings {
	effect: string
	/** ms */
	duration: number
	easing: EasingKey
	/** Exit effect ('same' = same as enter) */
	exit?: string
	direction?: Direction
	position?: Position
	/** Messages: stagger interval when many appear at once (ms) */
	stagger?: number
	/** Messages: also for messages visible when opening a channel */
	onOpen?: boolean
	/** Messages: smoothly shift the rest when a message is added or removed */
	shift?: boolean
	/** Messages: shift duration (ms) */
	shiftDuration?: number
	/** iOS-style bounce at list ends (setting lives in messages; native reads it from there) */
	bounce?: boolean
	/** Bounce: in every list, not just chat */
	bounceAll?: boolean
	/** List scroll: also when a list first appears, not only while scrolling */
	always?: boolean
	/** Screen transition: also for modal screens like settings */
	modals?: boolean
	/** Server switch: flip vertical direction depending on whether the target server is above or below */
	follow?: boolean
	/** Background: intensity (0–1, relative to Discord's default) */
	amount?: number
}

export interface Settings {
	enabled: boolean
	/** Turn off all Discord animations (everything appears instantly, like the phone's "Remove animations") */
	noAnimations?: boolean
	modules: Record<ModuleKey, ModuleSettings>
}

export const MODULE_KEYS: ModuleKey[] = [
	'messages',
	'lists',
	'stack',
	'push',
	'modal',
	'panel',
	'channelList',
	'servers',
	'folder',
	'sheet',
	'menu',
	'alert',
	'backdrop',
	'toast',
	'notice',
	'subtle',
	'press',
	'media',
]

export const DEFAULTS: Settings = {
	enabled: true,
	modules: {
		messages: {
			effect: 'rise',
			duration: 320,
			easing: 'out',
			exit: 'same',
			direction: 'auto',
			position: 'auto',
			stagger: 30,
			onOpen: true,
			shift: true,
			shiftDuration: 200,
			bounce: true,
			bounceAll: true,
		},
		lists: { effect: 'default', duration: 500, easing: 'out', always: false },
		stack: {
			effect: 'slip',
			duration: 280,
			easing: 'out',
			exit: 'same',
			direction: 'auto',
			position: 'auto',
			modals: true,
		},
		push: { effect: 'default', duration: 300, easing: 'out' },
		modal: { effect: 'default', duration: 300, easing: 'out' },
		panel: { effect: 'default', duration: 260, easing: 'expo' },
		channelList: { effect: 'default', duration: 200, easing: 'smooth' },
		servers: {
			effect: 'default',
			duration: 260,
			easing: 'out',
			exit: 'same',
			direction: 'auto',
			position: 'auto',
			follow: true,
		},
		folder: {
			effect: 'drop',
			duration: 380,
			easing: 'spring',
			exit: 'same',
			direction: 'auto',
			position: 'auto',
		},
		sheet: { effect: 'default', duration: 380, easing: 'spring' },
		menu: {
			effect: 'pop',
			duration: 300,
			easing: 'back',
			exit: 'same',
			direction: 'auto',
			position: 'auto',
		},
		alert: {
			effect: 'zoom',
			duration: 380,
			easing: 'spring',
			exit: 'same',
			direction: 'auto',
			position: 'auto',
		},
		backdrop: { effect: 'default', duration: 300, easing: 'out', amount: 0.6 },
		toast: {
			effect: 'slide',
			duration: 380,
			easing: 'back',
			exit: 'same',
			direction: 'auto',
			position: 'auto',
		},
		notice: {
			effect: 'default',
			duration: 300,
			easing: 'out',
			direction: 'auto',
			position: 'auto',
		},
		subtle: { effect: 'default', duration: 260, easing: 'spring' },
		press: { effect: 'default', duration: 260, easing: 'spring' },
		media: {
			effect: 'default',
			duration: 320,
			easing: 'out',
			exit: 'default',
			direction: 'auto',
			position: 'auto',
		},
	},
}

let storage: any
/** Incremented on every settings change. Used as the cache key for animation config objects */
export let version = 0

export const hasStorage = () => !!storage

export function bindStorage(s: any) {
	storage = s
	version++
	// Saved settings load late, after the plugin starts. Once loaded, drop the cache and re-apply
	if (!s?.cache && typeof s?.get === 'function') {
		Promise.resolve(s.get())
			.then(() => {
				if (storage !== s) return
				version++
				notify()
			})
			.catch((e: unknown) => report('storage', e))
	}
}

/** Contents of the storage file (loading it first if needed). Always read through this before overwriting */
async function current(): Promise<Record<string, any>> {
	if (!storage) return {}
	if (storage.cache) return storage.cache
	try {
		return (await storage.get()) ?? {}
	} catch {
		return {}
	}
}

// Called many times per render, so reuse the built object while the saved contents are unchanged
let cachedFrom: unknown
let cachedVersion = -1
let cached: Settings | undefined

export function settings(): Settings {
	const saved = storage?.cache ?? {}
	if (cached && cachedFrom === saved && cachedVersion === version) return cached
	const modules = { ...DEFAULTS.modules }
	for (const key of MODULE_KEYS)
		modules[key] = { ...DEFAULTS.modules[key], ...(saved.modules?.[key] ?? {}) }
	cached = {
		enabled: saved.enabled ?? DEFAULTS.enabled,
		noAnimations: !!saved.noAnimations,
		modules,
	}
	cachedFrom = saved
	cachedVersion = version
	return cached
}

/** Whether this part needs changing. If off or "Default", Discord is left as is */
export function active(key: ModuleKey): ModuleSettings | undefined {
	const s = settings()
	if (!s.enabled || s.noAnimations) return
	const m = s.modules[key]
	return m.effect === DEFAULT_ID ? undefined : m
}

/** Values kept in the same file besides settings (effects expanded for native etc.) */
export const storedExtra = (key: string) => storage?.cache?.[key]

/** Waits until saved settings are fully loaded */
export async function ready() {
	await current()
}

export async function setExtra(key: string, value: unknown) {
	if (!storage) return
	const cur = await current()
	await storage.set({ ...cur, [key]: value }, true)
}

const listeners = new Set<() => void>()
/** Functions to call when settings change (things that must be applied ahead of time, like constant overrides) */
export function onSettingsChange(fn: () => void) {
	listeners.add(fn)
	return () => listeners.delete(fn)
}

export async function save(next: Settings) {
	version++
	// Don't delete values kept alongside (native etc.)
	const extra = { ...(await current()) }
	delete extra.enabled
	delete extra.noAnimations
	delete extra.modules
	await storage?.set({ ...extra, ...next }, true)
	notify()
}

function notify() {
	for (const fn of listeners) {
		try {
			fn()
		} catch (e) {
			report('listener', e)
		}
	}
}

/** Counters to verify it works */
export const status = {
	screens: 0,
	nativeScreens: 0,
	screenExits: 0,
	stack: 0,
	sheets: 0,
	menus: 0,
	alerts: 0,
	backdrops: 0,
	toasts: 0,
	notices: 0,
	media: 0,
	presses: 0,
	folders: 0,
	layouts: 0,
	listCells: 0,
	/** Native (messages) part: null = not checked yet */
	native: null as null | boolean,
	/** Whether native code handles full-screen transitions */
	nativeScreenHook: false,
	nativePlayed: 0,
	/** Native version ('' if not loaded) */
	nativeVersion: '',
	/** Whether the chat list was found (null on old native versions) */
	nativeChat: null as null | boolean,
	nativeProblems: '',
	constants: [] as string[],
	found: {} as Record<string, boolean>,
	lastError: '',
}

export function report(where: string, e: unknown) {
	status.lastError = `${where}: ${String((e as any)?.message ?? e)}`
}
