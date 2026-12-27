import { callNativeMethod } from '@valenced/modules/native'

/** Saved log (survives Discord restarts) */
export interface Entry {
	/** Channel */
	c: string
	/** Server (missing for DMs) */
	g?: string
	/** Deletion time (ms). Missing if not deleted */
	d?: number
	/** Previous contents, oldest first */
	e?: Array<{ t: string; at: number }>
	/** Original of a deleted message (to put back into chat after a restart) */
	m?: any
	/** Last recorded time (retention counts from here) */
	at: number
	/** Deletion discovered later that happened while away */
	away?: 1
	/** Hidden in chat (kept in the log viewer) */
	h?: 1
	/** Message known only from a notification (ID built from its time) */
	n?: 1
	/** Paths of attachments saved on the device (deleted along with the log) */
	f?: string[]
}

/** User as known at log time (used later when Discord doesn't know that user) */
export interface UserSnap {
	id?: string
	username?: string
	global_name?: string | null
	avatar?: string | null
}

/** Seen messages (to compare whether they were deleted/edited while away) */
export interface Seen {
	/** API-shaped message */
	m: any
	/** Time saved */
	s: number
	/** Received only via notification (content may be notification-formatted, so edits aren't compared) */
	p?: 1
}

export interface Settings {
	/** Also remember messages that arrive as notifications (even while the app is closed) */
	rememberPushes: boolean
	/** On reopening the app, find what was deleted or edited meanwhile */
	detectAway: boolean
	logDeletes: boolean
	logEdits: boolean
	ignoreSelf: boolean
	ignoreBots: boolean
	/** Retention (hours) */
	keepHours: number
	/** Save attachments of deleted messages to the device */
	saveAttachments: boolean
	/** Whitelist: user, channel, server IDs. Takes priority over the blacklist */
	allow: string[]
	/** Blacklist: user, channel, server IDs */
	block: string[]
	/** Log only what's on the whitelist */
	allowOnly: boolean
	/** Log only messages from friends (whitelist still logged) */
	friendsOnly: boolean
	/** Also log DMs and group DMs */
	logDms: boolean
	/** Log selected servers only (DMs unaffected) */
	onlyServersOn: boolean
	onlyServers: string[]
	/** Show previous versions in chat */
	showHistoryInChat: boolean
	/** Deletion time on deleted messages */
	showDeleteTime: boolean
	/** Edit time next to previous versions */
	showEditTime: boolean
	/** Include seconds in times */
	seconds: boolean
	/** 12-hour clock */
	clock12: boolean
	/** Deleted message highlight (#rrggbb, empty = theme red) */
	deletedColor: string
	/** Deleted message text (empty = same as the highlight) */
	deletedTextColor: string
	/** Edit history highlight (empty = theme gray) */
	editedColor: string
	/** Edit history text (empty = Discord's own colors, dimmed) */
	editedTextColor: string
	/** Also color the deleted message author's name */
	colorDeletedNames: boolean
	/** Log removed reactions */
	logReactions: boolean
	/** Log channel and thread deletions */
	logChannels: boolean
	/** Log profile changes of friends and DM partners */
	logProfiles: boolean
	/** Phone notification when your DMs or messages mentioning you are deleted */
	notifyDeletes: boolean
	/** Saved searches */
	searches: SavedSearch[]
	/** Discord color picker module number (to load it directly on the same build) */
	pickerModule?: { id: number; build: string }
	/** Chose to enable after seeing the Discord Watch warning */
	watchUnlocked?: boolean
}

export interface SavedSearch {
	name: string
	q: string
	f: {
		kinds: string[]
		places: string[]
		channels: string[]
		users: string[]
		from?: string
		to?: string
	}
}

/** Records other than messages (reactions, channels, profiles) */
export type Event =
	| {
			k: 'r'
			id: string
			c: string
			g?: string
			m: string
			u: string
			em: { id?: string; name: string; animated?: boolean }
			at: number
			un?: UserSnap
			back?: number
	  }
	| {
			k: 'c'
			id: string
			c: string
			g?: string
			name: string
			type: number
			parent?: string
			msgs: any[]
			at: number /** Not deleted, just no longer visible to me */
			lost?: boolean /** Confirmed by asking the server */
			checked?: boolean
	  }
	| {
			k: 'p'
			id: string
			u: string
			field: 'username' | 'name' | 'avatar' | 'status'
			from: string
			to: string
			at: number
	  }

