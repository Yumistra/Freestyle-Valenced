import { getModules, lookupModules } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { getModuleWithImportedPath } from '@valenced/discord/utils/modules/finders'
import { instead } from '@valenced/patcher'
import { beforeJSX } from '@valenced/react/jsx-runtime'
import { Dimensions } from 'react-native'
import {
	applyMove,
	easingFrom,
	effectOf,
	exitEffectOf,
	normalize,
	springFor,
	type Effect,
	type ModuleKey,
} from '../effects'
import {
	nativeMediaSiblings,
	nativeMediaUnwind,
	type MediaRect,
} from '../native'
import {
	active,
	report,
	settings,
	status,
	version,
	type ModuleSettings,
} from '../settings'

/**
 * Alerts, toasts and popup menus animate with Reanimated worklets (functions running on the UI thread).
 * A worklet runs by sending its source string (__initData.code) and closure (__closure) to the UI thread.
 *
 * We recognize worklets passed to useAnimatedStyle by their closure shape and swap in our own worklet
 * (a hand-written code string) that uses the same closure. Discord's cleanup callback (cleanUp) is still called.
 *
 * Note: because of the build check, arrow functions and let/const are not used even inside worklet code strings.
 */

let Rea: any
let reaTiming: any
let reaSpring: any
/** true when Discord's wrapper (value, config, 'animate-always', callback) must be used */
let timing4 = false
let spring4 = false

export const reanimated = () => Rea

// ── Building worklets ────────────────────────────────────────────────

function hashOf(code: string) {
	let a = 0x811c9dc5
	let b = 0x1505
	for (let i = 0; i < code.length; i++) {
		const ch = code.charCodeAt(i)
		a = Math.imul(a ^ ch, 0x01000193) >>> 0
		b = ((b << 5) + b + ch) >>> 0
	}
	// A large number so it never collides with Discord's worklet hashes (roughly 1e12–1e13)
	return 9e14 + (a % 1e7) * 1e4 + (b % 1e4)
}

const compiled = new Map<
	string,
	{ impl: (...args: any[]) => any; initData: { code: string }; hash: number }
>()

export function makeWorklet(code: string, closure: Record<string, unknown>) {
	let c = compiled.get(code)
	if (!c) {
		// eslint-disable-next-line no-new-func
		const impl = new Function(`return (${code})`)()
		c = { impl, initData: { code }, hash: hashOf(code) }
		compiled.set(code, c)
	}
	const entry = c
	// It may also be called once as is on the JS thread, so the same code runs with this.__closure
	const fn: any = function (this: unknown) {
		return entry.impl.apply({ __closure: closure }, arguments as any)
	}
	fn.__closure = closure
	fn.__initData = entry.initData
	fn.__workletHash = entry.hash
	return fn
}

// ── Worklet code ─────────────────────────────────────────────────
// Shared helpers: T(value, config, callback) = withTiming, S(value, config, callback) = withSpring, go(value) = the chosen easing

const HELPERS =
	'var BA=c.BA,wt=c.BA_withTiming,ws=c.BA_withSpring;' +
	"function T(v,cfg,cb){return BA.t4?wt(v,cfg,'animate-always',cb):wt(v,cfg,cb);}" +
	"function S(v,cfg,cb){return BA.s4?ws(v,cfg,'animate-always',cb):ws(v,cfg,cb);}" +
	'function go(v){return BA.spring?S(v,BA.springCfg):T(v,BA.timing);}' +
	'var H0=BA.hidden,H1=BA.exit;'

const ALERT_CARD =
	'function BetterAnimationsAlertCard(){var c=this.__closure;' +
	HELPERS +
	'var sharedVisible=c.sharedVisible,sharedTransitionState=c.sharedTransitionState,TransitionStates=c.TransitionStates,runOnJS=c.runOnJS,cleanUp=c.cleanUp,windowHeight=c.windowHeight,margin=c.ALERT_MODAL_MARGIN,sharedIndex=c.sharedIndex,sharedTopHeight=c.sharedTopHeight;' +
	'var visible=sharedVisible.get();var index=sharedIndex.get();var on=visible===1;var h=sharedTransitionState.get()===TransitionStates.YEETED?H1:H0;' +
	'function onComplete(finished){if(finished===true&&sharedVisible.get()===0&&sharedTransitionState.get()===TransitionStates.YEETED){runOnJS(cleanUp)();}}' +
	'var OFFSETS=[0,-20,-34];var offset=OFFSETS[index]!==undefined?OFFSETS[index]:-12;' +
	'var maxHeight=windowHeight-margin*2-Math.max(c.safeAreaTop,c.safeAreaBottom)*2;' +
	'var t=[];' +
	'if(!c.useReducedMotion){t.push({perspective:800});' +
	't.push({translateX:go(on?0:h.tx+h.txW*BA.W)});' +
	't.push({translateY:go(on?offset:h.ty+h.tyH*windowHeight)});' +
	't.push({scale:go(on?1-index*0.1:h.s)});' +
	"if(h.r){t.push({rotate:go(on?'0deg':h.r+'deg')});}" +
	"if(h.rx){t.push({rotateX:go(on?'0deg':h.rx+'deg')});}}" +
	"return{position:'absolute',opacity:T(on?1:h.o,BA.fade,onComplete),zIndex:10-index,height:index>0?sharedTopHeight.get():'auto',maxHeight:maxHeight,transform:t};}"

