import { callNativeMethod } from '@valenced/modules/native'
import { readFile } from '@valenced/modules/native/fs'
import { NativeModules } from 'react-native'
import { slim } from './away'
import { allowed } from './filters'
import { companionReaction } from './events'
import { markChanged, rerenderLater, showLateDeleted } from './logger'
import {
	addEdit,
	buried,
	events,
	logs,
	save,
	settings,
	type Entry,
	type Event,
} from './store'

/**
 * Log export and import, plus merging records sent by the companion app (which logs while Discord is closed).
 */

const NS = 'yumistra.everything-logger'
const unwrap = (r: any) =>
	r && typeof r === 'object' && 'result' in r ? r.result : r
const call = async (name: string, args: any[]) => {
	const r: any = await (callNativeMethod as any)(`${NS}.${name}`, args)
	if (r && typeof r === 'object' && 'error' in r && !('result' in r))
		throw new Error(String(r.error?.message ?? r.error))
	return unwrap(r)
}

export const FORMAT = 'yumistra.everything-logger'
/** Files exported back when it was Message Logger */
const OLD_FORMAT = 'yumistra.message-logger'

/** Current logs as JSON text */
export function exportText(): string {
	return JSON.stringify({
		format: FORMAT,
		v: 1,
		at: Date.now(),
		logs: logs(),
		events: events(),
	})
}

/** Saves to the Downloads folder (Download/EverythingLogger) and returns the path */
export async function exportLogs(): Promise<string> {
	const d = new Date()
	const pad = (n: number) => String(n).padStart(2, '0')
	const name = `everything-logger-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.json`
	return String(await call('export', [name, exportText()]))
}

/** Merges two logs (existing ones only get edit history added). Number added */
export function mergeData(data: any): number {
	if (!data || (data.format !== FORMAT && data.format !== OLD_FORMAT))
		throw new Error('Not an Everything Logger file')
	const mine = logs()
	let added = 0
	for (const [id, e] of Object.entries(
		(data.logs ?? {}) as Record<string, Entry>,
	)) {
		if (!e || typeof e !== 'object' || !e.c) continue
		const have = mine[id]
		if (!have) {
			mine[id] = { ...e, f: undefined }
			added++
			continue
		}
		const edits = [...(have.e ?? [])]
		for (const h of e.e ?? [])
			if (!edits.some(x => x.at === h.at && x.t === h.t)) edits.push(h)
		edits.sort((a, b) => a.at - b.at)
		if (edits.length !== (have.e ?? []).length) {
			have.e = edits
			added++
		}
		if (e.d && !have.d) {
			have.d = e.d
			have.m = have.m ?? e.m
			added++
		}
	}
	const ev = events()
	const ids = new Set(ev.map(x => x.id))
	for (const x of (data.events ?? []) as Event[]) {
		if (x?.id && !ids.has(x.id)) {
			ev.push(x)
			added++
		}
	}
	ev.sort((a, b) => a.at - b.at)
	save(true)
	return added
}

/** Pick a file (Discord's built-in document picker) → merge */
export async function importLogs(): Promise<number> {
	const picker: any = (NativeModules as any)?.RNDocumentPicker
	if (typeof picker?.pick !== 'function') throw new Error('No file picker')
	const res: any = await picker.pick({
		type: ['*/*'],
		allowMultiSelection: false,
		copyTo: 'cachesDirectory',
		mode: 'import',
	})
	const f = Array.isArray(res) ? res[0] : res
	if (!f) return 0
	const copy = String(f.fileCopyUri ?? '')
	let text = ''
	if (copy.startsWith('file://'))
		text = await readFile(decodeURIComponent(copy.slice(7)))
	else text = await (await fetch(String(f.uri))).text()
	return mergeData(JSON.parse(text))
}

// ── Notification app ─────────────────────────────────────────────────────────────
/**
 * Deletes and edits the notification app saw while Discord was closed (one per line)
 *  {"t":"delete","at":ms,"g":"guild","m":{API message}}
 *  {"t":"edit","at":ms,"g":"guild","m":{API message (new content)},"before":"old content"}
 */
export const companionStatus = { received: 0, last: 0 }

