import { Dispatcher } from '@valenced/discord/common/flux'
import { Design } from '@valenced/discord/design'
import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { useEffect, useRef, useState } from 'react'
import TableRowAssetIcon from '@valenced/components/TableRowAssetIcon'
import { Stores } from '@valenced/discord/flux'
import { instead } from '@valenced/patcher'
import { lookupGeneratedIconComponent } from '@valenced/utils/discord'
import {
	Animated,
	LayoutAnimation,
	Pressable,
	ScrollView,
	View,
} from 'react-native'
import { Blocked, TooltipHost, useTooltipHide } from './tooltip'
import { alpha, T, useColor } from './colors'

/**
 * Multi RPC: shows several of your activities (playing, listening …) at once.
 * A port of a Vendetta plugin. Sends a separate LOCAL_ACTIVITY_UPDATE per activity (each with its own socketId).
 * Resends on reconnect or when returning to the app, and refreshes every 2 minutes while on.
 */

interface Activity {
	id: string
	enabled: boolean
	type: number
	name: string
	application_id: string
	details: string
	state: string
	large_image: string
	large_text: string
	small_image: string
	small_text: string
	use_timestamps: boolean
	start: number
	length_min: number
	/** Slots added with + (in display order) */
	fields?: string[]
	/** Buttons under the activity (visible to others). Discord shows at most 2 */
	buttons?: Array<{ label: string; url: string }>
	/** Streaming URL (Twitch, YouTube) */
	url?: string
	/** Party size (current, max) */
	party_size?: number
	party_max?: number
	/** What shows under the name in the member list: 0 name, 1 State, 2 Details */
	status_display?: number
	/** URLs opened by tapping text or images */
	details_url?: string
	state_url?: string
	large_url?: string
	small_url?: string
}

const DEFAULT_APP_ID = '1054951789318909972'
const TYPES: Array<[number, string]> = [
	[0, 'Playing'],
	[1, 'Streaming'],
	[2, 'Listening'],
	[3, 'Watching'],
	[5, 'Competing'],
]
const REFRESH_MS = 120000
const sessionStart = Date.now()

const uid = () =>
	Date.now().toString(36) + Math.random().toString(36).slice(2, 7)
function newActivity(o: Partial<Activity> = {}): Activity {
	return {
		id: uid(),
		enabled: false,
		type: 0,
		name: 'New activity',
		application_id: DEFAULT_APP_ID,
		details: '',
		state: '',
		large_image: '',
		large_text: '',
		small_image: '',
		small_text: '',
		use_timestamps: false,
		start: 0,
		length_min: 0,
		...o,
	}
}

const DEFAULTS = {
	/** Master switch for Multi RPC. When off nothing is sent */
	on: false,
	activities: [
		newActivity({ name: 'A game', type: 0 }),
		newActivity({
			name: 'A song',
			type: 2,
			use_timestamps: true,
			length_min: 3,
		}),
		newActivity({ name: 'A show', type: 3, use_timestamps: true }),
	],
}

// ── Storage ────────────────────────────────────────────────────────
let storage: any
const list = (): Activity[] =>
	Array.isArray(storage?.cache?.activities)
		? storage.cache.activities
		: DEFAULTS.activities
const isOn = () => storage?.cache?.on === true
function setOn(on: boolean) {
	if (!storage) return
	if (storage.cache) storage.cache.on = on
	storage.set({ ...(storage.cache ?? {}), on }, true)
}
/** Activities sent so far (they persist until Discord restarts, so all are cleared when turning off) */
const sentIds = (): string[] =>
	Array.isArray(storage?.cache?.sent) ? storage.cache.sent : []
function rememberSent(ids: string[]) {
	if (!storage) return
	const next = [...new Set([...sentIds(), ...ids])].slice(-50)
	if (next.length === sentIds().length) return
	if (storage.cache) storage.cache.sent = next
	storage.set({ ...(storage.cache ?? {}), sent: next }, true)
}
let saveTimer: any
function setList(next: Activity[], now = false) {
	if (!storage) return
	if (storage.cache) storage.cache.activities = next
	clearTimeout(saveTimer)
	const write = () =>
		storage.set({ ...(storage.cache ?? {}), activities: next }, true)
	if (now) write()
	else saveTimer = setTimeout(write, 400)
}

// ── Rules for what Discord shows (found by testing) ──
// At most 5; Listening can appear several times but Playing, Watching and Competing only once each.
// Profiles merge activities with the same Application ID or name (confirmed in Discord's code)
const MAX_SHOWN = 5
const LISTENING = 2
const STREAMING = 1
type Why = { text: string; id?: boolean } | undefined
const appIdOf = (a: Activity) => String(a.application_id || DEFAULT_APP_ID)
const typeLabel = (t: number) => TYPES.find(([v]) => v === t)?.[1] ?? 'Playing'
/** Why a can't be shown alongside shown */
function conflict(a: Activity, shown: Activity[]): Why {
	if (shown.some(b => appIdOf(b) === appIdOf(a)))
		return { text: 'Another activity uses the same Application ID', id: true }
	// Activities with the same name are merged on the profile (confirmed both in code and by testing)
	if (shown.some(b => (b.name || '').trim() === (a.name || '').trim()))
		return { text: 'Another activity has the same name' }
	// Listening and Streaming can appear several times (found by testing, within the total of 5)
	if (
		a.type !== LISTENING &&
		a.type !== STREAMING &&
		shown.some(b => b.type === a.type)
	)
		return { text: `Only one ${typeLabel(a.type)} activity can show` }
	if (shown.length >= MAX_SHOWN)
		return { text: `Only ${MAX_SHOWN} activities can show at once` }
}
/** Why each enabled activity doesn't show (in order from the top) */
function reasons(items: Activity[]): Why[] {
	const shown: Activity[] = []
	return items.map(a => {
		if (!a.enabled) return undefined
		const why = conflict(a, shown)
		if (!why) shown.push(a)
		return why
	})
}
/** Why enabling the i-th one with patch applied isn't allowed (compared with other visible activities) */
function blockedBy(
	items: Activity[],
	whys: Why[],
	i: number,
	patch: Partial<Activity>,
): Why {
	const others = items.filter((b, j) => j !== i && b.enabled && !whys[j])
	return conflict({ ...items[i], ...patch, enabled: true }, others)
}

