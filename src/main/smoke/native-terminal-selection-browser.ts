import {
  nativeTerminalViewPoint,
  nativeTerminalViewRect,
} from './native-terminal-browser-coordinates'
import { createHash } from 'node:crypto'
import { clipboard, type BrowserWindow, type Rectangle } from 'electron'
import type { ManagedPty } from '../pty/pty-supervisor'
import type { NativeTerminalApplication } from '../terminal/native-terminal-application'
import { NativeTerminalAdmissionError } from '../../shared/native-terminal'
import { UI_RESPONSIVENESS_BUDGET } from '../../shared/ui-responsiveness-budget'
import { serializeSmokeJsValue } from './smoke-js-literal'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

/** Closed synthetic-gesture diagnostics; never includes text, URI or host paths. */
export function nativeSelectionPointerObservation(
  input: Extract<
    import('../../shared/native-terminal-input').NativeTerminalInputOperation,
    { kind: 'pointer' }
  >,
  result: import('../../shared/native-terminal-input').NativeTerminalInputCompletion,
  phase: string,
) {
  return {
    phase,
    x: input.x,
    y: input.y,
    button: input.button,
    action: input.action,
    modifiers: input.modifiers,
    captured: result.captured,
    selectionResult: result.selectionResult,
    linkCandidate: result.linkCandidate,
  }
}

export function nativeSelectionHitCensusScript(
  session: string,
  x: number,
  y: number,
): string {
  return `(()=>{const panel=[...document.querySelectorAll('.terminal-surface')].find(n=>n.getAttribute('data-terminal-session')===${serializeSmokeJsValue(session)}),pane=panel?.querySelector('.native-terminal-pane');
const describe=n=>({tag:n?.tagName??null,role:n?.getAttribute('role')?.slice(0,32)??null,classes:typeof n?.className==='string'?n.className.slice(0,128):null});
const bounds=n=>{if(!n)return null;const r=n.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height};};
const menus=[...document.querySelectorAll('.terminal-context-menu')],canvas=pane?.querySelector('canvas');return{viewport:{width:globalThis.innerWidth??null,height:globalThis.innerHeight??null,dpr:globalThis.devicePixelRatio??null},paneBounds:bounds(pane),canvasBounds:bounds(canvas),canvasBacking:canvas?{width:canvas.width,height:canvas.height}:null,point:{x:${x},y:${y}},menus:menus.length,menuBounds:menus.slice(0,4).map(bounds),hits:document.elementsFromPoint(${x},${y}).slice(0,8).map(describe),active:describe(document.activeElement),pane:!!pane,readonly:pane?.getAttribute('aria-readonly')==='true',canvas:!!pane?.querySelector('canvas'),nativeHit:!!pane&&pane.contains(document.elementsFromPoint(${x},${y})[0]),statusCount:pane?.querySelectorAll('[role="status"]').length??0,hidden:panel?.hidden??null};})()`
}