export async function pullCompanion(): Promise<number> {
	let text = ''
	try {
		text = String((await call('takeCompanion', [])) ?? '')
	} catch {
		return 0
	}
	if (!text.trim()) return 0
	const s = settings()
	const all = logs()
	let n = 0
	const lateDeleted = new Set<string>()
	/** Messages whose reactions changed → [channel, guild] (reaction buttons are re-rendered) */
	const reactions = new Map<string, [string, string | undefined]>()
	for (const line of text.split('\n')) {
		let x: any
		try {
			x = JSON.parse(line)
		} catch {
			continue
		}
		if (x?.t === 'react-' || x?.t === 'react+') {
			try {
				if (companionReaction(x)) {
					reactions.set(String(x.m), [
						String(x.c),
						x.g ? String(x.g) : undefined,
					])
					n++
				}
			} catch {}
			continue
		}
		// Messages sent by the app are missing some user info (discriminator etc.).
		// Putting them back into chat as is makes Discord's user lookup crash on those empty fields → fill them in the shape the plugin uses
		const m = slim(x?.m)
		if (!m?.id || !m.channel_id) continue
		const g = x.g ?? m.guild_id
		if (s.ignoreBots && m.author?.bot) continue
		if (!allowed({ ...m, guild_id: g })) continue
		const at = Number(x.at) || Date.now()
		// Logs the user deleted aren't re-added even if the app sends them again
		if (buried(String(m.id), at)) continue
		const e: Entry = all[m.id] ?? { c: String(m.channel_id), at }
		if (g) e.g = String(g)
		if (x.t === 'delete' && s.logDeletes && !e.d) {
			e.d = at
			e.m = e.m ?? m
			e.away = 1
			lateDeleted.add(String(m.channel_id))
		} else if (x.t === 'edit' && s.logEdits && typeof x.before === 'string') {
			// The app re-sends the same records for 3 days: skip if already present (also after deletion, and same text)
			if (
				!addEdit(
					e,
					x.before,
					at,
					typeof m.content === 'string' ? m.content : undefined,
				)
			)
				continue
			// Discord may not have the message for edits the app caught: keep the sender and current content alongside
			if (!e.d) e.m = m
		} else continue
		e.at = Math.max(e.at ?? 0, at)
		all[m.id] = e
		markChanged(m.id)
		n++
	}
	companionStatus.received += n
	companionStatus.last = Date.now()
	if (n) save(true)
	for (const [m, [c, g]] of reactions)
		try {
			rerenderLater(c, m, g)
		} catch {}
	if (lateDeleted.size) {
		try {
			showLateDeleted(lateDeleted)
		} catch {}
	}
	return n
}

// ── Migrating from Message Logger (the plugin ID changed) ─────────────
const KEYS = ['logs', 'seen', 'notes', 'profiles', 'gone'] as const

/**
 * Once on first enable: imports the old Message Logger's stored data (logs, memory, records, settings).
 * Existing data is merged, not overwritten. Returns the number of logs imported.
 */
export async function migrateOld(storage: any): Promise<number> {
	const c = storage?.cache
	if (!c || typeof c !== 'object' || c.migrated) return 0
	let text = ''
	try {
		text = String((await call('migrate', [])) ?? '')
	} catch {
		return 0
	}
	if (!text.trim() || text.startsWith('error')) {
		c.migrated = Date.now()
		save(true)
		return 0
	}
	let old: any
	try {
		old = JSON.parse(text)
	} catch {
		return 0
	}
	if (
		old &&
		typeof old === 'object' &&
		!old.logs &&
		old.data &&
		typeof old.data === 'object'
	)
		old = old.data
	let n = 0
	for (const k of KEYS) {
		const src = old?.[k]
		if (!src || typeof src !== 'object') continue
		const dst = (
			c[k] && typeof c[k] === 'object' ? c[k] : (c[k] = {})
		) as Record<string, any>
		for (const [id, v] of Object.entries(src))
			if (!(id in dst)) {
				dst[id] = v
				if (k === 'logs') n++
			}
	}
	if (Array.isArray(old?.events)) {
		const ev: any[] = Array.isArray(c.events) ? c.events : (c.events = [])
		const have = new Set(ev.map(e => e?.id))
		for (const e of old.events) if (e?.id && !have.has(e.id)) ev.push(e)
		ev.sort((a, b) => (a?.at ?? 0) - (b?.at ?? 0))
	}
	// Settings: if nothing has been changed here yet, take the old settings as is
	if (
		old?.settings &&
		typeof old.settings === 'object' &&
		(!c.settings || !Object.keys(c.settings).length)
	)
		c.settings = { ...old.settings }
	c.migrated = Date.now()
	save(true)
	return n
}
