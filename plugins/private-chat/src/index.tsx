import { ActionSheetActionCreators, ToastActionCreators } from '@valenced/discord/actions'
import { Design } from '@valenced/discord/design'
import { onFluxEventDispatched, Stores } from '@valenced/discord/flux'
import { callNativeMethod } from '@valenced/modules/native'
import { getModules, lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'
import Page from '@valenced/components/Page'
import { useEffect, useRef, useState } from 'react'
import { Alert, FlatList, KeyboardAvoidingView, Modal, Pressable, TextInput, View } from 'react-native'
import {
    checkPublicKey,
    controlSender,
    hex,
    identityFromSecret,
    MAX_TEXT_BYTES,
    messageSid,
    nacl,
    openControl,
    openMessage,
    PREFIX,
    safetyNumber,
    sealControl,
    sealMessage,
    sessionKeys,
    staticKey,
    unb64,
    unhex,
    b64,
    type Control,
    type Identity,
    type SessionKeys,
} from './crypto'

/**
 * Private Chat: 1:1 DM 에서 종단간 암호화 대화.
 *
 * 처음 한 번: /private-pair 로 서로 신원 공개키를 주고받고, 설정에서 안전 번호를 디스코드 밖에서 맞춰 본 뒤 "Verified" 로 표시.
 * 대화: /private-start 로 요청, 상대가 수락하면 양쪽에서 새 대화 열쇠를 만들고 비밀 대화 화면이 열린다.
 *   /private-open 으로 다시 열기, /private-stop 으로 끝내기 (열쇠를 지운다).
 * 디스코드 채팅에는 알아볼 수 없는 글자만 남는다. 풀린 글은 이 화면 (메모리) 에만 있고 디스코드 저장소에는 들어가지 않는다.
 */

const NATIVE = 'yumistra.private-chat'
const native = (name: string, args: any[] = []) => Promise.resolve((callNativeMethod as any)(`${NATIVE}.${name}`, args))
const randomBytes = async (n: number) => unhex(String(await native('random', [n])))

const S = () => Stores as any
const me = (): string | undefined => S().UserStore?.getCurrentUser?.()?.id
const userName = (id: string) => {
    const u = S().UserStore?.getUser?.(id)
    return u?.globalName ?? u?.global_name ?? u?.username ?? id
}
let toastSeq = 0
/** 디스코드 알림: open(키, { text }) (예전처럼 객체 하나만 넘기면 디스코드 알림 화면이 멈춘다) */
const toast = (text: string) => {
    try {
        ;(ToastActionCreators as any)?.open?.(`pc-${Date.now()}-${toastSeq++}`, { text })
    } catch {}
}

/** 1:1 DM 의 상대 (그룹 DM, 서버 채널은 안 된다) */
function peerOf(channelId: string): string | null {
    const ch = S().ChannelStore?.getChannel?.(channelId)
    if (!ch || ch.type !== 1) return null
    const r = ch.recipients ?? ch.rawRecipients?.map((x: any) => x.id) ?? []
    const id = typeof r[0] === 'string' ? r[0] : r[0]?.id
    return id && id !== me() ? id : null
}

// ── 저장 (공개 정보만: 상대 공개키, 확인 여부) ─────────────────────────
interface Contact {
    pub: string
    verified: boolean
    /** 상대 열쇠가 바뀌었다는 hello 를 받았지만 아직 받아들이지 않은 새 열쇠 */
    changed?: string
}
let storage: any
const contacts = (): Record<string, Contact> => storage?.cache?.contacts ?? {}
function setContact(id: string, c: Contact | null) {
    const all = { ...contacts() }
    if (c) all[id] = c
    else delete all[id]
    storage?.set?.({ ...(storage?.cache ?? {}), contacts: all }, true)
    emit()
}

// ── 신원 ────────────────────────────────────────────────────────────────
let identity: Identity | null = null
let identityOf = ''
async function myIdentity(): Promise<Identity> {
    const id = me()
    if (!id) throw new Error('Not logged in yet.')
    if (identity && identityOf === id) return identity
    identity = identityFromSecret(String(await native('identity', [id])))
    identityOf = id
    return identity
}

// ── 대화 상태 (메모리에만) ───────────────────────────────────────────────
interface Line {
    own: boolean
    text: string
    at: number
}
interface Session {
    sid: string
    peer: string
    keys: SessionKeys
    sendCtr: number
    recvCtr: number
    lines: Line[]
}
/** 내가 보낸 요청 (수락 기다림) */
interface Outgoing {
    sid: string
    peer: string
    eSecret: Uint8Array
    epk: Uint8Array
    expires: number
}
/** 받은 요청 */
interface Incoming {
    sid: string
    peer: string
    epk: Uint8Array
    expires: number
}
const sessions = new Map<string, Session>()
const outgoing = new Map<string, Outgoing>()
const incoming = new Map<string, Incoming>()
/** 이미 처리한 신호 (같은 신호를 다시 보내는 공격을 막는다) */
const seenControl = new Set<string>()
const INVITE_MS = 3 * 60_000
const CONTROL_MAX_AGE = 10 * 60_000

const listeners = new Set<() => void>()
const emit = () => listeners.forEach(f => f())
function useTick() {
    const [, set] = useState(0)
    useEffect(() => {
        const f = () => set(n => n + 1)
        listeners.add(f)
        return () => void listeners.delete(f)
    }, [])
}

function wipeSession(channelId: string) {
    const s = sessions.get(channelId)
    if (s) {
        s.keys.send.fill(0)
        s.keys.recv.fill(0)
        s.lines.length = 0
        sessions.delete(channelId)
    }
    const o = outgoing.get(channelId)
    if (o) {
        o.eSecret.fill(0)
        outgoing.delete(channelId)
    }
    incoming.delete(channelId)
    emit()
}

// ── 디스코드로 보내기 ───────────────────────────────────────────────────
let actions: any
let originalSend: ((...a: any[]) => any) | null = null
async function sendRaw(channelId: string, content: string) {
    actions ??= (lookupModule(withProps('sendMessage', 'receiveMessage') as any) as any)?.[0]
    const send = originalSend ?? actions?.sendMessage
    if (typeof send !== 'function') throw new Error('Could not send messages.')
    // 넷째 인자 (보내기 설정) 가 없으면 디스코드가 options.nonce 를 읽다 멈춘다
    await send.call(actions, channelId, { content, tts: false, invalidEmojis: [], validNonShortcutEmojis: [] }, undefined, {})
}

async function contactKey(peer: string): Promise<{ me: Identity; peerPub: Uint8Array; stat: Uint8Array }> {
    const c = contacts()[peer]
    if (!c) throw new Error(`Pair with ${userName(peer)} first: type /private-pair in your DM.`)
    const mine = await myIdentity()
    const peerPub = unhex(c.pub)
    return { me: mine, peerPub, stat: staticKey(mine, peerPub) }
}

async function sendControl(channelId: string, peer: string, c: Omit<Control, 'v' | 'from' | 'to' | 'ch' | 'ts'>) {
    const { stat, me: mine } = await contactKey(peer)
    try {
        const wire = sealControl(stat, mine.publicKey, { v: 1, from: me()!, to: peer, ch: channelId, ts: Date.now(), ...c } as Control, await randomBytes(24))
        await sendRaw(channelId, wire)
    } finally {
        stat.fill(0)
    }
}

// ── 짝 맺기 ─────────────────────────────────────────────────────────────
const helloAnswered = new Set<string>()
async function sendHello(channelId: string) {
    helloAnswered.add(channelId)
    const mine = await myIdentity()
    await sendRaw(channelId, PREFIX.hello + b64(mine.publicKey))
}

async function onHello(channelId: string, author: string, wire: string) {
    if (author === me()) return
    if (peerOf(channelId) !== author) return
    const mine = await myIdentity()
    let pub: Uint8Array
    try {
        pub = unb64(wire.slice(PREFIX.hello.length))
        checkPublicKey(mine, pub)
    } catch {
        return
    }
    const key = hex(pub)
    const c = contacts()[author]
    if (!c) {
        setContact(author, { pub: key, verified: false })
        toast(`Paired with ${userName(author)}. Compare the safety number in Private Chat settings.`)
    } else if (c.pub !== key) {
        // 열쇠가 바뀌었다: 폰을 바꿨거나, 누가 끼어들었거나. 바로 바꾸지 않고 물어본다
        setContact(author, { ...c, changed: key })
        Alert.alert('Private Chat', `${userName(author)}'s key changed. This happens when they reinstall or use a new phone, or when someone is trying to listen in. Check it in Private Chat settings before you trust it.`)
        return
    }
    // 상대가 내 열쇠를 아직 모르면 한 번 답한다
    if (!helloAnswered.has(channelId)) {
        helloAnswered.add(channelId)
        await sendHello(channelId).catch(() => {})
    }
}

// ── 대화 시작, 수락, 끝 ─────────────────────────────────────────────────
async function startOrAccept(channelId: string) {
    const peer = peerOf(channelId)
    if (!peer) return toast('Private Chat only works in one-to-one DMs.')
    if (sessions.has(channelId)) return openView(channelId)
    const inv = incoming.get(channelId)
    if (inv && inv.expires > Date.now()) return accept(channelId)
    const c = contacts()[peer]
    if (!c) {
        // 상대 열쇠를 아직 모르면 내 열쇠부터 보내고, 상대가 답하면 다시 시작하게 한다
        await sendHello(channelId)
        return toast('Sent your key. Run /private-start again once they have Private Chat and their key arrives.')
    }
    const kp = nacl.box.keyPair.fromSecretKey(await randomBytes(32))
    const sid = hex(await randomBytes(16))
    outgoing.get(channelId)?.eSecret.fill(0)
    outgoing.set(channelId, { sid, peer, eSecret: kp.secretKey, epk: kp.publicKey, expires: Date.now() + INVITE_MS })
    await sendControl(channelId, peer, { t: 'offer', sid, epk: b64(kp.publicKey) })
    toast(`Asked ${userName(peer)} to start a private chat.`)
    emit()
}

async function accept(channelId: string) {
    const inv = incoming.get(channelId)
    if (!inv || inv.expires < Date.now()) return toast('The request expired. Ask them to start again.')
    incoming.delete(channelId)
    const { stat } = await contactKey(inv.peer)
    const kp = nacl.box.keyPair.fromSecretKey(await randomBytes(32))
    try {
        const keys = sessionKeys(kp.secretKey, inv.epk, stat, {
            sid: inv.sid,
            ch: channelId,
            initiator: inv.peer,
            responder: me()!,
            iEpk: inv.epk,
            rEpk: kp.publicKey,
            iAmInitiator: false,
        })
        await sendControl(channelId, inv.peer, { t: 'accept', sid: inv.sid, epk: b64(kp.publicKey) })
        sessions.set(channelId, { sid: inv.sid, peer: inv.peer, keys, sendCtr: 0, recvCtr: 0, lines: [] })
        openView(channelId)
    } finally {
        kp.secretKey.fill(0)
        stat.fill(0)
        emit()
    }
}

async function stop(channelId: string, tell = true) {
    const s = sessions.get(channelId)
    const o = outgoing.get(channelId)
    const peer = s?.peer ?? o?.peer ?? peerOf(channelId)
    const sid = s?.sid ?? o?.sid
    wipeSession(channelId)
    closeView()
    if (tell && peer && sid) await sendControl(channelId, peer, { t: 'stop', sid }).catch(() => {})
    toast('Private chat ended, the keys are erased.')
}

async function onControl(channelId: string, author: string, wire: string) {
    if (author === me()) return
    const peer = peerOf(channelId)
    if (peer !== author) return
    // 아직 짝을 안 맺었으면 신호에 실린 공개키로 맺는다 (확인 전 상태). 이미 다른 열쇠를 알고 있으면 바꾸지 않는다
    const sender = controlSender(wire)
    if (!sender) return
    const known = contacts()[peer]
    if (!known) {
        try {
            checkPublicKey(await myIdentity(), sender)
        } catch {
            return
        }
        setContact(peer, { pub: hex(sender), verified: false })
    } else if (known.pub !== hex(sender)) {
        if (known.changed !== hex(sender)) {
            setContact(peer, { ...known, changed: hex(sender) })
            Alert.alert('Private Chat', `${userName(peer)}'s key changed. Check it in Private Chat settings before you trust it.`)
        }
        return
    }
    const { stat } = await contactKey(peer)
    let c: Control | null
    try {
        c = openControl(stat, wire)
    } finally {
        stat.fill(0)
    }
    // 보낸 사람, 받는 사람, 채널이 맞고 오래되지 않은 신호만
    if (!c || c.from !== author || c.to !== me() || c.ch !== channelId || Math.abs(Date.now() - c.ts) > CONTROL_MAX_AGE) return
    const tag = `${c.t}:${c.sid}`
    if (seenControl.has(tag)) return
    seenControl.add(tag)

    if (c.t === 'offer' && c.epk) {
        incoming.set(channelId, { sid: c.sid, peer, epk: unb64(c.epk), expires: Date.now() + INVITE_MS })
        emit()
        const name = userName(peer)
        const verified = contacts()[peer]?.verified
        Alert.alert('Private Chat', `${name} wants to start a private chat.${verified ? '' : ' You have not verified their safety number yet.'}`, [
            { text: 'Not now', style: 'cancel' },
            { text: 'Accept', onPress: () => void accept(channelId).catch(e => toast(String(e?.message ?? e))) },
        ])
    } else if (c.t === 'accept' && c.epk) {
        const o = outgoing.get(channelId)
        if (!o || o.sid !== c.sid || o.expires < Date.now()) return
        outgoing.delete(channelId)
        const k = await contactKey(peer)
        try {
            const repk = unb64(c.epk)
            const keys = sessionKeys(o.eSecret, repk, k.stat, {
                sid: o.sid,
                ch: channelId,
                initiator: me()!,
                responder: peer,
                iEpk: o.epk,
                rEpk: repk,
                iAmInitiator: true,
            })
            sessions.set(channelId, { sid: o.sid, peer, keys, sendCtr: 0, recvCtr: 0, lines: [] })
            openView(channelId)
        } finally {
            o.eSecret.fill(0)
            k.stat.fill(0)
            emit()
        }
    } else if (c.t === 'stop') {
        const s = sessions.get(channelId)
        if ((s && s.sid === c.sid) || outgoing.get(channelId)?.sid === c.sid || incoming.get(channelId)?.sid === c.sid) {
            wipeSession(channelId)
            closeView()
            toast(`${userName(peer)} ended the private chat.`)
        }
    }
}

function onMessage(channelId: string, author: string, wire: string) {
    if (author === me()) return
    const s = sessions.get(channelId)
    if (!s || s.peer !== author) return
    if (messageSid(wire) !== s.sid.slice(0, 16)) return
    const m = openMessage(s.keys.recv, wire)
    // 순번이 앞으로만 가야 한다 (다시 보낸 옛 메시지는 버린다)
    if (!m || m.counter <= s.recvCtr) return
    s.recvCtr = m.counter
    s.lines.push({ own: false, text: m.text, at: Date.now() })
    if (s.lines.length > 300) s.lines.splice(0, s.lines.length - 300)
    emit()
    if (viewChannel !== channelId) toast(`New private message from ${userName(author)}, type /private-open`)
}

async function sendPrivate(channelId: string, text: string) {
    const s = sessions.get(channelId)
    if (!s) throw new Error('The private chat has ended.')
    const ctr = s.sendCtr + 1
    const wire = sealMessage(s.keys.send, s.sid, ctr, text, await randomBytes(24))
    s.sendCtr = ctr
    await sendRaw(channelId, wire)
    s.lines.push({ own: true, text, at: Date.now() })
    emit()
}

// ── 비밀 대화 화면 ──────────────────────────────────────────────────────
const SHEET = 'yumistra-private-chat'
let viewChannel: string | null = null

function openView(channelId: string) {
    viewChannel = channelId
    ;(ActionSheetActionCreators as any).openLazy(Promise.resolve({ default: PrivateView }), SHEET, { channelId })
    emit()
}
function closeView() {
    if (!viewChannel) return
    viewChannel = null
    try {
        ;(ActionSheetActionCreators as any).hideActionSheet?.(SHEET)
    } catch {}
    native('secure', [false]).catch(() => {})
    emit()
}

/** 키보드가 배우지 않게 하는 표시 (안드로이드 쪽이 이 이름을 보고 막는다) */
const SECURE_INPUT = 'Private message (encrypted)'

function PrivateView({ channelId }: { channelId: string }) {
    useTick()
    const { Text, Button } = Design as any
    const [draft, setDraft] = useState('')
    const [busy, setBusy] = useState(false)
    const list = useRef<any>(null)
    useEffect(() => {
        native('secure', [true]).catch(() => {})
        return () => void native('secure', [false]).catch(() => {})
    }, [])
    const s = sessions.get(channelId)
    const peer = s?.peer ?? peerOf(channelId) ?? ''
    const verified = !!contacts()[peer]?.verified
    const hide = () => closeView()
    const send = async () => {
        const text = draft.trim()
        if (!text || busy) return
        setBusy(true)
        try {
            await sendPrivate(channelId, text)
            setDraft('')
        } catch (e: any) {
            toast(String(e?.message ?? e))
        } finally {
            setBusy(false)
        }
    }
    const bg = '#0d0f14'
    return (
        <Modal visible transparent={false} animationType="slide" onRequestClose={hide} statusBarTranslucent>
            <KeyboardAvoidingView behavior="height" style={{ flex: 1, backgroundColor: bg }}>
                <View style={{ paddingTop: 44, paddingHorizontal: 16, paddingBottom: 10, flexDirection: 'row', alignItems: 'center', gap: 8, borderBottomWidth: 1, borderColor: 'rgba(255,255,255,0.08)' }}>
                    <View style={{ flex: 1 }}>
                        <Text variant="text-lg/bold">{`🔒 ${userName(peer)}`}</Text>
                        <Text variant="text-xs/medium" color={verified ? 'text-positive' : 'text-warning'}>
                            {s ? (verified ? 'Encrypted, safety number verified' : 'Encrypted, safety number not verified') : 'No private chat right now'}
                        </Text>
                    </View>
                    <Button text="Hide" size="sm" variant="secondary" onPress={hide} />
                    <Button text="End" size="sm" variant="destructive" onPress={() => void stop(channelId)} />
                </View>
                <FlatList
                    ref={list}
                    style={{ flex: 1 }}
                    contentContainerStyle={{ padding: 12, gap: 6 }}
                    data={s?.lines ?? []}
                    keyExtractor={(_: any, i: number) => String(i)}
                    onContentSizeChange={() => list.current?.scrollToEnd?.({ animated: false })}
                    renderItem={({ item }: { item: Line }) => (
                        <View
                            style={{
                                alignSelf: item.own ? 'flex-end' : 'flex-start',
                                maxWidth: '82%',
                                paddingHorizontal: 12,
                                paddingVertical: 8,
                                borderRadius: 16,
                                backgroundColor: item.own ? '#5865f2' : 'rgba(255,255,255,0.08)',
                            }}
                        >
                            <Text variant="text-md/normal" style={{ color: '#ffffff' }} selectable={false}>
                                {item.text}
                            </Text>
                        </View>
                    )}
                />
                <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 8, padding: 10, paddingBottom: 18, borderTopWidth: 1, borderColor: 'rgba(255,255,255,0.08)' }}>
                    <TextInput
                        value={draft}
                        onChangeText={setDraft}
                        editable={!!s}
                        multiline
                        maxLength={MAX_TEXT_BYTES / 3}
                        placeholder={s ? 'Private message' : 'Start a private chat first'}
                        placeholderTextColor="rgba(255,255,255,0.4)"
                        accessibilityLabel={SECURE_INPUT}
                        autoCorrect={false}
                        spellCheck={false}
                        autoComplete="off"
                        importantForAutofill="no"
                        style={{ flex: 1, minHeight: 40, maxHeight: 140, color: '#ffffff', backgroundColor: 'rgba(255,255,255,0.06)', borderRadius: 20, paddingHorizontal: 14, paddingVertical: 8, fontSize: 16 }}
                    />
                    <Button text="Send" disabled={!s || busy || !draft.trim()} onPress={() => void send()} />
                </View>
            </KeyboardAvoidingView>
        </Modal>
    )
}

