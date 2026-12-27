import { rowIcon } from './icons'
import { Design } from '@valenced/discord/design'
import {
	refreshSettings,
	registerSettingsItem,
} from '@valenced/discord/modules/settings'
import { ReactNavigationNative } from '@valenced/externals/react-navigation'
import { useEffect, useLayoutEffect, useState } from 'react'
import { Clipboard, LayoutAnimation, ScrollView, View } from 'react-native'
import { openColorPicker, SUGGESTED, toInt } from './colorPicker'
import { CompanionGroup, sendCompanion, useWatchStatus } from './companion'
import { FilterSettings } from './filtersUI'
import { clearAll, expire } from './logger'
import { LOGS_ROUTE, palette } from './logs'
import { SERVERS_ROUTE } from './servers'
import {
	bindIfNone,
	events,
	KEEP_OPTIONS,
	logs,
	notes,
	onChange,
	seen,
	setSettings,
	settings,
	storeDiag,
	type Settings,
} from './store'
import { callNativeMethod } from '@valenced/modules/native'
import { exportLogs, importLogs } from './transfer'

/**
 * Settings: the first screen shows storage status, the log viewer and a list of groups; each group opens its own screen.
 * (Values unchanged, only rearranged)
 */

const PARENT = 'yumistra.everything-logger'
const routeOf = (key: string) => `${PARENT}.group.${key}`

/** One color row: tap for Discord's color picker. If a color is chosen, also a row to reset to the theme color */
function ColorRow({
	label,
	value,
	theme,
	reset = 'Use theme color',
	onPick,
}: {
	label: string
	value: string
	/** Shown while nothing is chosen */
	theme: string
	/** Label of the row that clears the choice */
	reset?: string
	onPick: (v: string) => void
}) {
	const { TableRow, Text } = Design as any
	const shown = value || theme
	const swatch = (
		<View
			style={{
				width: 28,
				height: 28,
				borderRadius: 8,
				backgroundColor: shown,
				borderWidth: 1,
				borderColor: 'rgba(128,128,128,0.4)',
			}}
		/>
	)
	return (
		<>
			<TableRow
				label={label}
				trailing={swatch}
				onPress={() =>
					openColorPicker(toInt(value) ?? toInt(theme) ?? SUGGESTED[0], onPick)
				}
			/>
			{value ? (
				<TableRow
					label={
						<Text variant="text-md/medium" color="text-link">
							{reset}
						</Text>
					}
					onPress={() => onPick('')}
				/>
			) : null}
		</>
	)
}

/** Re-renders when settings change and provides a setter */
function useSettings() {
	const [, force] = useState(0)
	useEffect(() => onChange(() => force(n => n + 1)) as any, [])
	const set = (patch: Partial<Settings>) => {
		LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut)
		// Turning off notification memory also forgets messages known only from notifications
		if (patch.rememberPushes === false) {
			const sn = seen() as any
			for (const k of Object.keys(sn)) if (sn[k]?.p) delete sn[k]
		}
		setSettings(patch)
		force(n => n + 1)
	}
	return { s: settings(), set }
}

function useNav(): any {
	try {
		return (ReactNavigationNative as any)?.useNavigation?.()
	} catch {}
}

function Page({ children }: { children: any }) {
	const { Stack } = Design as any
	return (
		<ScrollView
			style={{ flex: 1 }}
			contentContainerStyle={{ padding: 16, paddingBottom: 48 }}
		>
			<Stack spacing={24}>{children}</Stack>
		</ScrollView>
	)
}

// ── Group screens ─────────────────────────────────────────────────────────

