import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import {
	getModuleWithImportedPath,
	waitForModuleWithImportedPath,
} from '@valenced/discord/utils/modules/finders'
import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'
import { createElement } from 'react'
import { Text as RNText, View } from 'react-native'
import { api, findMod, later } from './api'
import { removedReactions } from './events'
import { Dispatcher } from '@valenced/discord/common/flux'
import { redCss, redTextCss } from './rows'
import { events, save, settings } from './store'
import { shortWhen } from './time'

/**
 * Adds people who removed a reaction to the reaction list sheet (opened by long-pressing a reaction, modules/reactions/native/MessageReactionsContent.tsx).
 * Their name is red, with the removal time next to it.
 *  - The list renders MessageReactionsStore.getReactions(channel, message, emoji, count, type) as is → we append to it
 *  - Names are drawn by DiscordTag({ user, nick }) → only people we marked are redrawn with a red name
 */

const NAME = 'modules/user_profile/native/DiscordTag.tsx'
const CONTENT = 'modules/reactions/native/MessageReactionsContent.tsx'
const SHEET = 'modules/reactions/native/MessageReactions.tsx'
const ROW = 'design/void/Form/native/FormRow.tsx'
const TAP = 'modules/messages/native/MessagesUtils.tsx'
const EMOJI = 'utils/EmojiUtils.tsx'

/** Whether the marker covering the whole row (avatar included) is on. If not, only the name slot is marked */
let rowPatched = false
const MARK = '__mlRemovedAt'

const S = () => Stores as any

export const sameEmoji = (a: any, b: any) =>
	a?.id
		? String(a.id) === String(b?.id ?? '')
		: !b?.id && String(a?.name ?? '') === String(b?.name ?? '')

/** People who removed that emoji on this message and aren't currently reacting with it (latest record per person) */
export function removedFor(
	messageId: string,
	emoji: any,
	present: Set<string>,
) {
	const last = new Map<string, any>()
	for (const r of removedReactions(messageId)) {
		if (!r.u || !sameEmoji(r.em, emoji)) continue
		last.set(r.u, r)
	}
	// If the latest record is "reacted again", they're not a remover
	return [...last.values()].filter(r => !r.back && !present.has(r.u))
}

/**
 * People Discord doesn't know are fetched once (the same request Discord makes when tapping a profile).
 * Once fetched, their name and avatar are stored in the record and the reaction list is redrawn. Once per person
 */
const asked = new Map<string, number>()
let reactionsStore: any
export function learnUser(id: string, guildId?: string) {
	// If it failed, retry after a minute (so we don't request every time the list renders)
	if (!id || Date.now() - (asked.get(id) ?? -Infinity) < 60_000) return
	asked.set(id, Date.now())
	// One at a time, spaced out (profile requests are tightly rate limited)
	later(1200, async () => {
		let raw: any
		// 1. Discord's fetchProfile (used when tapping a profile). User accounts can't get /users/:id, only /users/:id/profile
		try {
			const users = findMod('fetchProfile', 'getUser')
			if (typeof users?.fetchProfile === 'function')
				await users.fetchProfile(id, {
					guildId,
					withMutualGuilds: false,
					withMutualFriends: false,
					withMutualFriendsCount: false,
				})
		} catch {}
		// 2. Otherwise fetch directly
		if (!S().UserStore?.getUser?.(id))
			try {
				const res = await api()?.get?.({
					url: `/users/${id}/profile`,
					query: {
						with_mutual_guilds: false,
						...(guildId ? { guild_id: guildId } : {}),
					},
				})
				raw = res?.body?.user
				if (raw?.id && String(raw.id) === id)
					(Dispatcher as any).dispatch({ type: 'USER_UPDATE', user: raw })
			} catch {}
		const known = S().UserStore?.getUser?.(id)
		const snap = known
			? {
					id,
					username: known.username,
					global_name: known.globalName ?? known.global_name ?? null,
					avatar: known.avatar ?? null,
				}
			: raw?.id
				? {
						id,
						username: String(raw.username ?? 'unknown'),
						global_name: raw.global_name ?? null,
						avatar: raw.avatar ?? null,
					}
				: undefined
		if (!snap) return
		asked.set(id, Infinity)
		let any = false
		for (const e of events())
			if (
				e.k === 'r' &&
				e.u === id &&
				(!e.un?.username || e.un.username === 'unknown')
			)
				(e.un = snap), (any = true)
		if (any) save()
		for (const st of new Set([reactionsStore, S().MessageReactionsStore]))
			try {
				st?.emitChange?.()
			} catch {}
	})
}