// ── 명령어 ──────────────────────────────────────────────────────────────
const CHAT = 1
let commands: any[] | null = null
function makeCommands() {
    if (commands) return commands
    const cmd = (id: string, name: string, description: string, run: (channelId: string) => Promise<any> | void) => ({
        id,
        untranslatedName: name,
        displayName: name,
        type: CHAT,
        inputType: 1,
        applicationId: '-1',
        untranslatedDescription: description,
        displayDescription: description,
        options: [],
        execute(_args: any[], ctx: any) {
            const ch = ctx?.channel?.id
            if (!ch) return
            Promise.resolve()
                .then(() => run(ch))
                .catch((e: any) => toast(String(e?.message ?? e)))
        },
    })
    commands = [
        cmd('-73950', 'private-pair', 'Share your Private Chat key in this DM', async ch => {
            if (!peerOf(ch)) return toast('Private Chat only works in one-to-one DMs.')
            await sendHello(ch)
            toast('Key sent. When they pair back, compare the safety number in Private Chat settings.')
        }),
        cmd('-73951', 'private-start', 'Start, or accept, an encrypted chat in this DM', ch => startOrAccept(ch)),
        cmd('-73952', 'private-open', 'Open the encrypted chat in this DM', ch => {
            if (!sessions.has(ch)) return toast('No private chat here. Use /private-start.')
            openView(ch)
        }),
        cmd('-73953', 'private-stop', 'End the encrypted chat and erase its keys', ch => stop(ch)),
    ]
    return commands
}

