import { FileModule } from '@valenced/discord/native'
import { Dispatcher } from '@valenced/discord/common/flux'
import { Stores } from '@valenced/discord/flux'
import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { callNativeMethod } from '@valenced/modules/native'
import { renderLottie } from './lottie'

/**
 * Stages a picked sticker in Discord's "files to send" row (the row shown above the input when picking photos).
 * The sticker image is saved as a file in the phone cache and added like a photo, with a marker (swt-sticker-ID) in the file name.
 * On send that file is removed and replaced with the real sticker (stickerIds) (splitFakes in index.tsx).
 */

const CHANNEL_MESSAGE = 0
export const FAKE = /swt-sticker-(\d+)/

export const trayStatus = { last: '', renderer: '' }

const find = (...props: string[]): any => {
	try {
		return (lookupModule(withProps(...props) as any) as any)?.[0]
	} catch {}
}

// ── Building a tiny PNG (placeholder when there's no image file, e.g. Lottie stickers) ─────
const CRC = (() => {
	const t: number[] = []
	for (let n = 0; n < 256; n++) {
		let c = n
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
		t[n] = c >>> 0
	}
	return t
})()
function crc32(bytes: number[]) {
	let c = 0xffffffff
	for (const b of bytes) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8)
	return (c ^ 0xffffffff) >>> 0
}
const u32 = (n: number) => [
	(n >>> 24) & 255,
	(n >>> 16) & 255,
	(n >>> 8) & 255,
	n & 255,
]
function chunk(type: string, data: number[]) {
	const t = type.split('').map(c => c.charCodeAt(0))
	return [...u32(data.length), ...t, ...data, ...u32(crc32([...t, ...data]))]
}
function toBase64(bytes: number[]) {
	const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
	let out = ''
	for (let i = 0; i < bytes.length; i += 3) {
		const [a, b = 0, c = 0] = [bytes[i], bytes[i + 1], bytes[i + 2]]
		const n = (a << 16) | (b << 8) | c
		out +=
			A[(n >> 18) & 63] +
			A[(n >> 12) & 63] +
			(i + 1 < bytes.length ? A[(n >> 6) & 63] : '=') +
			(i + 2 < bytes.length ? A[n & 63] : '=')
	}
	return out
}
/** Three white dots on a rounded purple tile (sticker placeholder) */
function placeholderPng(size = 96) {
	const rgba = new Uint8Array(size * size * 4)
	const r = size / 2
	for (let y = 0; y < size; y++)
		for (let x = 0; x < size; x++) {
			const dx = x - r + 0.5
			const dy = y - r + 0.5
			const inside = dx * dx + dy * dy <= r * r
			const dot = [-0.3, 0, 0.3].some(
				o => (dx - o * size) ** 2 + dy * dy <= (size * 0.07) ** 2,
			)
			const c = !inside
				? [0, 0, 0, 0]
				: dot
					? [255, 255, 255, 255]
					: [88, 101, 242, 255]
			rgba.set(c, (y * size + x) * 4)
		}
	return encodePng(rgba, size)
}

/** RGBA → PNG (base64) */
export function encodePng(rgba: Uint8Array, size: number) {
	const raw: number[] = []
	for (let y = 0; y < size; y++) {
		raw.push(0)
		for (let x = 0; x < size * 4; x++) raw.push(rgba[y * size * 4 + x])
	}
	// Uncompressed (stored) deflate
	const z: number[] = [0x78, 0x01]
	for (let i = 0; i < raw.length; i += 65535) {
		const part = raw.slice(i, i + 65535)
		const last = i + 65535 >= raw.length ? 1 : 0
		z.push(
			last,
			part.length & 255,
			(part.length >> 8) & 255,
			~part.length & 255,
			(~part.length >> 8) & 255,
		)
		for (let j = 0; j < part.length; j++) z.push(part[j])
	}
	let a = 1
	let b = 0
	for (const v of raw) {
		a = (a + v) % 65521
		b = (b + a) % 65521
	}
	z.push(...u32(((b << 16) | a) >>> 0))
	const png = [
		0x89,
		0x50,
		0x4e,
		0x47,
		0x0d,
		0x0a,
		0x1a,
		0x0a,
		...chunk('IHDR', [...u32(size), ...u32(size), 8, 6, 0, 0, 0]),
		...chunk('IDAT', z),
		...chunk('IEND', []),
	]
	return toBase64(png)
}