/** User object for the list: a copy of the Discord user object marked with the removal time (the original isn't touched) */
export function markedUser(r: any): any {
	let real: any
	let cur: any
	try {
		real = S().UserStore?.getUser?.(r.u)
		cur = S().UserStore?.getCurrentUser?.()
	} catch {}
	let x: any
	if (real) x = Object.assign(Object.create(Object.getPrototypeOf(real)), real)
	else {
		learnUser(String(r.u), r.g ? String(r.g) : undefined)
		// People Discord doesn't know (e.g. caught by Discord Watch while it was closed).
		// Copy my own user object as is so every field and function exists, then change only the name and avatar.
		// Passing an object missing fields or functions makes it hang while picking the avatar (getAvatarSource, isProvisional)
		const name = r.un?.username ?? 'unknown'
		const own = {
			id: r.u,
			username: name,
			globalName: r.un?.global_name ?? null,
			global_name: r.un?.global_name ?? null,
			avatar: r.un?.avatar ?? null,
			discriminator: '0',
			bot: false,
			system: false,
			banner: null,
			bannerColor: null,
			avatarDecorationData: null,
			collectibles: null,
			primaryGuild: null,
			displayNameStyles: null,
			premiumType: null,
			flags: 0,
			publicFlags: 0,
		}
		// Change fields with defineProperty (Discord user objects have read-only fields, so x[k] = v throws)
		const put = (o: any, k: string, v: any) => {
			try {
				Object.defineProperty(o, k, {
					value: v,
					writable: true,
					enumerable: true,
					configurable: true,
				})
			} catch {}
		}
		if (cur)
			try {
				x = Object.create(Object.getPrototypeOf(cur))
				for (const k of Object.getOwnPropertyNames(cur)) {
					const d = Object.getOwnPropertyDescriptor(cur, k)
					if (d) put(x, k, 'value' in d ? d.value : cur[k])
				}
				for (const k of Object.keys(own))
					if (k in x || k === 'id' || k === 'username')
						put(x, k, (own as any)[k])
				for (const k of [
					'email',
					'phone',
					'verified',
					'mfaEnabled',
					'nsfwAllowed',
					'purchasedFlags',
					'premiumUsageFlags',
					'ageVerificationStatus',
				])
					if (k in x) put(x, k, null)
				if (x.id !== r.u) x = undefined
			} catch {
				x = undefined
			}
		x ??= { ...own }
		// Any still-missing functions get harmless values
		const safe: Record<string, (...a: any[]) => any> = {
			isProvisional: () => false,
			isNonUserBot: () => false,
			isSystemUser: () => false,
			isClyde: () => false,
			isStaff: () => false,
			isStaffPersonal: () => false,
			hasFlag: () => false,
			hasAnyFlag: () => false,
			hasAvatarForGuild: () => false,
			isPomelo: () => true,
			toString: () => name,
		}
		// Existing ones aren't touched (turning getters into functions makes it look wrong, like a "provisional account")
		for (const k of Object.keys(safe)) if (!(k in x)) put(x, k, safe[k])
	}
	try {
		x[MARK] = r.at
	} catch {}
	if (x[MARK] !== r.at)
		Object.defineProperty(x, MARK, {
			value: r.at,
			enumerable: false,
			configurable: true,
		})
	return x
}

/** Current count of that emoji reaction on the message (normal reactions) */
function countOf(channelId: string, messageId: string, emoji: any): number {
	try {
		const m = S().MessageStore?.getMessage?.(channelId, messageId)
		const r = (m?.reactions ?? []).find((x: any) => sameEmoji(x?.emoji, emoji))
		const n = r?.count_details?.normal ?? r?.count ?? 0
		return Number(n) || 0
	} catch {
		return 0
	}
}

