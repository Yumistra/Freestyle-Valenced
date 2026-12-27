import Page from '@valenced/components/Page'
import TableRowAssetIcon from '@valenced/components/TableRowAssetIcon'
import { Design } from '@valenced/discord/design'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { ToastActionCreators } from '@valenced/discord/actions'
import { lookupGeneratedIconComponent } from '@valenced/utils/discord'
import { useState } from 'react'
import { Pressable, View } from 'react-native'
import { report } from './log'
import type { Settings } from './store'
import { bind, DEFAULTS, update, useSettings } from './store'

type Option<T> = { value: T; label: string }

const FILTERS: Option<Settings['channelFilter']>[] = [
	{ value: 'all', label: 'All hidden channels' },
	{ value: 'voice', label: 'Only voice and stage channels' },
	{
		value: 'connected',
		label: 'Only voice and stage channels with users connected',
	},
]
const MODES: Option<Settings['showMode']>[] = [
	{ value: 'lock', label: "Plain, with Discord's lock icon" },
	{ value: 'muted', label: 'Muted, with an eye icon on the right' },
]

/** A row with the chosen option. Tapping it opens Discord's own menu with the rest */
function Dropdown<T extends string>({
	title,
	value,
	options,
	onChange,
}: {
	title: string
	value: T
	options: Option<T>[]
	onChange: (value: T) => void
}) {
	const { ContextMenu, TableRowGroup } = Design
	const { Text } = Design as any // The types lack the text-md variants
	const Check: any = lookupGeneratedIconComponent('CheckmarkLargeIcon')
	const Chevron: any = lookupGeneratedIconComponent('ChevronSmallDownIcon')
	const current = options.find(o => o.value === value) ?? options[0]

	return (
		<TableRowGroup title={title}>
			<ContextMenu
				title={title}
				align="below"
				items={options.map(o => ({
					label: o.label,
					IconComponent: o === current ? Check : undefined,
					action: () => onChange(o.value),
				}))}
			>
				{(props: any) => (
					<Pressable
						{...props}
						accessibilityRole="button"
						accessibilityLabel={`${title}: ${current.label}`}
						style={{
							flexDirection: 'row',
							alignItems: 'center',
							gap: 12,
							minHeight: 56,
							paddingHorizontal: 16,
							paddingVertical: 12,
						}}
					>
						<View style={{ flex: 1 }}>
							<Text variant="text-md/medium" color="text-default">
								{current.label}
							</Text>
						</View>
						{Chevron ? <Chevron size="sm" color="icon-muted" /> : null}
					</Pressable>
				)}
			</ContextMenu>
		</TableRowGroup>
	)
}

export default function SettingsPage({ api }: { api?: any }) {
	if (api?.jsonStorage) bind(api.jsonStorage)
	const s = useSettings()
	const { Stack, TableRowGroup, TableSwitchRow, TextInput, Button } = Design
	const [name, setName] = useState(s.name)

	return (
		<Page>
			<Stack spacing={24}>
				<TextInput
					label="Hidden channel name"
					value={name}
					placeholder={DEFAULTS.name}
					onChange={(t: string) => {
						setName(t)
						update({ name: t.trim() || DEFAULTS.name })
					}}
					size="md"
				/>
				<Dropdown
					title="Channel filter"
					value={s.channelFilter}
					options={FILTERS}
					onChange={channelFilter => update({ channelFilter })}
				/>
				<Dropdown
					title="Show hidden channels as"
					value={s.showMode}
					options={MODES}
					onChange={showMode => update({ showMode })}
				/>
				<TableRowGroup>
					<TableSwitchRow
						icon={<TableRowAssetIcon name="EyeSlashIcon" />}
						label="Hide unreads"
						value={s.hideUnreads}
						onValueChange={(hideUnreads: boolean) => update({ hideUnreads })}
					/>
					<TableSwitchRow
						icon={<TableRowAssetIcon name="ShieldUserIcon" />}
						label="Open allowed roles and users by default"
						value={s.rolesOpen}
						onValueChange={(rolesOpen: boolean) => update({ rolesOpen })}
					/>
				</TableRowGroup>
				<Button
					size="lg"
					variant="secondary"
					text="Copy log"
					onPress={() => {
						try {
							Clipboard.setString(report())
							ToastActionCreators.open(
								`show-hidden-channels-log-${Date.now()}`,
								{ text: 'Copied' },
							)
						} catch {}
					}}
				/>
			</Stack>
		</Page>
	)
}