// ── Sending ──────────────────────────────────────────────────────
const find = (prop: string, ...props: string[]): any => {
	try {
		return lookupModule(withProps(prop, ...props))[0]
	} catch {}
}
const live = new Map<string, number>()
let runId = 0

function send(socketId: string, pid: number, activity: any) {
	;(Dispatcher as any).dispatch({
		type: 'LOCAL_ACTIVITY_UPDATE',
		activity,
		pid,
		socketId,
	})
	if (activity) sentAct.set(socketId, activity)
	else sentAct.delete(socketId)
}

const isImageUrl = (v?: string) =>
	!!v && /^https?:\/\/\S+\.(png|jpe?g|gif|webp)(\?\S*)?$/i.test(v.trim())
const isUrl = (v: string) => /^https?:\/\//i.test(v)
/** Images uploaded to Discord use the media proxy path (mp:) directly */
function discordMedia(v: string): string | undefined {
	const m = v.match(
		/^https?:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/(.+)$/i,
	)
	return m ? `mp:${m[1]}` : undefined
}

/**
 * Turns an image field value into one Discord can display.
 *  - Asset name: looked up by that activity's Application ID
 *  - External URL (imgur etc.): must be converted to a Discord media proxy path (mp:external/...) to show.
 *    The conversion request needs a real app, so the default app ID is used instead of each activity's random ID
 *    (the resulting mp: path shows regardless of app)
 */
/** Converted image values (app ID + original value → Discord value). The same image isn't asked again (saved, so it's instant after restarting Discord) */
const assetCache = new Map<string, string>()
let cacheLoaded = false
function loadAssetCache() {
	if (cacheLoaded) return
	cacheLoaded = true
	try {
		const saved = storage?.cache?.assetCache
		if (saved && typeof saved === 'object')
			for (const k of Object.keys(saved)) assetCache.set(k, saved[k])
	} catch {}
}
let assetSaveTimer: any
function saveAssetCache() {
	clearTimeout(assetSaveTimer)
	assetSaveTimer = setTimeout(() => {
		try {
			// Drop the oldest first, keeping at most 200
			const entries = [...assetCache.entries()].slice(-200)
			storage?.set?.(
				{ ...(storage.cache ?? {}), assetCache: Object.fromEntries(entries) },
				true,
			)
		} catch {}
	}, 1000)
}
/** If Discord answers late (unknown app ID etc.), don't wait; use the original value */
const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T | undefined> =>
	Promise.race([
		p,
		new Promise<undefined>(r => setTimeout(() => r(undefined), ms)),
	])

async function resolveAssets(
	appId: string,
	keys: Array<{ field: string; value: string }>,
) {
	const out: Record<string, string> = {}
	const present = keys.filter(k => k.value)
	if (!present.length) return out
	loadAssetCache()
	const assets = find('getAssetIds')
	const run = async (
		id: string,
		all: Array<{ field: string; value: string }>,
	) => {
		// Images converted before are instant
		const list = all.filter(k => {
			const hit = assetCache.get(`${id}|${k.value}`)
			if (hit) out[k.field] = hit
			return !hit
		})
		if (!list.length) return
		const raw = list.map(k => k.value)
		try {
			let ids = assets?.getAssetIds?.(id, raw)
			if (!ids?.length || ids.some((x: any) => !x))
				ids = await withTimeout(
					Promise.resolve(assets?.fetchAssetIds?.(id, raw)),
					6000,
				)
			list.forEach((k, i) => {
				const v = ids?.[i]
				out[k.field] = v || k.value
				if (v && v !== k.value) {
					assetCache.set(`${id}|${k.value}`, v)
					saveAssetCache()
				}
			})
		} catch {
			for (const k of list) out[k.field] = k.value
		}
	}
	const urls: Array<{ field: string; value: string }> = []
	const named: Array<{ field: string; value: string }> = []
	for (const k of present) {
		const media = isUrl(k.value) ? discordMedia(k.value) : undefined
		if (media) out[k.field] = media
		else if (k.value.startsWith('mp:')) out[k.field] = k.value
		else (isUrl(k.value) ? urls : named).push(k)
	}
	// External URLs and asset names are requested separately, all at once (waiting one by one was slow)
	await Promise.all([run(DEFAULT_APP_ID, urls), run(appId, named)])
	return out
}