export const DEFAULTS: Settings = {
	rememberPushes: true,
	detectAway: true,
	logDeletes: true,
	logEdits: true,
	ignoreSelf: false,
	ignoreBots: true,
	keepHours: 72,
	saveAttachments: true,
	allow: [],
	block: [],
	allowOnly: false,
	friendsOnly: false,
	logDms: true,
	onlyServersOn: false,
	onlyServers: [],
	showHistoryInChat: true,
	showDeleteTime: true,
	showEditTime: true,
	seconds: false,
	clock12: false,
	deletedColor: '',
	deletedTextColor: '',
	editedColor: '',
	editedTextColor: '',
	colorDeletedNames: false,
	logReactions: true,
	logChannels: true,
	logProfiles: true,
	notifyDeletes: true,
	searches: [],
}

/** Size cap for saving a single attachment */
export const MAX_FILE_BYTES = 25 * 1024 * 1024

export const KEEP_OPTIONS: Array<[number, string]> = [
	[12, '12 hours'],
	[24, '1 day'],
	[72, '3 days'],
	[168, '7 days'],
	[720, '30 days'],
]

let storage: any
const listeners = new Set<() => void>()

export function bind(s: any) {
	storage = s
}

/** Storage passed in by the settings screen: kept as is if storage was already read */
export function bindIfNone(s: any) {
	if (!storage?.cache && s) storage = s
}

/**
 * Never write before the saved contents have been read, or after the plugin is disabled.
 * (Writing the empty pre-read contents would wipe all saved logs and settings)
 */
function ready(): boolean {
	const c = storage?.cache
	return !!c && typeof c === 'object'
}

/** Perform the pending save now (when Discord goes to the background: if it's killed afterwards, the 3-second wait would be lost) */
export function flush() {
	if (timer) {
		clearTimeout(timer)
		timer = undefined
		if (ready()) writeNow()
	}
	// Also write the backup copy immediately when going to the background (the app may be killed)
	if (ready() && Date.now() - lastBackup > 10_000) backupSoon(true)
}

/** When the plugin is disabled: perform the pending save now and write nothing afterwards */
export function unbind() {
	if (timer) {
		clearTimeout(timer)
		timer = undefined
		if (ready()) writeNow()
	}
	storage = undefined
}

export function settings(): Settings {
	const c = storage?.cache ?? {}
	return { ...DEFAULTS, ...(c.settings ?? {}) }
}

export function setSettings(patch: Partial<Settings>) {
	if (!storage || !ready()) return
	storage.cache = {
		...(storage.cache ?? {}),
		settings: { ...settings(), ...patch },
	}
	save(true)
}

export function logs(): Record<string, Entry> {
	const c = storage?.cache
	if (!c) return {}
	if (!c.logs || typeof c.logs !== 'object') c.logs = {}
	return c.logs
}

/**
 * Markers for logs the user deleted (message ID → deletion time).
 * The companion app resends the same records for 3 days, and the same records may come back from elsewhere too.
 * Records created before the deletion time aren't re-added (newer events after it, e.g. a real deletion later, are).
 */
export function gone(): Record<string, number> {
	const c = storage?.cache
	if (!c) return {}
	if (!c.gone || typeof c.gone !== 'object') c.gone = {}
	return c.gone
}
export function bury(id: string) {
	gone()[id] = Date.now()
}
/** Whether the user deleted this log (at: when the record was created; not re-added if before the deletion time) */
export function buried(id: string, at: number) {
	const t = gone()[id]
	return typeof t === 'number' && at <= t
}
/** Drop markers older than the longer of the companion resend window (3 days) and the retention period */
export function pruneGone() {
	const all = gone()
	const limit = Date.now() - Math.max(keepMs(), 4 * 86400_000)
	let any = false
	for (const [id, t] of Object.entries(all))
		if (t < limit) {
			delete all[id]
			any = true
		}
	return any
}