/** Appends removers to the getReactions result (the result is a Map or something with values()) */
export function withRemoved(out: any, args: any[]) {
	if (!settings().logReactions) return out
	const [, messageId, emoji, , type] = args
	// Normal reactions only (super reactions and polls left as is)
	if (!messageId || !emoji || (type != null && type !== 0)) return out
	const current: any[] = out
		? Array.from(
				typeof out.values === 'function' ? out.values() : Object.values(out),
			)
		: []
	// If Discord hasn't fetched the reactors yet (list empty but count present), wait.
	// Adding removers first makes Discord think it's "already fetched" and it never fetches the reactors
	if (!current.length && countOf(args[0], String(messageId), emoji) > 0)
		return out
	const present = new Set(current.map(u => String(u?.id)))
	if (current.length) {
		presentCache.set(presentKey(String(messageId), emoji), present)
		if (presentCache.size > 500)
			presentCache.delete(presentCache.keys().next().value as string)
	}
	const extra = removedFor(String(messageId), emoji, present)
	if (!extra.length) return out
	const users = extra.map(markedUser)
	if (out instanceof Map) {
		const m = new Map(out)
		for (const u of users) m.set(String(u.id), u)
		return m
	}
	const all = [...current, ...users]
	return {
		values: () => all[Symbol.iterator](),
		size: all.length,
		get: (id: string) => all.find(u => String(u?.id) === String(id)),
	}
}

function RemovedName({ user, nick }: { user: any; nick?: string }) {
	const { Text } = Design as any
	const name =
		nick || user?.globalName || user?.global_name || user?.username || 'unknown'
	const red = redTextCss()
	// One line: the reaction list has a fixed row height, so two lines overlap the next row
	const text = (
		<Text variant="text-md/semibold" style={{ color: red }} numberOfLines={1}>
			{name}
			<Text variant="text-xs/medium" style={{ color: red, opacity: 0.8 }}>
				{`  removed ${shortWhen(user[MARK])}`}
			</Text>
		</Text>
	)
	if (rowPatched)
		return <View style={{ flex: 1, justifyContent: 'center' }}>{text}</View>
	return (
		<View
			style={{
				flex: 1,
				alignSelf: 'stretch',
				justifyContent: 'center',
				backgroundColor: redCss(0.14),
				borderLeftWidth: 3,
				borderLeftColor: redCss(1),
				borderRadius: 4,
				paddingHorizontal: 8,
			}}
		>
			{text}
		</View>
	)
}

/** If a row (FormRow) in the reaction list sheet is a remover, style the whole row like a deleted message: faint red background + red bar on the left */
export function isRemovedRow(props: any) {
	return !!props?.label?.props?.user?.[MARK]
}
export function RemovedRowBox({ children }: { children: any }) {
	return (
		<View
			style={{
				backgroundColor: redCss(0.14),
				borderLeftWidth: 3,
				borderLeftColor: redCss(1),
				borderRadius: 6,
				overflow: 'hidden',
			}}
		>
			{children}
		</View>
	)
}

const emojiKey = (e: any) => (e?.id ? `i${e.id}` : `n${e?.name ?? ''}`)

/**
 * What goes in a tab's count slot: shows "3 (1)" on screen (the parenthesized part red), and n when used as a number (Discord uses it to decide "load more").
 * Discord draws the reaction tab count as <Text>{count}</Text>, and decides to load more when count > number of people fetched.
 */
export function countLabel(
	count: number | null,
	removed: number,
	numeric: number,
) {
	const red = <RNText style={{ color: redTextCss() }}>{`(${removed})`}</RNText>
	let el: any =
		count == null ? red : createElement(RNText, null, `${count} `, red)
	if (Object.isFrozen(el)) el = { ...el }
	try {
		Object.defineProperty(el, 'valueOf', { value: () => numeric })
		Object.defineProperty(el, 'toString', {
			value: () => (count == null ? `(${removed})` : `${count} (${removed})`),
		})
	} catch {}
	return el
}