async function build(a: Activity) {
	const appId = String(a.application_id || DEFAULT_APP_ID)
	const act: any = {
		name: (a.name || '').trim() || 'Discord',
		type: Number(a.type) || 0,
		application_id: appId,
		flags: 0,
	}
	if (a.details?.trim()) act.details = a.details.trim()
	if (a.state?.trim()) act.state = a.state.trim()
	if (act.type === STREAMING && a.url?.trim()) act.url = a.url.trim()
	if (act.details && a.details_url?.trim())
		act.details_url = a.details_url.trim()
	if (act.state && a.state_url?.trim()) act.state_url = a.state_url.trim()
	if (Number(a.party_size) > 0 && Number(a.party_max) > 0)
		act.party = {
			id: `multirpc-${a.id}`,
			size: [Number(a.party_size), Number(a.party_max)],
		}
	if (a.status_display != null && fieldsOf(a).includes('status'))
		act.status_display_type = Number(a.status_display) || 0
	if (a.use_timestamps) {
		const start = Number(a.start) > 0 ? Number(a.start) : sessionStart
		act.timestamps = { start }
		const len = Number(a.length_min)
		if (len > 0) act.timestamps.end = start + len * 60000
	}
	// If the image field is empty but an image URL was put in the "image link" field (the URL opened on tap), use it as the image
	const pic = (img?: string, link?: string) =>
		(img || '').trim() || (isImageUrl(link) ? (link as string).trim() : '')
	const resolved = await resolveAssets(appId, [
		{ field: 'large_image', value: pic(a.large_image, a.large_url) },
		{ field: 'small_image', value: pic(a.small_image, a.small_url) },
	])
	const assets: any = { ...resolved }
	if (resolved.large_image && a.large_text?.trim())
		assets.large_text = a.large_text.trim()
	if (resolved.small_image && a.small_text?.trim())
		assets.small_text = a.small_text.trim()
	if (resolved.large_image && a.large_url?.trim())
		assets.large_url = a.large_url.trim()
	if (resolved.small_image && a.small_url?.trim())
		assets.small_url = a.small_url.trim()
	if (Object.keys(assets).length) act.assets = assets
	// Buttons: labels in buttons, URLs in metadata.button_urls (same shape as Discord RPC)
	const buttons = (a.buttons ?? [])
		.map(b => ({ label: (b.label || '').trim(), url: (b.url || '').trim() }))
		.filter(b => b.label && b.url)
		// Discord shows at most 2 (tested)
		.slice(0, 2)
	if (buttons.length) {
		act.buttons = buttons.map(b => b.label)
		act.metadata = { button_urls: buttons.map(b => b.url) }
	}
	return act
}

/** Only what will actually be sent (excluding screen-only changes like visible field cleanup). Apply shows when it differs from the last applied */
function signature(items: Activity[]) {
	const why = reasons(items)
	return JSON.stringify(
		items
			.filter((a, i) => a.enabled && !why[i])
			.map(a => [
				a.id,
				a.type,
				a.name,
				a.application_id,
				a.details,
				a.state,
				a.large_image,
				a.large_text,
				a.small_image,
				a.small_text,
				a.use_timestamps,
				a.start,
				a.length_min,
				a.url,
				a.party_size,
				a.party_max,
				fieldsOf(a).includes('status') ? a.status_display : null,
				a.details_url,
				a.state_url,
				a.large_url,
				a.small_url,
				(a.buttons ?? [])
					.filter(b => b.label?.trim() && b.url?.trim())
					.slice(0, 2),
			]),
	)
}
let appliedSig: string | undefined
/**
 * How Discord orders activities (PresenceStore sort, also used for your own profile):
 * by type first (Custom status, Competing, Streaming, Playing, then Listening/Watching),
 * then newest first by created_at, which the server sets when an activity first appears.
 * Editing an activity keeps its created_at, and each LOCAL_ACTIVITY_UPDATE is its own presence update
 * (several may be merged into one when sent too fast; merged ones keep the list order).
 *
 * So activities are created bottom to top, which makes the top one the newest. Their socketIds are
 * decreasing integer strings: JS objects list integer keys in ascending order, so Discord's local list
 * (and the list sent to the server) is in our order even when created_at ties.
 */
/** Activity id → socketId it is shown under */
const socketOf = new Map<string, string>()
/** When we created each socketId (local time; only the order matters) */
const created = new Map<string, number>()
/** Next socketId: counts down so newer activities sort first among integer keys (kept below 2^32 - 1) */
let nextSocket = 4000000000
/** Last activity sent under each socketId (to recognize it in what Discord sends to the server) */
const sentAct = new Map<string, any>()

/** Called with the activities of every presence update Discord sends to the server */
const presenceWatchers = new Set<(acts: any[]) => void>()
let unwatchSocket: (() => void) | undefined
function watchPresence() {
	if (unwatchSocket) return
	try {
		const socket = (Stores as any).GatewayConnectionStore?.getSocket?.()
		const proto = socket && Object.getPrototypeOf(socket)
		if (typeof proto?.presenceUpdate !== 'function') return
		const un = instead(
			proto,
			'presenceUpdate',
			function (this: any, args: any[], orig: any) {
				for (const w of [...presenceWatchers])
					try {
						w(Array.isArray(args[2]) ? args[2] : [])
					} catch {}
				return orig.apply(this, args)
			},
		)
		unwatchSocket = () => {
			unwatchSocket = undefined
			un()
		}
	} catch {}
}

const sameActivity = (a: any, b: any) =>
	a?.type === b?.type &&
	a?.name === b?.name &&
	(a?.application_id ?? null) === (b?.application_id ?? null)

/**
 * Resolves once Discord has sent the server a presence without these activities.
 * Past 5 presence updates per 20 s Discord holds the rest back and sends only the latest. If removing an
 * activity and creating it again land in the same update, the server never sees it go away, keeps its old
 * created_at, and the order doesn't change. Register before sending the removal (it can go out at once).
 */
function removalSent(gone: any[]): Promise<void> {
	if (!gone.length) return Promise.resolve()
	watchPresence()
	return new Promise(resolve => {
		const check = (acts: any[]) => {
			if (!gone.some(g => acts.some(a => sameActivity(a, g)))) done()
		}
		const done = () => {
			presenceWatchers.delete(check)
			clearTimeout(timer)
			resolve()
		}
		presenceWatchers.add(check)
		// Nothing seen (no socket hook, or not connected): Discord's window is 20 s
		const timer = setTimeout(done, 21000)
	})
}
/** Removals still on their way to the server; creating must wait for them */
let pendingRemoval: Promise<void> = Promise.resolve()

/** Activities Discord currently holds for us (socketId → entry), or null if the store can't be found */
function localActivities(): Record<string, unknown> | null {
	try {
		const store = find('getApplicationActivities', 'getActivityForPID')
		return store?.getApplicationActivities?.() ?? null
	} catch {
		return null
	}
}

/**
 * Which list positions must be (re)created so that created_at falls from top to bottom.
 * Keeps the longest run at the bottom that is already in order; everything above it is redone.
 */