const ALERT_BACKDROP =
	'function BetterAnimationsAlertBackdrop(){var c=this.__closure;' +
	HELPERS +
	'var sharedVisible=c.sharedVisible,sharedTransitionState=c.sharedTransitionState,TransitionStates=c.TransitionStates,runOnJS=c.runOnJS,cleanUp=c.cleanUp;' +
	'return{opacity:T(sharedVisible.get()*BA.dim,BA.fade,function(finished){if(finished===true&&sharedVisible.get()===0&&sharedTransitionState.get()===TransitionStates.YEETED){runOnJS(cleanUp)();}})};}'

const TOAST =
	'function BetterAnimationsToast(){var c=this.__closure;' +
	HELPERS +
	'var toastHeight=c.toastHeight,animationState=c.animationState,AnimationState=c.AnimationState,withDelay=c.withDelay,state=c.state,TransitionStates=c.TransitionStates,runOnJS=c.runOnJS,cleanUp=c.cleanUp;' +
	"var dir=c.position==='top'?-1:1;var h=state===TransitionStates.YEETED?H1:H0;" +
	'var tx=h.tx+h.txW*BA.W;var ty=(h.edge?toastHeight.get()*dir:0)+h.ty*dir+h.tyH*dir*BA.H;' +
	"if(!c.hasEntered.get()){var t0=[{perspective:800},{translateX:tx},{translateY:ty},{scale:h.s}];if(h.r){t0.push({rotate:h.r+'deg'});}if(h.rx){t0.push({rotateX:h.rx+'deg'});}return{opacity:0,transform:t0};}" +
	'var k=c.interpolate(animationState.get(),c.ANIMATION_STATE_INPUT,[0,1]);' +
	'var delayMs=animationState.get()===AnimationState.VISIBLE?c.enterDelayMs:0;' +
	'function lerp(a,b){return a+(b-a)*k;}' +
	'function d(anim){return withDelay(delayMs,anim);}' +
	'function done(finished){if(finished===true&&state===TransitionStates.YEETED){runOnJS(cleanUp)();}}' +
	'var t=[{perspective:800},{translateX:d(go(lerp(tx,0)))},{translateY:d(go(lerp(ty,0)))},{scale:d(go(lerp(h.s,1)))}];' +
	"if(h.r){t.push({rotate:d(go(lerp(h.r,0)+'deg'))});}" +
	"if(h.rx){t.push({rotateX:d(go(lerp(h.rx,0)+'deg'))});}" +
	'return{opacity:d(T(lerp(h.o,1),BA.fade,done)),transform:t};}'

const MENU =
	'function BetterAnimationsContextMenu(){var c=this.__closure;' +
	HELPERS +
	'var transitionState=c.transitionState,TransitionStates=c.TransitionStates,runOnJS=c.runOnJS,cleanUp=c.cleanUp,onClose=c.onClose;' +
	'var k=c.interpolate(c.visible.get(),[0,1],[0,1]);var h=transitionState===TransitionStates.YEETED?H1:H0;' +
	'function lerp(a,b){return a+(b-a)*k;}' +
	'var halfH=Math.min(c.maxHeight,c.height)/2;var halfW=c.CONTEXT_MENU_MIN_WIDTH/2;' +
	"var dirY=c.positionY==='below'?-1:1;var dirX=c.positionX==='left'?-1:1;" +
	'var ax=h.anchor?dirX*halfW*(1-h.s):0;var ay=h.anchor?dirY*halfH*(1-h.s*h.sy):0;' +
	'var tx=ax+h.tx+h.txW*BA.W;var ty=ay-dirY*h.ty;' +
	'var t=[{perspective:800},{translateX:go(lerp(tx,0))},{translateY:go(lerp(ty,0))},{scale:go(lerp(h.s,1))},{scaleY:go(lerp(h.sy,1))}];' +
	"if(h.r){t.push({rotate:go(lerp(h.r,0)+'deg')});}" +
	"if(h.rx){t.push({rotateX:go(lerp(h.rx,0)+'deg')});}" +
	'return{opacity:T(lerp(h.o,1),BA.fade,function(finished){if(finished&&transitionState===TransitionStates.YEETED){runOnJS(cleanUp)();runOnJS(onClose)();}}),transform:t};}'

const MENU_BACKDROP =
	'function BetterAnimationsContextMenuBackdrop(){var c=this.__closure;' +
	HELPERS +
	'return{opacity:T(c.visible.get()*BA.dim,BA.fade)};}'

