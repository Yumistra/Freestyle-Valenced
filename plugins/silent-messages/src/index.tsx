import { getModuleWithImportedPath } from '@valenced/discord/utils/modules/finders'
import { getModules } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { after, instead } from '@valenced/patcher'
import { findInReactFiber } from '@valenced/utils/react'
import { SilentButton } from './button'
import { idsFor } from './chat'
import SettingsPage from './Settings'
import { bind, DEFAULTS, settings } from './store'

/**
 * Silent Messages (siguma's Revenge plugin, ported to Valenced).
 * Prefixes "@silent " to messages sent to chosen people/channels so they're sent without notifications.
 * Instead of a /silent command, a bell button in the chat input toggles the current conversation (like the Silent Typing button).
 */

const PREFIX = '@silent '

function shouldSilence(channelId: unknown, message: any): boolean {
	if (typeof channelId !== 'string' || typeof message?.content !== 'string')
		return false
	// If only "@silent" would remain with no content (e.g. sending just a file), that text would be sent literally, so leave it alone
	if (!message.content.trim() || message.content.startsWith('@silent'))
		return false
	const s = settings()
	if (s.alwaysSilent) return true
	if (!s.silentList.length) return false
	return idsFor(channelId, message.mentions ?? []).some(id =>
		s.silentList.includes(id),
	)
}

// Must be the same element every time so it can be found and removed from the re-rendered tree
const button = <SilentButton key="yumistra-silent-messages" />

function insertButton(tree: any, side: 'left' | 'right') {
	const node: any = findInReactFiber(tree, (n: any): n is any =>
		Array.isArray(n?.props?.children),
	)
	if (!node) return tree
	const children: any[] = node.props.children
	const i = children.indexOf(button)
	if (i !== -1) children.splice(i, 1)
	if (settings().button === side) {
		// Left: after the attach (+) button; right: before the emoji button
		if (side === 'left') children.push(button)
		else children.unshift(button)
	}
	return tree
}

export default plugin({
	jsonStorage: { load: true, default: DEFAULTS },
	start({ cleanup, jsonStorage }: any) {
		bind(jsonStorage)
		cleanup(
			getModules(
				withProps('sendMessage', 'deleteMessage') as any,
				(mod: any) => {
					if (typeof mod?.sendMessage !== 'function') return
					cleanup(
						instead(
							mod,
							'sendMessage',
							function (
								this: unknown,
								args: any[],
								orig: (...a: any[]) => any,
							) {
								try {
									const [channelId, message] = args
									if (shouldSilence(channelId, message))
										args = [
											channelId,
											{ ...message, content: PREFIX + message.content },
											...args.slice(2),
										]
								} catch {}
								return orig.apply(this, args)
							},
						),
					)
				},
				{ max: 1 } as any,
			) as any,
			getModuleWithImportedPath(
				'modules/chat_input/native/action_buttons/ChatInputActions.tsx',
				({ default: Actions }: any) => {
					if (Actions)
						cleanup(
							after(Actions, 'type', (tree: any) => insertButton(tree, 'left')),
						)
				},
			) as any,
			getModuleWithImportedPath(
				'modules/chat_input/native/action_buttons/ChatInputRightActions.tsx',
				({ default: Actions }: any) => {
					if (Actions)
						cleanup(
							after(Actions, 'type', (tree: any) =>
								insertButton(tree, 'right'),
							),
						)
				},
			) as any,
		)
	},
	SettingsComponent: SettingsPage,
} as any)
