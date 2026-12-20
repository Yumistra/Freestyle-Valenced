import { pingNative, syncNative } from './native'
import { patchChannelRows } from './patches/channels'
import { patchConstants } from './patches/constants'
import { patchLayout, patchServerSwitch } from './patches/layout'
import { patchLists } from './patches/lists'
import { patchPress } from './patches/press'
import { patchNoAnimations } from './patches/noanim'
import { patchNativeScreens } from './patches/screens'
import { patchSheets } from './patches/sheets'
import { patchJsStack } from './patches/stack'
import { patchMediaTiming, patchWorklets } from './patches/worklets'
import { bindStorage, DEFAULTS, onSettingsChange, report } from './settings'
import SettingsPage from './ui/Settings'

/**
 * Better Animations (mobile)
 *  - Full screens/modals: swap react-native-screens native transition types
 *  - Settings/menu screens: custom effects for @react-navigation/stack card transitions
 *  - Bottom sheets: @gorhom/bottom-sheet open/close motion
 *  - Popup menus, alerts, toasts, server folders: replace Reanimated worklets with ours
 *  - Channel panel slide, subtle motion, folder expand: override Discord animation constants
 *  - Channel list collapse, server switch: LayoutAnimation on Flux actions
 *  - Chat messages: native code (plugin.jar) works directly on the chat list (RecyclerView)
 * Each part may fail on its own without breaking the rest.
 */
export default plugin({
	jsonStorage: { load: true, default: DEFAULTS },
	start({ cleanup, jsonStorage }: any) {
		bindStorage(jsonStorage)
		const tryPatch = (name: string, fn: () => any) => {
			try {
				const undo = fn()
				if (typeof undo === 'function') cleanup(undo)
			} catch (e) {
				report(name, e)
			}
		}
		tryPatch('screens', () => patchNativeScreens(cleanup))
		tryPatch('stack', patchJsStack)
		tryPatch('sheets', patchSheets)
		tryPatch('worklets', () => patchWorklets(cleanup))
		tryPatch('media', () => patchMediaTiming(cleanup))
		tryPatch('constants', () => patchConstants(cleanup))
		tryPatch('layout', patchLayout)
		tryPatch('servers', () => patchServerSwitch(cleanup))
		tryPatch('channelRows', () => patchChannelRows(cleanup))
		tryPatch('lists', () => patchLists(cleanup))
		tryPatch('press', patchPress)
		tryPatch('noAnimations', () => patchNoAnimations(cleanup))
		// Native code reads the settings file directly for message animations
		cleanup(onSettingsChange(() => syncNative()) as any)
		syncNative().then(() => pingNative())
	},
	SettingsComponent: SettingsPage,
} as any)
