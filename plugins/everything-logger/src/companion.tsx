import { rowIcon } from './icons'
import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import { callNativeMethod } from '@valenced/modules/native'
import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { useEffect, useRef, useState } from 'react'
import { AppState, Linking, View } from 'react-native'
import { companionStatus, pullCompanion } from './transfer'

/**
 * Companion app (Discord Watch): a headless app that catches messages deleted or edited while Discord is closed.
 * Turned on and off from here. Native code (Companion.kt) sends commands to the app's transparent Activity, and the app replies with a broadcast.
 */

const NS = 'yumistra.everything-logger'
export const APK_URL =
	'https://github.com/Yumistra/Freestyle-Valenced/raw/watch-apk/DiscordWatch.apk'

export interface WatchStatus {
	version?: string
	enabled?: boolean
	hasToken?: boolean
	notify?: boolean
	running?: boolean
	state?: string
	user?: string
	userId?: string
	discordOpen?: boolean
	remembered?: number
	queued?: number
	deleted?: number
	edited?: number
	lastSent?: number
	notifPermission?: boolean
	battery?: boolean
	at?: number
}

const unwrap = (r: any) =>
	r && typeof r === 'object' && 'result' in r ? r.result : r

/** Sends a command to the app. "ok" | "missing" | "error: ..." */
export async function sendCompanion(
	cmd: string,
	data?: Record<string, unknown>,
): Promise<string> {
	try {
		return String(
			unwrap(
				await (callNativeMethod as any)(`${NS}.companion`, [
					cmd,
					data ? JSON.stringify(data) : '',
				]),
			) ?? '',
		)
	} catch (e: any) {
		return `error: ${e?.message ?? e}`
	}
}

/** The state the app last reported */
export async function readCompanion(): Promise<WatchStatus | undefined> {
	try {
		const t = String(
			unwrap(await (callNativeMethod as any)(`${NS}.companionStatus`, [])) ??
				'',
		)
		return t ? JSON.parse(t) : undefined
	} catch {
		return undefined
	}
}

/** Token of the currently logged-in account */
export function currentToken(): string | undefined {
	const tries: (() => any)[] = [
		() =>
			(
				lookupModule(withProps('getToken', 'setToken') as any) as any
			)?.[0]?.getToken?.(),
		() =>
			(lookupModule(withProps('getToken') as any) as any)?.[0]?.getToken?.(),
		() => (Stores as any).AuthenticationStore?.getToken?.(),
	]
	for (const f of tries) {
		try {
			const t = f()
			if (typeof t === 'string' && t.length > 20) return t
		} catch {}
	}
}

export function myId(): string | undefined {
	try {
		return (Stores as any).AuthenticationStore?.getId?.()
	} catch {}
}

/** One status line (split on commas) */
export function describe(
	s: WatchStatus | undefined,
	missing: boolean | 'outdated',
	me?: string,
): string {
	if (missing === 'outdated') return 'Old version installed, update it'
	if (missing) return 'Not installed'
	if (!s) return 'Waiting for the app'
	if (!s.hasToken) return 'Off, no account yet'
	// Old apps (up to 1.1.2) send the status in Korean
	const state =
		s.state === '꺼짐' ? 'Off' : s.state === '연결됨' ? 'Connected' : s.state
	if (!s.enabled) return state && state !== 'Off' ? `Off, ${state}` : 'Off'
	const parts: string[] = []
	parts.push(state ?? 'Starting')
	if (s.user)
		parts.push(
			s.userId && me && s.userId !== me
				? `watching ${s.user} (another account)`
				: `as ${s.user}`,
		)
	parts.push(`${s.deleted ?? 0} deleted, ${s.edited ?? 0} edited caught`)
	return parts.join(', ')
}

/** App status (read every second while viewing settings). With ask, asks the app for its status once on open */
export function useWatchStatus(ask = true) {
	const [st, setSt] = useState<WatchStatus | undefined>()
	const [missing, setMissing] = useState<boolean | 'outdated'>(false)
	const [msg, setMsg] = useState('')
	const send = async (cmd: string, data?: Record<string, unknown>) => {
		const r = await sendCompanion(cmd, data)
		if (r === 'missing') setMissing(true)
		else if (r === 'outdated') setMissing('outdated')
		else if (r !== 'ok') setMsg(`Failed: ${r}`)
		else {
			setMissing(false)
			noApp = false
		}
		return r
	}
	const missingRef = useRef<boolean | 'outdated'>(false)
	missingRef.current = missing
	useEffect(() => {
		let alive = true
		readCompanion().then(s => alive && setSt(s))
		if (ask) send('status')
		const t = setInterval(() => {
			readCompanion().then(s => alive && s && setSt(s))
		}, 1000)
		// Re-check after installing the app and returning (every 3 seconds while it's reported missing, and on returning to Discord)
		const again = setInterval(() => {
			if (alive && ask && missingRef.current) send('status')
		}, 3000)
		const sub = AppState.addEventListener('change', (st: string) => {
			if (alive && ask && st === 'active' && missingRef.current) send('status')
		})
		return () => {
			alive = false
			clearInterval(t)
			clearInterval(again)
			sub?.remove?.()
		}
	}, [])
	return { st, missing, msg, setMsg, send }
}