// ── 설정 ────────────────────────────────────────────────────────────────
function ContactRow({ id, c, mine }: { id: string; c: Contact; mine: Identity | null }) {
    const { TableRow, Text, Button } = Design as any
    let number = ''
    try {
        if (mine) number = safetyNumber(mine.publicKey, unhex(c.changed ?? c.pub))
    } catch {}
    return (
        <View style={{ gap: 6, paddingVertical: 8 }}>
            <TableRow
                label={userName(id)}
                subLabel={c.changed ? 'Key changed, check before trusting' : c.verified ? 'Verified' : 'Not verified'}
            />
            <Text variant="heading-md/bold" style={{ letterSpacing: 2, textAlign: 'center' }}>
                {number}
            </Text>
            <View style={{ flexDirection: 'row', gap: 8, justifyContent: 'center' }}>
                {c.changed ? (
                    <Button text="Trust the new key" size="sm" onPress={() => setContact(id, { pub: c.changed!, verified: false })} />
                ) : (
                    <Button
                        text={c.verified ? 'Unverify' : 'Numbers match, verify'}
                        size="sm"
                        variant={c.verified ? 'secondary' : 'primary'}
                        onPress={() => setContact(id, { ...c, verified: !c.verified })}
                    />
                )}
                <Button text="Remove" size="sm" variant="destructive" onPress={() => setContact(id, null)} />
            </View>
        </View>
    )
}

