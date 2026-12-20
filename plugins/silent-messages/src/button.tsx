import { ToastActionCreators } from '@valenced/discord/actions'
import { Tokens } from '@valenced/discord/common/tokens'
import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import {
	getModuleWithImportedPath,
	lookupModuleWithImportedPath,
} from '@valenced/discord/utils/modules/finders'
import { lookupGeneratedIconComponent } from '@valenced/utils/discord'
import { proxify } from '@valenced/utils/proxy'
import { useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { currentChannelId, labelOf, targetOf } from './chat'
import { settings, update, useSettings } from './store'

const BUTTON_PATH =
	'modules/chat_input/native/action_buttons/ChatInputActionButton.tsx'

/** Currently viewed channel (re-renders when it changes) */
function useChannelId() {
	const [id, setId] = useState(currentChannelId)
	useEffect(() => {
		const store: any = (Stores as any).SelectedChannelStore
		const on = () => setId(currentChannelId())
		store?.addChangeListener?.(on)
		on()
		return () => store?.removeChangeListener?.(on)
	}, [])
	return id
}

let seq = 0
function toast(text: string, icon?: any) {
	try {
		ToastActionCreators.open(`silent-messages-${Date.now()}-${seq++}`, {
			text,
			...(icon ? { icon } : {}),
		})
	} catch {}
}

/** The bell button in the chat input. Tapping adds/removes this conversation from the silent send list */
export function SilentButton() {
	const s = useSettings()
	const channelId = useChannelId()
	const BellIcon = lookupGeneratedIconComponent('BellIcon')
	const [ActionButton, setActionButton] = useState(
		() => (lookupModuleWithImportedPath(BUTTON_PATH) as any)?.[0]?.default,
	)

	// Discord loads this module on demand, so it may not exist at first
	useEffect(() => {
		if (ActionButton) return
		return getModuleWithImportedPath(
			BUTTON_PATH,
			(mod: any) => mod?.default && setActionButton(() => mod.default),
		) as any
	}, [ActionButton])

	if (!ActionButton || !BellIcon) return null
	const target = targetOf(channelId)
	const listed = !!target && s.silentList.includes(target)
	const silent = s.alwaysSilent || listed

	return (
		<ActionButton
			accessibilityLabel="Toggle silent messages"
			accessibilityState={{ checked: silent }}
			IconComponent={silent ? BellOffIcon : BellIcon}
			onPress={() => {
				const cur = settings()
				if (cur.alwaysSilent) {
					toast('Always send silently is on (plugin settings)', BellIcon)
					return
				}
				if (!target) return
				const on = !cur.silentList.includes(target)
				update({
					silentList: on
						? [...cur.silentList, target]
						: cur.silentList.filter(x => x !== target),
				})
				toast(
					`Silent messages ${on ? 'on' : 'off'} for ${labelOf(target)}`,
					BellIcon,
				)
			}}
		/>
	)
}

/** A red slash over the bell (same look as the Silent Typing button) */
function BellOffIcon(props: any) {
	const styles = useStyles()
	const BellIcon = lookupGeneratedIconComponent('BellIcon')!
	const { width = 24, height = 24 } = (StyleSheet.flatten(props.style) ??
		{}) as any
	const length = Math.hypot(width, height) * 0.85
	return (
		<View>
			<BellIcon {...props} />
			<View
				style={[
					styles.slash,
					{
						width: length,
						top: (height - SLASH_HEIGHT) / 2,
						left: (width - length) / 2,
					},
				]}
			/>
		</View>
	)
}

const SLASH_BORDER = 2
const SLASH_HEIGHT = 2 + SLASH_BORDER * 2

const useStyles = proxify(() =>
	(Design as any).createStyles({
		slash: {
			position: 'absolute',
			height: SLASH_HEIGHT,
			backgroundColor: (Tokens as any).default.colors.ICON_FEEDBACK_CRITICAL,
			borderWidth: SLASH_BORDER,
			borderColor: (Tokens as any).default.colors
				.MOBILE_CHATINPUT_BACKGROUND_DEFAULT,
			borderRadius: SLASH_HEIGHT / 2,
			transform: [{ rotate: '-45deg' }],
		},
	}),
)
