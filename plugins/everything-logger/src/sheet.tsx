import { ActionSheetActionCreators } from '@valenced/discord/actions'
import { Design } from '@valenced/discord/design'
import { getModules } from '@valenced/modules/finders'
import { withName } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'
import { lookupGeneratedIconComponent } from '@valenced/utils/discord'
import { addTo, inList, nameOf, removeFrom } from './filters'
import { hideInChat, removeOne } from './logger'
import { logs } from './store'

/**
 * At the bottom of the message long-press menu, in a group separate from Discord's buttons, adds
 *  - "… (keep in logs)": removes only from chat (stays in View logs)
 *  - "… and delete log": removes from both chat and logs (same as Delete log in View logs)
 * Remove from chat for deleted messages, Clear edit history for edit history.
 *
 * The menu is drawn by LongPressMessageActionSheet. That component returns
 * <AnalyticsLocationProvider><ActionSheet>{groups}</ActionSheet></…> directly,
 * so we find the ActionSheet in its result and append our group to the end of its children.
 */

type El = {
	type?: unknown
	props?: { children?: unknown; showGradient?: unknown; [k: string]: unknown }
}

function icon(name: string) {
	const { ActionSheetRow } = Design as any
	const C =
		lookupGeneratedIconComponent(name as any) ??
		lookupGeneratedIconComponent('TrashIcon' as any)
	return <ActionSheetRow.Icon IconComponent={C} />
}

function done() {
	try {
		ActionSheetActionCreators.hideActionSheet()
	} catch {}
}

/** Add or remove the author from the blacklist */
function FilterRow({ author }: { author?: any }) {
	const { ActionSheetRow } = Design as any
	const uid = author?.id ? String(author.id) : undefined
	if (!uid) return null
	const blocked = inList('block', uid)
	const name =
		author.globalName ?? author.global_name ?? author.username ?? nameOf(uid)
	return (
		<ActionSheetRow
			icon={icon(blocked ? 'UserPlusIcon' : 'UserMinusIcon')}
			label={blocked ? `Log ${name} again` : `Stop logging ${name}`}
			onPress={() => {
				done()
				if (blocked) removeFrom('block', uid)
				else addTo('block', uid)
			}}
		/>
	)
}

function Actions({ id, author }: { id: string; author?: any; key?: string }) {
	const e = logs()[id]
	const { ActionSheetRow } = Design as any
	if (!e || e.h || (!e.d && !e.e?.length))
		return (
			<ActionSheetRow.Group>
				<FilterRow author={author} />
			</ActionSheetRow.Group>
		)
	const what = e.d ? 'Remove from chat' : 'Clear edit history'
	return (
		<ActionSheetRow.Group>
			<ActionSheetRow
				icon={icon(e.d ? 'EyeSlashIcon' : 'ClockXIcon')}
				label={what}
				onPress={() => {
					done()
					hideInChat(id)
				}}
			/>
			<ActionSheetRow
				icon={icon('TrashIcon')}
				label={`${what} and delete log`}
				variant="danger"
				onPress={() => {
					done()
					removeOne(id)
				}}
			/>
			<FilterRow author={author} />
		</ActionSheetRow.Group>
	)
}

function findSheet(node: unknown): El | undefined {
	if (!node || typeof node !== 'object') return
	if (Array.isArray(node)) {
		for (const c of node) {
			const f = findSheet(c)
			if (f) return f
		}
		return
	}
	const el = node as El
	if (!el.props) return
	let AS: unknown
	try {
		AS = (Design as any).ActionSheet
	} catch {}
	if ((AS && el.type === AS) || 'showGradient' in el.props) return el
	return findSheet(el.props.children)
}

export function patchSheet(cleanup: (...f: Array<() => void>) => void) {
	cleanup(
		getModules(
			withName('LongPressMessageActionSheet') as any,
			(mod: any) => {
				if (typeof mod?.default !== 'function') return
				cleanup(
					instead(
						mod,
						'default',
						function (this: unknown, args: any[], orig: (...a: any[]) => any) {
							const tree = orig.apply(this, args)
							try {
								const msg = args[0]?.message
								const id = msg?.id
								if (id && msg?.author?.id) {
									const sheet = findSheet(tree)
									if (sheet?.props) {
										const children = [sheet.props.children]
											.flat()
											.filter(Boolean)
										children.push(
											<Actions
												key="message-logger"
												id={String(id)}
												author={msg.author}
											/>,
										)
										sheet.props.children = children
									}
								}
							} catch {}
							return tree
						},
					),
				)
			},
			{ returnNamespace: true } as any,
		) as any,
	)
}
