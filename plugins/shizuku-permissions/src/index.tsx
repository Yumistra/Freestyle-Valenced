import Page from '@valenced/components/Page'
import { Design } from '@valenced/discord/design'
import { useState } from 'react'
import { Linking } from 'react-native'

/**
 * Shizuku Permissions: grants permissions to Discord via Shizuku.
 *
 * Discord has no Shizuku binding (ShizukuProvider), so a plugin can't use Shizuku directly.
 * Instead it opens a small helper app that uses Shizuku (apps/shizuku-permissions). The helper shows the permission list
 * of the app that opened it (Discord), and toggling runs pm grant, appops set etc. through Shizuku.
 */

const APP_URL = 'freestyleperms://open'
const DOWNLOAD_URL =
	'https://github.com/Yumistra/Freestyle-Valenced/raw/helper-apk/ShizukuPermissions.apk'
const SHIZUKU_URL = 'https://shizuku.rikka.app/download/'

function SettingsPage() {
	const { Stack, Button, Text } = Design as any
	const [missing, setMissing] = useState(false)

	const open = () => {
		Linking.openURL(APP_URL)
			.then(() => setMissing(false))
			.catch(() => setMissing(true))
	}

	return (
		<Page>
			<Stack spacing={12}>
				<Button
					size="lg"
					variant="primary"
					text="Open Shizuku Permissions"
					onPress={open}
				/>
				{missing ? (
					<Text variant="text-sm/medium" color="text-danger">
						The helper app isn't installed.
					</Text>
				) : null}
				<Button
					size="lg"
					variant="secondary"
					text="Download the helper app"
					onPress={() => Linking.openURL(DOWNLOAD_URL).catch(() => {})}
				/>
				<Button
					size="lg"
					variant="secondary"
					text="Download Shizuku"
					onPress={() => Linking.openURL(SHIZUKU_URL).catch(() => {})}
				/>
			</Stack>
		</Page>
	)
}

export default plugin({
	start() {},
	SettingsComponent: SettingsPage,
} as any)