/** Cap on the number of seen messages to remember */
export const SEEN_MAX = 3000

export function seen(): Record<string, Seen> {
	const c = storage?.cache
	if (!c) return {}
	if (!c.seen || typeof c.seen !== 'object') c.seen = {}
	return c.seen
}

export function notes(): Record<string, any> {
	const c = storage?.cache
	if (!c) return {}
	if (!c.notes || typeof c.notes !== 'object') c.notes = {}
	return c.notes
}

/** Reaction, channel and profile records (newest last) */
export const EVENTS_MAX = 3000
export function events(): Event[] {
	const c = storage?.cache
	if (!c) return []
	if (!Array.isArray(c.events)) c.events = []
	return c.events
}

/** Last seen profiles of friends and DM partners (to detect changes) */
export function profiles(): Record<
	string,
	{ username?: string; name?: string; avatar?: string; status?: string }
> {
	const c = storage?.cache
	if (!c) return {}
	if (!c.profiles || typeof c.profiles !== 'object') c.profiles = {}
	return c.profiles
}

export const onChange = (fn: () => void) => {
	listeners.add(fn)
	return () => listeners.delete(fn)
}

let timer: any
let due = 0
/**
 * Batch briefly and write once. Even if messages keep coming, it's written within delay at the latest
 * (restarting the wait on every call, as before, meant busy channels went unwritten for a long time).
 * Changes to remembered messages (seen) only are batched a bit longer (delay 5 s) because saving rewrites everything.
 */
/** Incremented on every change (used by screens to decide whether to recompute) */
let ver = 0
export const version = () => ver
let notifyTimer: any
export function save(now = false, delay = 2500) {
	ver++
	// Notify the visible screen at most every 0.4 s (so bursts of reaction/profile records don't freeze it with constant redraws)
	const notify = () => {
		clearTimeout(notifyTimer)
		notifyTimer = undefined
		for (const fn of [...listeners]) {
			try {
				fn()
			} catch {}
		}
	}
	// Changes the user made directly (settings, deletes: now) apply immediately
	if (now) notify()
	else if (!notifyTimer && listeners.size) notifyTimer = setTimeout(notify, 400)
	if (!storage) return
	if (now) {
		clearTimeout(timer)
		timer = undefined
		writeNow()
		return
	}
	const at = Date.now() + delay
	if (timer && due <= at) return
	clearTimeout(timer)
	due = at
	timer = setTimeout(() => {
		timer = undefined
		writeNow()
	}, delay)
}

/** Storage state for the debug log */
export const storeDiag: any = {
	writes: 0,
	lastWriteMs: 0,
	slowestWriteMs: 0,
	writeError: '',
	backups: 0,
	backupError: '',
	loadState: 'waiting',
	restored: '',
}

const NS = 'yumistra.everything-logger'
let lastBackup = 0
let backupTimer: any

/** Writes the backup copy (to recover if the storage file is corrupted). Heavy if frequent: once a minute, or immediately when going to the background */
export function backupSoon(now = false) {
	if (!ready()) return
	const run = () => {
		backupTimer = undefined
		if (!ready()) return
		lastBackup = Date.now()
		try {
			const json = JSON.stringify(storage.cache)
			Promise.resolve((callNativeMethod as any)(`${NS}.backupWrite`, [json]))
				.then((r: any) => {
					storeDiag.backups++
					if (String(r).startsWith('error')) storeDiag.backupError = String(r)
				})
				.catch((e: any) => {
					storeDiag.backupError = String(e?.message ?? e)
				})
		} catch (e: any) {
			storeDiag.backupError = String(e?.message ?? e)
		}
	}
	if (now) {
		clearTimeout(backupTimer)
		return run()
	}
	if (backupTimer) return
	backupTimer = setTimeout(run, Math.max(0, 60_000 - (Date.now() - lastBackup)))
}

const hasData = (c: any) =>
	!!c &&
	typeof c === 'object' &&
	(Object.keys(c.logs ?? {}).length > 0 ||
		Object.keys(c.settings ?? {}).length > 0 ||
		(c.events ?? []).length > 0)