/**
 * People currently reacting with that emoji that Discord has already fetched.
 * Discord's getReactions must not be called directly: the first call sends a request to the server and marks it "fetched".
 * Doing that for every message and emoji in chat hits the rate limit and the reaction list never loads.
 * So only results from Discord's own calls when opening the list are remembered (in withRemoved)
 */
const presentCache = new Map<string, Set<string>>()
const presentKey = (messageId: string, emoji: any) =>
	`${messageId}:${emojiKey(emoji)}`
function presentOf(channelId: string, messageId: string, emoji: any) {
	const out = new Set(presentCache.get(presentKey(messageId, emoji)) ?? [])
	// My own reaction is marked on the message
	try {
		const m = S().MessageStore?.getMessage?.(channelId, messageId)
		const r = (m?.reactions ?? []).find((x: any) => sameEmoji(x?.emoji, emoji))
		const me = S().UserStore?.getCurrentUser?.()?.id
		if (r?.me && me) out.add(String(me))
	} catch {}
	return out
}

// ── Reaction buttons in chat ─────────────────────────────────────────────────────
// The native part (Pills.kt) sees the marker at the end of the emoji description and draws a red (n) next to the button count.
export const PILL_START = '\uE010'
export const PILL_END = '\uE011'
const pillMark = (n: number, color: number, only: boolean) =>
	`${PILL_START}${n},${color | 0}${only ? ',f' : ''}${PILL_END}`

let emojiUtils: any
const srcs = new Map<string, string>()

function srcFor(em: any): string | undefined {
	const known = srcs.get(emojiKey(em))
	if (known) return known
	if (em?.id)
		return `https://cdn.discordapp.com/emojis/${em.id}.${em.animated ? 'gif' : 'webp'}?size=48`
	try {
		const u = (emojiUtils?.default ?? emojiUtils)?.getURL?.(em?.name)
		if (typeof u === 'string' && u) return u
	} catch {}
}

/** Whether a reaction from a button tap is our "all removed emoji" button */
export const isFakePill = (reaction: any) => {
	const d = String(reaction?.emoji?.displayName ?? '')
	return d.includes(PILL_START) && d.includes(`,f${PILL_END}`)
}

/**
 * In the chat row (row.message.reactions): emojis someone removed get an (n) marker at the end of the description,
 * and emojis gone because everyone removed them get a new (n) button. true if anything changed.
 */
export function decoratePills(message: any, color: number): boolean {
	if (
		!settings().logReactions ||
		!message?.id ||
		!Array.isArray(message.reactions)
	)
		return false
	const id = String(message.id)
	const list = removedReactions(id).filter((r: any) => r.u)
	if (!list.length) return false
	const ch = String(message.channelId ?? message.channel_id ?? list[0].c)
	const left = new Map<string, any>()
	for (const r of list)
		if (!left.has(emojiKey(r.em))) left.set(emojiKey(r.em), r.em)
	let changed = false
	const out = message.reactions.map((x: any) => {
		const key = emojiKey(x?.emoji)
		if (x?.emoji?.src) srcs.set(key, x.emoji.src)
		if (!left.has(key)) return x
		left.delete(key)
		if ((x?.burst_count ?? 0) > 0 || !x?.emoji) return x
		const n = removedFor(id, x.emoji, presentOf(ch, id, x.emoji)).length
		if (!n) return x
		changed = true
		const label = String(x.emoji.displayName ?? x.emoji.name ?? '')
		return {
			...x,
			emoji: { ...x.emoji, displayName: label + pillMark(n, color, false) },
		}
	})
	for (const em of left.values()) {
		const n = removedFor(id, em, presentOf(ch, id, em)).length
		const src = n ? srcFor(em) : undefined
		if (!n || !src) continue
		changed = true
		out.push({
			count: n,
			me: false,
			me_burst: false,
			burst_count: 0,
			burst_colors: [],
			count_details: { normal: n, burst: 0 },
			emoji: {
				id: em.id ? String(em.id) : null,
				name: em.name,
				src,
				displayName: String(em.name ?? '') + pillMark(n, color, true),
				animated: !!em.animated,
			},
		})
	}
	if (changed) message.reactions = out
	return changed
}