const FOLDER =
	'function BetterAnimationsGuildFolderItem(){var c=this.__closure;' +
	HELPERS +
	'var on=c.visible.get()===1;var dir=c.fromTop?-1:1;var h=c.state===c.TransitionStates.YEETED?H1:H0;' +
	'var tx=h.tx+h.txW*BA.W;var ty=(h.edge?dir*c.guildItemSize:0)+dir*h.ty;' +
	'var t=[{perspective:600},{translateX:go(on?0:tx)},{translateY:go(on?0:ty)},{scale:go(on?1:h.s)}];' +
	"if(h.r){t.push({rotate:go(on?'0deg':h.r+'deg')});}" +
	"if(h.rx){t.push({rotateX:go(on?'0deg':h.rx+'deg')});}" +
	'return{opacity:T(on?1:h.o,BA.fade,function(finished){if(finished&&c.state===c.TransitionStates.YEETED){c.runOnJS(c.cleanUp)();}}),transform:t};}'

// Notification banner: on first appearance (before initialized) the scale value goes 0 → 1; after that it's dragged away with a finger.
// Our effect is drawn with that progress only while appearing; the dismiss motion is left to Discord
const NOTICE =
	'function BetterAnimationsInAppNotification(){var c=this.__closure;' +
	HELPERS +
	'var gy=c.notificationGestureY.get();' +
	'if(c.initialized){return{transform:[{translateY:gy},{scale:c.interpolate(gy,c.PAN_INPUT_RANGE,[0.3,1,0.3],c.extrapolateConfig)}],opacity:c.interpolate(gy,c.PAN_INPUT_RANGE,[0,1,0],c.extrapolateConfig)};}' +
	'var k=c.scale.get();var q=1-k;var h=H0;' +
	'var t=[{perspective:800},{translateX:(h.tx+h.txW*BA.W)*q},{translateY:gy+((h.edge?-140:0)-h.ty+h.tyH*BA.H)*q},{scale:h.s+(1-h.s)*k}];' +
	"if(h.r){t.push({rotate:h.r*q+'deg'});}" +
	"if(h.rx){t.push({rotateX:h.rx*q+'deg'});}" +
	'return{transform:t,opacity:Math.min(1,h.o+(1-h.o)*Math.min(1,k*1.4))};}'