function WhatToLog() {
	const { s, set } = useSettings()
	const { TableRowGroup, TableSwitchRow } = Design as any
	return (
		<Page>
			<TableRowGroup title="Messages">
				<TableSwitchRow
					icon={rowIcon('TrashIcon')}
					label="Deleted messages"
					value={s.logDeletes}
					onValueChange={(logDeletes: boolean) => set({ logDeletes })}
				/>
				<TableSwitchRow
					icon={rowIcon('PencilIcon')}
					label="Edited messages"
					value={s.logEdits}
					onValueChange={(logEdits: boolean) => set({ logEdits })}
				/>
				<TableSwitchRow
					icon={rowIcon('ChatIcon')}
					label="Log DMs and group DMs"
					value={s.logDms}
					onValueChange={(logDms: boolean) => set({ logDms })}
				/>
				<TableSwitchRow
					icon={rowIcon('UserCircleIcon')}
					label="Ignore my messages"
					value={s.ignoreSelf}
					onValueChange={(ignoreSelf: boolean) => set({ ignoreSelf })}
				/>
				<TableSwitchRow
					icon={rowIcon('AppsIcon')}
					label="Ignore bots"
					value={s.ignoreBots}
					onValueChange={(ignoreBots: boolean) => set({ ignoreBots })}
				/>
			</TableRowGroup>
			<TableRowGroup title="Other changes">
				<TableSwitchRow
					icon={rowIcon('ReactionIcon')}
					label="Removed reactions"
					value={s.logReactions}
					onValueChange={(logReactions: boolean) => set({ logReactions })}
				/>
				<TableSwitchRow
					icon={rowIcon('HashmarkIcon')}
					label="Deleted channels and threads"
					value={s.logChannels}
					onValueChange={(logChannels: boolean) => set({ logChannels })}
				/>
				<TableSwitchRow
					icon={rowIcon('UserIcon')}
					label="Profile changes"
					value={s.logProfiles}
					onValueChange={(logProfiles: boolean) => set({ logProfiles })}
				/>
			</TableRowGroup>
		</Page>
	)
}

function WhoAndWhere() {
	const { s, set } = useSettings()
	const nav = useNav()
	const { TableRowGroup, TableSwitchRow, TableRow } = Design as any
	return (
		<Page>
			<TableRowGroup title="Servers">
				<TableSwitchRow
					label="Only log chosen servers"
					value={s.onlyServersOn}
					onValueChange={(onlyServersOn: boolean) => set({ onlyServersOn })}
				/>
				{s.onlyServersOn ? (
					<TableRow
						icon={rowIcon('ServerIcon')}
						label="Choose servers"
						subLabel={`${(s.onlyServers ?? []).length} chosen`}
						arrow
						onPress={() => nav?.navigate?.(SERVERS_ROUTE)}
					/>
				) : null}
			</TableRowGroup>
			<FilterSettings set={set} />
		</Page>
	)
}

function InChat() {
	const { s, set } = useSettings()
	const { TableRowGroup, TableSwitchRow } = Design as any
	return (
		<Page>
			<TableRowGroup title="Edits">
				<TableSwitchRow
					label="Show previous versions"
					value={s.showHistoryInChat}
					onValueChange={(showHistoryInChat: boolean) =>
						set({ showHistoryInChat })
					}
				/>
				<TableSwitchRow
					label="Show edit time"
					value={s.showEditTime}
					onValueChange={(showEditTime: boolean) => set({ showEditTime })}
				/>
			</TableRowGroup>
			<TableRowGroup title="Deletions">
				<TableSwitchRow
					label="Show deletion time"
					value={s.showDeleteTime}
					onValueChange={(showDeleteTime: boolean) => set({ showDeleteTime })}
				/>
				<TableSwitchRow
					label="Color deleted usernames"
					value={s.colorDeletedNames}
					onValueChange={(colorDeletedNames: boolean) =>
						set({ colorDeletedNames })
					}
				/>
			</TableRowGroup>
			<TableRowGroup title="Time">
				<TableSwitchRow
					label="Show seconds"
					value={s.seconds}
					onValueChange={(seconds: boolean) => set({ seconds })}
				/>
				<TableSwitchRow
					label="Use a 12-hour clock"
					value={s.clock12}
					onValueChange={(clock12: boolean) => set({ clock12 })}
				/>
			</TableRowGroup>
			<TableRowGroup title="Colors">
				<ColorRow
					label="Deleted message highlight"
					value={s.deletedColor}
					theme={palette().danger}
					onPick={deletedColor => set({ deletedColor })}
				/>
				<ColorRow
					label="Deleted message text"
					value={s.deletedTextColor}
					theme={s.deletedColor || palette().danger}
					reset="Same as highlight"
					onPick={deletedTextColor => set({ deletedTextColor })}
				/>
				<ColorRow
					label="Edited message highlight"
					value={s.editedColor}
					theme={palette().muted}
					onPick={editedColor => set({ editedColor })}
				/>
				<ColorRow
					label="Edited message text"
					value={s.editedTextColor}
					theme={palette().text}
					reset="Use default color"
					onPick={editedTextColor => set({ editedTextColor })}
				/>
			</TableRowGroup>
		</Page>
	)
}

