import { settings } from './store'

const pad = (n: number) => String(n).padStart(2, '0')

/** Time text when seconds or 12-hour clock is chosen ("3:04:05 PM"). undefined if neither (Discord's format as is) */
export function formatClock(at: number, withDate = false): string | undefined {
	const s = settings()
	if (!s.seconds && !s.clock12) return
	const d = new Date(at)
	if (!Number.isFinite(d.getTime())) return
	let h = d.getHours()
	let ampm = ''
	if (s.clock12) {
		ampm = h < 12 ? ' AM' : ' PM'
		h = h % 12 || 12
	}
	const time = `${s.clock12 ? h : pad(h)}:${pad(d.getMinutes())}${s.seconds ? `:${pad(d.getSeconds())}` : ''}${ampm}`
	return withDate
		? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`
		: time
}

/** Date and time for the log screen */
export function when(ms: number): string {
	if (!ms) return ''
	return formatClock(ms, true) ?? new Date(ms).toLocaleString()
}

/** Short: time only if today, otherwise date and time (fits on one line) */
export function shortWhen(ms: number): string {
	if (!ms) return ''
	const d = new Date(ms)
	if (!Number.isFinite(d.getTime())) return ''
	const today = new Date().toDateString() === d.toDateString()
	const s = settings()
	let h = d.getHours()
	let ampm = ''
	if (s.clock12 || !s.seconds) {
		ampm = h < 12 ? ' AM' : ' PM'
		h = h % 12 || 12
	}
	const time = `${h}:${pad(d.getMinutes())}${s.seconds ? `:${pad(d.getSeconds())}` : ''}${ampm}`
	return today ? time : `${d.getMonth() + 1}/${d.getDate()} ${time}`
}
