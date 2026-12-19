import { ToastActionCreators } from '@valenced/discord/actions'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { Design } from '@valenced/discord/design'
import { callNativeMethod } from '@valenced/modules/native'
import { getModuleWithImportedPath, lookupModuleWithImportedPath, waitForModuleWithImportedPath } from '@valenced/discord/utils/modules/finders'
import { instead } from '@valenced/patcher'
import { getModules, lookupModule, lookupModules } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { Children, cloneElement, createElement, isValidElement, useEffect, useState } from 'react'
import { NativeModules, ScrollView, View } from 'react-native'
import { Dial, DialButton } from './dial'

/**
 * Voice Changer (test): 음성 채널에서 내 마이크 소리를 바꾼다.
 * 소리를 바꾸는 건 네이티브(안드로이드)가 한다: 디스코드는 마이크를 안드로이드 AudioRecord 로 읽으므로
 * 읽은 직후의 소리를 그 자리에서 바꾼다. 여기(JS)는 고른 목소리를 저장하고 보낸다.
 */

const NATIVE = 'yumistra.voice-changer'
const native = (name: string, args: any[] = []) => Promise.resolve((callNativeMethod as any)(`${NATIVE}.${name}`, args))

const VOICES: Array<{ id: string; label: string; short: string }> = [
    { id: 'off', label: 'Off (your normal voice)', short: 'Off' },
    { id: 'girl', label: 'Girl voice', short: 'Girl' },
    { id: 'deep', label: 'Deep man voice', short: 'Deep' },
    { id: 'baby', label: 'Baby voice', short: 'Baby' },
    { id: 'mommy', label: 'Mommy voice', short: 'Mommy' },
    { id: 'l', label: 'L voice (Death Note)', short: 'L' },
    { id: 'bad', label: 'BAD VOICE (loud, cheap mic)', short: 'BAD' },
    { id: 'custom', label: 'Custom (your own pitch and tone)', short: 'Custom' },
    { id: 'learned', label: 'Learned voice (from a clip)', short: 'Learned' },
]

let storage: any
const voice = (): string => storage?.cache?.voice ?? 'off'
let toastSeq = 0
/** 디스코드 알림: open(키, { text }) (예전처럼 객체 하나만 넘기면 디스코드 알림 화면이 멈춘다) */
const toast = (text: string) => {
    try {
        ;(ToastActionCreators as any)?.open?.(`vc-${Date.now()}-${toastSeq++}`, { text })
    } catch {}
}
const customPitch = (): number => storage?.cache?.pitch ?? 6
const customTone = (): number => storage?.cache?.tone ?? 3
const send = () => native('set', [voice(), customPitch(), customTone()]).catch(() => {})

