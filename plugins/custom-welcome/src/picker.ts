import { Stores } from '@valenced/discord/flux'
import {
	getModuleWithImportedPath,
	lookupModuleWithImportedPath,
	waitForModuleWithImportedPath,
} from '@valenced/discord/utils/modules/finders'

/**
 * Discord's emoji, GIF and sticker picker (the one in the chat input).
 * modules/expression_picker/native/openExpressionPickerActionSheet.tsx exports
 * openExpressionPickerActionSheet({ channelId, onPressEmoji, onPressGIF, onPressSticker, onDismiss }).
 * The sheet closes on its own after a pick.
 */

let openFn: ((props: any) => void) | undefined
let emojiFn: ((props: any, opts?: any) => void) | undefined

const firstFn = (m: any, name: string) =>
	typeof m?.[name] === 'function'
		? m[name]
		: typeof m?.default === 'function'
			? m.default
			: undefined

const EXPRESSION =
	'modules/expression_picker/native/openExpressionPickerActionSheet.tsx'
const EMOJI = 'modules/emoji_picker/native/openEmojiPickerActionSheet.tsx'

function bindOne(
	cleanup: (...f: Array<() => void>) => void,
	path: string,
	set: (m: any) => void,
) {
	cleanup(
		getModuleWithImportedPath(path, (m: any) => {
			// A module whose path is known but not yet loaded has no exports. Wait until it loads
			if (m) set(m)
			else
				cleanup(waitForModuleWithImportedPath(path, (x: any) => set(x)) as any)
		}) as any,
	)
}

export function bindPicker(cleanup: (...f: Array<() => void>) => void) {
	bindOne(
		cleanup,
		EXPRESSION,
		m => (openFn = firstFn(m, 'openExpressionPickerActionSheet') ?? openFn),
	)
	bindOne(
		cleanup,
		EMOJI,
		m => (emojiFn = firstFn(m, 'openEmojiPickerActionSheet') ?? emojiFn),
	)
}

/** Look it up once more on press (the module may have loaded in the meantime) */
function refresh() {
	try {
		openFn ??= firstFn(
			(lookupModuleWithImportedPath(EXPRESSION) as any)?.[0],
			'openExpressionPickerActionSheet',
		)
		emojiFn ??= firstFn(
			(lookupModuleWithImportedPath(EMOJI) as any)?.[0],
			'openEmojiPickerActionSheet',
		)
	} catch {}
}

/** Whether a sticker is usable in a server depends on the channel, so pass the current or last seen channel */
function channelId(): string | undefined {
	try {
		const S: any = (Stores as any).SelectedChannelStore
		return (
			S?.getChannelId?.() ??
			S?.getLastSelectedChannelId?.() ??
			S?.getMostRecentSelectedTextChannelId?.(null) ??
			undefined
		)
	} catch {
		return undefined
	}
}

export const canPick = () => (refresh(), !!openFn || !!emojiFn)

/** Emoji → text to insert in the message */
export function emojiText(e: any): string {
	if (!e) return ''
	if (e.unicode || (e.surrogates && !/^\d+$/.test(String(e.id ?? ''))))
		return String(e.surrogates)
	if (e.id) return `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>`
	return String(
		e.surrogates ??
			e.optionallyDiverseSequence ??
			(e.name ? `:${e.name}:` : ''),
	)
}

/** GIF → link */
export function gifText(g: any): string {
	return String(g?.url ?? g?.gifUrl ?? g?.src ?? g?.href ?? '')
}

export function openPicker(on: {
	emoji?(e: any): void
	sticker?(s: any): void
	gif?(g: any): void
}): boolean {
	refresh()
	const id = channelId()
	if (openFn) {
		try {
			openFn({
				channelId: id,
				onPressEmoji: (e: any) => on.emoji?.(e),
				onPressSticker: (s: any) => on.sticker?.(s),
				onPressGIF: (g: any) => on.gif?.(g),
				onDismiss: () => {},
			})
			return true
		} catch {}
	}
	// The emoji-only picker (for older versions)
	if (emojiFn && on.emoji) {
		try {
			const S: any = Stores
			emojiFn({
				channel: id ? S.ChannelStore?.getChannel?.(id) : undefined,
				onPressEmoji: (e: any) => on.emoji?.(e),
			})
			return true
		} catch {}
	}
	return false
}
