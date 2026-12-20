import { getModuleWithImportedPath } from '@valenced/discord/utils/modules/finders'
import { getModules } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'
import { lookupGeneratedIconComponent } from '@valenced/utils/discord'
import { useContext, useEffect } from 'react'
import LockScreen from './LockScreen'
import SettingsPage from './Settings'
import { bind, DEFAULTS, onChange, settings } from './store'
import { count, err, status } from './log'
import { channelOf, find, isHidden, reads, S, samePerm } from './util'

/**
 * Show Hidden Channels: a port of ShowHiddenChannelsLite (Vencord, CyberKird).
 *
 * Discord sends channels you can't view too, but with the name ___hidden___, an empty topic and fake permissions.
 * - The channel list (ChannelListState) checks can(VIEW_CHANNEL) per channel in computeState and drops those you can't view.
 *   We make can return true only at that moment so they stay in the list.
 * - Name: the app turns obfuscated channels (OBFUSCATED flag) into "No access" in computeChannelName. We supply the chosen name there.
 * - Entering shows a lock screen instead of chat (the same slot as the NSFW gate, useChannelContentGate)
 */

const GATE = 'SHOW_HIDDEN_CHANNELS'

/** The hidden channel whose list state is being computed. Only VIEW_CHANNEL checks for this channel pass */
let listing: any
/** Looking up #channel autocomplete */
let querying = 0

/** Hidden channels shown in the list (used to hide unread state) */
const hiddenIds = new Set<string>()
const hiddenId = (id: unknown) =>
	typeof id === 'string' && hiddenIds.has(id) && isHidden(channelOf(id))

/** ChannelListStates inside ChannelListStore (holds the per-server lists) */
let states: any
function rebuild() {
	try {
		states?.clear?.()
		S().ChannelListStore?.emitChange?.()
	} catch {}
}

// ── Name (channel history) ─────────────────────────────────────────────────────
/**
 * Chat channel rows call a different copy of computeChannelName, so the patch above doesn't reach them.
 * computeChannelName reads channel.name and returns "No access" when channel.isObfuscated() is true.
 * So we change the hidden channel record's name and answer false only to isObfuscated calls made from inside computeChannelName.
 */
const REDACTED = '___hidden___'
const renamed = new Map<string, any>()
function rename(rec: any) {
	if (!rec) return
	if (rec.name !== REDACTED && renamed.get(rec.id) !== rec) return
	try {
		rec.name = settings().name || DEFAULTS.name
		renamed.set(rec.id, rec)
	} catch (e) {
		err('rename', e)
	}
}
function restoreNames() {
	for (const rec of renamed.values()) {
		try {
			rec.name = REDACTED
		} catch {}
	}
	renamed.clear()
}
const recordProtos = new Set<any>()
function patchRecord(rec: any, cleanup: (...f: any[]) => void) {
	let p = rec && Object.getPrototypeOf(rec)
	while (p && !Object.prototype.hasOwnProperty.call(p, 'isObfuscated'))
		p = Object.getPrototypeOf(p)
	if (!p || recordProtos.has(p)) return
	recordProtos.add(p)
	status['record classes'] = recordProtos.size
	cleanup(
		instead(p, 'isObfuscated', function (this: any, args: any[], orig: any) {
			const out = orig.apply(this, args)
			if (!out || renamed.get(this?.id) !== this) return out
			try {
				// Only calls made by computeChannelName
				if (/computeChannelName/.test(String(new Error().stack))) return false
			} catch {}
			return out
		}),
	)
}

// ── Voice channel screen ──────────────────────────────────────────────────────
/** Channel of the currently open voice channel screen (read from VoicePanelStateContext) */
let panelChannelId: string | undefined
let panelContext: any
/** Opens the chat tab of the voice channel screen. For hidden channels the lock screen shows there */
function openLockTab() {
	try {
		const cd = find('ComponentDispatch')?.ComponentDispatch
		if (cd?.dispatch) {
			cd.dispatch('VOICE_PANEL_OPEN_CHAT_TAB')
			count('open lock tab')
			return true
		}
	} catch (e) {
		err('open lock tab', e)
	}
	return false
}

/** Goes to the hidden channel screen (when a voice channel is tapped) */
let routers: any[] = []
function openChannel(channel: any) {
	for (const r of routers) {
		try {
			// Only the transitionToGuild(server, channel, message) form is used
			if (
				typeof r?.transitionToGuild === 'function' &&
				r.transitionToGuild.length >= 3
			) {
				r.transitionToGuild(channel.guild_id, channel.id)
				return true
			}
		} catch {}
	}
	return false
}