/** Sticker image as base64 (undefined if it can't be fetched) */
async function download(url: string): Promise<string | undefined> {
	try {
		const res = await fetch(url)
		if (!res.ok) return
		const type = res.headers?.get?.('content-type') ?? ''
		if (!/^image\//.test(type)) return
		const blob = await res.blob()
		const data: string = await new Promise((ok, no) => {
			const r = new FileReader()
			r.onload = () => ok(String(r.result ?? ''))
			r.onerror = () => no(r.error)
			r.readAsDataURL(blob)
		})
		const i = data.indexOf('base64,')
		return i >= 0 ? data.slice(i + 7) : undefined
	} catch {}
}

/** Fetches the sticker JSON (Lottie) */
async function lottieJson(sticker: any, id: string): Promise<any> {
	const urls: string[] = []
	try {
		const u = stickerModule?.getStickerAssetUrl?.(sticker)
		if (typeof u === 'string') urls.push(u)
	} catch {}
	urls.push(
		`https://discord.com/stickers/${id}.json`,
		`https://media.discordapp.net/stickers/${id}.json`,
		`https://cdn.discordapp.com/stickers/${id}.json`,
	)
	for (const u of urls) {
		try {
			const res = await fetch(u)
			if (!res.ok) continue
			const j = await res.json()
			if (j && Array.isArray(j.layers)) return j
		} catch {}
	}
}

const unwrap = (r: any) =>
	r && typeof r === 'object' && 'result' in r ? r.result : r

/** Renders one frame of an animated (Lottie) sticker to PNG */
async function lottiePng(
	sticker: any,
	id: string,
): Promise<string | undefined> {
	const json = await lottieJson(sticker, id)
	if (!json) return
	// 1) Render with the Discord app's Lottie (native part): identical to what's shown in chat
	try {
		const r: any = await (callNativeMethod as any)(
			'yumistra.sticker-with-text.renderLottie',
			[JSON.stringify(json), 160, 0],
		)
		const b64 = String(unwrap(r) ?? '')
		if (b64.length > 100) {
			trayStatus.renderer = 'Discord'
			return b64
		}
	} catch (e: any) {
		trayStatus.renderer = `built-in (Discord's: ${e?.message ?? e})`
	}
	// 2) Without native code, use the plugin's small renderer (approximate)
	if (!trayStatus.renderer.startsWith('built-in'))
		trayStatus.renderer = 'built-in'
	for (const at of [0.4, 0.6, 0.25, 0.8, 0]) {
		try {
			const rgba = renderLottie(json, 160, at)
			if (rgba) return encodePng(rgba, 160)
		} catch {}
	}
}

let stickerModule: any
export const setTrayStickerModule = (m: any) => (stickerModule ??= m)

/** Reuse image files once made */
const files = new Map<string, { uri: string; mime: string; name: string }>()

/** Saves the sticker as a file in the phone cache and returns its file:// URL */
async function stickerFile(
	id: string,
): Promise<{ uri: string; mime: string; name: string }> {
	const cached = files.get(id)
	if (cached) return cached
	let s: any
	try {
		s = (Stores as any).StickersStore?.getStickerById?.(id)
	} catch {}
	const gif = s?.format_type === 4
	let b64: string | undefined
	if (s?.format_type === 3) b64 = await lottiePng(s, id)
	else
		b64 = await download(
			`https://media.discordapp.net/stickers/${id}.${gif ? 'gif' : 'png'}?size=160`,
		)
	const real = !!b64
	b64 ??= placeholderPng()
	const name = `swt-sticker-${id}.${real && gif ? 'gif' : 'png'}`
	const path: string = await (FileModule as any).writeFile(
		'cache',
		`sticker-with-text/${name}`,
		b64,
		'base64',
	)
	const uri = String(path).startsWith('file://')
		? String(path)
		: `file://${path}`
	const f = {
		uri,
		mime: name.endsWith('.gif') ? 'image/gif' : 'image/png',
		name,
	}
	if (real) files.set(id, f)
	return f
}

/** If a staged file is one of our stickers, its ID */
export function fakeStickerId(u: any): string | undefined {
	for (const v of [
		u?.item?.filename,
		u?.filename,
		u?.item?.uri,
		u?.uri,
		u?.item?.originalUri,
		u?.item?.file?.uri,
		u?.file?.uri,
		u?.file?.name,
	]) {
		const m = typeof v === 'string' ? FAKE.exec(v) : null
		if (m) return m[1]
	}
}

function uploads(channelId: string): any[] {
	try {
		const u = (Stores as any).UploadAttachmentStore?.getUploads?.(
			channelId,
			CHANNEL_MESSAGE,
		)
		return Array.isArray(u) ? u : []
	} catch {
		return []
	}
}

/** Stages a sticker in the files-to-send row. true if staged */
export async function addToTray(
	channelId: string,
	id: string,
): Promise<boolean> {
	const have = uploads(channelId).map(fakeStickerId).filter(Boolean) as string[]
	if (have.includes(id)) return true
	if (have.length >= 3) {
		trayStatus.last = 'Already 3 stickers'
		return true
	}
	try {
		const f = await stickerFile(id)
		// UploadPlatform.REACT_NATIVE = 0 (confirmed in Discord's code)
		const platform = find('UploadPlatform')?.UploadPlatform?.REACT_NATIVE ?? 0
		const origin = find('UploadOrigin')?.UploadOrigin?.IMAGE_PICKER
		const item: any = {
			id: f.uri,
			uri: f.uri,
			originalUri: f.uri,
			mimeType: f.mime,
			width: 160,
			height: 160,
			filename: f.name,
			platform,
		}
		if (origin != null) item.origin = origin
		const before = uploads(channelId).length
		// Exactly what the photo picker's addFile does (that module only loads once the photo picker opens, so we dispatch directly)
		Dispatcher.dispatch({
			type: 'UPLOAD_ATTACHMENT_ADD_FILES',
			channelId,
			files: [item],
			draftType: CHANNEL_MESSAGE,
			allowOptimization: false,
		} as any)
		// Check it went into the list right away, like picking a photo
		await new Promise(r => setTimeout(r, 50))
		const after = uploads(channelId).length
		trayStatus.last =
			after > before
				? 'Added next to your photos'
				: `Added, but Discord's list did not change (${before} → ${after})`
		return after > before
	} catch (e: any) {
		trayStatus.last = `Failed: ${e?.message ?? e}`
		return false
	}
}

/** Removes this sticker if already added. true if removed */
export function removeFromTray(channelId: string, id: string): boolean {
	const u = uploads(channelId).find(x => fakeStickerId(x) === id)
	if (!u) return false
	const uid = u?.id ?? u?.item?.id
	if (uid == null) return false
	Dispatcher.dispatch({
		type: 'UPLOAD_ATTACHMENT_REMOVE_FILE',
		channelId,
		id: uid,
		draftType: CHANNEL_MESSAGE,
	} as any)
	trayStatus.last = 'Taken off again'
	return true
}
