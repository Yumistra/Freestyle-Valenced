import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'

/** Also finds Discord modules that haven't loaded yet */
export function findMod(...props: string[]): any {
	try {
		const a = (
			lookupModule(withProps(...(props as [string])) as any) as any
		)?.[0]
		if (a) return a
	} catch {}
	try {
		return (
			(lookupModule as any)(withProps(...(props as [string])) as any, {
				uninitialized: true,
				initialize: true,
			}) as any
		)?.[0]
	} catch {}
}

let http: any
/** Discord's request functions (HTTP.get etc.) */
export function api(): any {
	if (!http) {
		const a = findMod('HTTP')?.HTTP
		http = a?.get ? a : findMod('getAPIBaseURL', 'get')
	}
	return http
}

/** One request at a time, spaced out (to avoid rate limits) */
let queue: Promise<any> = Promise.resolve()
export function later<T>(
	gapMs: number,
	job: () => Promise<T>,
): Promise<T | undefined> {
	const p = queue
		.then(() => new Promise(done => setTimeout(done, gapMs)))
		.then(job)
	queue = p.catch(() => {})
	return p.catch(() => undefined)
}
