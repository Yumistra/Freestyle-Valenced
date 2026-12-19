import { useEffect, useRef, useState } from 'react'
import { Animated, Easing, Modal, PanResponder, Pressable, Text, Vibration, View } from 'react-native'

/**
 * 다이얼: 손잡이를 돌려 목소리를 고른다. 위쪽 270도 안에 목소리가 고르게 놓이고,
 * 돌리는 동안 가까운 목소리로 넘어갈 때마다 짧게 진동하고, 손을 떼면 그 자리에 딱 맞춰 선다.
 */

export interface DialVoice {
    id: string
    short: string
}

const SWEEP = 270
const START = -SWEEP / 2

export const angleOf = (i: number, n: number) => START + (n <= 1 ? 0 : (SWEEP * i) / (n - 1))

function nearest(angle: number, n: number) {
    let best = 0
    let bd = Infinity
    for (let i = 0; i < n; i++) {
        const d = Math.abs(angleOf(i, n) - angle)
        if (d < bd) {
            bd = d
            best = i
        }
    }
    return best
}

export function Dial({ voices, value, onChange, size = 260 }: { voices: DialVoice[]; value: string; onChange: (id: string) => void; size?: number }) {
    const n = voices.length
    const cur = Math.max(0, voices.findIndex(v => v.id === value))
    const rot = useRef(new Animated.Value(angleOf(cur, n))).current
    const [hot, setHot] = useState(cur)
    const hotRef = useRef(cur)
    const box = useRef<any>(null)
    const center = useRef({ x: 0, y: 0 })
    const live = useRef({ n, onChange, voices })
    live.current = { n, onChange, voices }

    // 바깥에서 목소리가 바뀌면 (통화 화면에서 바꾼 뒤 설정을 열었을 때 등) 손잡이도 그리로
    useEffect(() => {
        hotRef.current = cur
        setHot(cur)
        Animated.spring(rot, { toValue: angleOf(cur, n), useNativeDriver: true, friction: 7, tension: 80 }).start()
    }, [cur, n])

    const measure = () =>
        box.current?.measureInWindow?.((x: number, y: number, w: number, h: number) => {
            center.current = { x: x + w / 2, y: y + h / 2 }
        })

    const track = (px: number, py: number) => {
        const dx = px - center.current.x
        const dy = py - center.current.y
        // 위가 0도, 시계 방향이 + (아래쪽 빈 곳은 가까운 끝으로)
        let a = (Math.atan2(dx, -dy) * 180) / Math.PI
        a = Math.max(START, Math.min(-START, a))
        rot.setValue(a)
        const i = nearest(a, live.current.n)
        if (i !== hotRef.current) {
            hotRef.current = i
            setHot(i)
            Vibration.vibrate(8)
        }
    }

    const settle = () => {
        const i = hotRef.current
        Animated.spring(rot, { toValue: angleOf(i, live.current.n), useNativeDriver: true, friction: 6, tension: 120 }).start()
        const v = live.current.voices[i]
        if (v) live.current.onChange(v.id)
    }

    const pan = useRef(
        PanResponder.create({
            onStartShouldSetPanResponder: () => true,
            onMoveShouldSetPanResponder: () => true,
            onPanResponderTerminationRequest: () => false,
            onPanResponderGrant: e => {
                measure()
                track(e.nativeEvent.pageX, e.nativeEvent.pageY)
            },
            onPanResponderMove: e => track(e.nativeEvent.pageX, e.nativeEvent.pageY),
            onPanResponderRelease: settle,
            onPanResponderTerminate: settle,
        }),
    ).current

    const pad = 64
    const full = size + pad * 2
    const knob = size * 0.62
    const spin = rot.interpolate({ inputRange: [-360, 360], outputRange: ['-360deg', '360deg'] })

    return (
        <View style={{ width: full, height: full, alignSelf: 'center' }}>
            {voices.map((v, i) => {
                const a = (angleOf(i, n) * Math.PI) / 180
                const r = size / 2 + 26
                const x = full / 2 + Math.sin(a) * r
                const y = full / 2 - Math.cos(a) * r
                const on = i === hot
                return (
                    <Pressable
                        key={v.id}
                        onPress={() => {
                            hotRef.current = i
                            setHot(i)
                            Vibration.vibrate(8)
                            settle()
                        }}
                        style={{ position: 'absolute', left: x - 46, top: y - 14, width: 92, height: 28, alignItems: 'center', justifyContent: 'center' }}
                    >
                        <Text style={{ color: on ? '#ffffff' : 'rgba(255,255,255,0.45)', fontSize: on ? 15 : 13, fontWeight: on ? '700' : '500' }}>{v.short}</Text>
                    </Pressable>
                )
            })}
            <View
                ref={box}
                onLayout={measure}
                {...pan.panHandlers}
                style={{
                    position: 'absolute',
                    left: pad,
                    top: pad,
                    width: size,
                    height: size,
                    borderRadius: size / 2,
                    backgroundColor: 'rgba(255,255,255,0.06)',
                    borderWidth: 1,
                    borderColor: 'rgba(255,255,255,0.14)',
                    alignItems: 'center',
                    justifyContent: 'center',
                }}
            >
                {/* 눈금: 목소리마다 하나, 고른 것은 밝게 */}
                {voices.map((v, i) => (
                    <View
                        key={v.id}
                        pointerEvents="none"
                        style={{ position: 'absolute', width: size, height: size, alignItems: 'center', transform: [{ rotate: `${angleOf(i, n)}deg` }] }}
                    >
                        <View style={{ marginTop: 8, width: i === hot ? 4 : 2, height: i === hot ? 16 : 10, borderRadius: 2, backgroundColor: i === hot ? '#ffffff' : 'rgba(255,255,255,0.35)' }} />
                    </View>
                ))}
                {/* 손잡이 몸통은 가만히 두고 (정가운데), 표시 막대만 가운데를 축으로 돈다 */}
                <View
                    pointerEvents="none"
                    style={{
                        position: 'absolute',
                        left: (size - knob) / 2,
                        top: (size - knob) / 2,
                        width: knob,
                        height: knob,
                        borderRadius: knob / 2,
                        backgroundColor: '#2b2d31',
                        borderWidth: 1,
                        borderColor: 'rgba(255,255,255,0.18)',
                    }}
                />
                <Animated.View
                    pointerEvents="none"
                    style={{
                        position: 'absolute',
                        left: (size - knob) / 2,
                        top: (size - knob) / 2,
                        width: knob,
                        height: knob,
                        alignItems: 'center',
                        transform: [{ rotate: spin }],
                    }}
                >
                    <View style={{ marginTop: 10, width: 6, height: knob * 0.22, borderRadius: 3, backgroundColor: '#5865f2' }} />
                </Animated.View>
            </View>
        </View>
    )
}

