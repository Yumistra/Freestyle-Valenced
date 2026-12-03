import nacl from 'tweetnacl'

/**
 * Private Chat 의 암호 (TweetNaCl: X25519, XSalsa20-Poly1305, SHA-512).
 *
 * 신원 열쇠: 사람마다 오래 쓰는 X25519 열쇠. 공개키만 디스코드로 주고받는다.
 * 고정 열쇠: 두 사람의 신원 열쇠로 만든 열쇠. 대화 시작, 끝 신호를 숨기고 보낸 사람을 확인한다.
 * 대화 열쇠: 대화마다 새로 만든 임시 열쇠 (양쪽 폰에서 따로 계산) + 고정 열쇠 → HKDF-SHA512.
 *   방향마다 다른 열쇠 (내가 보내는 열쇠, 받는 열쇠). 대화가 끝나면 지운다 (지난 대화는 못 푼다).
 * 메시지: 순번 (같은 메시지를 다시 보내는 공격을 막는다) + 길이 + 글 + 64 바이트 단위 채우기 (길이를 숨긴다).
 */

export const PREFIX = { hello: '🔐PCH1:', control: '🔐PCC2:', message: '🔐PCM1:' }

// ── 바이트 도구 ─────────────────────────────────────────────────────────
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

export function b64(bytes: Uint8Array): string {
    let out = ''
    for (let i = 0; i < bytes.length; i += 3) {
        const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0)
        out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63]
        if (i + 1 < bytes.length) out += B64[(n >> 6) & 63]
        if (i + 2 < bytes.length) out += B64[n & 63]
    }
    return out
}

export function unb64(text: string): Uint8Array {
    const clean = text.trim()
    if (!/^[A-Za-z0-9_-]*$/.test(clean) || clean.length % 4 === 1) throw new Error('bad encoding')
    const out = new Uint8Array(Math.floor((clean.length * 3) / 4))
    let bits = 0
    let acc = 0
    let o = 0
    for (const ch of clean) {
        acc = (acc << 6) | B64.indexOf(ch)
        bits += 6
        if (bits >= 8) {
            bits -= 8
            out[o++] = (acc >> bits) & 255
        }
    }
    return out.subarray(0, o)
}

export const hex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('')
export function unhex(s: string): Uint8Array {
    if (!/^([0-9a-f]{2})*$/.test(s)) throw new Error('bad hex')
    const out = new Uint8Array(s.length / 2)
    for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16)
    return out
}

export function utf8(text: string): Uint8Array {
    const out: number[] = []
    for (const ch of text) {
        const c = ch.codePointAt(0)!
        if (c < 0x80) out.push(c)
        else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63))
        else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
        else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    }
    return Uint8Array.from(out)
}

export function fromUtf8(b: Uint8Array): string {
    let s = ''
    for (let i = 0; i < b.length; ) {
        const x = b[i]
        let c: number
        let n: number
        if (x < 0x80) (c = x), (n = 1)
        else if (x >> 5 === 6) (c = x & 31), (n = 2)
        else if (x >> 4 === 14) (c = x & 15), (n = 3)
        else if (x >> 3 === 30) (c = x & 7), (n = 4)
        else throw new Error('bad text')
        if (i + n > b.length) throw new Error('bad text')
        for (let j = 1; j < n; j++) {
            if (b[i + j] >> 6 !== 2) throw new Error('bad text')
            c = (c << 6) | (b[i + j] & 63)
        }
        s += String.fromCodePoint(c)
        i += n
    }
    return s
}

export function concat(...parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0))
    let o = 0
    for (const p of parts) {
        out.set(p, o)
        o += p.length
    }
    return out
}

/** 두 바이트 열이 같은지 (걸리는 시간이 내용에 따라 달라지지 않게) */
export const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && (a.length === 0 || nacl.verify(a, b))

const wipe = (...xs: Uint8Array[]) => xs.forEach(x => x.fill(0))

