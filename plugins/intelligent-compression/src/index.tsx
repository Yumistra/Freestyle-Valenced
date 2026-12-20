import TableRowAssetIcon from '@valenced/components/TableRowAssetIcon'
import { Design } from '@valenced/discord/design'
import { ToastActionCreators } from '@valenced/discord/actions'
import { onFluxEventDispatched, Stores } from '@valenced/discord/flux'
import { getModules } from '@valenced/modules/finders'
import { withName, withProps } from '@valenced/modules/finders/filters'
import { callNativeMethod } from '@valenced/modules/native'
import { instead } from '@valenced/patcher'
import { useEffect, useState } from 'react'
import { ScrollView } from 'react-native'

/**
 * Intelligent Compression
 *
 * All compression decisions and work happen in native code (Resolve.kt), which intercepts Discord's MediaManagerModule.resolveToMediaFilePath.
 * (In new Discord versions MediaManager is a TurboModule and can't be changed from JS)
 * JS only tells native code the current channel's upload limit (the larger of account and server boost) and the settings.
 */

const NS = 'yumistra.intelligent-compression'
const MB = 1024 * 1024
/** Discord free limit (20 MB since 2026-08, Discord's UploadLimits.FREE_UPLOAD_LIMIT_BYTES) */
const FREE_LIMIT = 20 * MB
/** Nitro limit (1 GB since 2026-10, Discord's MAX_PREMIUM_TIER_2_ATTACHMENT_SIZE_1GB) */
const NITRO_LIMIT = 1024 * MB

type Codec = 'avc' | 'hevc' | 'discord'
interface Settings {
	images: boolean
	videos: boolean
	codec: Codec
}
const DEFAULTS: Settings = { images: true, videos: true, codec: 'avc' }
const CODECS: Array<[Codec, string, string]> = [
	[
		'avc',
		'H.264 (recommended)',
		'Plays everywhere. Tuned for quality: High profile, smart resolution and frame rate.',
	],
	[
		'hevc',
		'H.265 / HEVC',
		'Best quality for the size. Some older phones and PCs may not play it.',
	],
	['discord', "Discord's encoder", 'Fastest, lowest quality.'],
]

let storage: any
const settings = (): Settings => ({ ...DEFAULTS, ...(storage?.cache ?? {}) })

const unwrap = (r: any) =>
	r && typeof r === 'object' && 'result' in r ? r.result : r
const fmt = (b: number) =>
	b >= MB
		? `${(b / MB).toFixed(b >= 100 * MB ? 0 : 1)} MB`
		: `${Math.max(1, Math.round(b / 1024))} KB`

let seq = 0
const toast = (text: string) => {
	try {
		ToastActionCreators.open(`intelligent-compression-${Date.now()}-${seq++}`, {
			text,
		})
	} catch {}
}

/** Notices left by native shown as Discord toasts */
async function pullToasts() {
	try {
		const list = JSON.parse(
			String(
				unwrap(await (callNativeMethod as any)(`${NS}.toasts`, [])) ?? '[]',
			),
		)
		if (Array.isArray(list)) for (const t of list) toast(String(t))
	} catch {}
}

/** Short upload failure reason */
function why(p: any) {
	const parts: string[] = []
	for (const k of ['reason', 'error', 'code', 'status', 'message']) {
		const v = p?.[k]
		if (v == null) continue
		parts.push(
			typeof v === 'object' ? JSON.stringify(v).slice(0, 80) : String(v),
		)
	}
	if (!parts.length) {
		// If there's no reason field, the whole response (minus ID-like fields)
		try {
			const o: any = {}
			for (const k of Object.keys(p ?? {}))
				if (!/id$|Id$|^type$/.test(k)) o[k] = p[k]
			parts.push(JSON.stringify(o).slice(0, 200))
		} catch {}
	}
	return parts.join(', ').slice(0, 220)
}

// ── Upload limit ───────────────────────────────────────────────────────────────
/** maxFileSize(guildId): the larger of account (Nitro) and server boost. getUserMaxFileSize(user): account only */
const guildLimitFns: Array<(guildId?: string) => number> = []
const userLimitFns: Array<(user: any) => number> = []
/** getEffectiveUploadLimit(x) = max(base minimum limit, x). To match Discord's upload check exactly */
const effectiveFns: Array<(v: number) => number> = []