/** 통화 아래 버튼 줄에 넣는 작은 다이얼 버튼. 누르면 다이얼이 뜬다 */
export function DialButton({ voices, value, onChange, extra }: { voices: DialVoice[]; value: string; onChange: (id: string) => void; extra?: any }) {
    const [open, setOpen] = useState(false)
    const n = voices.length
    const cur = Math.max(0, voices.findIndex(v => v.id === value))
    const fade = useRef(new Animated.Value(0)).current
    useEffect(() => {
        if (open) Animated.timing(fade, { toValue: 1, duration: 180, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start()
    }, [open])
    const close = () => Animated.timing(fade, { toValue: 0, duration: 140, useNativeDriver: true }).start(() => setOpen(false))
    const active = value !== 'off'
    return (
        <>
            <Pressable
                onPress={() => setOpen(true)}
                accessibilityLabel="Voice Changer"
                style={{
                    width: 56,
                    height: 56,
                    borderRadius: 28,
                    marginHorizontal: 6,
                    alignItems: 'center',
                    justifyContent: 'center',
                    backgroundColor: active ? '#5865f2' : 'rgba(255,255,255,0.08)',
                }}
            >
                <View style={{ width: 26, height: 26, borderRadius: 13, borderWidth: 2, borderColor: '#ffffff' }}>
                    <View style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, alignItems: 'center', transform: [{ rotate: `${angleOf(cur, n)}deg` }] }}>
                        <View style={{ marginTop: 1, width: 3, height: 8, borderRadius: 1.5, backgroundColor: '#ffffff' }} />
                    </View>
                </View>
            </Pressable>
            <Modal visible={open} transparent animationType="none" onRequestClose={close} statusBarTranslucent>
                <Animated.View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', opacity: fade, justifyContent: 'center' }}>
                    <Pressable style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 }} onPress={close} />
                    <View style={{ alignItems: 'center', gap: 4 }}>
                        <Text style={{ color: '#ffffff', fontSize: 18, fontWeight: '700' }}>Voice Changer</Text>
                        <Text style={{ color: 'rgba(255,255,255,0.6)', fontSize: 13, textAlign: 'center', paddingHorizontal: 24 }}>Turn the dial to change your voice</Text>
                        <Dial voices={voices} value={value} onChange={onChange} />
                        {extra ? <View style={{ alignSelf: 'stretch', marginHorizontal: 24, marginBottom: 12, padding: 14, borderRadius: 16, backgroundColor: 'rgba(20,20,24,0.85)' }}>{extra}</View> : null}
                        <Pressable onPress={close} style={{ paddingHorizontal: 28, paddingVertical: 10, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.12)' }}>
                            <Text style={{ color: '#ffffff', fontSize: 15, fontWeight: '600' }}>Done</Text>
                        </Pressable>
                    </View>
                </Animated.View>
            </Modal>
        </>
    )
}