function Notifications() {
	const { s, set } = useSettings()
	const { st, missing, send } = useWatchStatus()
	const { TableRowGroup, TableSwitchRow, TableRow } = Design as any
	return (
		<Page>
			<TableRowGroup title="While Discord runs">
				<TableSwitchRow
					icon={rowIcon('BellIcon')}
					label="Notify when a DM or mention is deleted"
					value={s.notifyDeletes}
					onValueChange={(notifyDeletes: boolean) => set({ notifyDeletes })}
				/>
			</TableRowGroup>
			{st?.hasToken && !missing ? (
				<TableRowGroup title="Discord Watch">
					<TableSwitchRow
						icon={rowIcon('BellIcon')}
						label="Notify when a DM or mention is deleted"
						subLabel={
							st?.notifPermission === false && st?.notify
								? 'Blocked'
								: undefined
						}
						value={!!st?.notify}
						onValueChange={(notify: boolean) => send('setup', { notify })}
					/>
					{st?.notifPermission === false && st?.notify ? (
						<TableRow
							label="Allow notifications for Discord Watch"
							arrow
							onPress={() =>
								send('setup', { notify: true, enabled: !!st?.enabled })
							}
						/>
					) : null}
				</TableRowGroup>
			) : null}
		</Page>
	)
}

/**
 * Discord Watch connects separately outside Discord with the account token (the same way as a selfbot; the account may be banned).
 * So it lives in advanced settings, shows a warning first, and needs two taps to enable.
 */
export const WATCH_WARNING =
	'This method connects your account outside of Discord. There is a high chance of getting banned. The author of this plugin is not responsible for anything that happens to your account.'

