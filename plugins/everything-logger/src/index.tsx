import { Stores } from '@valenced/discord/flux'
import {
	refreshSettings,
	registerSettingsItem,
} from '@valenced/discord/modules/settings'
import { getModules } from '@valenced/modules/finders'
import { withName } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'
import { AppState } from 'react-native'
import { trim } from './away'
import { bindNotes, nativeStatus, readTray, trimNotes } from './tray'
import {
	expire,
	importPushes,
	intercept,
	refreshVisible,
	watchSelected,
} from './logger'
import { bindNavigation, LOGS_ROUTE, LogsScreen } from './logs'
import { registerPicker } from './picker'
import { patchSheet } from './sheet'
import { setNative, setPills, styleRow } from './rows'
import { interceptEvents, recheckChannels } from './events'
import { SERVERS_ROUTE, ServersScreen } from './servers'
import { migrateOld, pullCompanion } from './transfer'
import { autoCollect, sendCompanion } from './companion'
import { patchReactors } from './reactors'
import { registerGroups, SettingsPage } from './settingsUI'
import { bind, flush, notes, recover, storeDiag, unbind } from './store'

/**
 * Everything Logger: keeps deleted messages in red and edited messages in light gray, styled like mentions (yellow background).
 * The mention background is drawn from the row data's backgroundHighlight { backgroundColor, gutterColor }, so only those colors are swapped.
 * Logs are saved and survive restarts (deleted messages are put back in place when the channel loads), and expire after the retention period.
 */

/** Don't wrap the same RowManager twice (even if the module is caught more than once) */
const patched = new WeakSet<object>()
/**
 * Building old content/time (generate calls made inside are not decorated at any layer).
 * Kept global so an old instance left behind by a reinstall/update sees it too
 */
const INNER = Symbol.for('yumistra.everything-logger.inner')
const g: any = globalThis as any
const innerCount = () => g[INNER] ?? 0
const enter = () => {
	g[INNER] = innerCount() + 1
}
const leave = () => {
	g[INNER] = Math.max(0, innerCount() - 1)
}

