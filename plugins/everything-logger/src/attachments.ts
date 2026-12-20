import { FileModule } from '@valenced/discord/native'
import { rm } from '@valenced/modules/native/fs'
import { MAX_FILE_BYTES } from './store'

/**
 * Saves attachments of deleted messages to the device.
 * Discord soon blocks attachment URLs once a message is deleted. We download them right after deletion
 * and rewrite the saved message's attachment URLs to file:// so they still show in chat and after a restart.
 * Files are saved in Documents/message-logger/ as "messageID_attachmentID.ext".
 */

const DIR = 'message-logger'
const fm = () => FileModule as any

function docsDir(): string | undefined {
	try {
		return String(fm().getConstants().DocumentsDirPath).replace(/\/+$/, '')
	} catch {}
}

function extOf(a: any) {
	const name = String(a?.filename ?? '')
	const m = name.match(/\.([A-Za-z0-9]{1,8})$/)
	if (m) return m[1].toLowerCase()
	const t = String(a?.content_type ?? '')
	const sub = t.split('/')[1]?.split(';')[0]
	return sub && /^[a-z0-9]{1,8}$/i.test(sub) ? sub : 'bin'
}

function toBase64(blob: any): Promise<string> {
	return new Promise((resolve, reject) => {
		const r = new FileReader()
		r.onerror = () => reject(r.error)
		r.onload = () => {
			const s = String(r.result ?? '')
			const at = s.indexOf(',')
			resolve(at >= 0 ? s.slice(at + 1) : s)
		}
		r.readAsDataURL(blob)
	})
}

async function download(urls: string[]): Promise<string | undefined> {
	for (const url of urls) {
		try {
			const res = await fetch(url)
			if (!res.ok) continue
			const b64 = await toBase64(await res.blob())
			if (b64) return b64
		} catch {}
	}
}

export const isLocal = (u?: string) =>
	typeof u === 'string' && u.startsWith('file://')

/**
 * Saves attachments and returns a new list with URLs pointing to device files, plus the saved paths.
 * Ones that couldn't be downloaded keep their original URL.
 */
export async function saveAll(
	messageId: string,
	attachments: any[],
): Promise<{ list: any[]; paths: string[] } | undefined> {
	const docs = docsDir()
	if (!docs || !Array.isArray(attachments) || !attachments.length) return
	const paths: string[] = []
	let any = false
	const list = await Promise.all(
		attachments.map(async (a: any) => {
			if (
				!a ||
				isLocal(a.url) ||
				(typeof a.size === 'number' && a.size > MAX_FILE_BYTES)
			)
				return a
			const urls = [a.url, a.proxy_url].filter(
				(u: any) => typeof u === 'string' && /^https?:\/\//.test(u),
			)
			if (!urls.length) return a
			const b64 = await download(urls)
			if (!b64) return a
			const rel = `${DIR}/${messageId}_${a.id ?? paths.length}.${extOf(a)}`
			try {
				await fm().writeFile('documents', rel, b64, 'base64')
			} catch {
				return a
			}
			const path = `${docs}/${rel}`
			paths.push(path)
			any = true
			const local = `file://${path}`
			return { ...a, url: local, proxy_url: local, original_url: a.url }
		}),
	)
	return any ? { list, paths } : undefined
}

export function removeFiles(paths?: string[]) {
	for (const p of paths ?? []) rm(p).catch?.(() => {})
}