function toRecreate(sids: Array<string | undefined>) {
	let below = Number.NEGATIVE_INFINITY
	let k = sids.length - 1
	for (; k >= 0; k--) {
		const sid = sids[k]
		const c = sid && live.has(sid) ? created.get(sid) : undefined
		if (c === undefined || c <= below) break
		below = c
	}
	return k
}

async function apply() {
	if (!isOn()) return clearAll()
	appliedSig = signature(list())
	const my = ++runId
	// Activities that won't show aren't sent (sending them can push another activity out instead)
	const all = list()
	const skip = reasons(all)
	const on = all.filter((a, i) => a?.enabled && !skip[i])
	// Build all activities at once (waiting for images one by one was as slow as the number of activities)
	const made = await Promise.all(
		on.map((a, i) =>
			build(a).then(
				activity => ({ key: a.id, pid: 1700 + i, activity }),
				() => null,
			),
		),
	)
	const built = made.filter(Boolean) as Array<{
		key: string
		pid: number
		activity: any
	}>
	if (my !== runId) return
	const forget = (sid: string) => {
		live.delete(sid)
		created.delete(sid)
		for (const [k, v] of socketOf) if (v === sid) socketOf.delete(k)
	}
	// Discord forgets local activities on a new session: those must be created again
	const held = localActivities()
	if (held) for (const sid of [...live.keys()]) if (!(sid in held)) forget(sid)
	const keep = new Set<string>()
	for (const b of built) {
		const sid = socketOf.get(b.key)
		if (sid && live.has(sid)) keep.add(sid)
	}
	// Clear disabled or deleted activities (including ones from before restarting Discord)
	for (const sid of new Set([...live.keys(), ...sentIds()]))
		if (!keep.has(sid)) {
			send(sid, live.get(sid) ?? 0, null)
			forget(sid)
		}
	const top = toRecreate(built.map(b => socketOf.get(b.key)))
	// Edits keep their place
	for (let i = top + 1; i < built.length; i++) {
		const b = built[i]
		send(socketOf.get(b.key) as string, b.pid, b.activity)
	}
	// Remove the ones that are out of order, then create them bottom to top
	const redo: any[] = []
	for (let i = 0; i <= top; i++) {
		const sid = socketOf.get(built[i].key)
		if (sid && live.has(sid)) redo.push(sentAct.get(sid) ?? built[i].activity)
	}
	const flushed = removalSent(redo)
	for (let i = 0; i <= top; i++) {
		const sid = socketOf.get(built[i].key)
		if (sid) {
			if (live.has(sid)) send(sid, live.get(sid) ?? 0, null)
			forget(sid)
		}
	}
	rememberSent([...live.keys()])
	const ready = Promise.all([pendingRemoval, flushed]).then(() => {})
	pendingRemoval = ready
	await ready
	// A newer run creates them instead (it waits for these removals too)
	if (my !== runId) return
	for (let i = top; i >= 0; i--) {
		const b = built[i]
		const sid = String(nextSocket--)
		socketOf.set(b.key, sid)
		send(sid, b.pid, b.activity)
		live.set(sid, b.pid)
		created.set(sid, Date.now() + (top - i))
	}
	rememberSent([...live.keys()])
}

function clearAll() {
	runId++
	const ids = new Set([
		...live.keys(),
		...sentIds(),
		...list().map(a => `MultiRPC-${a.id}@Valenced`),
	])
	for (const sid of ids) send(sid, live.get(sid) ?? 0, null)
	live.clear()
	created.clear()
	socketOf.clear()
	sentAct.clear()
}

// ── Settings screen ───────────────────────────────────────────────────

/** Discord shows only one activity per Application ID */
const randomAppId = () =>
	'1' +
	Array.from({ length: 18 }, () => Math.floor(Math.random() * 10)).join('')

/** Fields added with + */
type FieldKey =
	| 'details'
	| 'state'
	| 'application_id'
	| 'large_image'
	| 'large_text'
	| 'small_image'
	| 'small_text'
	| 'time'
	| 'buttons'
	| 'party'
	| 'status'
	| 'details_url'
	| 'state_url'
	| 'large_url'
	| 'small_url'
const FIELDS: Array<[FieldKey, string, string]> = [
	['details', 'Details', 'Top line'],
	['state', 'State', 'Bottom line'],
	['large_image', 'Large image', 'Image URL or asset key'],
	['large_text', 'Large image text', 'Hover text'],
	['small_image', 'Small image', 'Image URL or asset key'],
	['small_text', 'Small image text', 'Hover text'],
	['time', 'Time', ''],
	['party', 'Party', ''],
	['buttons', 'Button', ''],
	['status', 'Status display', ''],
	['details_url', 'Details link', 'Opens when tapped'],
	['state_url', 'State link', 'Opens when tapped'],
	['large_url', 'Large image tap link', 'Opens when tapped'],
	['small_url', 'Small image tap link', 'Opens when tapped'],
	['application_id', 'Application ID', DEFAULT_APP_ID],
]
/** Currently visible fields: added ones + (from older versions) ones with values */
function fieldsOf(a: Activity): FieldKey[] {
	const out = (a.fields ?? []).filter(k =>
		FIELDS.some(([f]) => f === k),
	) as FieldKey[]
	for (const [k] of FIELDS) {
		if (out.includes(k) || k === 'application_id') continue
		if (k === 'status') continue
		const has =
			k === 'time'
				? a.use_timestamps
				: k === 'buttons'
					? (a.buttons ?? []).length > 0
					: k === 'party'
						? Number(a.party_size) > 0 || Number(a.party_max) > 0
						: String((a as any)[k] ?? '').trim()
		if (has) out.push(k)
	}
	return out
}

const animate = () =>
	LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut)
function Icon({
	name,
	color,
	size = 20,
	alt = [],
}: {
	name: string
	color: string
	size?: number
	alt?: string[]
}) {
	let C: any
	for (const n of [name, ...alt])
		try {
			C ??= lookupGeneratedIconComponent(n as any)
		} catch {}
	if (C)
		return <C size="sm" color={color} style={{ width: size, height: size }} />
	const { Text } = Design as any
	return (
		<Text variant="text-md/bold" style={{ color }}>
			{name.startsWith('X') ? '×' : '🗑'}
		</Text>
	)
}

