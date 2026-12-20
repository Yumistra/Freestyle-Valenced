import TableRowAssetIcon from '@valenced/components/TableRowAssetIcon'
import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import { getModules, lookupModule } from '@valenced/modules/finders'
import { useEffect, useState } from 'react'
import { ScrollView } from 'react-native'
import { withProps } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'

/**
 * Clean Emoji: hides emoji and stickers you can't use (shown dimmed or locked) in the pickers.
 * Stickers: removes other servers' stickers you can't send without Nitro from useStickerCategories and search (searchAllStickers).
 * A port of BetterDiscord's HideDisabledEmojis.
 *
 * Discord mobile's emoji picker gets its sections from useEmojiCategories(intention, channel, { guildId }).
 *  - Server sections: { type, guild, isNitroLocked, emojis, emojisDisabled, emojisHidden }
 *  - Favorites, recent, frequent: { type, id, name, isNitroLocked, emojis, emojisDisabled }
 * The native picker reads server section emoji straight from the device DB and only skips ids in emojisHidden.
 * So emoji to hide are removed from emojis and also added to emojisHidden.
 * Without Nitro, other servers' sections are removed entirely (name and left-side server icon included).
 * Search results (useEmojiSearchResults) are filtered the same way.
 */

function hasNitro() {
	try {
		const u = (Stores as any).UserStore?.getCurrentUser?.()
		return !!u && u.premiumType != null && u.premiumType !== 0
	} catch {
		return false
	}
}
function selectedGuild(): string | undefined {
	try {
		return (Stores as any).SelectedGuildStore?.getGuildId?.() ?? undefined
	} catch {}
}
function guildOf(channel: any, opts: any): string | undefined {
	try {
		if (opts?.guildId != null) return String(opts.guildId)
		const g = channel?.getGuildId?.() ?? channel?.guild_id
		if (g != null) return String(g)
	} catch {}
	return selectedGuild()
}
const emojiGuild = (e: any) => {
	const g = e?.guildId ?? e?.guild_id
	return g == null ? undefined : String(g)
}
/** Without Nitro, animated emoji and other servers' emoji can't be used */
function locked(e: any, nitro: boolean, guild: string | undefined) {
	if (nitro || !e || e.id == null) return false
	if (e.animated) return true
	const g = emojiGuild(e)
	return g != null && g !== guild
}
const inSet = (s: any, id: any) =>
	s instanceof Set ? s.has(id) : Array.isArray(s) ? s.includes(id) : false

/** Values shown in the settings screen status */
const status = {
	found: 0,
	patched: [] as string[],
	errors: [] as string[],
	calls: 0,
	searches: 0,
	lastSections: 0,
	lastEmojis: 0,
	lastNitro: false as boolean,
	lastGuild: undefined as string | undefined,
	stickerCalls: 0,
	lastPacks: 0,
	lastStickers: 0,
}
const err = (where: string, e: any) => {
	const m = `${where}: ${e?.message ?? e}`
	if (!status.errors.includes(m)) status.errors.push(m)
}

const cache = new WeakMap<object, { key: string; out: any }>()

function filterCategories(cats: any[], guild: string | undefined): any[] {
	if (!Array.isArray(cats)) return cats
	const nitro = hasNitro()
	const key = `${nitro}|${guild}`
	status.calls++
	status.lastNitro = nitro
	status.lastGuild = guild
	const hit = cache.get(cats)
	if (hit?.key === key) return hit.out
	const out: any[] = []
	let changed = false
	let sections = 0
	let hidden = 0
	for (const c of cats) {
		const emojis = c?.emojis
		if (!c || !Array.isArray(emojis)) {
			out.push(c)
			continue
		}
		const gid = c.guild?.id != null ? String(c.guild.id) : undefined
		// Without Nitro, drop other servers' packs entirely, and fully locked packs too
		if (c.guild && ((!nitro && gid !== guild) || c.isNitroLocked === true)) {
			changed = true
			sections++
			hidden += emojis.length
			continue
		}
		const hide: string[] = []
		const kept = emojis.filter((e: any) => {
			if (e?.id == null) return true
			if (
				inSet(c.emojisDisabled, e.id) ||
				inSet(c.emojisDisabled, String(e.id)) ||
				locked(e, nitro, guild)
			) {
				hide.push(String(e.id))
				return false
			}
			return true
		})
		if (!hide.length) {
			out.push(c)
			continue
		}
		changed = true
		hidden += hide.length
		if (!kept.length) {
			sections++
			continue
		}
		const next: any = { ...c, emojis: kept, isNitroLocked: false }
		if (c.guild) {
			const was = c.emojisHidden
			const ids = new Set<string>([
				...(was ? Array.from(was as any, String) : []),
				...hide,
			])
			next.emojisHidden = Array.isArray(was) ? [...ids] : ids
		}
		out.push(next)
	}
	status.lastSections = sections
	status.lastEmojis = hidden
	const res = changed ? out : cats
	cache.set(cats, { key, out: res })
	return res
}

function filterSearch(res: any, guild: string | undefined): any {
	if (!res || typeof res !== 'object') return res
	const nitro = hasNitro()
	const key = `${nitro}|${guild}`
	status.searches++
	const hit = cache.get(res)
	if (hit?.key === key) return hit.out
	const keep = (list: any) =>
		Array.isArray(list)
			? list.filter((e: any) => !locked(e, nitro, guild))
			: list
	let out = res
	if (Array.isArray(res)) out = keep(res)
	else if ('locked' in res || 'unlocked' in res)
		out = {
			...res,
			locked: Array.isArray(res.locked) ? [] : res.locked,
			unlocked: keep(res.unlocked),
		}
	cache.set(res, { key, out })
	return out
}

