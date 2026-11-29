import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { BottomSheet } from '@valenced/externals/gorhom'
import { beforeJSX } from '@valenced/react/jsx-runtime'
import { instead } from '@valenced/patcher'
import { Design } from '@valenced/discord/design'
import { callNativeMethod } from '@valenced/modules/native'
import { createElement, useEffect, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, View } from 'react-native'

/**
 * Liquid Glass (test): OpenGlass UI (moekoelueker/open-glass-ui) 의 "liquid" 재질을 디스코드에 입힌다.
 *  - 유리를 깔 곳(지금은 아래에서 올라오는 창 전부)에 빈 배경 칸을 nativeID "ogui-glass:둥글기" 로 넣는다
 *  - 네이티브가 그 칸 뒤의 화면을 찍어 흐리게(blur), 채도 높이고(saturate), 어둡게(brightness) 그린 뒤
 *    색 한 겹, 빛 받는 쪽 테두리(rim), 안쪽 빛(lensing) 을 올린다 (OpenGlass 의 liquid 토큰 값 그대로)
 */

const NATIVE = 'yumistra.liquid-glass'
const native = (name: string, args: any[] = []) => Promise.resolve((callNativeMethod as any)(`${NATIVE}.${name}`, args))

type Material = 'clear' | 'regular' | 'frosted'
interface Settings {
    enabled: boolean
    material: Material
    sheets: boolean
    buttons: boolean
}
const DEFAULTS: Settings = { enabled: true, material: 'regular', sheets: true, buttons: true }

let storage: any
const settings = (): Settings => ({ ...DEFAULTS, ...(storage?.cache ?? {}) })
const sendConfig = () => native('config', [JSON.stringify(settings())]).catch(() => {})

/** 아래 창 배경: 빈 칸 하나 (네이티브가 유리를 그린다) */
function GlassSheetBackground(props: any) {
    const r = 24
    return createElement(View, {
        pointerEvents: 'none',
        nativeID: `ogui-glass:${r},${r},0,0`,
        style: [props?.style, StyleSheet.absoluteFill, { backgroundColor: 'transparent', borderTopLeftRadius: r, borderTopRightRadius: r, overflow: 'hidden' }],
    })
}

function patchSheets(cleanup: (...f: Array<() => void>) => void) {
    const lib: any = BottomSheet
    for (const type of new Set([lib?.default, lib?.BottomSheetModal].filter(Boolean)))
        cleanup(
            beforeJSX(type, (args: any[]) => {
                const s = settings()
                if (!s.enabled || !s.sheets || !args[1]) return args as any
                return [args[0], { ...args[1], backgroundComponent: GlassSheetBackground, backgroundStyle: { backgroundColor: 'transparent' } }, ...args.slice(2)] as any
            }) as any,
        )
}

/**
 * 버튼을 유리로: 디스코드의 버튼은 거의 다 RN Pressable 이다 (기본 버튼, 이모지 동그라미, 둥근 아이콘 버튼).
 * 색이 Pressable 이 아니라 안쪽 칸에 칠해진 버튼이 많아서 여기서는 판단하지 않는다.
 * 모든 Pressable 맨 뒤에 빈 칸(nativeID "ogui-glass-probe")만 넣고, 네이티브가 화면에 그려진 배경을 보고
 * 둥글고 색이 칠해진 버튼이면 유리로 바꾼다
 */
let jsProbes = 0
let patchState = 'not patched'

/**
 * Pressable 의 그리는 함수가 있는 곳: RN 버전에 따라
 *  - memo(forwardRef(fn)) 이면 forwardRef 의 render
 *  - memo(fn) (새 RN, ref 를 props 로 받는다) 이면 memo 의 type
 */
function pressTarget(): [any, string] | null {
    const P: any = Pressable
    if (typeof P?.type?.render === 'function') return [P.type, 'render']
    if (typeof P?.render === 'function') return [P, 'render']
    if (typeof P?.type === 'function') return [P, 'type']
    if (typeof P?.type?.type === 'function') return [P.type, 'type']
    return null
}