/** Delete button before the dropdown: needs two taps to delete */
function DeleteButton({ onDelete }: { onDelete: () => void }) {
	const [armed, setArmed] = useState(false)
	const timer = useRef<any>(undefined)
	useEffect(() => () => clearTimeout(timer.current), [])
	const red = useColor(
		[
			'CONTROL_CRITICAL_PRIMARY_BACKGROUND_DEFAULT',
			'STATUS_DANGER',
			'TEXT_DANGER',
		],
		'#da373c',
	)
	const onRed = useColor(
		['CONTROL_CRITICAL_PRIMARY_TEXT_DEFAULT', 'WHITE'],
		'#ffffff',
	)
	const muted = useColor(
		['INTERACTIVE_TEXT_DEFAULT', 'INTERACTIVE_NORMAL', 'TEXT_MUTED'],
		'#b5bac1',
	)
	// When it turns red it fills smoothly and pops slightly
	const arm = useRef(new Animated.Value(0)).current
	const pop = useRef(new Animated.Value(1)).current
	useEffect(() => {
		Animated.timing(arm, {
			toValue: armed ? 1 : 0,
			duration: 160,
			useNativeDriver: false,
		}).start()
		if (armed)
			Animated.sequence([
				Animated.spring(pop, {
					toValue: 1.18,
					stiffness: 600,
					damping: 14,
					mass: 0.5,
					useNativeDriver: true,
				}),
				Animated.spring(pop, {
					toValue: 1,
					stiffness: 400,
					damping: 18,
					mass: 0.5,
					useNativeDriver: true,
				}),
			]).start()
	}, [armed])
	const fill = arm.interpolate({
		inputRange: [0, 1],
		outputRange: [alpha(red, 0), red],
	})
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={armed ? 'Tap again to delete' : 'Delete'}
			onPress={() => {
				if (!armed) {
					setArmed(true)
					clearTimeout(timer.current)
					timer.current = setTimeout(() => setArmed(false), 3000)
					return
				}
				clearTimeout(timer.current)
				animate()
				onDelete()
			}}
			hitSlop={8}
		>
			<Animated.View style={{ transform: [{ scale: pop }] }}>
				<Animated.View
					style={{
						width: 32,
						height: 32,
						borderRadius: 16,
						backgroundColor: fill,
						alignItems: 'center',
						justifyContent: 'center',
					}}
				>
					<Icon
						name="TrashIcon"
						alt={['TrashFilledIcon']}
						size={18}
						color={armed ? onRed : muted}
					/>
				</Animated.View>
			</Animated.View>
		</Pressable>
	)
}
/** Refresh: clear all sent activities and re-send the current list (when Discord doesn't seem to update) */
function RefreshButton({ onRefresh }: { onRefresh: () => Promise<void> }) {
	const bg = useColor(
		[
			'CONTROL_SECONDARY_BACKGROUND_DEFAULT',
			'BUTTON_SECONDARY_BACKGROUND',
			'BACKGROUND_MOD_NORMAL',
		],
		'#4e5058',
	)
	const bgPressed = useColor(
		[
			'CONTROL_SECONDARY_BACKGROUND_ACTIVE',
			'CONTROL_SECONDARY_BACKGROUND_DEFAULT',
		],
		'#6d6f78',
	)
	const fg = useColor(
		['CONTROL_SECONDARY_TEXT_DEFAULT', 'INTERACTIVE_TEXT_ACTIVE', 'WHITE'],
		'#ffffff',
	)
	const spin = useRef(new Animated.Value(0)).current
	const [busy, setBusy] = useState(false)
	const turn = spin.interpolate({
		inputRange: [0, 1],
		outputRange: ['0deg', '360deg'],
	})
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel="Refresh activities"
			disabled={busy}
			onPress={() => {
				setBusy(true)
				spin.setValue(0)
				Animated.timing(spin, {
					toValue: 1,
					duration: 700,
					useNativeDriver: true,
				}).start()
				onRefresh()
					.catch(() => {})
					.finally(() => setBusy(false))
			}}
			style={({ pressed }: any) => ({
				height: 40,
				width: 40,
				borderRadius: 999,
				backgroundColor: pressed ? bgPressed : bg,
				alignItems: 'center',
				justifyContent: 'center',
				opacity: busy ? 0.6 : 1,
			})}
		>
			<Animated.View style={{ transform: [{ rotate: turn }] }}>
				<Icon name="RefreshIcon" alt={['RetryIcon']} size={20} color={fg} />
			</Animated.View>
		</Pressable>
	)
}

const num = (v: any, fallback: number) =>
	typeof v === 'number' && Number.isFinite(v) ? v : fallback