/** 직접 맞춤 한 줄: 빼기, 값, 더하기 (반음 단위) */
function Stepper({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) {
    const { Text, Button } = Design as any
    const set = (v: number) => onChange(Math.max(-12, Math.min(12, v)))
    return (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            <Text variant="text-md/semibold" style={{ flex: 1 }}>
                {label}
            </Text>
            <Button text="−" size="sm" variant="secondary" onPress={() => set(value - 1)} />
            <Text variant="text-md/bold" style={{ width: 44, textAlign: 'center' }}>
                {value > 0 ? `+${value}` : `${value}`}
            </Text>
            <Button text="+" size="sm" variant="secondary" onPress={() => set(value + 1)} />
        </View>
    )
}

/** 직접 맞춤 조절 (설정 화면과 통화 화면 다이얼 창에서 같이 쓴다) */
function CustomControls() {
    return (
        <View style={{ gap: 10 }}>
            <Stepper
                label="Pitch"
                value={customPitch()}
                onChange={v => {
                    storage?.set?.({ ...(storage?.cache ?? {}), pitch: v }, true)
                    send()
                }}
            />
            <Stepper
                label="Voice tone"
                value={customTone()}
                onChange={v => {
                    storage?.set?.({ ...(storage?.cache ?? {}), tone: v }, true)
                    send()
                }}
            />
        </View>
    )
}

/** 목소리 배우기: 바꾸고 싶은 목소리 파일 고르기, 내 목소리 녹음 */
function LearnControls() {
    const { Text, Button } = Design as any
    const [info, setInfo] = useState<any>({})
    const [busy, setBusy] = useState('')
    const parse = (r: any) => (typeof r === 'string' ? JSON.parse(r || '{}') : (r ?? {}))
    useEffect(() => {
        native('learnInfo')
            .then(r => setInfo(parse(r)))
            .catch(() => {})
    }, [])
    const done = (r: any) => {
        const o = parse(r)
        if (o.error) toast(o.error)
        else {
            setInfo(o)
            send()
        }
    }
    const pickClip = async () => {
        try {
            const picker: any = (NativeModules as any)?.RNDocumentPicker
            if (typeof picker?.pick !== 'function') return toast('No file picker')
            const res: any = await picker.pick({ type: ['audio/*', 'video/*'], allowMultiSelection: false, copyTo: 'cachesDirectory', mode: 'import' })
            const f = Array.isArray(res) ? res[0] : res
            const path = String(f?.fileCopyUri ?? '')
            if (!path) return
            setBusy('Learning the clip…')
            done(await native('learnTarget', [path]))
        } catch (e: any) {
            if (!String(e?.code ?? e?.message ?? e).includes('CANCEL')) toast(String(e?.message ?? e))
        } finally {
            setBusy('')
        }
    }
    const recordMe = async () => {
        setBusy('Recording, keep talking for 6 seconds…')
        try {
            done(await native('learnMe', [6]))
        } catch (e: any) {
            toast(String(e?.message ?? e))
        } finally {
            setBusy('')
        }
    }
    const line = busy
        ? busy
        : [
              info.targetHz ? `Clip ${info.targetHz} Hz` : 'No clip yet',
              info.meHz ? `you ${info.meHz} Hz` : 'your voice not recorded',
              info.pitch ? `pitch x${Number(info.pitch).toFixed(2)}, tone x${Number(info.tone).toFixed(2)}` : '',
          ]
              .filter(Boolean)
              .join(', ')
    return (
        <View style={{ gap: 10 }}>
            <Button text="Pick a voice clip" variant="secondary" disabled={!!busy} onPress={pickClip} />
            <Button text="Record my voice" variant="secondary" disabled={!!busy} onPress={recordMe} />
            <Text variant="text-sm/medium" color="text-muted">
                {line}
            </Text>
        </View>
    )
}

function SettingsPage() {
    storage?.use?.()
    const { Text, Button } = Design as any
    const [st, setSt] = useState<any>({})
    useEffect(() => {
        let alive = true
        const tick = () =>
            native('status')
                .then(r => alive && setSt(typeof r === 'string' ? JSON.parse(r) : (r ?? {})))
                .catch(() => {})
        tick()
        const t = setInterval(tick, 1000)
        return () => {
            alive = false
            clearInterval(t)
        }
    }, [])
    const pick = (id: string) => {
        storage?.set?.({ ...(storage?.cache ?? {}), voice: id }, true)
        send()
    }
    const cur = VOICES.find(v => v.id === voice()) ?? VOICES[0]
    return (
        <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 48, gap: 16 }}>
            <View style={{ alignItems: 'center', gap: 2 }}>
                <Text variant="heading-lg/bold">{cur.label}</Text>
                <Text variant="text-sm/medium" color="text-muted">
                    Turn the dial, or tap a name
                </Text>
            </View>
            <Dial voices={VOICES} value={voice()} onChange={pick} />
            {voice() === 'custom' ? <CustomControls /> : null}
            {voice() === 'learned' ? <LearnControls /> : null}
            <View style={{ gap: 4 }}>
                <Text variant="heading-sm/bold">Test status</Text>
                <Text variant="text-sm/medium" color="text-muted">
                    {st.reads
                        ? `Mic is being changed: ${st.processed ?? 0} of ${st.reads} reads, ${st.rate ?? '?'} Hz, ${st.channels ?? '?'} ch, format ${st.format ?? '?'}`
                        : st.hooked && !st.javaInputForced
                          ? 'Restart Discord once so the mic goes through the voice changer, then join a voice channel and talk.'
                          : st.hooked
                            ? 'Ready. Join a voice channel and talk to test it.'
                            : 'The mic hook is not on.'}
                </Text>
                {st.error ? (
                    <Text variant="text-xs/medium" color="text-danger">
                        {String(st.error)}
                    </Text>
                ) : null}
            </View>
            <Button
                size="md"
                variant="secondary"
                text="Copy test log"
                onPress={() => {
                    Clipboard.setString(`Voice Changer ${voice()}\n${JSON.stringify(st, null, 1)}\ncallButton ${JSON.stringify(barDiag)}\nvoiceMessage ${JSON.stringify(vmDiag)}`)
                    toast('Copied')
                }}
            />
        </ScrollView>
    )
}