/** Where the limit came from: discord = Discord's own function, estimate = computed directly because that function isn't loaded yet */
let limitSource: 'discord' | 'estimate' = 'estimate'

/**
 * Discord's limit functions load the first time the upload screen opens (they can't be found before that).
 * Until then, compute it directly with the same rules as Discord: the larger of account (Nitro tier) and server boost
 */
function estimateLimit(guildId?: string): number {
	const s: any = Stores
	let user = FREE_LIMIT
	try {
		const t = s.UserStore?.getCurrentUser?.()?.premiumType
		if (t === 2)
			user = NITRO_LIMIT // Nitro
		else if (t === 1 || t === 3) user = 50 * MB // Nitro Classic, Nitro Basic
	} catch {}
	let guild = 0
	try {
		const tier = guildId
			? s.GuildStore?.getGuild?.(guildId)?.premiumTier
			: undefined
		if (tier === 2) guild = 50 * MB
		else if (typeof tier === 'number' && tier >= 3) guild = 100 * MB
	} catch {}
	return Math.max(user, guild)
}

function uploadLimit(): number {
	const s: any = Stores
	let guildId: string | undefined
	try {
		const ch = s.SelectedChannelStore?.getChannelId?.()
		guildId = ch
			? (s.ChannelStore?.getChannel?.(ch)?.guild_id ?? undefined)
			: undefined
	} catch {}
	if (!guildLimitFns.length && !userLimitFns.length) {
		limitSource = 'estimate'
		return estimateLimit(guildId)
	}
	limitSource = 'discord'
	let best = 0
	for (const f of guildLimitFns) {
		try {
			const v = f(guildId)
			if (typeof v === 'number' && v > best) best = v
		} catch {}
	}
	if (!best) {
		for (const f of userLimitFns) {
			try {
				const v = f(s.UserStore?.getCurrentUser?.())
				if (typeof v === 'number' && v > best) best = v
			} catch {}
		}
	}
	// Discord's upload check (getMaxFileSize) wraps this once more in getEffectiveUploadLimit (base minimum limit).
	// That function is max(FREE_UPLOAD_LIMIT_BYTES, x), but its module may not be loaded yet, so the same is done directly
	if (best < FREE_LIMIT) best = FREE_LIMIT
	for (const f of effectiveFns) {
		try {
			const v = f(best)
			if (typeof v === 'number' && v > best) best = v
		} catch {}
	}
	return best > 0 ? best : FREE_LIMIT
}

/** Where native intercepted ("resolveToMediaFilePath, compressVideo") or an error. Empty string without native */
let nativeStatus = ''
let lastUploadError = ''
/** Discord's "check only the post-compression size" switch: whether found, and how many times called */
const flag = { found: false, calls: 0 }
let nativeError = ''

async function push() {
	const s = settings()
	try {
		nativeStatus = String(
			unwrap(
				await (callNativeMethod as any)(`${NS}.config`, [
					uploadLimit(),
					s.images,
					s.videos,
					s.codec,
				]),
			) ?? '',
		)
		nativeError = ''
	} catch (e: any) {
		nativeError = String(e?.message ?? e)
	}
}