/** Reaction list sheet tabs: emojis someone removed get a red (n) next to the count; emojis gone from the message entirely are added as a red (n) tab */
export function withRemovedTabs(p: any) {
	const reactions: any[] = Array.isArray(p?.reactions) ? p.reactions : []
	if (!settings().logReactions || !p?.messageId) return reactions
	// Already added by the outer sheet (MessageReactions): leave as is
	if ((reactions as any).__mlTabs) return reactions
	const mid = String(p.messageId)
	const list = removedReactions(mid).filter((r: any) => r.u)
	if (!list.length) return reactions
	const groups = new Map<string, any>()
	for (const r of list)
		if (!groups.has(emojiKey(r.em))) groups.set(emojiKey(r.em), r.em)
	const out = reactions.map(x => {
		const key = emojiKey(x?.emoji)
		if (!groups.has(key)) return x
		groups.delete(key)
		// Already changed (changed in the outer sheet, then copied inside)
		if (x?.__mlRemoved || x?.__mlCount) return x
		if ((x?.burst_count ?? 0) > 0) return x
		const n = removedFor(
			mid,
			x.emoji,
			presentOf(String(p.channelId), mid, x.emoji),
		).length
		if (!n) return x
		const c = typeof x.count === 'number' ? x.count : Number(x.count) || 0
		return { ...x, count: countLabel(c, n, c + n), __mlCount: true }
	})
	for (const em of groups.values()) {
		const n = removedFor(mid, em, new Set()).length
		if (!n) continue
		const emoji = { id: em.id ?? null, name: em.name, animated: !!em.animated }
		out.push({
			emoji,
			count: countLabel(null, n, n),
			burst_count: 0,
			me: false,
			me_burst: false,
			burst_colors: [],
			count_details: { normal: 0, burst: 0 },
			__mlRemoved: true,
		})
	}
	Object.defineProperty(out, '__mlTabs', { value: true })
	return out
}

/**
 * Outside the reaction sheet (MessageReactions). If the message has no real reactions and only removed ones,
 * Discord doesn't render the inside and shows "no reactions" → so the removed emoji tabs are added here first
 */
export function withRemovedSheet(p: any) {
	if (!p?.messageId) return p
	let reactions =
		Array.isArray(p.reactions) && p.reactions.length ? p.reactions : undefined
	if (!reactions)
		try {
			reactions =
				S().MessageStore?.getMessage?.(String(p.channelId), String(p.messageId))
					?.reactions ?? []
		} catch {
			reactions = []
		}
	const out = withRemovedTabs({ ...p, reactions })
	if (out === reactions && reactions === p.reactions) return p
	if (!out.length) return p
	return { ...p, reactions: out }
}