// Photo/video viewer: Discord grows it from the tapped spot using entranceAnimationDriver (0 → 1).
// Zoom keeps that look (speed and easing changed by patchMediaTiming); the rest use our effect in place
// Another plugin may have wrapped this worklet (photo rotation etc.), so the original worklet (BA_orig) is kept alive:
//  - once fully open, the original worklet's result is used as is
//  - while moving, only the rotation from the original result is taken and applied (rotation unwinds too on close)
const MEDIA =
	'function BetterAnimationsMediaItem(){var c=this.__closure;var BA=c.BA;var k=c.entranceAnimationDriver.get();' +
	'var cl=c.BA_closing?c.BA_closing.get():0;' +
	'var O=c.BA_orig;function orig(){if(!O){return null;}try{return O.__closure?O.call({__closure:O.__closure}):O();}catch(e){return null;}}' +
	'if(k>=1&&!cl){var base=orig();if(base){return base;}}' +
	'function spin(f){var r=orig();var t=r&&r.transform;var out=[];if(!t||!t.length){return out;}' +
	'for(var i=0;i<t.length;i++){var e=t[i];var key=e.rotate!==undefined?"rotate":e.rotateZ!==undefined?"rotateZ":null;if(!key){continue;}' +
	'var v=e[key];var n=typeof v==="number"?v:parseFloat(v);if(!isFinite(n)||n===0){continue;}' +
	'var unit=typeof v==="string"&&v.indexOf("rad")>=0?"rad":"deg";var o={};o[key]=n*f+unit;out.push(o);}return out;}' +
	'function ip(a,b){return c.interpolate(k,a,b,c.Extrapolation.CLAMP);}' +
	'var mode=cl?BA.modeExit:BA.mode;var away=false;var sw=c.sourceWidth,sh=c.sourceHeight;' +
	'var sW=c.startWidth,sH=c.startHeight,sX=c.startTranslateX,sY=c.startTranslateY,sS=c.startScale;' +
	// Swiped-to photos: Discord computes from the first tapped thumbnail's position, so move to the thumbnail position we found for that photo
	'if(cl&&!c.BA_isOrigin&&(mode===1||mode===2)){var T0=c.BA_targets?c.BA_targets.get():null;var R=T0&&T0.list?T0.list[c.BA_index]:null;var O=T0?T0.o:null;' +
	'if(R&&O&&O.w>0&&O.h>0&&R.w>0&&R.h>0){if(T0.cover){sW=R.w;sH=R.h;sX+=R.x-O.x;sY+=R.y-O.y;}' +
	'else{sS=sS*R.w/O.w;sX+=R.x-O.x+(R.w-O.w)/2;sY+=R.y-O.y+(R.h-O.h)/2;}}' +
	// If not found, shrink and disappear in place
	'else{mode=0;away=true;}}' +
	// If the size is still unknown or there's no start position (0), use Discord's way instead of the smooth grow
	'if(mode===2&&!(sw>0&&sh>0&&sW>0&&sH>0)){mode=1;}' +
	// Smooth grow: size and position stay at their final values from the start and only transform moves (no per-frame relayout, so it's smooth)
	'if(mode===2){var s0=Math.max(sW/sw,sH/sh)*(sS>0?sS:1);var u=1-k;' +
	'var dx=sX+sW/2-sw/2;var dy=sY+sH/2-sh/2;var s=s0+(1-s0)*k;' +
	'var br=u>0?Math.min(48,12*u/Math.max(s,0.05)):0;' +
	// On close it fades before reaching the thumbnail (so a rotated photo doesn't snap either)
	'var op=cl?Math.min(1,Math.max(0,k/0.35)):1;' +
	'var t2=[{translateX:dx*u},{translateY:dy*u},{scale:s}].concat(spin(cl?k:1));' +
	'return{height:sh,width:sw,top:0,left:0,borderRadius:br,opacity:op,transform:t2};}' +
	'if(mode===1){return{height:ip([0,1],[sH,sh]),width:ip([0,1],[sW,sw]),top:ip([0,1],[sY,0]),left:ip([0,1],[sX,0]),borderRadius:ip([0,0.25],[16,0]),opacity:cl?Math.min(1,Math.max(0,k/0.25)):1,transform:[{scale:ip([0,1],[sS,1])}].concat(spin(cl?k:1))};}' +
	'var q=1-k;var h=away?BA.away:cl?BA.exit:BA.hidden;' +
	'var t=[{perspective:800},{translateX:(h.tx+h.txW*BA.W)*q},{translateY:(h.ty+h.tyH*BA.H)*q},{scale:h.s+(1-h.s)*k},{scaleY:h.sy+(1-h.sy)*k}];' +
	"if(h.r){t.push({rotate:h.r*q+'deg'});}" +
	"if(h.rx){t.push({rotateX:h.rx*q+'deg'});}" +
	"if(h.ry){t.push({rotateY:h.ry*q+'deg'});}" +
	't=t.concat(spin(cl?k:1));' +
	'var o=h.o+(1-h.o)*k;' +
	'return{height:sh,width:sw,top:0,left:0,borderRadius:0,opacity:o<0?0:o>1?1:o,transform:t};}'

// Button press: Discord springs it a few px smaller depending on pressed (0/1) (useButtonScaleStyles).
// With the same pressed value, move between our effect's pressed look (hidden) and the original look
const BUTTON =
	'function BetterAnimationsButton(){var c=this.__closure;' +
	HELPERS +
	'var on=c.pressed.get()>0;var h=H0;' +
	'var t=[{perspective:600},{translateX:go(on?h.tx:0)},{translateY:go(on?h.ty:0)},{scale:go(on?h.s:1)},{scaleY:go(on?h.sy:1)}];' +
	"if(h.r){t.push({rotate:go(on?h.r+'deg':'0deg')});}" +
	"if(h.rx){t.push({rotateX:go(on?h.rx+'deg':'0deg')});}" +
	'var out={transform:t};if(h.o!==1){out.opacity=go(on?h.o:1);}return out;}'

export const CODES = {
	ALERT_CARD,
	ALERT_BACKDROP,
	TOAST,
	MENU,
	MENU_BACKDROP,
	FOLDER,
	NOTICE,
	MEDIA,
	BUTTON,
}

// ── Recognizing Discord worklets ─────────────────────────────────────

type Kind =
	| 'alertCard'
	| 'alertBackdrop'
	| 'toast'
	| 'menu'
	| 'menuBackdrop'
	| 'folder'
	| 'notice'
	| 'media'
	| 'button'

const has = (c: object, ...keys: string[]) => keys.every(k => k in c)