function patchButtons(cleanup: (...f: Array<() => void>) => void) {
    const t = pressTarget()
    if (!t) {
        const P: any = Pressable
        patchState = `Pressable not found (${typeof P}, type ${typeof P?.type}, $$typeof ${String(P?.$$typeof)})`
        return
    }
    patchState = `patched ${t[1]}`
    cleanup(
        instead(t[0], t[1], function (this: unknown, args: any[], orig: (...a: any[]) => any) {
            const props = args[0]
            const s = settings()
            if (!props || !s.enabled || !s.buttons) return orig.apply(this, args)
            try {
                const probe = createElement(View, {
                    key: 'ogui-glass-probe',
                    pointerEvents: 'none',
                    nativeID: 'ogui-glass-probe',
                    collapsable: false,
                    style: StyleSheet.absoluteFill,
                })
                jsProbes++
                const kids = props.children
                const children = typeof kids === 'function' ? (st: any) => [probe, kids(st)] : [probe, kids]
                return orig.apply(this, [{ ...props, children }, ...args.slice(1)])
            } catch {
                return orig.apply(this, args)
            }
        }) as any,
    )
}

function SettingsPage() {
    storage?.use?.()
    const s = settings()
    const { TableRowGroup, TableSwitchRow, TableRadioGroup, TableRadioRow, Text, Button } = Design as any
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
    const set = (p: Partial<Settings>) => {
        storage?.set?.({ ...settings(), ...p }, true)
        sendConfig()
    }
    return (
        <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 48, gap: 16 }}>
            <TableRowGroup>
                <TableSwitchRow label="Liquid glass" value={s.enabled} onValueChange={(v: boolean) => set({ enabled: v })} />
                <TableSwitchRow label="Sheets (menus, profiles)" value={s.sheets} onValueChange={(v: boolean) => set({ sheets: v })} />
                <TableSwitchRow label="Buttons" subLabel="Every rounded surface: buttons, cards, inputs, plugin screens" value={s.buttons} onValueChange={(v: boolean) => set({ buttons: v })} />
            </TableRowGroup>
            {TableRadioGroup && TableRadioRow ? (
                <TableRadioGroup title="Glass" value={s.material} onChange={(v: Material) => set({ material: v })}>
                    <TableRadioRow label="Clear" value="clear" />
                    <TableRadioRow label="Regular" value="regular" />
                    <TableRadioRow label="Frosted" value="frosted" />
                </TableRadioGroup>
            ) : null}
            <View style={{ gap: 4 }}>
                <Text variant="heading-sm/bold">Test status</Text>
                <Text variant="text-sm/medium" color="text-muted">
                    {`Android ${st.sdk ?? '?'}, ${st.mode || 'snapshot'}, blur ${st.blur ? 'on' : 'off (Android 12+ needed)'}, ${st.views ?? 0} glass view(s), ${st.frames ?? 0} backdrop frame(s), ${st.faded ?? 0} background(s) see-through, ${st.model ? `${st.modelGlass ?? 0} glass surface(s)` : `${st.buttons ?? 0} glass button(s)`}${st.surfaces ? `, surfaces: ${st.surfaces}` : ''}`}
                </Text>
                {Button ? (
                    <Button
                        size="sm"
                        variant="secondary"
                        text="Copy test log"
                        onPress={() => Clipboard.setString(`Liquid Glass\n${JSON.stringify({ ...st, js: { patchState, jsProbes } }, null, 1)}`)}
                    />
                ) : null}
                {st.error ? (
                    <Text variant="text-xs/medium" color="text-danger">
                        {String(st.error)}
                    </Text>
                ) : null}
            </View>
        </ScrollView>
    )
}

export default plugin({
    jsonStorage: { load: true, default: DEFAULTS },
    start({ cleanup, jsonStorage }: any) {
        storage = jsonStorage
        patchSheets(cleanup)
        // 네이티브가 모델 단계(리액트 네이티브가 배경색을 넣는 곳)에서 유리를 만들면 버튼마다 표시 칸을 넣을 필요가 없다
        let stopped = false
        cleanup(() => {
            stopped = true
        })
        native('status')
            .then(r => {
                const st = typeof r === 'string' ? JSON.parse(r) : (r ?? {})
                if (!stopped && !st.model) patchButtons(cleanup)
                if (st.model) patchState = 'model (native)'
            })
            .catch(() => !stopped && patchButtons(cleanup))
        sendConfig()
        const again = [1500, 5000].map(ms => setTimeout(sendConfig, ms))
        cleanup(() => again.forEach(clearTimeout))
    },
    SettingsComponent: SettingsPage,
} as any)