/** 통화 화면 아래 버튼 줄의 다이얼 버튼 (고른 목소리가 바뀌면 다시 그린다) */
function CallDial() {
    storage?.use?.()
    return (
        <DialButton
            voices={VOICES}
            value={voice()}
            extra={voice() === 'custom' ? <CustomControls /> : null}
            onChange={id => {
                storage?.set?.({ ...(storage?.cache ?? {}), voice: id }, true)
                send()
            }}
        />
    )
}

/** 통화 화면 버튼 자리 진단 (테스트 로그에 같이 복사) */
const barDiag: any = { err: [] as string[], barFound: false, drawerFound: false, bar: false, drawer: false, barRenders: 0, drawerRenders: 0, injected: 0, lastShape: '' }
const FOCUSED = 'modules/video_calls/native/components/FocusedControlsBottomControls.tsx'
const wrapped = new WeakMap<any, any>()
/** 아래 버튼 줄 요소의 컴포넌트를 감싸서, 그린 결과에 다이얼 버튼을 넣는다 */
function wrapType(t: any): any {
    if (wrapped.has(t)) return wrapped.get(t)
    const fn = typeof t === 'function' && !t.prototype?.isReactComponent ? t : typeof t?.type === 'function' ? t.type : null
    if (!fn) return t
    const W = function VCBar(props: any) {
        const el = fn(props)
        try {
            const out = inject(el, 0)
            if (out && out !== el) barDiag.injected++
            else barDiag.lastShape = shape(el, 0)
            return out ?? el
        } catch {
            return el
        }
    }
    wrapped.set(t, W)
    return W
}
function shape(el: any, d: number): string {
    if (!isValidElement(el) || d > 4) return typeof el
    const t: any = el.type
    const n = typeof t === 'string' ? t : t?.displayName ?? t?.name ?? (t?.$$typeof ? String(t.$$typeof.description ?? 'obj') : '?')
    const k = Children.toArray((el.props as any)?.children)
    return `${n}(${k.map(c => shape(c, d + 1)).join(',')})`
}

function patchDrawer(cleanup: (...f: Array<() => void>) => void) {
    const patch = (mod: any) => {
        if (!mod || typeof mod.default !== 'function' || mod.__vcDrawer) return
        mod.__vcDrawer = true
        barDiag.drawer = true
        cleanup(
            instead(mod, 'default', function (this: unknown, args: any[], orig: (...a: any[]) => any) {
                barDiag.drawerRenders++
                try {
                    const p = args[0]
                    const ab = p?.actionBar
                    if (isValidElement(ab)) {
                        const W = wrapType(ab.type)
                        if (W !== ab.type) return orig.apply(this, [{ ...p, actionBar: createElement(W, { ...(ab.props as any), key: ab.key }) }, ...args.slice(1)])
                    }
                } catch {}
                return orig.apply(this, args)
            }) as any,
            () => {
                mod.__vcDrawer = false
            },
        )
    }
    // 이미 읽힌 파일이면 바로, 아직이면 (통화 화면은 처음 들어갈 때 읽힌다) 읽힐 때
    // 경로로 못 찾는 판도 있어서, 이 파일만 내보내는 이름으로도 찾는다
    try {
        const byProps = (lookupModule(withProps('FocusedControlsBottomDrawer') as any) as any)?.[0]
        if (byProps) {
            barDiag.drawerFound = 'props'
            whenReady(byProps, 'default', patch)
        }
    } catch (e) {
        barDiag.err.push(`lookup drawerFound: ${e}`)
    }
    try {
        keep(
            getModules(withProps('FocusedControlsBottomDrawer') as any, (x: any) => {
                barDiag.drawerFound = 'props-later'
                whenReady(x, 'default', patch)
            }),
        )
    } catch (e) {
        barDiag.err.push(`getModules drawerFound: ${e}`)
    }
    try {
        const now = (lookupModuleWithImportedPath(FOCUSED) as any)?.[0]
        if (now) {
            barDiag.drawerFound = 'lookup'
            whenReady(now, 'default', patch)
        }
    } catch (e) {
        barDiag.err.push(String(e))
    }
    try {
        keep(
            waitForModuleWithImportedPath(FOCUSED, (x: any) => {
                barDiag.drawerFound = 'wait'
                whenReady(x, 'default', patch)
            }) as any,
        )
    } catch (e) {
        barDiag.err.push(String(e))
    }
    try {
        keep(
            getModuleWithImportedPath(FOCUSED, (m: any) => {
                if (!m) return
                barDiag.drawerFound = 'get'
                whenReady(m, 'default', patch)
            }) as any,
        )
    } catch (e) {
        barDiag.err.push(String(e))
    }
}