export function kindOf(closure: any): Kind | undefined {
	if (!closure || typeof closure !== 'object') return
	if ('withAlertModalSpring' in closure) {
		if (
			has(
				closure,
				'sharedIndex',
				'sharedTopHeight',
				'windowHeight',
				'sharedVisible',
			)
		)
			return 'alertCard'
		if (has(closure, 'sharedVisible', 'sharedTransitionState', 'cleanUp'))
			return 'alertBackdrop'
		return
	}
	if (
		has(
			closure,
			'toastHeight',
			'enterDelayMs',
			'ANIMATION_STATE_INPUT',
			'animationState',
			'withDelay',
		)
	)
		return 'toast'
	if (
		has(
			closure,
			'CONTEXT_MENU_MIN_SCALE',
			'positionX',
			'positionY',
			'visible',
			'cleanUp',
		)
	)
		return 'menu'
	if (
		has(closure, 'CONTEXT_MENU_SPRING', 'visible') &&
		Object.keys(closure).length <= 4
	)
		return 'menuBackdrop'
	if (
		has(
			closure,
			'FOLDER_SPRING_PHYSICS',
			'fromTop',
			'guildItemSize',
			'visible',
			'cleanUp',
		)
	)
		return 'folder'
	if (
		has(
			closure,
			'notificationGestureY',
			'scale',
			'initialized',
			'PAN_INPUT_RANGE',
			'extrapolateConfig',
			'interpolate',
		)
	)
		return 'notice'
	if (
		has(
			closure,
			'pressed',
			'width',
			'scaleAmountInPx',
			'ON_PRESS_SPRING',
			'withSpring',
			'interpolate',
		)
	)
		return 'button'
	if (
		has(
			closure,
			'entranceAnimationDriver',
			'startScale',
			'startTranslateX',
			'startTranslateY',
			'sourceWidth',
			'sourceHeight',
			'interpolate',
		)
	)
		return 'media'
}

const MODULE_OF: Record<Kind, ModuleKey> = {
	alertCard: 'alert',
	alertBackdrop: 'alert',
	toast: 'toast',
	menu: 'menu',
	menuBackdrop: 'menu',
	folder: 'folder',
	notice: 'notice',
	media: 'media',
	button: 'press',
}
const CODE_OF: Record<Kind, string> = {
	alertCard: ALERT_CARD,
	alertBackdrop: ALERT_BACKDROP,
	toast: TOAST,
	menu: MENU,
	menuBackdrop: MENU_BACKDROP,
	folder: FOLDER,
	notice: NOTICE,
	media: MEDIA,
	button: BUTTON,
}
const COUNTER: Record<Kind, keyof typeof status> = {
	alertCard: 'alerts',
	alertBackdrop: 'alerts',
	toast: 'toasts',
	menu: 'menus',
	menuBackdrop: 'menus',
	folder: 'folders',
	notice: 'notices',
	media: 'media',
	button: 'presses',
}

// ── Settings → values passed to worklets ─────────────────────────────────────

const baCache = new Map<string, any>()

/** Approximate size of the animated target (for computing the position pivot) */
function sizeOf(module: ModuleKey, W: number, H: number): [number, number] {
	switch (module) {
		case 'alert':
			return [Math.min(W - 32, 400), Math.min(H * 0.4, 320)]
		case 'toast':
			return [Math.min(W - 32, 360), 48]
		case 'notice':
			return [W - 16, 80]
		case 'menu':
			return [220, 240]
		case 'folder':
			return [48, 48]
		default:
			return [W, H]
	}
}

/** Step curve for Reanimated (must be a worklet) */
function reaSteps(E: any) {
	return (n: number) =>
		typeof E.steps === 'function'
			? E.steps(n, false)
			: makeWorklet(
					'function BetterAnimationsSteps(t){var c=this.__closure;return t>=1?1:Math.floor(t*c.n)/c.n;}',
					{ n },
				)
}

/** Reanimated curve (to pass to code running on the UI thread) */
export function reaEasing(key: string) {
	const E = Rea?.Easing
	return E ? easingFrom(E, key, reaSteps(E)) : undefined
}

export function animationConfigFor(module: ModuleKey) {
	const m = active(module)
	if (!m || !Rea?.Easing || !reaTiming || !reaSpring) return
	const W = Dimensions.get('window')
	const key = `${version}:${module}:${m.effect}:${m.duration}:${m.easing}:${m.exit}:${m.direction}:${m.position}:${W.width}x${W.height}`
	let ba = baCache.get(key)
	if (ba) return ba
	const E = Rea.Easing
	const spring = m.easing === 'spring'
	const [w, hgt] = sizeOf(module, W.width, W.height)
	const move = { direction: m.direction, position: m.position }
	ba = {
		hidden: applyMove(effectOf(module, m.effect).hidden, move, w, hgt),
		exit: applyMove(
			exitEffectOf(module, m.effect, m.exit).hidden,
			move,
			w,
			hgt,
		),
		spring,
		springCfg: springFor(m.duration, 0.55),
		timing: {
			duration: m.duration,
			easing: spring ? E.linear : easingFrom(E, m.easing, reaSteps(E)),
		},
		fade: {
			duration: Math.max(80, Math.round(m.duration * 0.75)),
			easing: E.out(E.quad),
		},
		W: W.width,
		H: W.height,
		t4: timing4,
		s4: spring4,
		dim: 1,
	}
	baCache.set(key, ba)
	if (baCache.size > 24) baCache.delete(baCache.keys().next().value as string)
	return ba
}

/** Backdrop scrim intensity: 1 by default, the chosen value for solid, 0 for none */
function backdropDim() {
	const b = active('backdrop')
	if (!b) return 1
	if (b.effect === 'none') return 0
	return Math.max(0, Math.min(1, b.amount ?? 0.6))
}