export default plugin({
	jsonStorage: { load: true, default: {} },
	start({ cleanup, jsonStorage }: any) {
		bind(jsonStorage)
		// Once on first enable: import logs and settings from the old Message Logger
		migrateOld(jsonStorage)
			.then(n => {
				if (n) expire()
			})
			.catch(() => {})
		registerPicker(cleanup)
		// Once saved logs are loaded, prune the oldest first
		const me = () => {
			try {
				return (Stores as any).AuthenticationStore?.getId?.()
			} catch {}
		}
		bindNotes(notes)
		bindNavigation(cleanup)
		// Ask whether the native part is on; once it answers, edit history is decorated and shown
		setNative(false)
		nativeStatus()
			.then(r => {
				setNative(!!r && !String(r).startsWith('error'))
				try {
					setPills(!!JSON.parse(String(r)).pills)
				} catch {
					setPills(false)
				}
			})
			.catch(() => setNative(false))
		cleanup(() => {
			setNative(false)
			setPills(false)
		})
		// The log viewer opens as a new screen like Discord settings (a route not shown in the list)
		try {
			cleanup(
				registerSettingsItem(LOGS_ROUTE, {
					type: 'route',
					parent: 'yumistra.everything-logger',
					unsearchable: true,
					usePredicate: () => false,
					useTitle: () => 'Logs',
					screen: { route: LOGS_ROUTE, getComponent: () => LogsScreen },
				} as any),
				() => {
					try {
						refreshSettings()
					} catch {}
				},
			)
			refreshSettings()
		} catch {}
		try {
			cleanup(
				registerSettingsItem(SERVERS_ROUTE, {
					type: 'route',
					parent: 'yumistra.everything-logger',
					unsearchable: true,
					usePredicate: () => false,
					useTitle: () => 'Servers to log',
					screen: { route: SERVERS_ROUTE, getComponent: () => ServersScreen },
				} as any),
			)
			refreshSettings()
		} catch {}
		registerGroups(cleanup)
		// Show people who removed a reaction in red in the reaction list sheet
		try {
			patchReactors(cleanup)
		} catch {}
		patchSheet(cleanup)
		// For a short while after starting or returning, merge records sent by Discord Watch often (normally every 10 seconds).
		// The app sends them 1–2 seconds after it sees Discord reconnect
		let burst: any[] = []
		const pullBurst = () => {
			for (const t of burst) clearTimeout(t)
			burst = [0, 1000, 2500, 4500, 7000, 11_000, 16_000].map(ms =>
				setTimeout(() => {
					pullCompanion().catch(() => {})
					// Insert deleted messages right away if they're missing from chat
					if (ms <= 4500)
						try {
							refreshVisible()
						} catch {}
				}, ms),
			)
		}
		const pull = () => {
			importPushes(me()).catch(() => {})
			readTray().catch(() => {})
			pullBurst()
			// Ask Discord Watch to send the records it collected while Discord was closed
			autoCollect().catch(() => {})
		}
		// If storage is corrupt or empty, restore from the backup copy (otherwise logs vanish and settings switches stop working)
		const slow = setTimeout(() => {
			if (storeDiag.loadState === 'waiting') storeDiag.loadState = 'slow'
		}, 8000)
		cleanup(() => clearTimeout(slow))
		Promise.resolve(jsonStorage.cache ?? jsonStorage.get?.())
			.then(
				() => true,
				(e: any) => {
					storeDiag.loadError = String(e?.message ?? e)
					return false
				},
			)
			.then(ok => recover(jsonStorage, ok))
			.then(() => {
				expire()
				trim()
				trimNotes()
				// If Discord filled chat before storage was read, deleted messages are missing
				refreshVisible()
				// Unconfirmed channel deletion records (may be channels that just became inaccessible, logged as deleted)
				setTimeout(() => {
					try {
						recheckChannels()
					} catch {}
				}, 8000)
				return pull()
			})
			.catch(() => {})
		// Fetch notifications that arrived meanwhile every time the app comes back
		if ((AppState as any)?.currentState === 'active')
			sendCompanion('listen')
				.then(
					r =>
						r.includes('no context') &&
						setTimeout(() => sendCompanion('listen').catch(() => {}), 2000),
				)
				.catch(() => {})
		const sub: any = (AppState as any)?.addEventListener?.(
			'change',
			(state: string) => {
				// Save immediately when going to the background (so what was just caught survives if the app is killed)
				if (state !== 'active') flush()
				// Don't receive Discord Watch broadcasts in the background (receiving while frozen makes Android kill Discord).
				// Resume on return and ask for the records accumulated meanwhile
				if (state === 'background') sendCompanion('mute').catch(() => {})
				if (state === 'active') {
					sendCompanion('listen').catch(() => {})
					pull()
				}
			},
		)
		const timer = setInterval(() => {
			try {
				expire()
			} catch {}
		}, 10 * 60_000)
		// Merge records the companion app sent (received while running) often
		const companionTimer = setInterval(() => {
			pullCompanion().catch(() => {})
		}, 10_000)
		cleanup(
			() => burst.forEach(t => clearTimeout(t)),
			watchSelected(),
			() => clearInterval(timer),
			() => clearInterval(companionTimer),
			// Finally: finish pending saves and stop writing (so old and new instances overlapping during an update don't erase anything)
			() => unbind(),
			() => sub?.remove?.(),
			...(intercept() as any[]),
			...(interceptEvents() as any[]),
			// modules/messages/native/renderer/RowGenerator.tsx
			getModules(withName('RowManager') as any, (RowManager: any) => {
				const proto = RowManager?.prototype
				if (typeof proto?.generate !== 'function') return
				// Old content/time text is built with generate including other plugins' patches
				// (so it matches plugins that change message timestamps to e.g. "10 minutes ago"). We don't step in meanwhile
				if (patched.has(proto)) return
				patched.add(proto)
				cleanup(
					() => patched.delete(proto),
					instead(
						proto,
						'generate',
						function (this: any, args: any[], orig: (...a: any[]) => any) {
							const row = orig.apply(this, args)
							if (innerCount()) return row
							try {
								styleRow(
									row,
									args[0],
									// Old content: Discord's original only (so additions by other plugins, like another logger's edit history, don't mix in)
									(a: any) => {
										enter()
										try {
											return orig.call(this, a)
										} finally {
											leave()
										}
									},
									// Time: through other plugins too (same text as the timestamp next to the message)
									(a: any) => {
										enter()
										try {
											return proto.generate.call(this, a)
										} finally {
											leave()
										}
									},
								)
							} catch {}
							return row
						},
					),
				)
			}) as any,
		)
	},
	SettingsComponent: SettingsPage,
} as any)

// For tests (Valenced only uses default)
export { diff } from './diff'
export { stats } from './logsMore'
export { exportText, mergeData, pullCompanion } from './transfer'
export { allowed } from './filters'
export { styleRow, setNative } from './rows'
export { LogsView } from './logs'
export { SettingsPage }
export { groupScreens } from './settingsUI'
export {
	logs as _logs,
	events as _events,
	settings as _settings,
	setSettings as _setSettings,
} from './store'