// ── HKDF-SHA512 (RFC 5869) ──────────────────────────────────────────────
function hmac(key: Uint8Array, data: Uint8Array): Uint8Array {
    const k = key.length > 128 ? nacl.hash(key) : key
    const ipad = new Uint8Array(128).fill(0x36)
    const opad = new Uint8Array(128).fill(0x5c)
    for (let i = 0; i < k.length; i++) {
        ipad[i] ^= k[i]
        opad[i] ^= k[i]
    }
    const inner = nacl.hash(concat(ipad, data))
    const out = nacl.hash(concat(opad, inner))
    wipe(ipad, opad, inner)
    return out
}

export function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array {
    const prk = hmac(salt, ikm)
    const out = new Uint8Array(length)
    let prev = new Uint8Array(0)
    for (let i = 1, o = 0; o < length; i++) {
        const t = hmac(prk, concat(prev, info, Uint8Array.of(i)))
        out.set(t.subarray(0, Math.min(64, length - o)), o)
        o += 64
        prev = t
    }
    wipe(prk, prev)
    return out
}

// ── 신원 ────────────────────────────────────────────────────────────────
export interface Identity {
    publicKey: Uint8Array
    secretKey: Uint8Array
}

export const identityFromSecret = (secretHex: string): Identity => nacl.box.keyPair.fromSecretKey(unhex(secretHex))

/** 공개키가 쓸 만한지 (0 이 되는 약한 키를 막는다) */
export function checkPublicKey(me: Identity, peer: Uint8Array) {
    if (peer.length !== 32) throw new Error('This key is not a Private Chat key.')
    if (same(peer, me.publicKey)) throw new Error('That is your own key.')
    const s = nacl.scalarMult(me.secretKey, peer)
    const ok = s.some(b => b !== 0)
    wipe(s)
    if (!ok) throw new Error('This key is not usable.')
}

const sorted = (a: Uint8Array, b: Uint8Array) => (hex(a) < hex(b) ? [a, b] : [b, a])

/** 안전 번호: 두 사람 폰에서 똑같이 나온다. 디스코드 밖에서 (만나서, 전화로) 맞춰 보면 중간에서 열쇠를 바꿔치기하지 않았다는 뜻 */
export function safetyNumber(a: Uint8Array, b: Uint8Array): string {
    const [x, y] = sorted(a, b)
    const h = nacl.hash(concat(utf8('Private Chat safety number v1'), x, y))
    const groups: string[] = []
    for (let i = 0; i < 6; i++) {
        const n = ((h[i * 4] << 24) | (h[i * 4 + 1] << 16) | (h[i * 4 + 2] << 8) | h[i * 4 + 3]) >>> 0
        groups.push(String(n % 100000).padStart(5, '0'))
    }
    return groups.join(' ')
}

/** 두 사람 사이의 고정 열쇠 (대화 시작, 끝 신호용, 대화 열쇠에도 섞는다) */
export function staticKey(me: Identity, peer: Uint8Array): Uint8Array {
    const dh = nacl.scalarMult(me.secretKey, peer)
    const [x, y] = sorted(me.publicKey, peer)
    const k = hkdf(dh, nacl.hash(concat(utf8('Private Chat static v1'), x, y)), utf8('control'), 32)
    wipe(dh)
    return k
}

// ── 신호 (대화 시작, 수락, 끝) ──────────────────────────────────────────
export interface Control {
    v: 1
    t: 'offer' | 'accept' | 'stop'
    sid: string
    from: string
    to: string
    ch: string
    ts: number
    epk?: string
}

/** 신호에는 보낸 사람의 신원 공개키를 같이 싣는다: 짝 맺기 전에 요청이 와도 바로 알아볼 수 있게 (안전 번호로 나중에 확인) */
export function sealControl(key: Uint8Array, myPub: Uint8Array, c: Control, nonce: Uint8Array): string {
    const box = nacl.secretbox(utf8(JSON.stringify(c)), nonce, key)
    return PREFIX.control + b64(myPub) + '.' + b64(concat(nonce, box))
}

/** 신호에 실린 보낸 사람 공개키 */
export function controlSender(wire: string): Uint8Array | null {
    try {
        const pub = unb64(wire.slice(PREFIX.control.length).split('.')[0])
        return pub.length === 32 ? pub : null
    } catch {
        return null
    }
}