/**
 * 디스코드는 파일을 다 읽었다는 신호를 내보낸 "뒤에" default 를 채운다. 그 신호 때 바로 보면 default 가 아직 비어 있어서
 * (0.3.3 까지 버튼이 안 붙던 이유) 채워질 때까지 잠깐씩 다시 본다
 */
const keepers: any[] = []
/** 함수일 때만 정리 목록에 (못 찾으면 아무것도 안 돌려주는 찾기 함수가 있다) */
function keep(f: any) {
    if (typeof f === 'function') keepers.push(f)
}

function whenReady(mod: any, key: string, go: (m: any) => void) {
    let n = 0
    const tick = () => {
        if (typeof mod?.[key] === 'function') return go(mod)
        if (typeof mod?.exports?.[key] === 'function') return go(mod.exports)
        if (n++ < 100) setTimeout(tick, n < 5 ? 0 : 100)
    }
    tick()
}

const ACTION_BAR = 'modules/video_calls/native/components/ChannelCallActionBar.tsx'

/** 통화 화면 아래 버튼 줄 (카메라, 화면 공유, 마이크, 사운드보드, 나가기) 에 다이얼 버튼을 하나 더 넣는다 */
/**
 * 바깥 감싸개 (분석용 Provider 등) 안으로 내려가 버튼이 3개 이상 나란히 든 줄을 찾고, 그 줄의 마지막 (나가기) 버튼 앞에 다이얼 버튼을 넣는다.
 * 예전에는 감싸개 바로 안에 넣어서 버튼 줄 밖 (시트에 가려지는 자리) 에 그려졌다
 */
function inject(el: any, depth: number): any {
    if (!isValidElement(el) || depth > 8) return null
    const ch = (el.props as any)?.children
    if (ch == null) return null
    const kids = Children.toArray(ch)
    const els = kids.filter(k => isValidElement(k))
    if (els.length >= 3) {
        if (kids.some((k: any) => k?.key === '.$vc-dial' || k?.key === 'vc-dial')) return el
        const at = kids.lastIndexOf(els[els.length - 1])
        kids.splice(at, 0, createElement(CallDial, { key: 'vc-dial' }))
        return cloneElement(el, undefined, ...kids)
    }
    for (let i = 0; i < kids.length; i++) {
        const r = inject(kids[i], depth + 1)
        if (r && r !== kids[i]) {
            kids[i] = r
            return cloneElement(el, undefined, ...kids)
        }
    }
    return null
}

const PANEL = 'modules/voice_panel/native/controls/useControlsButtons.tsx'

/** 버튼 목록 (어디에 들었든) 에서 나가기 버튼 바로 앞에 다이얼 버튼 칸을 넣는다 */
const dialCache = new WeakMap<any[], any[]>()
function addDialItem(list: any[]): any[] | null {
    // 원래 목록이 그대로면 같은 결과를 돌려준다 (매번 새 목록이면 쓸데없이 다시 그린다)
    const hit = dialCache.get(list)
    if (hit) return hit
    const made = makeDialList(list)
    if (made) dialCache.set(list, made)
    return made
}
function makeDialList(list: any[]): any[] | null {
    const at = list.findIndex(b => b && typeof b === 'object' && b.key === 'connected-disconnect')
    if (at < 0 || list.some(b => b?.key === 'vc-dial')) return null
    const ref = list.find(b => b?.type === 'icon-normal') ?? list[at]
    const item = { ...ref, key: 'vc-dial', type: 'icon-normal', render: function VCDialItem() { return createElement(CallDial, null) } }
    const out = [...list]
    out.splice(at, 0, item)
    // 줄 폭이 정해져 있어서 숫자 폭이면 전체를 조금씩 줄여 한 칸 자리를 만든다
    const nums = out.filter(b => typeof b?.width === 'number')
    if (nums.length === out.length) {
        const total = list.reduce((a, b) => a + b.width, 0)
        const k = total / (total + item.width)
        for (let i = 0; i < out.length; i++) out[i] = { ...out[i], width: out[i].width * k }
    }
    return out
}