/**
 * When Discord starts or comes back, asks Discord Watch to send the records it collected.
 * Not done if the app or account is missing. Opening the app briefly pauses Discord too (and it's called again on return), so only once per 10 minutes.
 * The native side receives the sent records into a file and merges them shortly after.
 */
let lastAsk = 0
let noApp = false
export async function autoCollect() {
	if (noApp) return
	const known = await readCompanion()
	if (known && !known.hasToken) return
	const now = Date.now()
	if (now - lastAsk < 10 * 60_000) return
	lastAsk = now
	const r = await sendCompanion('deliver')
	if (r === 'missing' || r === 'outdated') noApp = true
	if (r !== 'ok') return
	for (const ms of [2000, 6000])
		setTimeout(() => pullCompanion().catch(() => {}), ms)
}

/** Whether version a is at least b (numbers like 1.1.4) */
export function newer(a: string | undefined, b: string) {
	if (!a) return false
	const x = a.split('.').map(n => parseInt(n, 10) || 0)
	const y = b.split('.').map(n => parseInt(n, 10) || 0)
	for (let i = 0; i < Math.max(x.length, y.length); i++)
		if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
	return true
}

export function CompanionGroup({ onTurnedOn }: { onTurnedOn?: () => void }) {
	const { TableRowGroup, TableRow, TableSwitchRow, TextInput, Button } =
		Design as any
	const { st, missing, msg, setMsg, send } = useWatchStatus()
	const [paste, setPaste] = useState(false)
	const [token, setToken] = useState('')
	const me = myId()

	const turnOn = (t: string | undefined) => {
		if (!t || t.trim().length < 20) return setMsg('Could not read the token')
		setMsg('')
		send('setup', {
			token: t.trim(),
			enabled: true,
			notify: st?.notify ?? true,
		}).then(r => {
			if (r === 'ok') {
				setPaste(false)
				setToken('')
				noApp = false
				onTurnedOn?.()
			}
		})
	}

	const sub = describe(st, missing, me)
	return (
		<TableRowGroup title="Discord Watch">
			<TableRow
				icon={rowIcon('MobilePhoneShareIcon')}
				label="Discord Watch"
				subLabel={`${sub}${companionStatus.last ? `, ${companionStatus.received} added` : ''}`}
			/>
			{missing ? (
				<TableRow
					icon={rowIcon('CloudDownloadIcon')}
					label={missing === 'outdated' ? 'Update the app' : 'Download the app'}
					arrow
					onPress={() => Linking.openURL(APK_URL)}
				/>
			) : (
				<>
					{st?.hasToken ? (
						<TableSwitchRow
							label="Running"
							value={!!st?.enabled}
							onValueChange={(enabled: boolean) => send('setup', { enabled })}
						/>
					) : null}
					<TableRow
						icon={rowIcon('UserCheckIcon')}
						label={
							st?.hasToken ? 'Use this account' : 'Turn on with this account'
						}
						onPress={() => turnOn(currentToken())}
					/>
					<TableRow
						icon={rowIcon('KeyIcon')}
						label="Paste a token"
						arrow
						onPress={() => setPaste(p => !p)}
					/>
					{paste ? (
						<View
							style={{ paddingHorizontal: 16, paddingVertical: 12, gap: 10 }}
						>
							<TextInput
								label="Token"
								value={token}
								placeholder="Token of the account to watch"
								onChange={setToken}
								secureTextEntry
								autoCapitalize="none"
								autoCorrect={false}
								size="md"
							/>
							<Button
								text="Turn on with this token"
								size="md"
								disabled={token.trim().length < 20}
								onPress={() => turnOn(token)}
							/>
						</View>
					) : null}
					{st?.userId && me && st.userId !== me ? (
						<TableRow label="Another account is watched" />
					) : null}
					{st?.hasToken && st?.battery === false ? (
						<TableRow
							icon={rowIcon('TimerIcon')}
							label="Keep running in the background"
							arrow
							onPress={() => send('battery')}
						/>
					) : null}
					{st?.hasToken ? (
						<TableRow
							icon={rowIcon('DownloadIcon')}
							label="Get logs now"
							subLabel={st?.queued ? `${st.queued} waiting` : undefined}
							onPress={() =>
								send('deliver').then(() =>
									setTimeout(() => {
										pullCompanion()
											.then(n =>
												setMsg(
													n
														? `Added ${n} new log(s)`
														: 'Everything is already in View logs',
												),
											)
											.catch(() => {})
									}, 1500),
								)
							}
						/>
					) : null}
					{st?.hasToken ? (
						<TableRow
							icon={rowIcon('UserMinusIcon')}
							label="Remove the account from the app"
							onPress={() => send('clearToken')}
						/>
					) : null}
				</>
			)}
			{missing !== true ? (
				<TableRow
					icon={rowIcon('TrashIcon')}
					label="Uninstall the app"
					variant="danger"
					onPress={() => {
						// From 1.1.4 the app opens its own delete dialog (deleting the account first). Older apps open the app info screen
						const own = !missing && newer(st?.version, '1.1.4')
						send(own ? 'uninstall' : 'appInfo').then(r => {
							if (r === 'ok') noApp = false
						})
					}}
				/>
			) : null}
			{msg ? <TableRow label={msg} /> : null}
		</TableRowGroup>
	)
}