function Card({
	a,
	why,
	blockOn,
	blockType,
	onChange,
	onRemove,
	rank,
	onMove,
}: {
	a: Activity
	why: Why
	blockOn: Why
	blockType: (t: number) => Why
	onChange: (a: Activity) => void
	onRemove: () => void
	rank: number
	onMove: (dir: -1 | 1) => void
}) {
	const {
		Stack,
		TableRowGroup,
		TableRow,
		TableSwitchRow,
		TextInput,
		Button,
		Text,
	} = Design as any
	const [open, setOpen] = useState(false)
	const [adding, setAdding] = useState(false)
	// Rotate the expand arrow
	const turn = useRef(new Animated.Value(0)).current
	useEffect(() => {
		Animated.spring(turn, {
			toValue: open ? 1 : 0,
			stiffness: 300,
			damping: 26,
			mass: 1,
			useNativeDriver: true,
		}).start()
	}, [open])
	const set = (patch: Partial<Activity>) => onChange({ ...a, ...patch })
	// Numbers only (long numbers like IDs stay strings; converting with Number mangles the last digits)
	const digits = (v: string) => v.replace(/[^0-9]/g, '')
	const muted = useColor(
		['INTERACTIVE_TEXT_DEFAULT', 'INTERACTIVE_NORMAL', 'TEXT_MUTED'],
		'#b5bac1',
	)
	// The label sits separately above the field, and × on the right is centered on the field's height
	const input = (
		label: string,
		key: keyof Activity,
		placeholder: string,
		numeric: false | 'number' | 'id' = false,
		onRemoveField?: () => void,
	) => (
		<View>
			<Text
				variant="text-sm/semibold"
				color="text-muted"
				style={{ marginBottom: 8 }}
			>
				{label}
			</Text>
			<View style={{ flexDirection: 'row', alignItems: 'center' }}>
				<View style={{ flex: 1 }}>
					<TextInput
						value={a[key] ? String(a[key]) : ''}
						placeholder={placeholder}
						keyboardType={numeric ? 'numeric' : undefined}
						onChange={(v: string) =>
							set({
								[key]:
									numeric === 'number'
										? Number(digits(v)) || 0
										: numeric === 'id'
											? digits(v)
											: v,
							} as any)
						}
					/>
				</View>
				{onRemoveField ? (
					<Pressable
						accessibilityRole="button"
						accessibilityLabel="Remove"
						hitSlop={10}
						onPress={onRemoveField}
						style={{ padding: 6, marginLeft: 6 }}
					>
						<Icon
							name="XSmallIcon"
							alt={['XLargeIcon', 'CloseSmallIcon', 'CircleXIcon']}
							color={muted}
						/>
					</Pressable>
				) : null}
			</View>
		</View>
	)
	const shown = fieldsOf(a)
	// Buttons stay under + Add until there are 2
	const left = FIELDS.filter(([k]) =>
		k === 'buttons' ? (a.buttons ?? []).length < 2 : !shown.includes(k),
	)
	const add = (k: FieldKey) => {
		animate()
		setAdding(false)
		set({
			fields: shown.includes(k) ? shown : [...shown, k],
			...(k === 'time' ? { use_timestamps: true } : {}),
			...(k === 'status' ? { status_display: a.status_display ?? 0 } : {}),
			...(k === 'buttons'
				? { buttons: [...(a.buttons ?? []), { label: '', url: '' }] }
				: {}),
		})
	}
	const remove = (k: FieldKey) => {
		animate()
		const patch: any = { fields: shown.filter(f => f !== k) }
		if (k === 'time') patch.use_timestamps = false
		else if (k === 'buttons') patch.buttons = []
		else if (k === 'party')
			Object.assign(patch, { party_size: 0, party_max: 0 })
		else if (k === 'status') patch.status_display = undefined
		else if (k !== 'application_id') patch[k] = ''
		set(patch)
	}
	const typeName = TYPES.find(([v]) => v === a.type)?.[1] ?? 'Playing'
	const showing = !!a.enabled && !why
	// Enabled activities get a very faint overlay of the theme accent color to stand out
	const radius = num(T()?.radii?.lg, 16)
	// The enabled color fades in and out
	const lit = useRef(new Animated.Value(showing ? 1 : 0)).current
	useEffect(() => {
		Animated.timing(lit, {
			toValue: showing ? 1 : 0,
			duration: 220,
			useNativeDriver: true,
		}).start()
	}, [showing])
	const tint = alpha(
		useColor(
			['CONTROL_PRIMARY_BACKGROUND_DEFAULT', 'BACKGROUND_BRAND', 'TEXT_BRAND'],
			'#5865f2',
		),
		0.1,
	)
	return (
		<View>
			<View style={{ borderRadius: radius, overflow: 'hidden' }}>
				<TableRowGroup>
					<TableRow
						label={`${rank}. ${a.name || 'Activity'}`}
						trailing={
							<View
								style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}
							>
								{/* Priority: the higher it is, the earlier it shows on the profile */}
								<Pressable
									accessibilityRole="button"
									accessibilityLabel="Move up"
									hitSlop={6}
									onPress={() => onMove(-1)}
									style={{ padding: 4 }}
								>
									<Icon
										name="ArrowSmallUpIcon"
										alt={['ChevronSmallUpIcon', 'ArrowUpIcon']}
										color={muted}
									/>
								</Pressable>
								<Pressable
									accessibilityRole="button"
									accessibilityLabel="Move down"
									hitSlop={6}
									onPress={() => onMove(1)}
									style={{ padding: 4 }}
								>
									<Icon
										name="ArrowSmallDownIcon"
										alt={['ChevronSmallDownIcon', 'ArrowDownIcon']}
										color={muted}
									/>
								</Pressable>
								<DeleteButton onDelete={onRemove} />
								<Animated.View
									style={{
										transform: [
											{
												rotate: turn.interpolate({
													inputRange: [0, 1],
													outputRange: ['0deg', '180deg'],
												}),
											},
										],
									}}
								>
									<TableRowAssetIcon name="ChevronSmallDownIcon" />
								</Animated.View>
							</View>
						}
						onPress={() => (animate(), setOpen(o => !o))}
					/>
					{open ? (
						<Blocked
							text={(a.enabled ? why : blockOn)?.text}
							anchor={r => ({
								x: r.x + r.width - 68,
								y: r.y,
								width: 52,
								height: r.height,
							})}
							onBlocked={() => a.enabled && set({ enabled: false })}
						>
							<TableSwitchRow
								label="Show this"
								value={showing}
								onValueChange={(enabled: boolean) => (
									animate(), set({ enabled })
								)}
							/>
						</Blocked>
					) : null}
					{open ? (
						<View style={{ padding: 12 }}>
							<Stack spacing={10}>
								<View
									style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}
								>
									{TYPES.map(([v, label]) => (
										<Blocked
											key={v}
											text={a.type === v ? undefined : blockType(v)?.text}
										>
											<Button
												size="sm"
												text={label}
												variant={a.type === v ? 'primary' : 'secondary'}
												onPress={() => (animate(), set({ type: v }))}
											/>
										</Blocked>
									))}
								</View>
								{input('Name', 'name', 'Spotify')}
								{a.type === STREAMING
									? input('Stream link', 'url', 'https://twitch.tv/…')
									: null}
								{shown.map(k => {
									if (k === 'time')
										return (
											<Stack key={k} spacing={10}>
												{input(
													'Start (ms, 0 = when Discord opened)',
													'start',
													'0',
													'number',
													() => remove(k),
												)}
												{input(
													'Length in minutes (0 = elapsed time)',
													'length_min',
													'0',
													'number',
												)}
												<Button
													size="sm"
													variant="secondary"
													text="Start the time from now"
													onPress={() => set({ start: Date.now() })}
												/>
											</Stack>
										)
									if (k === 'buttons') {
										const list = a.buttons?.length
											? a.buttons
											: [{ label: '', url: '' }]
										const setBtn = (
											i: number,
											patch: Partial<{ label: string; url: string }>,
										) =>
											set({
												buttons: list.map((b, j) =>
													j === i ? { ...b, ...patch } : b,
												),
											})
										const dropBtn = (i: number) => {
											animate()
											const next = list.filter((_, j) => j !== i)
											if (next.length) set({ buttons: next })
											else remove('buttons')
										}
										return (
											<Stack key={k} spacing={10}>
												{list.map((b, i) => (
													<View key={i}>
														<Text
															variant="text-sm/semibold"
															color="text-muted"
															style={{ marginBottom: 8 }}
														>
															{`Button ${i + 1}`}
														</Text>
														<View
															style={{
																flexDirection: 'row',
																alignItems: 'center',
															}}
														>
															<View style={{ flex: 1 }}>
																<Stack spacing={8}>
																	<TextInput
																		value={b.label}
																		placeholder="Button text"
																		onChange={(v: string) =>
																			setBtn(i, { label: v })
																		}
																	/>
																	<TextInput
																		value={b.url}
																		placeholder="https://"
																		autoCapitalize="none"
																		keyboardType="url"
																		onChange={(v: string) =>
																			setBtn(i, { url: v })
																		}
																	/>
																</Stack>
															</View>
															<Pressable
																accessibilityRole="button"
																accessibilityLabel="Remove"
																hitSlop={10}
																onPress={() => dropBtn(i)}
																style={{ padding: 6, marginLeft: 6 }}
															>
																<Icon
																	name="XSmallIcon"
																	alt={[
																		'XLargeIcon',
																		'CloseSmallIcon',
																		'CircleXIcon',
																	]}
																	color={muted}
																/>
															</Pressable>
														</View>
													</View>
												))}
											</Stack>
										)
									}
									if (k === 'party')
										return (
											<Stack key={k} spacing={10}>
												{input(
													'Party, people now',
													'party_size',
													'1',
													'number',
													() => remove(k),
												)}
												{input('Party, max people', 'party_max', '4', 'number')}
											</Stack>
										)
									if (k === 'status')
										return (
											<View key={k}>
												<Text
													variant="text-sm/semibold"
													color="text-muted"
													style={{ marginBottom: 8 }}
												>
													Status display
												</Text>
												<View
													style={{ flexDirection: 'row', alignItems: 'center' }}
												>
													<View
														style={{
															flex: 1,
															flexDirection: 'row',
															flexWrap: 'wrap',
															gap: 8,
														}}
													>
														{(
															[
																[0, 'Name'],
																[1, 'State'],
																[2, 'Details'],
															] as Array<[number, string]>
														).map(([v, label]) => (
															<Button
																key={v}
																size="sm"
																text={label}
																variant={
																	(a.status_display ?? 0) === v
																		? 'primary'
																		: 'secondary'
																}
																onPress={() => (
																	animate(), set({ status_display: v })
																)}
															/>
														))}
													</View>
													<Pressable
														accessibilityRole="button"
														accessibilityLabel="Remove"
														hitSlop={10}
														onPress={() => remove(k)}
														style={{ padding: 6, marginLeft: 6 }}
													>
														<Icon
															name="XSmallIcon"
															alt={[
																'XLargeIcon',
																'CloseSmallIcon',
																'CircleXIcon',
															]}
															color={muted}
														/>
													</Pressable>
												</View>
											</View>
										)
									const f = FIELDS.find(([x]) => x === k)!
									return (
										<View key={k}>
											{input(
												f[1],
												k as keyof Activity,
												f[2],
												k === 'application_id' ? 'id' : false,
												() => remove(k),
											)}
										</View>
									)
								})}
								{left.length ? (
									adding ? (
										<Stack spacing={12}>
											<View
												style={{
													flexDirection: 'row',
													flexWrap: 'wrap',
													gap: 8,
												}}
											>
												{left.map(([k, label]) => (
													<Button
														key={k}
														size="sm"
														variant="secondary"
														text={label}
														onPress={() => add(k)}
													/>
												))}
											</View>
											<Button
												size="md"
												variant="primary"
												text="Cancel"
												onPress={() => (animate(), setAdding(false))}
											/>
										</Stack>
									) : (
										<Button
											size="sm"
											variant="secondary"
											text="+ Add"
											onPress={() => (animate(), setAdding(true))}
										/>
									)
								) : null}
							</Stack>
						</View>
					) : null}
				</TableRowGroup>
				<Animated.View
					pointerEvents="none"
					style={{
						position: 'absolute',
						top: 0,
						left: 0,
						right: 0,
						bottom: 0,
						backgroundColor: tint,
						opacity: lit,
					}}
				/>
			</View>
		</View>
	)
}