export function paneScript(session: string, readiness = false): string {
  return `const panel=[...document.querySelectorAll('.terminal-surface')].find(node=>node.getAttribute('data-terminal-session')===${serializeSmokeJsValue(session)}),pane=panel?.querySelector('.native-terminal-pane'),surface=pane?.querySelector('[id^="native-terminal-"]'),canvas=surface?.querySelector('canvas'),input=pane?.querySelector('textarea');${readiness ? 'if(!pane?.isConnected||!surface?.isConnected||!canvas?.isConnected||!input?.isConnected)return undefined;' : "if(!pane||!surface||!canvas||!input)throw new Error('native-selection-elements');"}const viewId=surface.id.slice('native-terminal-'.length);`
}
export function nativeSelectionReadinessScript(session: string): string {
  return `(async()=>{${paneScript(session, true)}try{await window.hvir.invoke('native-terminal:selection',{viewId,action:'state'});return true;}catch(error){if(/native-selection-(source-stale|stale|unavailable|not-drawn)|Error: cancelled$/.test(String(error)))return false;throw error;}})()`
}
export const clipboardInstall = (isolated: boolean, queryProgress = false) => `(() => {
 const clipboard=navigator.clipboard;if(!clipboard?.writeText)throw new Error('native-selection-clipboard-unavailable');
 const descriptor=Object.getOwnPropertyDescriptor(clipboard,'writeText'),write=clipboard.writeText.bind(clipboard),open=window.open;
 const probe={writes:[],opens:[],active:true,frames:0,last:performance.now(),maxGapMs:0,timeOriginMs:performance.timeOrigin,worstGap:null,firstFrameDelivery:null,visibilityTransitions:[],visibilityTransitionCount:0,timingReadFailed:false};
 const viewState=()=>{try{const visible=Object.getOwnPropertyDescriptor(Document.prototype,'visibilityState').get.call(document);return{nativeVisibility:visible==='visible'||visible==='hidden'?visible:null,focused:document.hasFocus()===true};}catch{return{nativeVisibility:null,focused:null,readFailed:true};}};
 probe.lastViewState=viewState();probe.startedMs=probe.last;
 const progress=${queryProgress}?{intervalMs:10,unavailable:false,totalTimerCallbacks:0,worst:null,records:[],crossingCount:0,truncated:false}:undefined;
 let timerHandle,callbackFromMs=probe.last,timerLastMs=probe.last,timerCount=0,firstTimerMs=null,lastTimerMs=null,maxSilenceMs=0;
 const recordProgress=(from,to,entry,worst,initial)=>{
   if(!progress)return;
   try{
     const crossing=to-from>${UI_RESPONSIVENESS_BUDGET.responsivenessMaxMs};
     if(worst||crossing){
       const callbacks=entry===undefined||callbackFromMs===undefined?null:{fromMs:callbackFromMs,toMs:entry,fromEpochMs:probe.timeOriginMs+callbackFromMs,toEpochMs:probe.timeOriginMs+entry,durationMs:entry-callbackFromMs,entryMinusFrameTimestampMs:entry-to};
       const unavailable=progress.unavailable||!callbacks;
       const record={origin:initial?'install-to-first-advancing-raf':'advancing-raf-to-advancing-raf',frame:{fromMs:from,toMs:to,fromEpochMs:probe.timeOriginMs+from,toEpochMs:probe.timeOriginMs+to,durationMs:to-from},callbacks,timer:{unavailable,callbacks:unavailable?null:timerCount,firstMs:unavailable?null:firstTimerMs,lastMs:unavailable?null:lastTimerMs,maxSilenceMs:unavailable?null:Math.max(maxSilenceMs,entry-Math.max(timerLastMs,callbackFromMs))}};
       if(worst)progress.worst=record;
       if(crossing){progress.crossingCount++;if(progress.records.length<16)progress.records.push(record);else progress.truncated=true;}
     }
   }catch{progress.unavailable=true;}
   callbackFromMs=entry;timerCount=0;firstTimerMs=null;lastTimerMs=null;maxSilenceMs=0;
 };
 probe.callbackProgress=progress;
 const visibilityChanged=event=>{try{const now=performance.now();probe.visibilityTransitionCount++;probe.visibilityTransitions.push({atMs:now,epochMs:probe.timeOriginMs+now,trusted:event.isTrusted===true,...viewState()});if(probe.visibilityTransitions.length>16)probe.visibilityTransitions.shift();}catch{probe.timingReadFailed=true;}};
 try{document.addEventListener('visibilitychange',visibilityChanged,true);}catch{probe.timingReadFailed=true;}
 const longTasks={supported:false,unavailable:false,count:0,records:[],worst:null};let longTaskObserver;
 const recordLongTasks=entries=>{if(!probe.active)return;try{for(const entry of entries){longTasks.count++;const fromMs=entry.startTime,durationMs=entry.duration;if(!Number.isFinite(fromMs)||!Number.isFinite(durationMs)||durationMs<0){longTasks.unavailable=true;continue;}const span={fromMs,toMs:fromMs+durationMs,fromEpochMs:probe.timeOriginMs+fromMs,toEpochMs:probe.timeOriginMs+fromMs+durationMs,durationMs};if(longTasks.records.length<16)longTasks.records.push(span);if(!longTasks.worst||durationMs>longTasks.worst.durationMs)longTasks.worst=span;}}catch{longTasks.unavailable=true;}};
 probe.flushLongTasks=()=>{try{if(longTaskObserver)recordLongTasks(longTaskObserver.takeRecords());}catch{longTasks.unavailable=true;}};
 try{longTasks.supported=typeof PerformanceObserver==='function'&&PerformanceObserver.supportedEntryTypes.includes('longtask');if(longTasks.supported){longTaskObserver=new PerformanceObserver(list=>{try{recordLongTasks(list.getEntries());}catch{longTasks.unavailable=true;}});longTaskObserver.observe({type:'longtask',buffered:false});}}catch{longTasks.unavailable=true;}
 probe.longTasks=longTasks;
 const nativeApiTiming={supported:false,unavailable:false,spans:['get-video-frame','canvas-create','canvas-upload','canvas-submit','frame-close','texture-release'].map(name=>({name,count:0,worst:null}))};let nativeApiObserver;
 const nativeApiNames=new Map(nativeApiTiming.spans.map(span=>['hvir.native.presentation.'+span.name,span]));
 const recordNativeApi=entries=>{if(!probe.active)return;try{for(const entry of entries){const result=nativeApiNames.get(entry.name);if(!result)continue;result.count++;const fromMs=entry.startTime,durationMs=entry.duration;if(!Number.isFinite(fromMs)||!Number.isFinite(durationMs)||durationMs<0){nativeApiTiming.unavailable=true;continue;}if(!result.worst||durationMs>result.worst.durationMs)result.worst={fromMs,toMs:fromMs+durationMs,fromEpochMs:probe.timeOriginMs+fromMs,toEpochMs:probe.timeOriginMs+fromMs+durationMs,durationMs};}}catch{nativeApiTiming.unavailable=true;}};
 probe.flushNativeApiTiming=()=>{try{if(nativeApiObserver)recordNativeApi(nativeApiObserver.takeRecords());}catch{nativeApiTiming.unavailable=true;}};
 try{nativeApiTiming.supported=typeof PerformanceObserver==='function'&&PerformanceObserver.supportedEntryTypes.includes('measure');if(nativeApiTiming.supported){nativeApiObserver=new PerformanceObserver(list=>{try{recordNativeApi(list.getEntries());}catch{nativeApiTiming.unavailable=true;}});nativeApiObserver.observe({type:'measure',buffered:false});}}catch{nativeApiTiming.unavailable=true;}
 probe.nativeApiTiming=nativeApiTiming;
 Object.defineProperty(clipboard,'writeText',{configurable:true,value:async text=>{const bytes=new TextEncoder().encode(text),hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');if(${isolated})await write(text);probe.writes.push({bytes:bytes.length,sha256:hash});if(probe.writes.length>64)throw new Error('native-selection-clipboard-observation-bound');}});
 window.open=(target,frame,features)=>{probe.opens.push({target:String(target),frame,features});return null;};
 // A queued RAF frame timestamp can precede this probe's performance.now() boundary.
 // Ignore nonadvancing timestamps without rewinding the baseline or counting a measured frame.
 const tick=now=>{if(!probe.active)return;let entry;if(progress)try{entry=performance.now();if(!Number.isFinite(entry))throw new Error('callback-clock');}catch{entry=undefined;progress.unavailable=true;}if(now<=probe.last){requestAnimationFrame(tick);return;}if(!probe.firstFrameDelivery)try{const deliveredMs=entry??performance.now();probe.firstFrameDelivery={frameMs:now,deliveredMs,frameEpochMs:probe.timeOriginMs+now,deliveredEpochMs:probe.timeOriginMs+deliveredMs};}catch{probe.timingReadFailed=true;}const from=probe.last,worst=now-from>probe.maxGapMs,initial=probe.frames===0;probe.frames++;probe.maxGapMs=Math.max(probe.maxGapMs,now-probe.last);probe.last=now;requestAnimationFrame(tick);recordProgress(from,now,entry,worst,initial);try{const current=viewState();if(worst)probe.worstGap={fromMs:from,toMs:now,fromEpochMs:probe.timeOriginMs+from,toEpochMs:probe.timeOriginMs+now,fromView:probe.lastViewState,toView:current};probe.lastViewState=current;}catch{probe.timingReadFailed=true;}};requestAnimationFrame(tick);
 probe.restore=()=>{probe.active=false;try{if(timerHandle!==undefined)clearInterval(timerHandle);}catch{if(progress)progress.unavailable=true;}try{longTaskObserver?.disconnect();}catch{longTasks.unavailable=true;}try{nativeApiObserver?.disconnect();}catch{nativeApiTiming.unavailable=true;}try{document.removeEventListener('visibilitychange',visibilityChanged,true);}catch{probe.timingReadFailed=true;}window.open=open;if(descriptor)Object.defineProperty(clipboard,'writeText',descriptor);else delete clipboard.writeText;delete window.nativeSelectionProbe;};window.nativeSelectionProbe=probe;
 if(progress)try{timerHandle=setInterval(()=>{
   if(!probe.active)return;
   try{const at=performance.now();if(!Number.isFinite(at)||at<timerLastMs)throw new Error('timer-clock');
     progress.totalTimerCallbacks++;timerCount++;firstTimerMs??=at;lastTimerMs=at;
     maxSilenceMs=Math.max(maxSilenceMs,at-Math.max(timerLastMs,callbackFromMs));timerLastMs=at;
   }catch{progress.unavailable=true;}
 },10);}catch{progress.unavailable=true;}
 return true;
})()`
interface NativeViewFacts {
  nativeVisibility: 'visible' | 'hidden' | null
  focused: boolean | null
  readFailed?: boolean
}
interface NativeCallbackInterval {
  origin: 'install-to-first-advancing-raf' | 'advancing-raf-to-advancing-raf'
  frame: {
    fromMs: number
    toMs: number
    fromEpochMs: number
    toEpochMs: number
    durationMs: number
  }
  callbacks: {
    fromMs: number
    toMs: number
    fromEpochMs: number
    toEpochMs: number
    durationMs: number
    entryMinusFrameTimestampMs: number
  } | null
  timer: {
    unavailable: boolean
    callbacks: number | null
    firstMs: number | null
    lastMs: number | null
    maxSilenceMs: number | null
  }
}
interface ClipboardProof {
  writes: { bytes: number; sha256: string }[]
  opens: { target: string; frame: string; features: string }[]
  frames: number
  maxGapMs: number
  rendererTiming: {
    timeOriginMs: number
    startedMs: number
    callbackProgress?: {
      intervalMs: 10
      unavailable: boolean
      totalTimerCallbacks: number
      worst: NativeCallbackInterval | null
      records: NativeCallbackInterval[]
      crossingCount: number
      truncated: boolean
    }
    firstFrameDelivery: {
      frameMs: number
      deliveredMs: number
      frameEpochMs: number
      deliveredEpochMs: number
    } | null
    worstGap: {
      fromMs: number
      toMs: number
      fromEpochMs: number
      toEpochMs: number
      fromView: NativeViewFacts
      toView: NativeViewFacts
    } | null
    visibilityTransitions: (NativeViewFacts & {
      atMs: number
      epochMs: number
      trusted: boolean
    })[]
    visibilityTransitionCount: number
    visibilityTransitionsTruncated: boolean
    timingReadFailed: boolean
    nativeApiTiming: {
      supported: boolean
      unavailable: boolean
      spans: {
        name: string
        count: number
        worst: {
          fromMs: number
          toMs: number
          fromEpochMs: number
          toEpochMs: number
          durationMs: number
        } | null
      }[]
    }
    longTasks: {
      supported: boolean
      unavailable: boolean
      count: number
      records: {
        fromMs: number
        toMs: number
        fromEpochMs: number
        toEpochMs: number
        durationMs: number
      }[]
      worst: {
        fromMs: number
        toMs: number
        fromEpochMs: number
        toEpochMs: number
        durationMs: number
      } | null
      truncated: boolean
    }
  }
}

