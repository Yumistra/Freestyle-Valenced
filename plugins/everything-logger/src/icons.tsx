import TableRowAssetIcon from '@valenced/components/TableRowAssetIcon'
import { Design } from '@valenced/discord/design'
import { lookupGeneratedIconComponent } from '@valenced/utils/discord'

/**
 * Current Discord icons (the new design's vector icons), at the same size and color as Discord in table row icon slots.
 * Falls back to the old image icon if there's no new icon with that name.
 */
export function rowIcon(name: string) {
	const C: any = lookupGeneratedIconComponent(name as any)
	const TI = (Design as any)?.TableRow?.Icon
	if (C && TI) return <TI IconComponent={C} />
	if (C) return <C size="md" />
	return <TableRowAssetIcon name={name} />
}

/** Icon component (when passing size and color directly) */
export const iconComponent = (name: string): any =>
	lookupGeneratedIconComponent(name as any)