/**
 * On enable: if storage couldn't be read (corrupt file) or is empty, restore from the backup copy.
 * If storage can't be read at all, start with an empty store anyway so the settings switches don't hang
 */
export async function recover(js: any, loaded: boolean) {
	try {
		const c = js?.cache
		storeDiag.loadState = loaded
			? c && typeof c === 'object'
				? 'ok'
				: 'empty'
			: 'failed'
		if (hasData(c)) return
		const raw = String(
			(await (callNativeMethod as any)(`${NS}.backupRead`, [])) ?? '',
		)
		if (raw.length > 20) {
			const data = JSON.parse(raw)
			if (hasData(data) && !hasData(js?.cache)) {
				js.cache = data
				storeDiag.restored = `restored ${Object.keys(data.logs ?? {}).length} logs from backup`
				save(true)
				return
			}
		}
		if (!js?.cache || typeof js.cache !== 'object') {
			js.cache = {}
			storeDiag.restored =
				'started empty (storage could not be read, no backup)'
		}
	} catch (e: any) {
		storeDiag.restored = `restore failed, ${e?.message ?? e}`
		if (js && (!js.cache || typeof js.cache !== 'object')) js.cache = {}
	}
}

function writeNow() {
	if (!ready()) return
	const s = storage
	const t0 = Date.now()
	try {
		s.set(
			{
				...s.cache,
				logs: logs(),
				gone: gone(),
				seen: seen(),
				notes: notes(),
				events: events(),
				profiles: profiles(),
				settings: settings(),
			},
			true,
		)
		storeDiag.writes++
	} catch (e: any) {
		storeDiag.writeError = String(e?.message ?? e)
	}
	const ms = Date.now() - t0
	storeDiag.lastWriteMs = ms
	if (ms > storeDiag.slowestWriteMs) storeDiag.slowestWriteMs = ms
	backupSoon()
}

export const keepMs = () => Math.max(1, settings().keepHours) * 3600_000

// ── Adding edit history (everything goes through this) ─────────────────────────────
/** Mention notation differences (<@!id> vs <@id>) count as the same text */
const sameText = (a: string, b: string) =>
	a.replace(/<@!(\d+)>/g, '<@$1>').trim() ===
	b.replace(/<@!(\d+)>/g, '<@$1>').trim()

/**
 * Adds one old version. true if added.
 *  - Edits after deletion can't exist, so they aren't added
 *  - Text identical to the current content isn't an edit
 *  - If the same text comes again within 1 minute (plugin hooked twice etc.), only once
 */
export function addEdit(
	e: Entry,
	t: string,
	at: number,
	current?: string,
): boolean {
	if (typeof t !== 'string') return false
	if (e.d && at > e.d) return false
	if (typeof current === 'string' && sameText(t, current)) return false
	const edits = (e.e ??= [])
	if (
		edits.some(
			h => h.at === at || (sameText(h.t, t) && Math.abs(h.at - at) < 60_000),
		)
	)
		return false
	edits.push({ t, at })
	edits.sort((a, b) => a.at - b.at)
	return true
}

/** Cleans up bad edit records already stored (after deletion time, same text as the deleted original, duplicates). true if changed */
export function cleanEdits(): boolean {
	let any = false
	for (const [id, e] of Object.entries(logs())) {
		if (!e.e?.length) continue
		const before = e.e.length
		const kept: Array<{ t: string; at: number }> = []
		for (const h of e.e) {
			if (e.d && h.at > e.d) continue
			if (e.d && typeof e.m?.content === 'string' && sameText(h.t, e.m.content))
				continue
			if (
				kept.some(
					k =>
						k.at === h.at ||
						(sameText(k.t, h.t) && Math.abs(k.at - h.at) < 60_000),
				)
			)
				continue
			kept.push(h)
		}
		if (kept.length === before) continue
		any = true
		if (kept.length) e.e = kept
		else {
			delete e.e
			if (!e.d) delete logs()[id]
		}
	}
	return any
}