const BACKDROP_KINDS = new Set<Kind>(['alertBackdrop', 'menuBackdrop'])

// ── Photo/video viewer ─────────────────────────────────────────────

/** Whether our effect is used on close (Default = swipe down/up to dismiss like Discord) */
function mediaExitEffect(m: ModuleSettings): Effect | undefined {
	if (!m.exit || m.exit === 'default') return
	const e = exitEffectOf('media', m.effect, m.exit)
	if (e.id === 'default' || e.id === 'none' || !e.hidden) return
	return e
}

const mediaCache = new Map<string, any>()
function mediaConfig(m: ModuleSettings) {
	const W = Dimensions.get('window')
	const key = `${version}:${m.effect}:${m.exit}:${m.direction}:${m.position}:${W.width}x${W.height}`
	let ba = mediaCache.get(key)
	if (ba) return ba
	const move = { direction: m.direction, position: m.position }
	const enterCustom = m.effect !== 'default' && m.effect !== 'none'
	const e = mediaExitEffect(m)
	const hidden = applyMove(
		effectOf('media', m.effect).hidden,
		move,
		W.width,
		W.height,
	)
	ba = {
		hidden,
		exit: e ? applyMove(e.hidden, move, W.width, W.height) : hidden,
		// 1 = from the tapped spot like Discord (resizing as it goes), 2 = smooth grow, 0 = effect
		mode: !enterCustom || m.effect === 'zoom' ? 1 : m.effect === 'grow' ? 2 : 0,
		away: normalize({ o: 0, s: 0.9 }),
		modeExit: e?.id === 'zoom' ? 1 : e?.id === 'grow' ? 2 : 0,
		W: W.width,
		H: W.height,
	}
	mediaCache.set(key, ba)
	if (mediaCache.size > 8)
		mediaCache.delete(mediaCache.keys().next().value as string)
	return ba
}

const mediaSettings = () => {
	const s = settings()
	return s.enabled && !s.noAnimations ? s.modules.media : undefined
}

const PRESENTER_PATH =
	'modules/media_viewer/native/components/MediaViewerItemPresenter.tsx'
const presenterWrappers = new WeakMap<Function, Function>()

/** Index of the first tapped photo and of the photo being drawn (the thumbnail position is only known for the first tapped photo) */
let initialIndex: number | undefined
let renderingIndex: number | undefined
/** Per-photo thumbnail positions found on open (shared value: {o, cover, list[index]}) */
let mediaTargets: any

