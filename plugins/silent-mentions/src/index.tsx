import { getModuleWithImportedPath } from '@valenced/discord/utils/modules/finders'
import { getModules } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { after, instead } from '@valenced/patcher'
import { findInReactFiber } from '@valenced/utils/react'
import { MentionButton } from './button'
import SettingsPage from './Settings'
import { idsFor } from './chat'
import { bind, DEFAULTS, settings } from './store'

/**
 * Silent Mentions: mentions are visible but nobody gets notified.
 * When sending, allowed_mentions is passed to Discord empty (the method bots and webhooks use).
 * Discord's sendMessage(channel, message, wait, options) sends options.allowedMentions to the server as is.
 */

/** Whether to suppress mention notifications for messages sent to this conversation */
function shouldSilence(channelId: unknown): boolean {
	if (typeof channelId !== 'string') return false
	const s = settings()
	if (s.always) return true
	if (!s.list.length) return false
	return idsFor(channelId).some(id => s.list.includes(id))
}

function withSilentMentions(options: any) {
	const s = settings()
	const prev = options?.allowedMentions
	// Notify the replied-to person as chosen (Discord notifies by default on replies)
	const repliedUser =
		s.replyPing === 'off' ? false : (prev?.replied_user ?? true)
	return {
		...(options ?? {}),
		allowedMentions: { parse: [], replied_user: repliedUser },
	}
}

// Must be the same element every time so it can be found and removed from the re-rendered tree
const button = <MentionButton key="yumistra-silent-mentions" />

function insertButton(tree: any, side: 'left' | 'right') {
	const node: any = findInReactFiber(tree, (n: any): n is any =>
		Array.isArray(n?.props?.children),
	)
	if (!node) return tree
	const children: any[] = node.props.children
	const i = children.indexOf(button)
	if (i !== -1) children.splice(i, 1)
	if (settings().button === side) {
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
									if (shouldSilence(args[0])) {
										// Options are the fourth argument. Empty slots are filled with Discord's default (true)
										const next = [...args]
										if (next.length < 3) next[2] = true
										next[3] = withSilentMentions(next[3])
										args = next
									}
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