function SettingsPage({ api }: { api?: any }) {
	if (api?.jsonStorage) storage = api.jsonStorage
	storage?.use?.()
	const s = settings()
	const [, force] = useState(0)
	useEffect(() => {
		push().then(() => force(n => n + 1))
	}, [s.images, s.videos, s.codec])
	const {
		Stack,
		TableRowGroup,
		TableSwitchRow,
		TableRow,
		TableRadioGroup,
		TableRadioRow,
	} = Design as any
	const set = (patch: Partial<Settings>) =>
		storage?.set({ ...settings(), ...patch }, true)
	let limit = FREE_LIMIT
	try {
		limit = uploadLimit()
	} catch {}
	let diag: any = {}
	try {
		diag = JSON.parse(nativeStatus)
	} catch {}
	const ready =
		!nativeError &&
		/resolveToMediaFilePath/.test(String(diag.hooked ?? '')) &&
		!/not found|error/.test(String(diag.hooked ?? ''))
	return (
		<ScrollView
			style={{ flex: 1 }}
			contentContainerStyle={{ padding: 16, paddingBottom: 48 }}
		>
			<Stack spacing={24}>
				<TableRowGroup title="Compress only when needed">
					<TableSwitchRow
						icon={<TableRowAssetIcon name="ImageIcon" />}
						label="Images"
						value={s.images}
						onValueChange={(images: boolean) => set({ images })}
					/>
					<TableSwitchRow
						icon={<TableRowAssetIcon name="VideoIcon" />}
						label="Videos"
						value={s.videos}
						onValueChange={(videos: boolean) => set({ videos })}
					/>
				</TableRowGroup>
				<TableRadioGroup
					title="Video encoder (when compressing)"
					defaultValue={s.codec}
					onChange={(codec: Codec) => set({ codec })}
				>
					{CODECS.map(([value, label]) => (
						<TableRadioRow key={value} label={label} value={value} />
					))}
				</TableRadioGroup>
				<TableRowGroup title="Upload limit">
					<TableRow
						label={`${fmt(limit)} here`}
						subLabel={
							!ready
								? 'Not active yet, fully close and reopen Discord.'
								: limitSource === 'discord'
									? "From Discord's own upload check"
									: "Estimated from your Nitro and the server's boosts until Discord's upload check loads"
						}
					/>
				</TableRowGroup>
				<TableRowGroup title="Diagnostics">
					<TableRow
						label={`Native: ${ready ? 'active' : 'not active'}, size check switch: ${flag.found ? `on (${flag.calls})` : 'not found'}`}
						subLabel={`${diag.calls ?? 0} file(s) handled${diag.last ? `, last: ${diag.last}` : ''}${lastUploadError ? `, ${lastUploadError}` : ''}${nativeError ? `, ${nativeError}` : ''}`}
					/>
					<TableRow
						label={`Rust: ${!diag.rust ? 'unknown' : /not loaded/.test(String(diag.rust)) ? 'loading' : /fallback/.test(String(diag.rust)) ? 'not used (Kotlin fallback)' : 'active'}`}
						subLabel={`${diag.rust ?? 'Loads when the first file is compressed'}${diag.rustError ? `, last error: ${diag.rustError}` : ''}`}
					/>
				</TableRowGroup>
			</Stack>
		</ScrollView>
	)
}