function patchPanel(cleanup: (...f: Array<() => void>) => void) {
    const patch = (mod: any) => {
        // 이 파일은 훅을 default 로 내보낸다
        const key = typeof mod?.useControlsButtons === 'function' ? 'useControlsButtons' : 'default'
        if (!mod || typeof mod[key] !== 'function' || mod.__vcPanel) return
        mod.__vcPanel = true
        barDiag.panel = true
        cleanup(
            instead(mod, key, function (this: unknown, args: any[], orig: (...a: any[]) => any) {
                const res = orig.apply(this, args)
                barDiag.panelRenders = (barDiag.panelRenders ?? 0) + 1
                try {
                    if (Array.isArray(res)) {
                        const n = addDialItem(res)
                        if (n) {
                            barDiag.injected++
                            return n
                        }
                    } else if (res && typeof res === 'object') {
                        for (const k of Object.keys(res)) {
                            if (Array.isArray(res[k])) {
                                const n = addDialItem(res[k])
                                if (n) {
                                    barDiag.injected++
                                    return { ...res, [k]: n }
                                }
                            }
                        }
                        barDiag.lastShape = 'panel:' + Object.keys(res).join(',')
                    }
                } catch (e) {
                    barDiag.err.push(`panel: ${e}`)
                }
                return res
            }) as any,
            () => {
                mod.__vcPanel = false
            },
        )
    }
    try {
        const now = (lookupModuleWithImportedPath(PANEL) as any)?.[0] ?? (lookupModule(withProps('useControlsButtons') as any) as any)?.[0]
        if (now) {
            barDiag.panelFound = 'lookup'
            whenReady(now, 'default', patch)
        }
    } catch (e) {
        barDiag.err.push(`panel lookup: ${e}`)
    }
    try {
        keep(
            waitForModuleWithImportedPath(PANEL, (x: any) => {
                barDiag.panelFound = 'wait'
                whenReady(x, 'default', patch)
            }),
        )
    } catch (e) {
        barDiag.err.push(`panel wait: ${e}`)
    }
    try {
        keep(
            getModules(withProps('useControlsButtons') as any, (x: any) => {
                barDiag.panelFound = 'props-later'
                whenReady(x, 'default', patch)
            }),
        )
    } catch (e) {
        barDiag.err.push(`panel getModules: ${e}`)
    }
}

/** 음성 메시지: 녹음이 끝나 파일이 나오면, 디스코드가 그 파일을 쓰기 전에 목소리를 바꿔 덮어쓴다 */
const vmDiag: any = { found: false, stops: 0, last: null as any }
const engines = new WeakMap<object, any>()

function findPath(v: any): string | null {
    if (typeof v === 'string' && (v.startsWith('/') || v.startsWith('file://'))) return v
    if (v && typeof v === 'object') {
        for (const k of ['path', 'filePath', 'uri', 'file', 'fileUri']) if (typeof v[k] === 'string') return findPath(v[k])
    }
    return null
}

function wrapEngine(e: any): any {
    if (!e || (typeof e !== 'object' && typeof e !== 'function')) return e
    const hit = engines.get(e)
    if (hit) return hit
    const p = new Proxy(e, {
        get(t, k) {
            const v = t[k]
            if (k === 'stopLocalAudioRecording' && typeof v === 'function') {
                return (cb: any, ...rest: any[]) =>
                    v.call(
                        t,
                        (...out: any[]) => {
                            vmDiag.stops++
                            const path = out.map(findPath).find(Boolean)
                            vmDiag.last = { args: out.map(a => (typeof a === 'object' ? Object.keys(a ?? {}).join(',') : typeof a)), path }
                            const done = () => {
                                try {
                                    cb?.(...out)
                                } catch {}
                            }
                            if (!path || voice() === 'off') return done()
                            native('processFile', [path, voice()])
                                .then(r => {
                                    vmDiag.last.result = r
                                })
                                .catch(err => {
                                    vmDiag.last.result = String(err)
                                })
                                .finally(done)
                        },
                        ...rest,
                    )
            }
            return typeof v === 'function' ? v.bind(t) : v
        },
    })
    engines.set(e, p)
    return p
}

