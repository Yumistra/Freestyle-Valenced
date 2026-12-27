// Tests the Show Hidden Channels channel filter without Discord: runs the built index.js on a fake channel list.
// Usage: node scripts/build.mjs show-hidden-channels && node tests/show-hidden-channels.mjs
import { readFileSync } from 'node:fs'

let fails = 0
function check(name, got, want) {
	const ok = JSON.stringify(got) === JSON.stringify(want)
	console.log(
		`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `  got ${JSON.stringify(got)}`}`,
	)
	if (!ok) fails++
}
const tick = () => new Promise(r => setTimeout(r, 10))

const VIEW = 1n << 10n
const G = 'g1'
class Rec {
	constructor(id, type, name = '___hidden___') {
		Object.assign(this, { id, type, name, guild_id: G })
	}
	isObfuscated() {
		return this.name === '___hidden___'
	}
}
const channels = {}
for (const [id, type, name] of [
	['open', 0, 'open'],
	['openVoice', 2, 'openVoice'],
	['text', 0],
	['forum', 15],
	['emptyVoice', 2],
	['busyVoice', 2],
	['stage', 13],
])
	channels[id] = new Rec(id, type, name)
const voice = { busyVoice: { a: {} } }
const voiceListeners = new Set()

const Stores = {
	PermissionStore: {
		can: (p, ch) => BigInt(p) !== VIEW || ch.id.startsWith('open'),
	},
	VoiceStateStore: {
		getVoiceStatesForChannel: id => voice[id] ?? {},
		addChangeListener: f => voiceListeners.add(f),
		removeChangeListener: f => voiceListeners.delete(f),
	},
	ChannelStore: { getChannel: id => channels[id] },
	SelectedGuildStore: { getGuildId: () => G },
	ReadStateStore: { hasUnread: () => true },
}

// Fake channel list: like Discord, a channel shows when can(VIEW_CHANNEL) passes, and results are cached until clear()
class ChannelListChannelImpl {
	constructor(record) {
		this.record = record
		this.category = { guild: {} }
	}
	computeState() {
		return Stores.PermissionStore.can(VIEW, this.record)
	}
}
class ChannelListStates {
	lists = {}
	getGuild(id) {
		this.lists[id] ??= (() => {
			const all = Object.values(channels).map(
				c => new ChannelListChannelImpl(c),
			)
			const shown = all.filter(c => c.computeState()).map(c => c.record.id)
			return { shown, getSortedCategories: () => [{ channels: all }] }
		})()
		return this.lists[id]
	}
	clear() {
		this.lists = {}
	}
}
const listModule = {
	default: ChannelListStates,
	computeThreadIds() {},
	ChannelListSections: {},
}
const states = new ChannelListStates()
let emits = 0
Stores.ChannelListStore = {
	getGuild: id => states.getGuild(id),
	emitChange: () => emits++,
}
const query = {
	queryChannels: () =>
		Object.values(channels)
			.filter(c => Stores.PermissionStore.can(VIEW, c))
			.map(c => c.id),
}
const modules = [listModule, query]

const nothing = () => () => {}
globalThis.valenced = {
	react: { React: { useState: () => [], useEffect() {} }, ReactNative: {} },
	discord: {
		design: { Design: {} },
		flux: { Stores },
		actions: {},
		utils: { modules: { finders: { getModuleWithImportedPath: nothing } } },
	},
	modules: {
		finders: {
			lookupModule: f => modules.filter(f).slice(0, 1),
			getModules: (f, cb) => {
				modules.filter(f).forEach(cb)
				return () => {}
			},
			filters: {
				withProps:
					(...props) =>
					m =>
						props.every(p => p in m),
			},
		},
	},
	patcher: {
		instead: (obj, key, cb) => {
			const orig = obj[key]
			obj[key] = function (...args) {
				return cb.call(this, args, orig)
			}
			return () => {
				obj[key] = orig
			}
		},
	},
	utils: { discord: { lookupGeneratedIconComponent: () => null } },
	components: {},
	externals: {},
}
globalThis.plugin = def => def
const src = readFileSync(
	new URL('../plugins/show-hidden-channels/build/js/index.js', import.meta.url),
	'utf8',
)
const def = new Function(`return ${src}`)().default

async function run(cache) {
	const cleanups = []
	states.clear()
	def.start({
		cleanup: (...f) => cleanups.push(...f),
		jsonStorage: { cache, use() {}, set() {} },
	})
	await tick()
	return async () => {
		cleanups.reverse().forEach(f => f?.())
		await tick()
	}
}
const shown = () => states.getGuild(G).shown
const OPEN = ['open', 'openVoice']
const ALL = Object.keys(channels)

let stop = await run({ name: 'old settings, no filter saved' })
check('default shows every hidden channel', shown(), ALL)
check('default autocomplete', query.queryChannels(), ALL)
await stop()
check('off: only viewable channels', shown(), OPEN)

stop = await run({ channelFilter: 'voice' })
check('voice: voice and stage only', shown(), [
	...OPEN,
	'emptyVoice',
	'busyVoice',
	'stage',
])
check('voice: autocomplete follows', query.queryChannels(), [
	...OPEN,
	'emptyVoice',
	'busyVoice',
	'stage',
])
await stop()

stop = await run({ channelFilter: 'connected' })
check('connected: only with users', shown(), [...OPEN, 'busyVoice'])
const fire = async () => {
	voiceListeners.forEach(f => f())
	await tick()
}
emits = 0
voice.busyVoice.b = {}
await fire()
check('connected: second user does not rebuild', emits, 0)
voice.stage = { c: {} }
await fire()
check('connected: joining shows the channel', shown(), [
	...OPEN,
	'busyVoice',
	'stage',
])
delete voice.busyVoice
await fire()
check('connected: leaving hides the channel', shown(), [...OPEN, 'stage'])
await stop()
check('listener removed when turned off', voiceListeners.size, 0)

console.log(fails ? `${fails} failed` : 'all passed')
process.exit(fails ? 1 : 0)