function SettingsPage({ api }: { api?: any }) {
	if (!storage && api?.jsonStorage) storage = api.jsonStorage
	storage?.use?.()
	const [items, setItems] = useState<Activity[]>(list)
	const [on, setOnState] = useState(isOn)
	const first = useRef(true)
	useEffect(() => {
		if (first.current) {
			first.current = false
			return
		}
		setList(items)
	}, [items])
	return (
		<TooltipHost>
			<Page items={items} setItems={setItems} on={on} setOnState={setOnState} />
		</TooltipHost>
	)
}

function Page({
	items,
	setItems,
	on,
	setOnState,
}: {
	items: Activity[]
	setItems: (f: (x: Activity[]) => Activity[]) => void
	on: boolean
	setOnState: (v: boolean) => void
}) {
	const { Stack, Button, TableRowGroup, TableSwitchRow } = Design as any
	const hide = useTooltipHide()
	const whys = reasons(items)
	// Settings screen background color (laid behind the floating Add activity). Measured with a color swatch: the screen background is BACKGROUND_SURFACE_HIGH
	const pageBg = useColor(
		['BACKGROUND_SURFACE_HIGH', 'BACKGROUND_BASE_LOW'],
		'#000000',
	)
	const hintColor = useColor(['TEXT_MUTED', 'TEXT_SECONDARY'], '#949ba4')
	const { Text: Hint } = Design as any
	// Apply only shows when enabled and something changed since the last apply
	const [, tick] = useState(0)
	const dirty =
		on && appliedSig !== undefined && signature(items) !== appliedSig
	const wasDirty = useRef(dirty)
	if (wasDirty.current !== dirty) {
		wasDirty.current = dirty
		animate()
	}
	return (
		<ScrollView
			style={{ flex: 1 }}
			contentContainerStyle={{ padding: 16, paddingBottom: 160 }}
			keyboardShouldPersistTaps="handled"
			nestedScrollEnabled
			onScrollBeginDrag={hide}
			// Add activity sticks to the top and floats when scrolled out of view
			stickyHeaderIndices={[1]}
		>
			<View style={{ marginBottom: 8 }}>
				<TableRowGroup>
					<TableSwitchRow
						label="Multi RPC"
						value={on}
						onValueChange={(v: boolean) => {
							animate()
							setOnState(v)
							setList(items, true)
							setOn(v)
							if (v) apply().catch(() => {})
							else clearAll()
						}}
					/>
				</TableRowGroup>
			</View>
			{/* Lay the screen background color so nothing shows through while floating */}
			<View
				style={{
					paddingVertical: 8,
					marginHorizontal: -16,
					paddingHorizontal: 16,
					backgroundColor: pageBg,
				}}
			>
				<View style={{ flexDirection: 'row', gap: 8 }}>
					{dirty ? (
						<View style={{ flex: 1 }}>
							<Button
								size="md"
								variant="primary"
								text="Apply"
								onPress={() => {
									setList(items, true)
									apply()
										.catch(() => {})
										.finally(() => tick(n => n + 1))
								}}
							/>
						</View>
					) : null}
					<View style={{ flex: 1 }}>
						<Button
							size="md"
							variant="secondary"
							text="Add activity"
							onPress={() => (
								animate(),
								setItems(x => [
									...x,
									newActivity({ application_id: randomAppId() }),
								])
							)}
						/>
					</View>
					{on ? (
						<RefreshButton
							onRefresh={async () => {
								setList(items, true)
								clearAll()
								// Re-send after giving Discord time to process the removal
								await new Promise(r => setTimeout(r, 600))
								await apply()
								tick(n => n + 1)
							}}
						/>
					) : null}
				</View>
			</View>
			{items.length > 1 ? (
				<Hint
					variant="text-xs/medium"
					style={{ color: hintColor, marginTop: 4, marginHorizontal: 4 }}
				>
					Discord always shows Competing first, then Streaming, Playing, and
					Listening or Watching. This order applies within each type.
				</Hint>
			) : null}
			<Stack spacing={16} style={{ marginTop: 8 }}>
				{items.map((a, i) => (
					<Card
						key={a.id}
						a={a}
						why={whys[i]}
						blockOn={blockedBy(items, whys, i, {})}
						blockType={(t: number) =>
							a.enabled && !whys[i]
								? blockedBy(items, whys, i, { type: t })
								: undefined
						}
						onChange={n => setItems(x => x.map(y => (y.id === n.id ? n : y)))}
						onRemove={() => setItems(x => x.filter(y => y.id !== a.id))}
						rank={i + 1}
						onMove={dir =>
							setItems(x => {
								const j = x.findIndex(y => y.id === a.id)
								const k = j + dir
								if (j < 0 || k < 0 || k >= x.length) return x
								animate()
								const next = [...x]
								;[next[j], next[k]] = [next[k], next[j]]
								return next
							})
						}
					/>
				))}
			</Stack>
		</ScrollView>
	)
}