export default plugin({
	jsonStorage: { load: true, default: DEFAULTS },
	start({ cleanup, jsonStorage }: any) {
		storage = jsonStorage
		cleanup(
			getModules(withProps('maxFileSize') as any, (mod: any) => {
				if (typeof mod?.maxFileSize === 'function') {
					guildLimitFns.push(mod.maxFileSize.bind(mod))
					push()
				}
			}) as any,
			getModules(withProps('getUserMaxFileSize') as any, (mod: any) => {
				if (typeof mod?.getUserMaxFileSize === 'function') {
					userLimitFns.push(mod.getUserMaxFileSize.bind(mod))
					push()
				}
			}) as any,
			getModules(withProps('getEffectiveUploadLimit') as any, (mod: any) => {
				if (typeof mod?.getEffectiveUploadLimit === 'function') {
					effectiveFns.push(mod.getEffectiveUploadLimit.bind(mod))
					push()
				}
			}) as any,
			() => {
				effectiveFns.length = 0
				guildLimitFns.length = 0
				userLimitFns.length = 0
			},
		)
		// Discord also checks the limit against the original size before compressing and shows a "file too large" dialog.
		// Turn on Discord's own experiment flag (check only the post-compression size) so only the reduced size is checked
		cleanup(
			getModules(
				withProps('shouldCheckUploadSizeOnlyAfterCompression') as any,
				(mod: any) => {
					if (
						typeof mod?.shouldCheckUploadSizeOnlyAfterCompression !== 'function'
					)
						return
					try {
						const before = mod.shouldCheckUploadSizeOnlyAfterCompression
						cleanup(
							instead(mod, 'shouldCheckUploadSizeOnlyAfterCompression', () => {
								flag.calls++
								return settings().images || settings().videos
							}),
						)
						if (mod.shouldCheckUploadSizeOnlyAfterCompression !== before)
							flag.found = true
					} catch {}
				},
			) as any,
		)
		// Whenever the channel changes (limits differ per server), and periodically
		const s: any = Stores
		const onChange = () => {
			push()
		}
		try {
			s.SelectedChannelStore?.addChangeListener?.(onChange)
			cleanup(() => s.SelectedChannelStore?.removeChangeListener?.(onChange))
		} catch {}
		const timer = setInterval(onChange, 15_000)
		cleanup(() => clearInterval(timer))
		// Compression result/rejection/error notices (native → Discord toast)
		const toastTimer = setInterval(pullToasts, 700)
		cleanup(() => clearInterval(toastTimer))
		// Attachment upload error codes (before Discord reports them as a send failure)
		const record = (where: string, a: any) => {
			try {
				const code = a?.code ?? a?.body?.code ?? a?.status
				const reason = a?.reason ?? a?.body?.message ?? a?.message
				// Only kept in settings Diagnostics (no toast)
				lastUploadError =
					`${where}: code ${JSON.stringify(code)} ${reason == null ? '' : JSON.stringify(reason).slice(0, 600)}`.trim()
			} catch {}
		}
		cleanup(
			getModules(
				withProps('handleUploadMessageAttachmentsErrors') as any,
				(mod: any) => {
					if (typeof mod?.handleUploadMessageAttachmentsErrors !== 'function')
						return
					try {
						cleanup(
							instead(
								mod,
								'handleUploadMessageAttachmentsErrors',
								function (this: any, args: any[], orig: (...a: any[]) => any) {
									record('attachment', args[0])
									return orig.apply(this, args)
								},
							),
						)
					} catch {}
				},
			) as any,
			getModules(withName('CloudUpload') as any, (cls: any) =>
				patchUpload(cls?.prototype),
			) as any,
			getModules(withProps('CloudUpload') as any, (mod: any) =>
				patchUpload(mod?.CloudUpload?.prototype),
			) as any,
		)
		function patchUpload(proto: any) {
			if (!proto || proto.__icPatched) return
			proto.__icPatched = true
			for (const name of ['handleError', '_handleError']) {
				if (typeof proto[name] !== 'function') continue
				try {
					cleanup(
						instead(
							proto,
							name,
							function (this: any, args: any[], orig: (...a: any[]) => any) {
								try {
									const a = args[0]
									const info = `size ${this?.currentSize ?? '?'} pre ${this?.preCompressionSize ?? '?'} file ${String(this?.item?.file?.uri ?? this?.item?.uri ?? '').slice(-40)}`
									record(
										`upload.${name}`,
										typeof a === 'object'
											? {
													...a,
													reason: `${JSON.stringify(a?.reason ?? a?.message ?? a)}, ${info}`,
												}
											: { code: a, reason: info },
									)
								} catch {}
								return orig.apply(this, args)
							},
						),
					)
				} catch {}
			}
		}
		cleanup(
			getModules(withProps('CloudUploadDisabled__') as any, (mod: any) => {
				const proto = mod?.CloudUpload?.prototype
				if (typeof proto?.handleError !== 'function') return
				try {
					cleanup(
						instead(
							proto,
							'handleError',
							function (this: any, args: any[], orig: (...a: any[]) => any) {
								record(
									'upload',
									typeof args[0] === 'object' ? args[0] : { code: args[0] },
								)
								return orig.apply(this, args)
							},
						),
					)
				} catch {}
			}) as any,
		)
		// Show the reason when an upload fails (for diagnosing)
		for (const type of ['UPLOAD_FAIL', 'UPLOAD_FAILED']) {
			try {
				cleanup(
					onFluxEventDispatched(type as any, (p: any) => {
						try {
							const r = why(p)
							lastUploadError = `${type}${r ? `: ${r}` : ''}`
						} catch {}
						return p
					}) as any,
				)
			} catch {}
		}
		push()
	},
	SettingsComponent: SettingsPage,
} as any)