/** Without Nitro, stickers from other servers can't be sent. Discord's default stickers (no guild_id) are fine */
function stickerLocked(st: any, nitro: boolean, guild: string | undefined) {
	if (!st) return false
	if (st.available === false) return true
	if (nitro) return false
	const g = st.guild_id ?? st.guildId
	return g != null && String(g) !== guild
}

function filterStickerCategories(
	cats: any[],
	guild: string | undefined,
): any[] {
	if (!Array.isArray(cats)) return cats
	const nitro = hasNitro()
	const key = `${nitro}|${guild}`
	status.stickerCalls++
	const hit = cache.get(cats)
	if (hit?.key === key) return hit.out
	let changed = false
	let packs = 0
	let hidden = 0
	const out: any[] = []
	for (const c of cats) {
		const list = c?.stickers
		if (!c || !Array.isArray(list)) {
			out.push(c)
			continue
		}
		if (c.isNitroLocked === true) {
			changed = true
			packs++
			hidden += list.length
			continue
		}
		const kept = list.filter((st: any) => !stickerLocked(st, nitro, guild))
		if (kept.length === list.length) {
			out.push(c)
			continue
		}
		changed = true
		hidden += list.length - kept.length
		if (!kept.length) {
			packs++
			continue
		}
		out.push({ ...c, stickers: kept })
	}
	status.lastPacks = packs
	status.lastStickers = hidden
	const res = changed ? out : cats
	cache.set(cats, { key, out: res })
	return res
}

/** Emoji picker intention (EmojiIntention): 0 is reaction, 3 is chat */
const REACTION = 0
let storage: any
const reactionsOnly = () => !!storage?.cache?.reactionsOnly
/** If "reactions only", pickers outside reactions (chat etc.) are left alone */
function skip(args: any[]) {
	if (!reactionsOnly()) return false
	const intention = args.find(a => typeof a === 'number')
	return intention !== REACTION
}

function patchModule(
	mod: any,
	cleanup: (...f: any[]) => void,
	patched: WeakSet<object>,
) {
	if (!mod || typeof mod !== 'object' || patched.has(mod)) return
	patched.add(mod)
	status.found++
	const hook = (name: string, wrap: (res: any, args: any[]) => any) => {
		if (typeof mod[name] !== 'function') return
		try {
			cleanup(
				instead(
					mod,
					name,
					function (this: unknown, args: any[], orig: (...a: any[]) => any) {
						const res = orig.apply(this, args)
						try {
							return wrap(res, args)
						} catch (e) {
							err(name, e)
							return res
						}
					},
				),
			)
			if (!status.patched.includes(name)) status.patched.push(name)
		} catch (e) {
			err(`patch ${name}`, e)
		}
	}
	hook('useEmojiCategories', (res, args) =>
		skip(args) ? res : filterCategories(res, guildOf(args[1], args[2])),
	)
	hook('useEmojiSearchResults', (res, args) =>
		skip(args) ? res : filterSearch(res, guildOf(args[1], undefined)),
	)
	// Stickers can't be used for reactions, so leave them alone under "reactions only"
	hook('useStickerCategories', (res, args) =>
		reactionsOnly()
			? res
			: filterStickerCategories(res, guildOf(args[0], undefined)),
	)
	hook('searchAllStickers', res => {
		if (!Array.isArray(res) || reactionsOnly()) return res
		const nitro = hasNitro()
		const guild = selectedGuild()
		return res.filter((st: any) => !stickerLocked(st, nitro, guild))
	})
}

function SettingsPage({ api }: { api: any }) {
	const { Stack, TableRowGroup, TableRow, TableSwitchRow } = Design as any
	storage ??= api?.jsonStorage
	storage?.use?.()
	return (
		<ScrollView
			style={{ flex: 1 }}
			contentContainerStyle={{ padding: 16, paddingBottom: 160 }}
		>
			<Stack spacing={24}>
				<TableRowGroup title="Where">
					<TableSwitchRow
						icon={<TableRowAssetIcon name="ReactionIcon" />}
						label="Only in reactions"
						value={reactionsOnly()}
						onValueChange={(v: boolean) =>
							storage?.set({ ...(storage.cache ?? {}), reactionsOnly: v }, true)
						}
					/>
				</TableRowGroup>
			</Stack>
		</ScrollView>
	)
}

export default plugin({
	jsonStorage: { load: true, default: { reactionsOnly: false } },
	start({ cleanup, jsonStorage }: any) {
		storage = jsonStorage
		const patched = new WeakSet<object>()
		for (const prop of [
			'useEmojiCategories',
			'useStickerCategories',
			'searchAllStickers',
		]) {
			try {
				patchModule(
					(lookupModule(withProps(prop) as any) as any)?.[0],
					cleanup,
					patched,
				)
			} catch (e) {
				err(`lookup ${prop}`, e)
			}
			try {
				cleanup(
					getModules(withProps(prop) as any, (mod: any) =>
						patchModule(mod, cleanup, patched),
					) as any,
				)
			} catch (e) {
				err(`getModules ${prop}`, e)
			}
		}
	},
	SettingsComponent: SettingsPage,
} as any)