export default plugin({
	jsonStorage: { load: true, default: DEFAULTS },
	start({ cleanup, jsonStorage }: any) {
		storage = jsonStorage
		let reconnect: any
		const again = () => {
			clearTimeout(reconnect)
			reconnect = setTimeout(() => {
				apply().catch(() => {})
			}, 2000)
		}
		const onAppState = (e: any) => {
			if (e?.state && e.state !== 'active') return
			again()
		}
		const events: Array<[string, (e: any) => void]> = [
			['CONNECTION_OPEN', again],
			['CONNECTION_RESUMED', again],
			['APP_STATE_UPDATE', onAppState],
		]
		for (const [ev, fn] of events) (Dispatcher as any).subscribe(ev, fn)
		const refresh = setInterval(() => {
			if (live.size) apply().catch(() => {})
		}, REFRESH_MS)
		// Send after saved settings are fully loaded
		Promise.resolve(storage?.cache ?? storage?.get?.())
			.then(() => apply())
			.catch(() => {})
		cleanup(() => {
			for (const [ev, fn] of events) (Dispatcher as any).unsubscribe(ev, fn)
			clearTimeout(reconnect)
			clearInterval(refresh)
			clearAll()
			unwatchSocket?.()
			for (const w of [...presenceWatchers]) w([])
		})
	},
	SettingsComponent: SettingsPage,
} as any)