export function openControl(key: Uint8Array, wire: string): Control | null {
    try {
        const data = unb64(wire.slice(PREFIX.control.length).split('.')[1] ?? '')
        if (data.length < 24 + 16) return null
        const plain = nacl.secretbox.open(data.subarray(24), data.subarray(0, 24), key)
        if (!plain) return null
        const c = JSON.parse(fromUtf8(plain))
        wipe(plain)
        return c?.v === 1 && typeof c.sid === 'string' && /^[0-9a-f]{32}$/.test(c.sid) ? c : null
    } catch {
        return null
    }
}

// ── 대화 열쇠 ───────────────────────────────────────────────────────────
export interface SessionKeys {
    send: Uint8Array
    recv: Uint8Array
}

/**
 * 임시 열쇠 두 개 (내 것, 상대 것) 와 고정 열쇠로 방향마다 다른 대화 열쇠를 만든다.
 * 대화 번호, 채널, 두 사람, 두 임시 공개키를 모두 묶어서 다른 대화에서는 같은 열쇠가 나오지 않게 한다
 */
export function sessionKeys(
    eSecret: Uint8Array,
    peerEpk: Uint8Array,
    stat: Uint8Array,
    o: { sid: string; ch: string; initiator: string; responder: string; iEpk: Uint8Array; rEpk: Uint8Array; iAmInitiator: boolean },
): SessionKeys {
    const dh = nacl.scalarMult(eSecret, peerEpk)
    if (!dh.some(b => b !== 0)) throw new Error('bad session key')
    const salt = nacl.hash(concat(utf8(`Private Chat session v1\n${o.ch}\n${o.initiator}\n${o.responder}\n`), unhex(o.sid), o.iEpk, o.rEpk))
    const okm = hkdf(concat(dh, stat), salt, utf8('messages'), 64)
    const i2r = okm.slice(0, 32)
    const r2i = okm.slice(32, 64)
    wipe(dh, okm)
    return o.iAmInitiator ? { send: i2r, recv: r2i } : { send: r2i, recv: i2r }
}

// ── 메시지 ──────────────────────────────────────────────────────────────
export const MAX_TEXT_BYTES = 1200

/** [순번 4][길이 2][글][0 채우기] → 64 바이트 단위 */
export function sealMessage(key: Uint8Array, sid: string, counter: number, text: string, nonce: Uint8Array): string {
    const body = utf8(text)
    if (body.length === 0) throw new Error('Type a message first.')
    if (body.length > MAX_TEXT_BYTES) throw new Error('Message is too long, send it in parts.')
    const size = Math.ceil((6 + body.length) / 64) * 64
    const pt = new Uint8Array(size)
    pt[0] = (counter >>> 24) & 255
    pt[1] = (counter >>> 16) & 255
    pt[2] = (counter >>> 8) & 255
    pt[3] = counter & 255
    pt[4] = (body.length >> 8) & 255
    pt[5] = body.length & 255
    pt.set(body, 6)
    const box = nacl.secretbox(pt, nonce, key)
    wipe(pt, body)
    return PREFIX.message + b64(concat(unhex(sid).subarray(0, 8), nonce, box))
}

/** 이 대화의 메시지인지 (대화 번호 앞 8 바이트) */
export function messageSid(wire: string): string | null {
    try {
        return hex(unb64(wire.slice(PREFIX.message.length)).subarray(0, 8))
    } catch {
        return null
    }
}

export function openMessage(key: Uint8Array, wire: string): { counter: number; text: string } | null {
    try {
        const data = unb64(wire.slice(PREFIX.message.length))
        if (data.length < 8 + 24 + 16 + 64) return null
        const pt = nacl.secretbox.open(data.subarray(32), data.subarray(8, 32), key)
        if (!pt) return null
        const counter = ((pt[0] << 24) | (pt[1] << 16) | (pt[2] << 8) | pt[3]) >>> 0
        const len = (pt[4] << 8) | pt[5]
        if (6 + len > pt.length) return null
        const text = fromUtf8(pt.subarray(6, 6 + len))
        wipe(pt)
        return { counter, text }
    } catch {
        return null
    }
}

export { nacl }