export function nativeSelectionBrowser(
  win: BrowserWindow,
  native: NativeTerminalApplication,
  managed: ManagedPty,
) {
  const sessionId = managed.id,
    instanceId = managed.instanceId,
    owner = { id: managed.ownerId, generation: managed.ownerGeneration },
    scope = paneScript(sessionId)
  let handle: string | undefined
  const assertLayoutOwner = () => {
    const record = native.sessions.get(sessionId)
    if (
      !record ||
      record.retiring ||
      record.unavailable ||
      record.session.sessionId !== sessionId ||
      record.session.instanceId !== instanceId ||
      record.session.ownerId !== owner.id ||
      record.session.ownerGeneration !== owner.generation ||
      (handle !== undefined && record.handle !== handle)
    )
      throw new Error('native-selection-layout-owner')
    handle ??= record.handle
  }
  const wait = async (check: () => boolean | Promise<boolean>, phase: string) => {
    const deadline = Date.now() + 15000
    do {
      if (await check()) return
      await new Promise<void>((resolve) => setTimeout(resolve, 25))
    } while (Date.now() < deadline)
    throw new Error('native-selection-' + phase + '-timeout')
  }
  const readLayout = async (readiness: boolean) => {
    assertLayoutOwner()
    let geometry
    try {
      geometry = (await native.inspectRetained(sessionId, owner)).geometry
    } catch (error) {
      assertLayoutOwner()
      if (readiness && error instanceof NativeTerminalAdmissionError) return undefined
      throw error
    }
    assertLayoutOwner()
    const bounds = (await win.webContents.executeJavaScript(
      `(()=>{${paneScript(sessionId, readiness)}const r=pane.getBoundingClientRect(),c=canvas.getBoundingClientRect();return{x:r.x,y:r.y,viewId,width:r.width,height:r.height,canvasWidth:canvas.width,canvasHeight:canvas.height,canvasCssWidth:c.width,canvasCssHeight:c.height,dpr:devicePixelRatio};})()`,
    )) as
      | {
          x: number
          y: number
          viewId: string
          width: number
          height: number
          canvasWidth: number
          canvasHeight: number
          canvasCssWidth: number
          canvasCssHeight: number
          dpr: number
        }
      | undefined
    assertLayoutOwner()
    if (!bounds) return undefined
    if (
      Math.fround(bounds.dpr) !== geometry.backingScale ||
      Math.round(bounds.width * bounds.dpr) !== geometry.width
    )
      if (readiness) return undefined
      else throw new Error('native-selection-layout-not-current')
    return { geometry, bounds }
  }
  const layout = async () => {
    const value = await readLayout(false)
    if (!value) throw new Error('native-selection-elements')
    return value
  }
  const mouse = (
    type: 'mouseDown' | 'mouseUp' | 'mouseMove',
    x: number,
    y: number,
    button: 'left' | 'right' = 'left',
    clickCount = 1,
    modifiers: ('control' | 'meta' | 'shift' | 'leftbuttondown')[] = [],
  ) => {
    const view = nativeTerminalViewPoint({ x, y }, win.webContents.getZoomFactor())
    win.webContents.sendInputEvent({
      type,
      x: Math.round(view.x),
      y: Math.round(view.y),
      button,
      clickCount,
      modifiers,
    })
  }
  const point = async (column: number, row: number) => {
    let observed: Awaited<ReturnType<typeof layout>> | undefined
    await wait(async () => {
      try {
        observed = await layout()
        return true
      } catch (error) {
        if (!(error instanceof NativeTerminalAdmissionError)) throw error
        return false
      }
    }, 'point-layout')
    if (!observed) throw new Error('native-selection-elements')
    const { geometry: g, bounds: b } = observed
    return {
      x: b.x + (g.paddingLeft + g.cellWidth * column) / g.backingScale,
      y: b.y + (g.paddingTop + g.cellHeight * row) / g.backingScale,
    }
  }
  const clear = async (): Promise<unknown> =>
    win.webContents.executeJavaScript(
      `(async()=>{${scope}return window.hvir.invoke('native-terminal:selection',{viewId,action:'selection-clear'});})()`,
    )
  const drawn = async () =>
    (await win.webContents.executeJavaScript(
      nativeSelectionReadinessScript(managed.id),
    )) === true
  const ready = () => wait(drawn, 'drawn-current-screen')
  const accommodateGrid = async (current: () => boolean) => {
    const before = await layout(),
      handle = native.sessions.get(managed.id)?.handle
    if (before.geometry.rows >= 20)
      return { action: false, before: before.geometry, after: before.geometry }
    if (!handle || !current()) throw new Error('native-selection-resize-owner')
    const start = (await win.webContents.executeJavaScript(
      `(()=>{const separator=document.querySelector('[role="separator"][aria-label="Resize terminal"]');if(!separator)throw new Error('native-selection-resizer-missing');const r=separator.getBoundingClientRect(),x=Math.round(r.x+Math.min(24,r.width/4)),y=Math.round(r.y+r.height/2),hit=document.elementFromPoint(x,y);if(!hit||!separator.contains(hit)||hit.closest('[data-resizer-action]'))throw new Error('native-selection-resizer-hit');return{x,y};})()`,
    )) as { x: number; y: number }
    const end = {
      x: start.x,
      y:
        start.y -
        Math.ceil(
          ((21 - before.geometry.rows) * before.geometry.cellHeight) /
            before.geometry.backingScale,
        ),
    }
    console.log(
      'HVIR_NATIVE_SELECTION_RESIZE ' +
        JSON.stringify({ before: before.geometry, start, end }),
    )
    mouse('mouseMove', start.x, start.y)
    mouse('mouseDown', start.x, start.y)
    mouse('mouseMove', end.x, end.y)
    mouse('mouseUp', end.x, end.y)
    let accepted: typeof before | undefined
    await wait(async () => {
      if (!current() || native.sessions.get(managed.id)?.handle !== handle)
        throw new Error('native-selection-resize-owner')
      const a = await readLayout(true)
      if (
        !a ||
        a.geometry.serial <= before.geometry.serial ||
        a.geometry.rows < 20 ||
        !(await drawn())
      )
        return false
      const b = await readLayout(true)
      if (!b) return false
      const g = b.geometry,
        bounds = b.bounds
      if (
        a.geometry.serial !== g.serial ||
        a.geometry.width !== g.width ||
        a.geometry.height !== g.height ||
        g.columns !== before.geometry.columns ||
        Math.fround(bounds.dpr) !== g.backingScale ||
        Math.round(bounds.height * bounds.dpr) !== g.height ||
        Math.round(bounds.canvasCssWidth * bounds.dpr) !== g.width ||
        Math.round(bounds.canvasCssHeight * bounds.dpr) !== g.height ||
        bounds.canvasWidth !== g.width ||
        bounds.canvasHeight !== g.height
      )
        return false
      accepted = b
      return true
    }, 'resizer-applied-draw')
    if (!accepted) throw new Error('native-selection-resize-observation')
    return {
      action: true,
      before: before.geometry,
      after: accepted.geometry,
      start,
      end,
      sameNativeState: true,
      currentDraw: true,
    }
  }
  const captures: {
    phase: 'selection-painted' | 'query-highlight'
    fromMs: number
    toMs: number
    fromEpochMs: number
    toEpochMs: number
    completed: boolean
  }[] = []
  let captureCount = 0,
    worstCapture: (typeof captures)[number] | undefined,
    captureTimingUnavailable = false
  const captureTiming = () => ({
    count: captureCount,
    spans: captures.slice(),
    worst: worstCapture,
    truncated: captureCount > captures.length,
    unavailable: captureTimingUnavailable,
  })
  const capture = async (
    rect: Rectangle,
    phase: 'selection-painted' | 'query-highlight',
  ) => {
    let fromMs: number | undefined,
      completed = false
    captureCount++
    try {
      fromMs = performance.now()
    } catch {
      captureTimingUnavailable = true
    }
    try {
      const image = await win.webContents.capturePage(rect)
      completed = true
      return image
    } finally {
      try {
        if (fromMs !== undefined) {
          const toMs = performance.now(),
            span = {
              phase,
              fromMs,
              toMs,
              fromEpochMs: performance.timeOrigin + fromMs,
              toEpochMs: performance.timeOrigin + toMs,
              completed,
            }
          if (captures.length < 16) captures.push(span)
          if (!worstCapture || toMs - fromMs > worstCapture.toMs - worstCapture.fromMs)
            worstCapture = span
        }
      } catch {
        captureTimingUnavailable = true
      }
    }
  }
  const painted = () =>
    wait(async () => {
      const observed = await readLayout(true)
      if (!observed) return false
      const { geometry: g, bounds: b } = observed
      const view = nativeTerminalViewRect(
        {
          x: b.x + g.paddingLeft / g.backingScale,
          y: b.y + (g.paddingTop + 4 * g.cellHeight) / g.backingScale,
          width: (10 * g.cellWidth) / g.backingScale,
          height: g.cellHeight / g.backingScale,
        },
        win.webContents.getZoomFactor(),
      )
      const image = await capture(
        {
          x: Math.ceil(view.x),
          y: Math.ceil(view.y),
          width: Math.max(1, Math.floor(view.width)),
          height: Math.max(1, Math.floor(view.height)),
        },
        'selection-painted',
      )
      const bytes = image.toBitmap()
      let blue = 0
      for (let offset = 0; offset < bytes.length; offset += 4)
        if (
          bytes[offset]! > 120 &&
          bytes[offset]! > bytes[offset + 1]! * 1.4 &&
          bytes[offset]! > bytes[offset + 2]! * 1.4
        )
          blue++
      return blue >= 50
    }, 'fixture-pixels')
  const drag = async (row: number, start: number, end: number) => {
    await clear()
    const a = await point(start, row),
      b = await point(end, row)
    mouse('mouseMove', a.x, a.y)
    mouse('mouseDown', a.x, a.y)
    mouse('mouseMove', b.x, b.y)
    mouse('mouseUp', b.x, b.y)
  }
  const hitObservations: unknown[] = []
  let intendedPoint: { x: number; y: number; row: number; column: number } | undefined
  const hitCensus = (): Promise<unknown> | undefined =>
    intendedPoint &&
    win.webContents.executeJavaScript(
      nativeSelectionHitCensusScript(managed.id, intendedPoint.x, intendedPoint.y),
    )
  const menuDismissals: { visible: boolean; dismissed: boolean; nativeHit: boolean }[] =
    []
  const prepareLink = async () => {
    const before = (await hitCensus()) as { menus: number; nativeHit: boolean }
    if (before.menus) {
      key('Escape')
      await wait(
        async () => !((await hitCensus()) as { menus: number }).menus,
        'link-menu-dismiss',
      )
    }
    const after = (await hitCensus()) as { menus: number; nativeHit: boolean }
    menuDismissals.push({
      visible: before.menus > 0,
      dismissed: after.menus === 0,
      nativeHit: after.nativeHit,
    })
    if (menuDismissals.length > 8) menuDismissals.shift()
    if (!after.nativeHit) throw new Error('native-selection-link-hit-not-native')
  }
  const clicks = async (
    row: number,
    column: number,
    count: number,
    modifiers: ('control' | 'meta' | 'shift')[] = [],
  ) => {
    await clear()
    const p = await point(column, row)
    if (modifiers.length) {
      intendedPoint = { ...p, row, column }
      await prepareLink()
      hitObservations.push({ intendedPoint, census: await hitCensus() })
      if (hitObservations.length > 8) hitObservations.shift()
    }
    for (let n = 1; n <= count; n++) {
      mouse('mouseDown', p.x, p.y, 'left', n, modifiers)
      mouse('mouseUp', p.x, p.y, 'left', n, modifiers)
    }
  }
  const key = (keyCode: string, modifiers: ('control' | 'meta' | 'shift')[] = []) => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
  const focus = () =>
    win.webContents.executeJavaScript(
      `(()=>{${scope}input.focus({preventScroll:true});return document.activeElement===input;})()`,
    )
  const proof = () =>
    win.webContents.executeJavaScript(
      `(()=>{const p=window.nativeSelectionProbe,raw={writes:p.writes,opens:p.opens,frames:p.frames,maxGapMs:p.maxGapMs};p.flushLongTasks();p.flushNativeApiTiming();const tasks=p.longTasks,native=p.nativeApiTiming;return{...raw,rendererTiming:{timeOriginMs:p.timeOriginMs,startedMs:p.startedMs,...(p.callbackProgress?{callbackProgress:{...p.callbackProgress,records:p.callbackProgress.records.slice()}}:{}),worstGap:p.worstGap,firstFrameDelivery:p.firstFrameDelivery,visibilityTransitions:p.visibilityTransitions.slice(),visibilityTransitionCount:p.visibilityTransitionCount,visibilityTransitionsTruncated:p.visibilityTransitionCount>p.visibilityTransitions.length,timingReadFailed:p.timingReadFailed,nativeApiTiming:{supported:native.supported,unavailable:native.unavailable,spans:native.spans.map(({name,count,worst})=>({name,count,worst}))},longTasks:{supported:tasks.supported,unavailable:tasks.unavailable,count:tasks.count,records:tasks.records.slice(),worst:tasks.worst,truncated:tasks.count>tasks.records.length}}};})()`,
    ) as Promise<ClipboardProof>
  const menu = async (label: string) => {
    const p = await point(2.5, 4.5)
    mouse('mouseDown', p.x, p.y, 'right')
    mouse('mouseUp', p.x, p.y, 'right')
    let bounds: { x: number; y: number } | undefined
    await wait(async () => {
      bounds = (await win.webContents.executeJavaScript(
        `(()=>{const button=[...document.querySelectorAll('.terminal-context-menu [role="menuitem"]')].find(node=>node.textContent?.startsWith(${serializeSmokeJsValue(label)}));if(!button||button.disabled)return;const r=button.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()`,
      )) as { x: number; y: number } | undefined
      return !!bounds
    }, 'menu-' + label)
    mouse('mouseDown', bounds!.x, bounds!.y)
    mouse('mouseUp', bounds!.x, bounds!.y)
    await wait(
      () =>
        win.webContents.executeJavaScript(
          `!document.querySelector('.terminal-context-menu')`,
        ),
      'menu-' + label + '-dismissed',
    )
  }
  const copied = async (
    expected: string,
    action: () => Promise<unknown> | void,
    isolated: boolean,
  ) => {
    const before = (await proof()).writes.length
    await action()
    await wait(async () => {
      const entries = (await proof()).writes
      if (entries.length === before) return false
      const actual = entries.at(-1)!
      if (
        entries.length !== before + 1 ||
        actual.bytes !== Buffer.byteLength(expected) ||
        actual.sha256 !== digest(expected)
      )
        throw new Error('native-selection-clipboard-exact')
      return true
    }, 'clipboard')
    if (isolated) {
      await wait(
        async () => digest(await clipboard.readText()) === digest(expected),
        'os-clipboard',
      )
    }
    return { bytes: Buffer.byteLength(expected), sha256: digest(expected) }
  }
  return {
    owner,
    wait,
    layout,
    layoutWhenReady: () => readLayout(true),
    accommodateGrid,
    mouse,
    point,
    clear,
    drag,
    clicks,
    key,
    focus,
    proof,
    menu,
    copied,
    ready,
    painted,
    capture,
    captureTiming,
    hitObservations,
    menuDismissals,
    hitCensus,
  }
}