function toRect(
	x: unknown,
	y: unknown,
	w: unknown,
	h: unknown,
): MediaRect | undefined {
	const r = { x: Number(x), y: Number(y), w: Number(w), h: Number(h) }
	return [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.w > 0 && r.h > 0
		? r
		: undefined
}

/** Using the first tapped thumbnail position, find the other thumbnail positions in the same group */
function findMediaTargets(opts: any, index: number) {
	mediaTargets = undefined
	const m = mediaSettings()
	if (!m || !mediaExitEffect(m) || !ensureReanimated()) return
	const sv = makeMutable(null)
	if (!sv) return
	mediaTargets = sv
	const count = Array.isArray(opts?.initialSources)
		? opts.initialSources.length
		: 0
	const got = (o: MediaRect | undefined, cover: boolean) => {
		if (!o) return
		nativeMediaSiblings(o).then(r => {
			if (!r || mediaTargets !== sv) return
			const list: Array<MediaRect | null> = []
			const n = Math.max(count, index + r.rects.length - r.index)
			for (let i = 0; i < n; i++)
				list.push(r.rects[i - index + r.index] ?? null)
			setShared(sv, { o, cover, list })
		})
	}
	const v = opts?.originViewOrOriginLayout
	try {
		if (typeof v?.measureInWindow === 'function')
			v.measureInWindow((x: number, y: number, w: number, h: number) =>
				got(toRect(x, y, w, h), false),
			)
		else if (v)
			got(toRect(v.x, v.y, v.width, v.height), v.resizeMode === 'cover')
	} catch (e) {
		report('media', e)
	}
}

/** Open viewer progress (shared value) → closing flag (our shared value) */
const closingOf = new WeakMap<object, any>()
let lastDriver: any
let discordTiming: ((...a: any[]) => any) | undefined

function makeMutable(v: unknown) {
	const mk = Rea?.makeMutable
	return typeof mk === 'function' ? mk(v) : undefined
}

function setShared(sv: any, v: unknown) {
	if (typeof sv?.set === 'function') sv.set(v)
	else sv.value = v
}

function swapMedia(updater: any, closure: any) {
	const m = mediaSettings()
	if (!m) return updater
	const enterCustom = m.effect !== 'default' && m.effect !== 'none'
	if (!enterCustom && !mediaExitEffect(m)) return updater
	if (!ensureReanimated()) return updater
	const driver = closure.entranceAnimationDriver
	let closing = closingOf.get(driver)
	if (!closing) {
		closing = makeMutable(0)
		if (closing) closingOf.set(driver, closing)
	}
	lastDriver = driver
	status.media++
	const isOrigin =
		renderingIndex === undefined ||
		initialIndex === undefined ||
		renderingIndex === initialIndex
	return makeWorklet(MEDIA, {
		...closure,
		BA: mediaConfig(m),
		BA_closing: closing ?? null,
		BA_orig: updater,
		BA_isOrigin: isOrigin,
		BA_targets: isOrigin ? null : (mediaTargets ?? null),
		BA_index: renderingIndex ?? 0,
	})
}

/** Returns the worklet swapped for ours if it's a Discord worklet, otherwise the original */
export function swapWorklet(updater: any) {
	const closure = updater?.__closure
	if (!closure || closure.BA) return updater
	const kind = kindOf(closure)
	if (!kind) return updater
	if (kind === 'media') return swapMedia(updater, closure)
	const parent = MODULE_OF[kind]
	const backdrop = BACKDROP_KINDS.has(kind)
	// The backdrop: when that sheet's effect or the backdrop setting changed
	const module: ModuleKey | undefined = active(parent)
		? parent
		: backdrop && active('backdrop')
			? 'backdrop'
			: undefined
	if (!module || !ensureReanimated()) return updater
	let ba = animationConfigFor(module)
	if (!ba) return updater
	if (backdrop) {
		ba = { ...ba, dim: backdropDim() }
		status.backdrops++
	}
	;(status as any)[COUNTER[kind]]++
	return makeWorklet(CODE_OF[kind], {
		...closure,
		BA_withTiming: reaTiming,
		BA_withSpring: reaSpring,
		BA: ba,
	})
}

// ── Finding modules / patching ───────────────────────────────────────────

const REA_SIGNATURE = /^function [\w$]*\(toValue,userConfig,callback\)/

/** Picks reanimated's original withTiming / withSpring. Falls back to Discord's wrapper (4 arguments) */
function pickAnimationFn(
	name: 'withTiming' | 'withSpring',
): [any, boolean] | undefined {
	let fallback: any
	for (const [mod] of lookupModules(withProps(name) as any) as any) {
		const fn = mod?.[name]
		const code = fn?.__initData?.code
		if (typeof fn !== 'function' || typeof code !== 'string') continue
		if (REA_SIGNATURE.test(code)) return [fn, false]
		if (/shouldAnimate/.test(code)) fallback ??= fn
	}
	if (fallback) return [fallback, true]
}

function findReanimated() {
	for (const [mod] of lookupModules(
		withProps('useAnimatedStyle', 'Easing') as any,
	) as any) {
		if (mod?.Easing?.linear?.__workletHash !== undefined) return mod
	}
}

let lastTry = 0
/** Finds the reanimated functions the first time they're needed (so the plugin can start early) */
export function ensureReanimated() {
	if (status.found.reanimated) return true
	const now = Date.now()
	if (now - lastTry < 2000) return false
	lastTry = now
	try {
		Rea ??= findReanimated()
		const t = reaTiming ? undefined : pickAnimationFn('withTiming')
		const s = reaSpring ? undefined : pickAnimationFn('withSpring')
		if (t) [reaTiming, timing4] = t
		if (s) [reaSpring, spring4] = s
	} catch (e) {
		report('reanimated', e)
	}
	status.found.reanimated = !!(Rea && reaTiming && reaSpring)
	return status.found.reanimated
}

/**
 * Changes the speed/easing of the withTiming that drives progress (entranceAnimationDriver) when the photo/video viewer opens.
 * Recognized by the end-callback closure of Discord's wrapper withTiming(value, config, 'respect-motion-settings', end callback)
 */
export function patchMediaTiming(
	cleanup: (...fns: Array<() => unknown>) => void,
) {
	// Which photo was tapped to open it
	cleanup(
		getModules(
			withProps('openMediaModal') as any,
			(mod: any) => {
				if (typeof mod?.openMediaModal !== 'function') return
				cleanup(
					instead(
						mod,
						'openMediaModal',
						function (this: unknown, args: any[], orig: (...a: any[]) => any) {
							const i = args[0]?.initialIndex
							initialIndex = typeof i === 'number' ? i : 0
							try {
								findMediaTargets(args[0], initialIndex)
							} catch (e) {
								report('media', e)
							}
							return orig.apply(this, args)
						},
					),
				)
			},
			{ max: 1 } as any,
		) as any,
	)
	// Remember the index while drawing a single photo (useAnimatedStyle → swapMedia is called inside it)
	cleanup(
		getModuleWithImportedPath(PRESENTER_PATH, (exports: any) => {
			const Orig = exports?.default
			if (typeof Orig !== 'function' || presenterWrappers.has(Orig)) return
			const Wrapped = function BetterAnimationsMediaPresenter(props: any) {
				const prev = renderingIndex
				renderingIndex =
					typeof props?.index === 'number' ? props.index : undefined
				try {
					return Orig(props)
				} finally {
					renderingIndex = prev
				}
			}
			presenterWrappers.set(Orig, Wrapped)
			cleanup(
				beforeJSX(Orig, (args: any[]) => [Wrapped, ...args.slice(1)] as any),
			)
		}) as any,
	)
	const done = new Set<any>()
	cleanup(
		getModules(
			withProps('withTiming') as any,
			(mod: any) => {
				if (!mod || done.has(mod)) return
				const desc = Object.getOwnPropertyDescriptor(mod, 'withTiming')
				if (
					!desc ||
					!('value' in desc) ||
					!desc.writable ||
					typeof desc.value !== 'function'
				)
					return
				if (!/shouldAnimate/.test(desc.value.__initData?.code ?? '')) return
				done.add(mod)
				status.found.media = true
				discordTiming = desc.value
				cleanup(
					instead(
						mod,
						'withTiming',
						function (this: unknown, args: any[], orig: (...a: any[]) => any) {
							try {
								const cb = args[3]
								if (
									cb?.__closure &&
									'setUseEntranceAnimationState' in cb.__closure
								) {
									const m = active('media')
									if (m && ensureReanimated()) {
										const duration = m.effect === 'none' ? 1 : m.duration
										const easing = reaEasing(
											m.easing === 'spring' ? 'back' : m.easing,
										)
										args = [
											args[0],
											{
												...(args[1] ?? {}),
												duration,
												...(easing ? { easing } : {}),
											},
											...args.slice(2),
										]
										status.media++
									}
								}
							} catch (e) {
								report('media', e)
							}
							return orig.apply(this, args)
						},
					),
				)
			},
			{ max: 10 } as any,
		) as any,
	)
	// Close: Discord pushes it down/up with withSpring and then calls handleClose.
	// With our effect, instead run progress back 1 → 0 (our worklet draws the exit) and close with the same callback when done
	const doneSpring = new Set<any>()
	cleanup(
		getModules(
			withProps('withSpring') as any,
			(mod: any) => {
				if (!mod || doneSpring.has(mod)) return
				const desc = Object.getOwnPropertyDescriptor(mod, 'withSpring')
				if (
					!desc ||
					!('value' in desc) ||
					!desc.writable ||
					typeof desc.value !== 'function'
				)
					return
				if (
					!/shouldAnimate|respect-motion/.test(
						desc.value.__initData?.code ?? '',
					)
				)
					return
				doneSpring.add(mod)
				cleanup(
					instead(
						mod,
						'withSpring',
						function (this: unknown, args: any[], orig: (...a: any[]) => any) {
							try {
								const cb = args[3]
								if (
									cb?.__closure &&
									'handleClose' in cb.__closure &&
									lastDriver &&
									discordTiming
								) {
									const m = mediaSettings()
									const closing = closingOf.get(lastDriver)
									if (
										m &&
										closing &&
										mediaExitEffect(m) &&
										ensureReanimated()
									) {
										const easing = reaEasing(
											m.easing === 'spring' ? 'back' : m.easing,
										)
										setShared(closing, 1)
										setShared(
											lastDriver,
											discordTiming(
												0,
												{ duration: m.duration, ...(easing ? { easing } : {}) },
												args[2] ?? 'respect-motion-settings',
												cb,
											),
										)
										nativeMediaUnwind({
											duration: m.duration,
											easing: m.easing,
										})
										status.media++
										// The dragged position returns to center (the close callback is above)
										return orig.apply(this, [0, args[1], args[2]])
									}
								}
							} catch (e) {
								report('media', e)
							}
							return orig.apply(this, args)
						},
					),
				)
			},
			{ max: 10 } as any,
		) as any,
	)
}

export function patchWorklets(cleanup: (...fns: Array<() => unknown>) => void) {
	const done = new Set<any>()
	const patch = (mod: any) => {
		if (!mod || done.has(mod)) return
		const desc = Object.getOwnPropertyDescriptor(mod, 'useAnimatedStyle')
		// Getters pointing at another module (re-exports) change along with it when the original is patched
		if (
			!desc ||
			!('value' in desc) ||
			!desc.writable ||
			typeof desc.value !== 'function'
		)
			return
		done.add(mod)
		status.found.worklets = true
		cleanup(
			instead(
				mod,
				'useAnimatedStyle',
				function (this: unknown, args: any[], orig: (...a: any[]) => any) {
					try {
						const next = swapWorklet(args[0])
						if (next !== args[0]) args = [next, ...args.slice(1)]
					} catch (e) {
						report('worklets', e)
					}
					return orig.apply(this, args)
				},
			),
		)
	}
	cleanup(
		getModules(withProps('useAnimatedStyle') as any, (mod: any) => patch(mod), {
			max: 20,
		} as any) as any,
	)
}
