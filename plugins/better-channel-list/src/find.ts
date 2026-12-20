import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'

/**
 * Module lookup (by props). Found modules are remembered; misses are retried at most once every 2 seconds.
 * Calling lookupModule for every channel row costs tens of ms when drawing the list.
 */
const hits = new Map<string, any>()
const misses = new Map<string, number>()
export let lookups = 0

export function find(prop: string, ...props: string[]): any {
	const key = [prop, ...props].join('\u0000')
	if (hits.has(key)) return hits.get(key)
	const last = misses.get(key)
	if (last != null && Date.now() - last < 2000) return undefined
	lookups++
	let mod: any
	try {
		mod = lookupModule(withProps(prop, ...props))[0]
	} catch {}
	if (mod) {
		hits.set(key, mod)
		misses.delete(key)
	} else misses.set(key, Date.now())
	return mod
}
