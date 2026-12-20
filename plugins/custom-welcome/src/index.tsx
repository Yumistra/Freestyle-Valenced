import { Stores } from '@valenced/discord/flux'
import { getModules, lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'
import { bindSticker } from './grid'
import { bindPicker } from './picker'
import SettingsPage from './Settings'
import { bind, DEFAULTS, settings } from './store'

/**
 * Custom Welcome: changes what the "Wave to say hi!" button sends.
 * Discord calls sendGreetMessage(channel, [sticker], { messageReference }) from this button.
 * We intercept it and reply to the same message with the configured message (GIF links allowed) and sticker.
 */

let actions: any
/** We're sending (excluded from the last-sticker memory) */
let sending = false

const pick = <T,>(list: T[]) => list[Math.floor(Math.random() * list.length)]

/** Finds the channel ID and reply target among the arguments (the shape varies slightly between Discord versions) */
function contextOf(args: any[]) {
	const channelId = args.find(
		a => typeof a === 'string' && /^\d{17,20}$/.test(a),
	)
	let ref: any
	for (const a of args) {
		if (!a || typeof a !== 'object' || Array.isArray(a)) continue
		ref =
			a.messageReference ??
			a.message_reference ??
			(a.message_id ? a : undefined)
		if (ref) break
	}
	return { channelId: channelId as string | undefined, ref }
}

/** Replace {mention}, {name}, {server}, {channel} */
function fill(text: string, channelId: string, ref: any) {
	const S: any = Stores
	let user: any
	try {
		const m = ref?.message_id
			? S.MessageStore?.getMessage?.(
					ref.channel_id ?? channelId,
					ref.message_id,
				)
			: undefined
		user = m?.author
	} catch {}
	let server = ''
	let channel = ''
	try {
		const ch = S.ChannelStore?.getChannel?.(channelId)
		channel = ch?.name ? `#${ch.name}` : ''
		server = (ch?.guild_id && S.GuildStore?.getGuild?.(ch.guild_id)?.name) || ''
		// Like the wave in DMs, with no message to reply to, address the DM recipient
		if (!user && ch && !ch.guild_id) {
			const me = S.UserStore?.getCurrentUser?.()?.id
			const id =
				ch.getRecipientId?.() ??
				(ch.recipients ?? ch.recipient_ids ?? [])
					.map((r: any) => (typeof r === 'string' ? r : r?.id))
					.find((r: string) => r && r !== me)
			if (id) user = S.UserStore?.getUser?.(id) ?? { id }
		}
	} catch {}
	const name =
		user?.globalName ?? user?.global_name ?? user?.username ?? 'there'
	return text
		.replace(/\{mention\}/gi, user?.id ? `<@${user.id}>` : name)
		.replace(/\{name\}/gi, name)
		.replace(/\{server\}/gi, server)
		.replace(/\{channel\}/gi, channel)
}

/** Discord's "wave" sticker (what the button on the DM start screen sends) */
export const WAVE_STICKER = '749054660769218631'
function isWave(ids: any, options: any) {
	if (!Array.isArray(ids) || ids.length !== 1) return false
	return (
		String(ids[0]) === WAVE_STICKER ||
		/wave/i.test(String(options?.location ?? ''))
	)
}

let sendability: any
let stickerStore: any
function stickers(): any {
	const S: any = Stores
	if (S.StickersStore?.getStickerById) return S.StickersStore
	try {
		stickerStore ??= (
			lookupModule(withProps('getStickerById', 'getStickerPack') as any) as any
		)?.[0]
	} catch {}
	return stickerStore
}
function hasNitro() {
	try {
		const u = (Stores as any).UserStore?.getCurrentUser?.()
		return !!u && u.premiumType != null && u.premiumType !== 0
	} catch {
		return false
	}
}
/**
 * Whether this sticker can be sent in this channel.
 *  - If Discord's isSendableSticker says it can't, it can't
 *  - Separately, without Nitro, other servers' stickers can't be sent (in DMs, no server stickers at all)
 *  - Without Nitro, if the sticker info can't be found, assume it can't (better than failing after sending)
 */
function canSend(id: string, channelId: string): boolean {
	if (id === WAVE_STICKER) return true
	const S: any = Stores
	const sticker = stickers()?.getStickerById?.(id)
	const channel = S.ChannelStore?.getChannel?.(channelId)
	const user = S.UserStore?.getCurrentUser?.()
	try {
		sendability ??= (
			lookupModule(withProps('isSendableSticker') as any) as any
		)?.[0]
		if (
			sticker &&
			channel &&
			user &&
			typeof sendability?.isSendableSticker === 'function' &&
			!sendability.isSendableSticker(sticker, user, channel)
		)
			return false
	} catch {}
	if (hasNitro()) return true
	if (!sticker) return false
	const g = sticker.guild_id ?? sticker.guildId
	if (g == null) return true
	return channel?.guild_id != null && String(channel.guild_id) === String(g)
}
/**
 * Turns unsendable stickers into image links (like FakeNitro).
 * Written as [𝅙](url) (𝅙 is a nearly invisible character), neither the URL nor the name shows, only the image.
 * Lottie (animated default stickers) have no image URL, so they can't be converted.
 */
function stickerLink(id: string): string | undefined {
	try {
		const st = stickers()?.getStickerById?.(id)
		const format = st?.format_type ?? st?.formatType
		if (format === 3) return
		const ext = format === 4 ? 'gif' : 'png'
		const name =
			String(st?.name ?? 'sticker').replace(/[\[\]()\\]/g, '') || 'sticker'
		return `[\u{1D159}](https://media.discordapp.net/stickers/${id}.${ext}?size=160&name=${encodeURIComponent(name)})`
	} catch {}
}

function send(channelId: string, ref: any): boolean {
	const s = settings()
	// DMs (channels without a server): leave Discord as is, or send the DM-specific one
	let isDM = false
	try {
		const ch = (Stores as any).ChannelStore?.getChannel?.(channelId)
		isDM = !!ch && !ch.guild_id
	} catch {}
	if (isDM && s.dm === 'wave') return false
	const own = isDM && s.dm === 'own'
	const messages = own ? s.dmMessages : s.messages
	const stickerList = own ? s.dmStickers : s.stickers
	const content = messages.length ? fill(pick(messages), channelId, ref) : ''
	const sticker = stickerList.length ? pick(stickerList) : undefined
	if (!content.trim() && !sticker) return false
	if (typeof actions?.sendMessage !== 'function') return false
	const options: any = {}
	if (ref?.message_id)
		options.messageReference = {
			channel_id: ref.channel_id ?? channelId,
			message_id: ref.message_id,
			...(ref.guild_id ? { guild_id: ref.guild_id } : {}),
		}
	if (!s.ping)
		options.allowedMentions = {
			parse: ['users', 'roles', 'everyone'],
			replied_user: false,
		}
	const msg = (text: string) => ({
		content: text,
		tts: false,
		invalidEmojis: [],
		validNonShortcutEmojis: [],
	})
	sending = true
	try {
		// Only one (separate): randomly either text only or sticker only
		const one =
			s.mode === 'separate' && content.trim() && sticker
				? Math.random() < 0.5
					? 'text'
					: 'sticker'
				: undefined
		let text = one === 'sticker' ? '' : content
		if (sticker && one !== 'text') {
			const link =
				s.stickerLinks && !canSend(sticker, channelId)
					? stickerLink(sticker)
					: undefined
			if (link) text = text.trim() ? `${text}\n${link}` : link
			else options.stickerIds = [sticker]
		}
		actions.sendMessage(channelId, msg(text), undefined, options)
	} finally {
		sending = false
	}
	return true
}

export default plugin({
	jsonStorage: { load: true, default: DEFAULTS },
	start({ cleanup, jsonStorage }: any) {
		bind(jsonStorage)
		bindPicker(cleanup)
		bindSticker(cleanup)
		const greet = function (
			this: unknown,
			args: any[],
			orig: (...a: any[]) => any,
		) {
			try {
				if (settings().enabled) {
					const { channelId, ref } = contextOf(args)
					if (channelId && send(channelId, ref)) return Promise.resolve()
				}
			} catch {}
			return orig.apply(this, args)
		}
		const done = new WeakSet<object>()
		const waved = new WeakSet<object>()
		cleanup(
			getModules(withProps('sendGreetMessage') as any, (mod: any) => {
				if (typeof mod?.sendGreetMessage !== 'function' || done.has(mod)) return
				done.add(mod)
				cleanup(instead(mod, 'sendGreetMessage', greet))
			}) as any,
			// The "wave" button on the DM start screen sends the wave sticker with sendStickers, not sendGreetMessage
			getModules(
				withProps('sendStickers', 'sendMessage') as any,
				(mod: any) => {
					if (typeof mod?.sendStickers !== 'function' || waved.has(mod)) return
					waved.add(mod)
					if (typeof mod.sendMessage === 'function' && !actions) actions = mod
					cleanup(
						instead(
							mod,
							'sendStickers',
							function (
								this: unknown,
								args: any[],
								orig: (...a: any[]) => any,
							) {
								try {
									const [channelId, ids, , options] = args
									if (
										settings().enabled &&
										typeof channelId === 'string' &&
										isWave(ids, options) &&
										send(channelId, undefined)
									)
										return Promise.resolve()
								} catch {}
								return orig.apply(this, args)
							},
						),
					)
				},
			) as any,
			// The send function is only located (not intercepted on every send)
			getModules(
				withProps('sendMessage', 'deleteMessage') as any,
				(mod: any) => {
					if (typeof mod?.sendMessage === 'function' && !actions) actions = mod
				},
				{ max: 1 } as any,
			) as any,
		)
	},
	SettingsComponent: SettingsPage,
} as any)