const eye = (key: string) => {
	const Eye = lookupGeneratedIconComponent('EyeSlashIcon') as any
	return Eye ? <Eye key={key} size="xs" color="icon-muted" /> : null
}

export default plugin({
	jsonStorage: { load: true, default: DEFAULTS },
	start({ cleanup, jsonStorage }: any) {
		bind(jsonStorage)

		// Answer "can view" only for the hidden channel whose list state is being computed, or during autocomplete
		const ps = S().PermissionStore
		if (ps?.can)
			cleanup(
				instead(ps, 'can', function (this: any, args: any[], orig: any) {
					if ((listing && args[1] === listing) || querying) {
						if (samePerm(args[0], 'VIEW_CHANNEL')) return true
					}
					return orig.apply(this, args)
				}),
			)

		// ── Channel list ──
		let channelProto: any
		const patchChannel = (impl: any) => {
			if (channelProto) return false
			let cats: any[] = []
			try {
				cats = impl?.getSortedCategories?.() ?? []
			} catch {}
			for (const cat of cats) {
				for (const ch of Object.values<any>(cat?.channels ?? {})) {
					// The regular channel class (ChannelListChannelImpl). Favorites, recents and voice slot classes are skipped
					let p = Object.getPrototypeOf(ch)
					while (p && !Object.prototype.hasOwnProperty.call(p, 'computeState'))
						p = Object.getPrototypeOf(p)
					if (!p || !/^ChannelListChannelImpl$/.test(p.constructor?.name ?? ''))
						continue
					channelProto = p
					status['channel class'] = p.constructor?.name
					cleanup(
						instead(
							p,
							'computeState',
							function (this: any, args: any[], orig: any) {
								const rec = this?.record
								if (!isHidden(rec)) return orig.apply(this, args)
								hiddenIds.add(rec.id)
								count('hidden computeState')
								patchRecord(rec, cleanup)
								rename(rec)
								// Hidden categories too
								const parent = channelOf(rec.parent_id)
								if (parent && isHidden(parent)) {
									patchRecord(parent, cleanup)
									rename(parent)
								}
								// Servers with onboarding only show chosen channels, but hidden channels can't be chosen
								const opted = this?.category?.guild?.optInEnabled
									? this.category.guild.optedInChannels
									: undefined
								let added = false
								try {
									if (opted?.has && !opted.has(rec.id)) {
										opted.add(rec.id)
										added = true
									}
								} catch {}
								listing = rec
								try {
									return orig.apply(this, args)
								} finally {
									listing = undefined
									if (added) {
										try {
											opted.delete(rec.id)
										} catch {}
									}
								}
							},
						),
					)
					return true
				}
			}
			return false
		}

		// Grab ChannelListStates, and rebuild all lists the first time the channel class is seen.
		// At app start this module isn't loaded yet, so wait until it is
		status['ChannelListStates.getGuild'] = 'waiting'
		cleanup(
			getModules(
				withProps('computeThreadIds', 'ChannelListSections') as any,
				(mod: any) => {
					const proto = mod?.default?.prototype
					status['ChannelListStates.getGuild'] = !!proto?.getGuild
					if (!proto?.getGuild) return
					cleanup(
						instead(
							proto,
							'getGuild',
							function (this: any, args: any[], orig: any) {
								states = this
								count('getGuild calls')
								const impl = orig.apply(this, args)
								if (!channelProto && patchChannel(impl)) {
									try {
										this.clear?.()
									} catch {}
									setTimeout(() => S().ChannelListStore?.emitChange?.(), 0)
									return orig.apply(this, args)
								}
								return impl
							},
						),
					)
					// Apply to lists already built
					try {
						const gid =
							S().SelectedGuildStore?.getGuildId?.() ??
							Object.keys(S().GuildStore?.getGuilds?.() ?? {})[0]
						if (gid) S().ChannelListStore?.getGuild?.(gid)
					} catch (e) {
						err('first build', e)
					}
					rebuild()
				},
			) as any,
		)

		// ── Name ──
		cleanup(
			getModules(
				withProps('computeChannelName') as any,
				(mod: any) => {
					// useChannelName calls computeChannelName directly within the same module, so it's patched separately (chat channel rows use it)
					for (const key of ['computeChannelName', 'useChannelName']) {
						if (typeof mod?.[key] !== 'function') continue
						status[key] = true
						cleanup(
							instead(mod, key, function (this: any, args: any[], orig: any) {
								// It's a hook, so the original is always called
								const out = orig.apply(this, args)
								const ch = args[0]
								if (isHidden(ch)) return settings().name || DEFAULTS.name
								return out
							}),
						)
					}
				},
				{ max: 5 } as any,
			) as any,
		)

		// ── Row style: dimmed + eye icon, hide unread ──
		cleanup(
			getModuleWithImportedPath(
				'modules/guild_sidebar/native/BaseChannelItem.tsx',
				(mod: any) => {
					if (
						typeof mod?.default !== 'function' ||
						mod.default.prototype?.isReactComponent
					)
						return
					cleanup(
						instead(
							mod,
							'default',
							function (this: any, args: any[], orig: any) {
								const p = args[0]
								const channel = p?.icon?.props?.channel ?? p?.channel
								if (!channel || !isHidden(channel))
									return orig.apply(this, args)
								try {
									const s = settings()
									const next: any = { ...p }
									// ChannelModes: Selected, Locked, Muted, Relevant, UnreadLessImportant, UnreadImportant, Default
									if (s.hideUnreads) {
										next.unread = false
										if (
											typeof p.mode === 'string' &&
											p.mode.startsWith('Unread')
										)
											next.mode = 'Default'
									}
									if (s.showMode === 'muted') {
										if (p.mode !== 'Selected') next.mode = 'Muted'
										const info = p.channelInfo
										next.channelInfo = [
											...(Array.isArray(info)
												? info
												: info != null
													? [info]
													: []),
											eye('shc-eye'),
										]
									}
									return orig.apply(this, [next, ...args.slice(1)])
								} catch {
									return orig.apply(this, args)
								}
							},
						),
					)
				},
			) as any,
		)

		// Unread and mention counts (the "new" marker below the list, the server icon badge)
		const rs = S().ReadStateStore
		for (const key of [
			'hasUnread',
			'hasUnreadOrMentions',
			'getMentionCount',
			'getUnreadCount',
		]) {
			if (typeof rs?.[key] !== 'function') continue
			cleanup(
				instead(rs, key, function (this: any, args: any[], orig: any) {
					if (!reads.real && settings().hideUnreads && hiddenId(args[0]))
						return key.startsWith('has') ? false : 0
					return orig.apply(this, args)
				}),
			)
		}

		// ── On entering: lock screen instead of chat ──
		cleanup(
			getModuleWithImportedPath(
				'modules/chat/native/useChannelContentGate.tsx',
				(mod: any) => {
					if (typeof mod?.useChannelContentGate === 'function')
						cleanup(
							instead(
								mod,
								'useChannelContentGate',
								function (this: any, args: any[], orig: any) {
									// It's a hook, so the original is always called
									const gate = orig.apply(this, args)
									const channel = args[1]
									if (isHidden(channel, true)) count('lock screen')
									if (isHidden(channel, true))
										return {
											kind: GATE,
											guildId: args[0],
											channelId: channel.id,
										}
									return gate
								},
							),
						)
					if (typeof mod?.renderChannelContentGate === 'function')
						cleanup(
							instead(
								mod,
								'renderChannelContentGate',
								function (this: any, args: any[], orig: any) {
									const gate = args[0]
									if (gate?.kind === GATE)
										return <LockScreen channel={channelOf(gate.channelId)} />
									return orig.apply(this, args)
								},
							),
						)
				},
			) as any,
		)

		// Don't fetch messages (the server refuses)
		cleanup(
			getModules(
				withProps('fetchMessages') as any,
				(mod: any) => {
					if (typeof mod?.fetchMessages !== 'function') return
					cleanup(
						instead(
							mod,
							'fetchMessages',
							function (this: any, args: any[], orig: any) {
								const a = args[0]
								if (
									isHidden(channelOf(typeof a === 'string' ? a : a?.channelId))
								)
									return Promise.resolve()
								return orig.apply(this, args)
							},
						),
					)
				},
				{ max: 10 } as any,
			) as any,
		)

		// Hidden voice and stage channels open the lock screen instead of joining
		cleanup(
			getModules(
				withProps('transitionToGuild') as any,
				(mod: any) => {
					routers.push(mod)
				},
				{ max: 10 } as any,
			) as any,
		)
		cleanup(
			getModules(
				withProps('selectVoiceChannel') as any,
				(mod: any) => {
					if (typeof mod?.selectVoiceChannel !== 'function') return
					cleanup(
						instead(
							mod,
							'selectVoiceChannel',
							function (this: any, args: any[], orig: any) {
								const ch = channelOf(args[0])
								count('selectVoiceChannel calls')
								if (isHidden(ch)) {
									if (!openLockTab()) openChannel(ch)
									return
								}
								return orig.apply(this, args)
							},
						),
					)
				},
				{ max: 10 } as any,
			) as any,
		)

		// "Join" on a hidden voice channel makes Discord show a no-permission dialog. Like the original, show nothing
		cleanup(
			getModules(withProps('openAlert', 'dismissAlert') as any, (mod: any) => {
				if (typeof mod?.openAlert !== 'function') return
				cleanup(
					instead(
						mod,
						'openAlert',
						function (this: any, args: any[], orig: any) {
							const el = args[1]
							const name = el?.type?.name ?? el?.type?.displayName ?? ''
							if (
								String(args[0]).includes('NoJoinPermissions') ||
								name === 'VoicePanelNoJoinPermissionsAlert'
							) {
								count('join alert')
								const ch =
									channelOf(panelChannelId) ??
									channelOf(S().SelectedChannelStore?.getChannelId?.())
								// Lock screen instead of the no-permission dialog
								if (!ch || isHidden(ch)) {
									openLockTab()
									return
								}
							}
							return orig.apply(this, args)
						},
					),
				)
			}) as any,
		)

		// Remember the open voice channel screen's channel (used when Join is tapped)
		cleanup(
			getModuleWithImportedPath(
				'modules/voice_panel/native/VoicePanelStateContext.tsx',
				(mod: any) => {
					panelContext = mod?.default
					status['voice panel context'] = !!panelContext
				},
			) as any,
		)
		cleanup(
			getModuleWithImportedPath(
				'modules/voice_panel/native/header/VoicePanelHeader.tsx',
				(mod: any) => {
					const memo = mod?.default
					const spot: [any, string] | null =
						typeof memo === 'function'
							? [mod, 'default']
							: typeof memo?.type === 'function'
								? [memo, 'type']
								: null
					status['voice panel header'] = !!spot
					if (!spot) return
					cleanup(
						instead(
							spot[0],
							spot[1],
							function (this: any, args: any[], orig: any) {
								// Hooks are always called in the same order
								const ctx: any = panelContext
									? useContext(panelContext)
									: undefined
								const id =
									typeof ctx?.channelId === 'string' ? ctx.channelId : undefined
								if (id) panelChannelId = id
								return orig.apply(this, args)
							},
						),
					)
				},
			) as any,
		)
		// No-permission dialog from tapping Join: for hidden channels, close it and open the lock screen
		cleanup(
			getModuleWithImportedPath(
				'modules/voice_panel/native/alerts/VoicePanelNoJoinPermissionsAlert.tsx',
				(mod: any) => {
					if (typeof mod?.default !== 'function') return
					status['join alert patch'] = true
					const dm = find('useDismissModalCallback')
					cleanup(
						instead(
							mod,
							'default',
							function (this: any, args: any[], orig: any) {
								const dismiss =
									typeof dm?.useDismissModalCallback === 'function'
										? dm.useDismissModalCallback()
										: undefined
								const hidden = isHidden(channelOf(panelChannelId))
								useEffect(() => {
									if (!hidden) return
									count('join alert')
									try {
										dismiss?.()
									} catch {}
									openLockTab()
								}, [hidden])
								return hidden ? null : orig.apply(this, args)
							},
						),
					)
				},
			) as any,
		)

		// Include hidden channels in #channel autocomplete
		cleanup(
			getModules(withProps('queryChannels') as any, (mod: any) => {
				if (typeof mod?.queryChannels !== 'function') return
				cleanup(
					instead(
						mod,
						'queryChannels',
						function (this: any, args: any[], orig: any) {
							querying++
							try {
								return orig.apply(this, args)
							} finally {
								querying--
							}
						},
					),
				)
			}) as any,
		)

		cleanup(
			onChange(() => {
				const name = settings().name || DEFAULTS.name
				for (const rec of renamed.values()) {
					try {
						rec.name = name
					} catch {}
				}
				rebuild()
			}),
		)
		cleanup(() => {
			channelProto = undefined
			routers = []
			hiddenIds.clear()
			restoreNames()
			recordProtos.clear()
			// So it's rebuilt after the patches are removed
			setTimeout(rebuild, 0)
		})
	},
	SettingsComponent: SettingsPage,
} as any)