function SettingsPage() {
    useTick()
    storage?.use?.()
    const { TableRowGroup, TableRow, Text } = Design as any
    const [mine, setMine] = useState<Identity | null>(null)
    const [st, setSt] = useState<any>({})
    useEffect(() => {
        myIdentity().then(setMine, () => {})
        native('status')
            .then(r => setSt(typeof r === 'string' ? JSON.parse(r) : (r ?? {})))
            .catch(() => {})
    }, [])
    const all = Object.entries(contacts())
    return (
        <Page>
            <View style={{ gap: 20 }}>
                <TableRowGroup title="How to use">
                    <TableRow label="/private-pair" subLabel="Both people, once, in your DM" />
                    <TableRow label="Compare the safety number" subLabel="In person or on a call, then tap verify" />
                    <TableRow label="/private-start" subLabel="One asks, the other accepts" />
                    <TableRow label="/private-open, /private-stop" subLabel="Reopen the chat, end it and erase the keys" />
                </TableRowGroup>
                <TableRowGroup title="Contacts">
                    {all.length ? (
                        all.map(([id, c]) => <ContactRow key={id} id={id} c={c} mine={mine} />)
                    ) : (
                        <TableRow label="No contacts yet" subLabel="Type /private-pair in a DM" />
                    )}
                </TableRowGroup>
                <Text variant="text-xs/medium" color="text-muted">
                    {`Keyboard protection ${st.imeHook ? 'on' : 'off'}, screenshots blocked in the private chat`}
                </Text>
            </View>
        </Page>
    )
}