function patchVoiceMessages(cleanup: (...f: Array<() => void>) => void) {
    const patch = (mod: any) => {
        if (!mod || typeof mod.getVoiceEngine !== 'function' || mod.__vcVM) return
        mod.__vcVM = true
        vmDiag.found = true
        cleanup(
            instead(mod, 'getVoiceEngine', function (this: unknown, args: any[], orig: (...a: any[]) => any) {
                const e = orig.apply(this, args)
                try {
                    return wrapEngine(e)
                } catch {
                    return e
                }
            }) as any,
            () => {
                mod.__vcVM = false
            },
        )
    }
    try {
        for (const [m] of (lookupModules(withProps('getVoiceEngine') as any) as any) ?? []) patch(m)
    } catch (e) {
        barDiag.err.push(`vm lookup: ${e}`)
    }
    try {
        keep(getModules(withProps('getVoiceEngine') as any, (m: any) => patch(m), { max: 5 } as any))
    } catch (e) {
        barDiag.err.push(`vm getModules: ${e}`)
    }
}

function patchCallBar(cleanup: (...f: Array<() => void>) => void) {
    const patch = (mod: any) => {
        if (!mod || typeof mod.default !== 'function' || mod.__vcDial) return
        mod.__vcDial = true
        barDiag.bar = true
        cleanup(
            instead(mod, 'default', function (this: unknown, args: any[], orig: (...a: any[]) => any) {
                const el = orig.apply(this, args)
                barDiag.barRenders++
                try {
                    const out = inject(el, 0)
                    if (out && out !== el) barDiag.injected++
                    else barDiag.lastShape = shape(el, 0)
                    return out ?? el
                } catch {
                    return el
                }
            }) as any,
            () => {
                mod.__vcDial = false
            },
        )
    }
    // 이미 읽힌 파일이면 바로, 아직이면 (통화 화면은 처음 들어갈 때 읽힌다) 읽힐 때
    // 경로로 못 찾는 판도 있어서, 이 파일만 내보내는 이름으로도 찾는다
    try {
        const byProps = (lookupModule(withProps('useActionBarPrimaryButtons', 'ActionBarSecondButton') as any) as any)?.[0]
        if (byProps) {
            barDiag.barFound = 'props'
            whenReady(byProps, 'default', patch)
        }
    } catch (e) {
        barDiag.err.push(`lookup barFound: ${e}`)
    }
    try {
        keep(
            getModules(withProps('useActionBarPrimaryButtons', 'ActionBarSecondButton') as any, (x: any) => {
                barDiag.barFound = 'props-later'
                whenReady(x, 'default', patch)
            }),
        )
    } catch (e) {
        barDiag.err.push(`getModules barFound: ${e}`)
    }
    try {
        const now = (lookupModuleWithImportedPath(ACTION_BAR) as any)?.[0]
        if (now) {
            barDiag.barFound = 'lookup'
            whenReady(now, 'default', patch)
        }
    } catch (e) {
        barDiag.err.push(String(e))
    }
    try {
        keep(
            waitForModuleWithImportedPath(ACTION_BAR, (x: any) => {
                barDiag.barFound = 'wait'
                whenReady(x, 'default', patch)
            }) as any,
        )
    } catch (e) {
        barDiag.err.push(String(e))
    }
    try {
        keep(
            getModuleWithImportedPath(ACTION_BAR, (m: any) => {
                if (!m) return
                barDiag.barFound = 'get'
                whenReady(m, 'default', patch)
            }) as any,
        )
    } catch (e) {
        barDiag.err.push(String(e))
    }
}

export default plugin({
    jsonStorage: { load: true, default: { voice: 'off' } },
    start({ cleanup, jsonStorage }: any) {
        storage = jsonStorage
        send()
        try {
            patchCallBar(cleanup)
        } catch (e) {
            barDiag.err.push(String(e))
        }
        try {
            patchDrawer(cleanup)
        } catch {}
        try {
            patchVoiceMessages(cleanup)
        } catch {}
        try {
            patchPanel(cleanup)
        } catch (e) {
            barDiag.err.push(String(e))
        }
        // 저장된 설정을 읽어 오는 데 시간이 걸릴 수 있어서 조금 뒤에 한 번 더
        const again = [1500, 5000].map(ms => setTimeout(send, ms))
        cleanup(() => { keepers.splice(0).forEach(f => { try { f() } catch {} }) }, () => again.forEach(clearTimeout), () => native('set', ['off']).catch(() => {}))
    },
    SettingsComponent: SettingsPage,
} as any)