/** The sentence that must be typed exactly to enable it */
export const WATCH_PHRASE = 'If I get banned, it is my own responsibility'
/** Case, spacing, a trailing period and it's are forgiven */
export const phraseOk = (t: string) => {
	const norm = (x: string) =>
		x
			.toLowerCase()
			.replace(/it's/g, 'it is')
			.replace(/[.!]+$/, '')
			.replace(/\s+/g, ' ')
			.trim()
	return norm(t) === norm(WATCH_PHRASE)
}

function WatchGate({ onUnlock }: { onUnlock: () => void }) {
	const { TableRowGroup, Text, Button, TextInput } = Design as any
	const [open, setOpen] = useState(false)
	const [typed, setTyped] = useState('')
	const ok = phraseOk(typed)
	return (
		<TableRowGroup title="Discord Watch">
			<View style={{ padding: 16, gap: 12 }}>
				<Text variant="text-md/semibold" style={{ color: palette().danger }}>
					{WATCH_WARNING}
				</Text>
				{open ? (
					<>
						<Text variant="text-sm/medium" color="text-muted">
							{`Type "${WATCH_PHRASE}" to turn it on.`}
						</Text>
						<TextInput
							value={typed}
							placeholder={WATCH_PHRASE}
							onChange={setTyped}
							autoCapitalize="none"
							autoCorrect={false}
							size="md"
						/>
						<Button
							text="I understand, turn it on"
							variant="destructive"
							size="md"
							disabled={!ok}
							onPress={() => ok && onUnlock()}
						/>
					</>
				) : (
					<Button
						text="Turn on Discord Watch"
						variant="secondary"
						size="md"
						onPress={() => setOpen(true)}
					/>
				)}
			</View>
		</TableRowGroup>
	)
}

function Advanced() {
	const { s, set } = useSettings()
	const { st } = useWatchStatus(false)
	const { TableRowGroup, TableSwitchRow } = Design as any
	const unlocked = !!s.watchUnlocked || !!st?.hasToken
	return (
		<Page>
			<TableRowGroup title="While Discord is closed">
				<TableSwitchRow
					icon={rowIcon('BellZIcon')}
					label="Remember notifications"
					value={s.rememberPushes}
					onValueChange={(rememberPushes: boolean) => set({ rememberPushes })}
				/>
				<TableSwitchRow
					icon={rowIcon('ClockIcon')}
					label="Find changes when you come back"
					value={s.detectAway}
					onValueChange={(detectAway: boolean) => set({ detectAway })}
				/>
			</TableRowGroup>
			{unlocked ? (
				<CompanionGroup />
			) : (
				<WatchGate onUnlock={() => set({ watchUnlocked: true })} />
			)}
		</Page>
	)
}

function Storage() {
	const { s, set } = useSettings()
	const {
		TableRowGroup,
		TableSwitchRow,
		TableRadioGroup,
		TableRadioRow,
		Button,
		Stack,
		Text,
	} = Design as any
	const [msg, setMsg] = useState('')
	const run = (f: () => Promise<string>) =>
		f()
			.then(setMsg)
			.catch((e: any) => setMsg(`Failed: ${e?.message ?? e}`))
	return (
		<Page>
			<TableRadioGroup
				title="Keep logs for"
				defaultValue={String(s.keepHours)}
				onChange={(v: string) => {
					set({ keepHours: Number(v) })
					expire()
				}}
			>
				{KEEP_OPTIONS.map(([h, label]) => (
					<TableRadioRow key={h} label={label} value={String(h)} />
				))}
			</TableRadioGroup>
			<TableRowGroup title="Attachments">
				<TableSwitchRow
					icon={rowIcon('ImagesIcon')}
					label="Save deleted attachments"
					value={s.saveAttachments}
					onValueChange={(saveAttachments: boolean) => set({ saveAttachments })}
				/>
			</TableRowGroup>
			<Stack spacing={8}>
				<NavButton
					icon="DownloadIcon"
					label="Export logs"
					arrow={false}
					onPress={() => run(async () => `Saved to ${await exportLogs()}`)}
				/>
				<NavButton
					icon="UploadIcon"
					label="Import logs"
					arrow={false}
					onPress={() => run(async () => `Added ${await importLogs()} log(s)`)}
				/>
				{msg ? (
					<Text variant="text-sm/medium" color="text-muted">
						{msg}
					</Text>
				) : null}
			</Stack>
			<Button
				text="Clear all logs"
				variant="destructive"
				size="md"
				disabled={!Object.keys(logs()).length && !events().length}
				onPress={() => clearAll()}
			/>
		</Page>
	)
}

// ── Group list ───────────────────────────────────────────────────────────

interface Group {
	key: string
	title: string
	icon: string
	screen: () => any
}

const GROUPS: Group[] = [
	{
		key: 'log',
		title: 'What to log',
		icon: 'ChatXIcon',
		screen: WhatToLog,
	},
	{
		key: 'who',
		title: 'Who and where',
		icon: 'FiltersHorizontalIcon',
		screen: WhoAndWhere,
	},
	{
		key: 'chat',
		title: 'In chat',
		icon: 'ChatIcon',
		screen: InChat,
	},
	{
		key: 'notify',
		title: 'Notifications',
		icon: 'BellIcon',
		screen: Notifications,
	},
	{
		key: 'storage',
		title: 'Storage',
		icon: 'SaveIcon',
		screen: Storage,
	},
	{
		key: 'advanced',
		title: 'Advanced',
		icon: 'WrenchIcon',
		screen: Advanced,
	},
]

/**
 * Group screen components are created only once per group.
 * (Creating them on every open made the navigator re-render when the title changed, producing yet another new screen,
 *  repeating endlessly until the screen froze)
 */
const screens = new Map<string, any>()
function groupScreen(g: Group) {
	const made = screens.get(g.key)
	if (made) return made
	const C = makeScreen(g)
	screens.set(g.key, C)
	return C
}

function makeScreen(g: Group) {
	return function GroupScreen({ navigation }: { navigation?: any }) {
		useLayoutEffect(() => {
			try {
				navigation?.setOptions?.({ title: g.title })
			} catch {}
		}, [])
		const Screen = g.screen
		return <Screen />
	}
}

/** Registers group screen routes (not shown in the settings list) */
export function registerGroups(cleanup: (...f: any[]) => void) {
	for (const g of GROUPS) {
		try {
			cleanup(
				registerSettingsItem(routeOf(g.key), {
					type: 'route',
					parent: PARENT,
					unsearchable: true,
					usePredicate: () => false,
					useTitle: () => g.title,
					screen: { route: routeOf(g.key), getComponent: () => groupScreen(g) },
				} as any),
			)
		} catch {}
	}
	try {
		refreshSettings()
	} catch {}
}

/** Discord Row Button (large card-style button), else a table row */
function NavButton({
	icon,
	label,
	sub,
	onPress,
	arrow = true,
}: {
	icon: string
	label: string
	sub?: string
	onPress: () => void
	arrow?: boolean
	key?: string
}) {
	const { RowButton, TableRow } = Design as any
	if (RowButton)
		return (
			<RowButton
				icon={rowIcon(icon)}
				label={label}
				subLabel={sub}
				arrow={arrow}
				onPress={onPress}
			/>
		)
	return (
		<TableRow
			icon={rowIcon(icon)}
			label={label}
			subLabel={sub}
			arrow={arrow}
			onPress={onPress}
		/>
	)
}

/** Info to ask for when something breaks (message contents not included) */
async function copyDebug(api: any) {
	const ask = async (name: string) => {
		try {
			return String(
				(await (callNativeMethod as any)(
					`yumistra.everything-logger.${name}`,
					[],
				)) ?? '',
			)
		} catch (e: any) {
			return `error: ${e?.message ?? e}`
		}
	}
	const count = (f: () => any) => {
		try {
			const v = f()
			return Array.isArray(v) ? v.length : Object.keys(v ?? {}).length
		} catch (e: any) {
			return `error: ${e?.message ?? e}`
		}
	}
	let size: any = '?'
	try {
		size = JSON.stringify(api?.jsonStorage?.cache ?? {}).length
	} catch (e: any) {
		size = `error: ${e?.message ?? e}`
	}
	const s: any = settings()
	const info = {
		storageLoaded:
			!!api?.jsonStorage?.cache && typeof api.jsonStorage.cache === 'object',
		storageChars: size,
		logs: count(logs),
		seen: count(seen),
		events: count(events),
		notes: count(notes),
		store: storeDiag,
		backup: await ask('backupInfo'),
		native: await ask('status'),
		settings: Object.fromEntries(
			Object.entries(s).filter(
				([k]) => !['allow', 'block', 'searches', 'onlyServers'].includes(k),
			),
		),
	}
	Clipboard.setString(
		`Everything Logger debug\n${JSON.stringify(info, null, 1)}`,
	)
}

export function SettingsPage({ api }: { api?: any }) {
	if (api?.jsonStorage) bindIfNone(api.jsonStorage)
	useSettings()
	const nav = useNav()
	const { Stack } = Design as any
	return (
		<Page>
			<NavButton
				icon="ClipboardListIcon"
				label="View logs"
				onPress={() => nav?.navigate?.(LOGS_ROUTE)}
			/>
			<Stack spacing={8}>
				{GROUPS.map(g => (
					<NavButton
						key={g.key}
						icon={g.icon}
						label={g.title}
						onPress={() => nav?.navigate?.(routeOf(g.key))}
					/>
				))}
			</Stack>
			<NavButton
				icon="CopyIcon"
				label="Copy debug log"
				arrow={false}
				onPress={() => copyDebug(api)}
			/>
		</Page>
	)
}

export { sendCompanion }

/** For testing: group screens */
export const groupScreens = () =>
	GROUPS.map(g => ({ key: g.key, title: g.title, Screen: g.screen }))