/** 채팅에 보일 짧은 표시 */
function label(content: string): string {
    if (content.startsWith(PREFIX.hello)) return '-# 🔑 Shared a Private Chat key'
    if (content.startsWith(PREFIX.message)) return '-# 🔒 Encrypted message, open it with /private-open'
    return '-# 🔒 Private Chat signal'
}

// ── 시작 ────────────────────────────────────────────────────────────────
export default plugin({
    jsonStorage: { load: true, default: { contacts: {} } },
    start({ cleanup, jsonStorage }: any) {
        storage = jsonStorage

        // 들어오는 Private Chat 메시지 (DM 만)
        cleanup(
            onFluxEventDispatched('MESSAGE_CREATE', (p: any) => {
                try {
                    const m = p?.message
                    const content: string = m?.content
                    const ch: string = m?.channel_id ?? p?.channelId
                    const author: string = m?.author?.id
                    if (typeof content !== 'string' || !content.startsWith('🔐PC') || !ch || !author) return p
                    // 채팅에는 긴 암호문 대신 짧은 표시만 (원문은 위에서 잡아 두었다)
                    m.content = label(content)
                    // 디스코드가 처리를 마친 뒤에
                    Promise.resolve().then(() => {
                        const run = content.startsWith(PREFIX.hello)
                            ? onHello(ch, author, content)
                            : content.startsWith(PREFIX.control)
                              ? onControl(ch, author, content)
                              : content.startsWith(PREFIX.message)
                                ? Promise.resolve(onMessage(ch, author, content))
                                : null
                        run?.catch?.(() => {})
                    })
                } catch {}
                return p
            }) as any,
        )

        // 불러온 옛 메시지도 짧은 표시로
        cleanup(
            onFluxEventDispatched('LOAD_MESSAGES_SUCCESS', (p: any) => {
                try {
                    for (const m of p?.messages ?? []) if (typeof m?.content === 'string' && m.content.startsWith('🔐PC')) m.content = label(m.content)
                } catch {}
                return p
            }) as any,
        )

        // 비밀 대화 중에 일반 입력칸으로 쓴 글은 실수로 평문이 나가지 않게 막는다
        cleanup(
            getModules(withProps('sendMessage', 'receiveMessage') as any, (mod: any) => {
                actions = mod
                originalSend = mod.sendMessage
                cleanup(
                    instead(mod, 'sendMessage', function (this: unknown, args: any[], orig: (...a: any[]) => any) {
                        const [ch, msg] = args
                        const text: string = msg?.content ?? ''
                        if (sessions.has(ch) && !text.startsWith('🔐PC')) {
                            Alert.alert('Private Chat', 'A private chat is open here. Use /private-open to write privately, or /private-stop to end it first.')
                            return Promise.resolve()
                        }
                        return orig.apply(this, args)
                    }) as any,
                    () => {
                        originalSend = null
                    },
                )
            }, { max: 1 } as any) as any,
        )

        // 명령어
        cleanup(
            getModules(withProps('getBuiltInCommands') as any, (mod: any) => {
                cleanup(
                    instead(mod, 'getBuiltInCommands', function (this: unknown, args: any[], orig: (...a: any[]) => any) {
                        const result = orig.apply(this, args)
                        try {
                            const types = args?.[0]
                            const wantsChat = Array.isArray(types) ? types.includes(CHAT) : types == null || types === CHAT
                            if (!wantsChat || !Array.isArray(result)) return result
                            const ours = makeCommands().filter(c => !result.some((r: any) => r?.id === c.id))
                            return [...result, ...ours]
                        } catch {
                            return result
                        }
                    }),
                )
            }) as any,
        )

        // 시간이 지난 요청 정리
        const t = setInterval(() => {
            const now = Date.now()
            for (const [ch, o] of outgoing) if (o.expires < now) (o.eSecret.fill(0), outgoing.delete(ch))
            for (const [ch, i] of incoming) if (i.expires < now) incoming.delete(ch)
        }, 30_000)
        cleanup(() => clearInterval(t))

        // 끌 때 모든 대화 열쇠와 신원 비밀키를 메모리에서 지운다
        cleanup(() => {
            for (const ch of [...sessions.keys(), ...outgoing.keys()]) wipeSession(ch)
            closeView()
            identity?.secretKey.fill(0)
            identity = null
            seenControl.clear()
        })
    },
    SettingsComponent: SettingsPage,
} as any)