export function patchReactors(cleanup: (...f: any[]) => void) {
	// List
	let store: any
	try {
		store = S().MessageReactionsStore
	} catch {}
	if (typeof store?.getReactions !== 'function')
		store =
			(
				lookupModule(
					withProps('getReactions', 'getReactionsForMessage') as any,
				) as any
			)?.[0] ?? (lookupModule(withProps('getReactions') as any) as any)?.[0]
	if (typeof store?.getReactions === 'function') {
		reactionsStore = store
		const raw = store.getReactions
		cleanup(
			instead(
				store,
				'getReactions',
				function (this: unknown, args: any[], orig: (...a: any[]) => any) {
					const out = orig.apply(this, args)
					try {
						return withRemoved(out, args)
					} catch {
						return out
					}
				},
			),
		)
	}
	// Name
	const patchName = (mod: any) => {
		if (typeof mod?.default !== 'function') return
		cleanup(
			instead(
				mod,
				'default',
				function (this: unknown, args: any[], orig: (...a: any[]) => any) {
					const p = args?.[0]
					if (p?.user?.[MARK])
						return <RemovedName user={p.user} nick={p.nick} />
					return orig.apply(this, args)
				},
			),
		)
	}
	// Tabs
	const patchTabs = (mod: any) => {
		if (typeof mod?.MessageReactionsContent !== 'function') return
		cleanup(
			instead(
				mod,
				'MessageReactionsContent',
				function (this: unknown, args: any[], orig: (...a: any[]) => any) {
					const p = args?.[0]
					try {
						const reactions = withRemovedTabs(p)
						if (reactions !== p?.reactions)
							return orig.apply(this, [{ ...p, reactions }, ...args.slice(1)])
					} catch {}
					return orig.apply(this, args)
				},
			),
		)
	}
	// Outer sheet
	const patchSheet = (mod: any) => {
		for (const k of ['MessageReactions', 'default'])
			if (typeof mod?.[k] === 'function')
				cleanup(
					instead(
						mod,
						k,
						function (this: unknown, args: any[], orig: (...a: any[]) => any) {
							try {
								const p = withRemovedSheet(args?.[0])
								if (p !== args?.[0])
									return orig.apply(this, [p, ...args.slice(1)])
							} catch {}
							return orig.apply(this, args)
						},
					),
				)
	}
	cleanup(
		getModuleWithImportedPath(SHEET, (m: any) => {
			if (m) patchSheet(m)
			else
				cleanup(
					waitForModuleWithImportedPath(SHEET, (x: any) =>
						patchSheet(x),
					) as any,
				)
		}) as any,
	)
	cleanup(
		getModuleWithImportedPath(CONTENT, (m: any) => {
			if (m) patchTabs(m)
			else
				cleanup(
					waitForModuleWithImportedPath(CONTENT, (x: any) =>
						patchTabs(x),
					) as any,
				)
		}) as any,
	)
	// Tapping the "everyone removed" emoji button in chat doesn't add a reaction
	const patchTap = (mod: any) => {
		if (typeof mod?.handleAddOrRemoveReaction !== 'function') return
		cleanup(
			instead(
				mod,
				'handleAddOrRemoveReaction',
				function (this: unknown, args: any[], orig: (...a: any[]) => any) {
					if (isFakePill(args?.[2])) return
					return orig.apply(this, args)
				},
			),
		)
	}
	cleanup(
		getModuleWithImportedPath(TAP, (m: any) => {
			if (m) patchTap(m)
			else
				cleanup(
					waitForModuleWithImportedPath(TAP, (x: any) => patchTap(x)) as any,
				)
		}) as any,
	)
	cleanup(
		getModuleWithImportedPath(EMOJI, (m: any) => {
			if (m) emojiUtils = m
			else
				cleanup(
					waitForModuleWithImportedPath(
						EMOJI,
						(x: any) => (emojiUtils = x),
					) as any,
				)
		}) as any,
	)
	// The whole row
	const patchRow = (mod: any) => {
		const orig = mod?.default
		if (typeof orig !== 'function') return
		cleanup(
			instead(
				mod,
				'default',
				function (this: unknown, args: any[], o: (...a: any[]) => any) {
					const p = args?.[0]
					if (!isRemovedRow(p)) return o.apply(this, args)
					return <RemovedRowBox>{o.apply(this, args)}</RemovedRowBox>
				},
			),
		)
		// So attached parts like FormRow.Icon and FormRow.Arrow keep working
		try {
			const now = mod.default
			if (now !== orig)
				for (const k of Object.keys(orig)) if (!(k in now)) now[k] = orig[k]
		} catch {}
		rowPatched = true
		cleanup(() => {
			rowPatched = false
		})
	}
	cleanup(
		getModuleWithImportedPath(ROW, (m: any) => {
			if (m) patchRow(m)
			else
				cleanup(
					waitForModuleWithImportedPath(ROW, (x: any) => patchRow(x)) as any,
				)
		}) as any,
	)
	cleanup(
		getModuleWithImportedPath(NAME, (m: any) => {
			if (m) patchName(m)
			else
				cleanup(
					waitForModuleWithImportedPath(NAME, (x: any) => patchName(x)) as any,
				)
		}) as any,
	)
}
