/** Real production presenter/receiver/canvas proof. Capture is observer-only. */
import assert from 'node:assert/strict'
import { writeSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, sharedTexture } from 'electron'
import { nativeTerminalDiagnostics } from '../../src/main/terminal/native-terminal-diagnostics'
import { localPath } from '../../src/shared/host-path'
import { nativeTerminalLinuxOptionsFromEnvironment } from '../../src/shared/native-terminal-linux'
import type {
  NativeTerminalSession,
  NativeTerminalStatus,
} from '../../src/shared/native-terminal'
import { NativeTerminalHost } from '../../src/main/terminal/native-terminal-host'
import { NativeTerminalProcess } from '../../src/main/terminal/native-terminal-process'
import { NativeTerminalFrameImports } from '../../src/main/terminal/native-terminal-import'
import { NativeTerminalPresenter } from '../../src/main/terminal/native-terminal-presenter'
import { NativeTerminalPresentationTargets } from '../../src/main/terminal/native-terminal-presentation-target'
import { IpcAuthorityRouter } from '../../src/main/ipc/authority-router'
import { RendererResourceScopes } from '../../src/main/renderer-resource-scopes'
import { registerNativeTerminalPresentationIpc } from '../../src/main/ipc/features/native-terminal-presentation'
import type { NativeTerminalViewGrant } from '../../src/shared/native-terminal-presentation'
import {
  presenterHeartbeatWindow,
  type PresenterHeartbeatPhase,
} from './presenter-heartbeat.mts'
import { feedPresentationProbeOutput } from './presentation-probe-output.mts'

const library = process.argv.find((a) => a.startsWith('--library='))?.slice(10)
if (!library || !['darwin', 'linux'].includes(process.platform))
  throw new Error('presenter-probe requires macOS/Linux and --library')
const compatibility = process.argv.includes('--compatibility')
const largeViewport = process.argv.includes('--large-viewport')
if (largeViewport && !compatibility)
  throw new Error('large viewport diagnostic requires explicit compatibility')
if (compatibility && process.platform === 'darwin') app.disableHardwareAcceleration()
const linuxOptions =
  process.platform === 'linux'
    ? {
        ...nativeTerminalLinuxOptionsFromEnvironment(process.env),
        ...(compatibility ? { presentationMode: 'pixels' as const } : {}),
      }
    : undefined
let window: BrowserWindow | undefined
let host: NativeTerminalHost | undefined
let targets: NativeTerminalPresentationTargets | undefined
let router: IpcAuthorityRouter | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let failed = false
let stage = 'startup'
const heartbeatPhases: PresenterHeartbeatPhase[] = []
let heartbeatPhaseCount = 0
function phase(value: string): void {
  stage = value
  heartbeatPhaseCount++
  if (heartbeatPhases.length < 32)
    heartbeatPhases.push({
      phase: value,
      epochMs: performance.timeOrigin + performance.now(),
    })
  writeSync(2, `native-presenter:phase ${value}\n`)
}
process.on('uncaughtExceptionMonitor', (error) => {
  failed = true
  writeSync(2, `native-probe:uncaught ${error.name}\n`)
})
app.on('window-all-closed', () => {
  /* The proof owns asynchronous cleanup. */
})
void app
  .whenReady()
  .then(async () => {
    timer = setTimeout(() => app.exit(1), 60000)
    const processPort = new NativeTerminalProcess(
      library,
      __dirname,
      undefined,
      linuxOptions,
    )
    phase('create-window')
    const sessions = new Map<string, NativeTerminalSession>()
    const session = (id: string): NativeTerminalSession => ({
      sessionId: id,
      instanceId: `${id}-instance`,
      ownerId: 1,
      ownerGeneration: 1,
      workspaceRoot: localPath('/tmp'),
    })
    const first = session('presenter-first'),
      second = session('presenter-second')
    sessions.set(first.sessionId, first)
    sessions.set(second.sessionId, second)
    host = new NativeTerminalHost(processPort, {
      resolve: (id) => sessions.get(id),
      isRendererCurrent: (id, generation) => id === 1 && generation === 1,
    })
    window = new BrowserWindow({
      // Keep the Wayland surface mapped during compositor capture across scale changes.
      show:
        process.platform === 'linux' &&
        app.commandLine.getSwitchValue('ozone-platform') === 'wayland',
      width: 680,
      height: 400,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    })
    const targetWindow = window,
      contents = targetWindow.webContents
    await targetWindow.loadURL(
      'data:text/html;charset=utf-8,' +
        encodeURIComponent(
          '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><body style="margin:0;background:white"><div id="first" style="position:absolute;left:0;top:0;width:320px;height:192px;overflow:hidden"></div><div id="second" style="position:absolute;left:340px;top:0;width:320px;height:192px;overflow:hidden"></div><div id="detail" style="position:absolute;left:0;top:0;width:320px;height:192px;overflow:hidden;display:none"></div>',
        ),
    )
    await contents.executeJavaScript(
      'document.body.insertAdjacentHTML(\'beforeend\', \'<div style="position:absolute;left:0;top:200px;width:320px"><div style="height:20px;background:rgb(128,32,192)"></div><div style="height:20px;background:rgb(64,176,96)"></div><div style="height:20px;background:rgb(128,128,128)"></div></div>\');true',
    )
    const isolation = (await contents.executeJavaScript(
      '({sandboxed:window.hvir.diagnostics.processSandboxed, api:!!window.hvir.nativeTerminalPresentation})',
    )) as { sandboxed: boolean; api: boolean }
    assert.equal(isolation.sandboxed, true)
    assert.equal(isolation.api, true)
    await contents.executeJavaScript(
      `const startedMs=performance.now();window.nativeHeartbeat={gaps:[],last:startedMs,startedMs,timeOriginMs:performance.timeOrigin,intervalCount:0};window.nativeHeartbeatTimer=setInterval(()=>{const h=window.nativeHeartbeat,now=performance.now();h.intervalCount++;if(h.gaps.length<12000)h.gaps.push(now-h.last);h.last=now},10);true`,
    )
    const imports = new NativeTerminalFrameImports(processPort, sharedTexture)
    targets = new NativeTerminalPresentationTargets()
    const scopes = new RendererResourceScopes()
    scopes.activateOwner(contents.id)
    router = new IpcAuthorityRouter({
      rendererResources: scopes,
      getProject: () => {
        throw new Error('No project operation in presentation proof')
      },
      getProjectState: () => {
        throw new Error('No project operation in presentation proof')
      },
      getRegisteredWorkspaceRoot: () => undefined,
      recordIpcContractDiagnostic: () => undefined,
    })
    registerNativeTerminalPresentationIpc(router, targets)
    const presenter = new NativeTerminalPresenter(
      host,
      imports,
      linuxOptions?.presentationMode,
    )
    phase('prepare')
    const firstHandle = await host.prepare(first, 320, 192)
    const secondHandle = await host.prepare(second, 320, 192)
    const utilityPid = processPort.pid
    assert(utilityPid && utilityPid !== process.pid)
    const target = () =>
      targets!.create(
        contents.mainFrame,
        () => !targetWindow.isDestroyed() && !contents.isDestroyed(),
        () => true,
      )
    let pixelUpload:
      { grant: NativeTerminalViewGrant; stride: number; byteLength: number } | undefined
    const receiver = target()
    const firstTarget = {
      ...receiver,
      reservePixels(grant: NativeTerminalViewGrant) {
        const reservation = receiver.reservePixels(grant)
        return {
          cancel: reservation.cancel.bind(reservation),
          async send(frame: Parameters<typeof reservation.send>[0]) {
            await reservation.send(frame)
            pixelUpload = {
              grant: { ...frame.nativeTerminal },
              stride: frame.stride,
              byteLength: frame.bytes.byteLength,
            }
          },
        }
      },
    }
    const view = await presenter.attach(firstHandle, first, firstTarget)
    phase('attach')
    const otherView = await presenter.attach(secondHandle, second, target())
    await contents.executeJavaScript(
      `window.hvir.nativeTerminalPresentation.mount(${JSON.stringify(view)},'first');window.hvir.nativeTerminalPresentation.mount(${JSON.stringify(otherView)},'second');window.nativeStatuses=[];window.hvir.nativeTerminalPresentation.onStatus(s=>window.nativeStatuses.push(s));true`,
    )
    const mainGaps: number[] = []
    const mainStartedMs = performance.now()
    let mainMaxGapMs = 0,
      lastBeat = mainStartedMs,
      samples = 0
    const beat = setInterval(() => {
      const now = performance.now()
      mainMaxGapMs = Math.max(mainMaxGapMs, now - lastBeat)
      assert(mainGaps.length < 12000)
      mainGaps.push(now - lastBeat)
      lastBeat = now
      samples++
    }, 5)
    const draw = async (id: string): Promise<void> => {
      const deadline = performance.now() + 10000
      for (;;) {
        const delivered = await presenter.demand(id)
        const drawn: unknown = await contents.executeJavaScript(
          `!!document.querySelector('#${id === view ? 'first' : 'second'} canvas')`,
        )
        if (drawn && delivered) return
        if (performance.now() > deadline) throw new Error('presenter-draw-timeout')
        await new Promise((resolve) => setTimeout(resolve, 16))
      }
    }
    const paint = async (
      handle: string,
      s: NativeTerminalSession,
      base: number,
    ): Promise<void> => {
      const state = await host!.inspect(handle, 1, 1)
      const halfway = Math.max(2, Math.floor(state.geometry.rows / 2))
      let bytes = `\x1b[48;2;${base === 41 ? '220;0;0' : '220;0;220'}m\x1b[2J\x1b[Hnative`
      for (let row = halfway; row <= state.geometry.rows; row++)
        bytes += `\x1b[${row};1H\x1b[48;2;${base === 41 ? '0;0;220' : '0;220;0'}m\x1b[2K`
      await feedPresentationProbeOutput(
        host!,
        handle,
        s.instanceId,
        new TextEncoder().encode(bytes),
      )
    }
    const capture = async (): Promise<{ redTop: number; blueBottom: number }> => {
      await contents.executeJavaScript(
        'new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))',
      )
      const image = await contents.capturePage({ x: 0, y: 0, width: 320, height: 192 })
      const { width, height } = image.getSize(1)
      const bytes = image.toBitmap({ scaleFactor: 1 })
      assert.equal(bytes.length, width * height * 4, 'observer-bitmap-extent')
      let redTop = 0,
        blueBottom = 0
      for (let y = 8; y < height - 8; y++)
        for (let x = 8; x < width - 8; x++) {
          const offset = (y * width + x) * 4
          const b = bytes[offset]!,
            g = bytes[offset + 1]!,
            r = bytes[offset + 2]!
          if (y < height / 3 && r > 100 && r > b * 1.5 && r > g * 1.5) redTop++
          if (y > (height * 2) / 3 && b > 100 && b > r * 1.5 && b > g * 1.5) blueBottom++
        }
      return { redTop, blueBottom }
    }
    const captureFixture = async (): Promise<{ redTop: number; blueBottom: number }> => {
      const deadline = performance.now() + 10000
      for (;;) {
        await presenter.demand(view)
        const colors = await capture()
        if (colors.redTop > 100 && colors.blueBottom > 100) return colors
        if (performance.now() > deadline)
          throw new Error('presenter-fixture-paint-timeout')
        await new Promise((resolve) => setTimeout(resolve, 16))
      }
    }
    for (const scale of [1, 2, 1]) {
      phase(`scale-${scale}`)
      await presenter.update(view, {
        width: 320,
        height: 192,
        backingScale: scale,
        visible: true,
      })
      const status: NativeTerminalStatus = await host.inspect(firstHandle, 1, 1)
      assert.equal(status.geometry.backingScale, scale)
      assert.equal(status.geometry.width, 320 * scale)
      await paint(firstHandle, first, 41)
      await draw(view)
      await captureFixture()
    }
    await presenter.update(otherView, {
      width: 320,
      height: 192,
      backingScale: 1,
      visible: true,
    })
    await paint(secondHandle, second, 45)
    await draw(otherView)
    let colors = await captureFixture()
    writeSync(2, `native-presenter:colors ${JSON.stringify(colors)}\n`)
    assert(
      colors.redTop > 100 && colors.blueBottom > 100,
      'native canvas orientation/color',
    )
    const firstSerial = (await host.inspect(firstHandle, 1, 1)).geometry.serial
    await presenter.update(view, {
      width: 320,
      height: 192,
      backingScale: 1,
      visible: true,
    })
    assert((await host.inspect(firstHandle, 1, 1)).geometry.serial > firstSerial)
    await presenter.update(view, {
      width: 320,
      height: 192,
      backingScale: 1,
      visible: false,
    })
    await feedPresentationProbeOutput(
      host,
      firstHandle,
      first.instanceId,
      new TextEncoder().encode('\x1b[Hhidden-output'),
    )
    assert(
      new TextDecoder()
        .decode(await host.read(firstHandle, 1, 1))
        .includes('hidden-output'),
    )
    await presenter.demand(view)
    await contents.executeJavaScript(
      "document.getElementById('detail').appendChild(document.getElementById('first'));document.getElementById('detail').style.display='block';true",
    )
    await contents.executeJavaScript(
      "document.body.appendChild(document.getElementById('first'));document.getElementById('detail').style.display='none';true",
    )
    const currentGrant = await presenter.update(view, {
      width: 320,
      height: 192,
      backingScale: 1,
      visible: true,
    })
    await paint(firstHandle, first, 41)
    await draw(view)
    colors = await captureFixture()
    assert(colors.redTop > 100 && colors.blueBottom > 100)
    phase('color-midtones')
    const colorRows = (await host.inspect(firstHandle, 1, 1)).geometry.rows
    let midtones = '\x1b[48;2;128;32;192m\x1b[2J\x1b[H'
    for (let row = Math.floor(colorRows / 3) + 1; row <= colorRows; row++)
      midtones += `\x1b[${row};1H\x1b[48;2;${row <= Math.floor((2 * colorRows) / 3) ? '64;176;96' : '128;128;128'}m\x1b[2K`
    await feedPresentationProbeOutput(
      host,
      firstHandle,
      first.instanceId,
      new TextEncoder().encode(midtones),
    )
    let colorMaximumDifference = Infinity
    let colorSamples: { actual: number[]; reference: number[] }[] = []
    const colorDeadline = performance.now() + 10000
    while (colorMaximumDifference > 4) {
      await presenter.demand(view)
      await contents.executeJavaScript(
        'new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))',
      )
      const image = await contents.capturePage({ x: 0, y: 0, width: 320, height: 260 })
      const size = image.getSize(1),
        bytes = image.toBitmap({ scaleFactor: 1 })
      const sample = (y: number): number[] => {
        const offset =
          (Math.floor((y * size.height) / 260) * size.width +
            Math.floor(size.width / 2)) *
          4
        assert.equal(bytes[offset + 3], 255, 'opaque baseline')
        return [bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!]
      }
      colorSamples = []
      colorMaximumDifference = Math.max(
        ...[32, 96, 160].flatMap((y, index) => {
          const actual = sample(y),
            reference = sample(210 + 20 * index)
          colorSamples.push({ actual, reference })
          return actual.map((channel, c) => Math.abs(channel - reference[c]!))
        }),
      )
      if (performance.now() > colorDeadline) {
        console.error('native-presenter:color-samples', JSON.stringify(colorSamples))
        throw new Error(`presenter-color-reference-difference:${colorMaximumDifference}`)
      }
      if (colorMaximumDifference > 4)
        await new Promise((resolve) => setTimeout(resolve, 16))
    }
    const presentedFrame = (await host.rendererInfo(firstHandle, first.instanceId))
      .lastFrame
    const pixelPresentation = (await host.inspect(firstHandle, 1, 1)).frameCopies > 0
    if (compatibility)
      assert(pixelPresentation, 'explicit pixels selected before first frame')
    if (process.platform === 'darwin' && !compatibility) assert(!pixelPresentation)
    let compatibilitySampleUploadBytes = 0
    let compatibilityInvalidExtentRefused = false
    let compatibilityExtent: Record<string, unknown> | undefined
    if (pixelPresentation) {
      phase('pixel-upload-extent')
      await contents.executeJavaScript(
        "document.getElementById('first').style.width='1024px';document.getElementById('first').style.height='1024px';true",
      )
      const extentGrant = await presenter.update(view, {
        width: 1025,
        height: 1024,
        backingScale: 2,
        visible: true,
      })
      await paint(firstHandle, first, 41)
      await draw(view)
      assert(pixelUpload)
      compatibilitySampleUploadBytes = pixelUpload.byteLength
      assert.equal(compatibilitySampleUploadBytes, 2050 * 2048 * 4)
      assert.equal(pixelUpload.stride, 2050 * 4)
      assert(compatibilitySampleUploadBytes > 16 * 1024 * 1024)
      assert.deepEqual(pixelUpload.grant, extentGrant)
      const extentDrawn = targets.drawn(view, contents.mainFrame)
      assert.equal(extentDrawn?.geometrySerial, extentGrant?.geometrySerial)
      assert.equal(extentDrawn?.attachment, extentGrant?.attachment)
      assert.equal(extentDrawn?.nativeEpoch, extentGrant?.nativeEpoch)
      compatibilityExtent = { ...pixelUpload, drawn: extentDrawn }
      const beforeRefusal = await host.inspect(firstHandle, 1, 1)
      assert.throws(
        () =>
          presenter.update(view, {
            width: 4097,
            height: 1024,
            backingScale: 2,
            visible: true,
          }),
        /native-presentation-geometry-invalid/,
      )
      compatibilityInvalidExtentRefused = true
      const afterRefusal = await host.inspect(firstHandle, 1, 1)
      assert.equal(afterRefusal.frameCopies, beforeRefusal.frameCopies)
      assert.deepEqual(afterRefusal.geometry, beforeRefusal.geometry)
      compatibilityExtent.invalidExtent = {
        code: 'native-presentation-geometry-invalid',
        frameCopiesBefore: beforeRefusal.frameCopies,
        frameCopiesAfter: afterRefusal.frameCopies,
      }
      await feedPresentationProbeOutput(
        host,
        firstHandle,
        first.instanceId,
        new TextEncoder().encode('\x1b[Hparser-after-pixel-bound'),
      )
      assert(
        new TextDecoder()
          .decode(await host.read(firstHandle, 1, 1))
          .includes('parser-after-pixel-bound'),
      )
      compatibilityExtent.parserProgress = true
      await contents.executeJavaScript(
        "document.getElementById('first').style.width='320px';document.getElementById('first').style.height='192px';true",
      )
      await presenter.update(view, {
        width: 320,
        height: 192,
        backingScale: 1,
        visible: true,
      })
      await paint(firstHandle, first, 41)
      await draw(view)
      await captureFixture()
      assert(firstTarget.isCurrent() && processPort.pid === utilityPid)
      compatibilityExtent.sameActorRecovered = true
    }
    let largeViewportDiagnostic: Record<string, unknown> | undefined
    if (largeViewport) {
      assert(pixelPresentation, 'large viewport diagnostic requires real pixel mode')
      const cases: Record<string, unknown>[] = []
      const identity = { actor: first.sessionId, instance: first.instanceId, view }
      const code = (error: unknown): string =>
        error instanceof Error && /^native-[a-z0-9:-]{1,96}$/.test(error.message)
          ? error.message
          : 'operation-failed'
      const facts = async (record: Record<string, unknown> = {}) => {
        const state = await host!.inspect(firstHandle, 1, 1)
        const snapshot = {
          geometry: state.geometry,
          frameCopies: state.frameCopies,
          failure: state.failure,
          rendererHealth: state.rendererHealth,
          ioAppliedMutation: state.ioAppliedMutation,
          ioAppliedSequence: state.ioAppliedSequence,
          nativePixelFrames: null as number | null,
        }
        Object.assign(record, snapshot)
        const renderer = await host!.rendererInfo(firstHandle, first.instanceId)
        snapshot.nativePixelFrames = renderer.pixelFrames
        Object.assign(record, snapshot)
        return snapshot
      }
      const statuses = async () =>
        (await contents.executeJavaScript(
          `window.nativeStatuses.filter(s=>s.viewId===${JSON.stringify(view)}).slice(-4).map(s=>({mode:s.mode,reason:s.reason??null}))`,
        )) as readonly { mode: string; reason: string | null }[]
      const small = { width: 320, height: 192, backingScale: 1 }
      const recover = async (hideReveal: boolean, record: Record<string, unknown>) => {
        record.stage = hideReveal ? 'hide-update' : 'shrink-update'
        if (hideReveal) await presenter.update(view, { ...small, visible: false })
        record.stage = 'visible-update'
        await presenter.update(view, { ...small, visible: true })
        record.stage = 'paint'
        await paint(firstHandle, first, 41)
        record.stage = 'demand'
        const deadline = performance.now() + 3000
        let delivered = false,
          error: string | undefined
        while (!delivered && performance.now() < deadline) {
          try {
            delivered = await presenter.demand(view)
          } catch (reason) {
            error = code(reason)
            break
          }
          if (!delivered) await new Promise((resolve) => setTimeout(resolve, 16))
        }
        record.stage = 'compositor-observation'
        const pixels = delivered ? await capture() : undefined
        const matchingPixels = !!pixels && pixels.redTop > 100 && pixels.blueBottom > 100
        Object.assign(record, {
          outcome: matchingPixels
            ? 'drawn'
            : delivered
              ? 'submitted-unmatched-pixels'
              : error
                ? 'refused'
                : 'no-submission',
          observation: 'presenter-compositor-colors',
          pixels: pixels ?? null,
          error: error ?? null,
        })
        const recoveryFacts: Record<string, unknown> = {}
        record.facts = recoveryFacts
        record.stage = 'facts'
        await facts(recoveryFacts)
        record.stage = 'status'
        record.statuses = await statuses()
        record.stage = 'complete'
        return record
      }
      for (const [width, height] of [
        [3840, 2160],
        [5120, 2880],
      ] as const) {
        phase(`large-viewport-${width}`)
        const row: Record<string, unknown> = {
          ...identity,
          requested: { width, height, backingScale: 1 },
          stage: 'small-baseline',
        }
        cases.push(row)
        try {
          await contents.executeJavaScript(
            "document.getElementById('first').style.width='320px';document.getElementById('first').style.height='192px';true",
          )
          const initial: Record<string, unknown> = {}
          row.initial = initial
          await recover(true, initial)
          assert.equal(
            initial.outcome,
            'drawn',
            'small compatibility baseline has matching compositor pixels',
          )
          row.stage = 'before-facts'
          const before: Record<string, unknown> = {}
          row.before = before
          await facts(before)
          row.stage = 'large-update'
          // Direct presenter geometry, not page zoom or a physical display test.
          const grant = await presenter.update(view, {
            width,
            height,
            backingScale: 1,
            visible: true,
          })
          row.stage = 'applied-geometry'
          const applied: NativeTerminalStatus['geometry'] = (
            await host.inspect(firstHandle, 1, 1)
          ).geometry
          row.applied = applied
          assert.equal(applied.width, width)
          assert.equal(applied.height, height)
          assert.equal(applied.backingScale, 1)
          assert.equal(grant?.geometrySerial, applied.serial)
          row.grant = grant
          row.stage = 'large-paint'
          await paint(firstHandle, first, 41)
          row.stage = 'large-demand'
          pixelUpload = undefined
          let delivered = false
          const deadline = performance.now() + 3000
          while (!delivered && performance.now() < deadline) {
            delivered = await presenter.demand(view)
            if (!delivered) await new Promise((resolve) => setTimeout(resolve, 16))
          }
          assert(delivered && pixelUpload, 'large compatibility upload delivered')
          const upload = pixelUpload as {
            grant: NativeTerminalViewGrant
            stride: number
            byteLength: number
          }
          row.upload = upload
          assert.deepEqual(upload.grant, grant)
          assert.equal(upload.stride, width * 4)
          assert.equal(upload.byteLength, width * height * 4)
          row.stage = 'large-compositor'
          const pixels = await capture()
          row.pixels = pixels
          assert(pixels.redTop > 100 && pixels.blueBottom > 100)
          const drawn: ReturnType<NativeTerminalPresentationTargets['drawn']> =
            targets.drawn(view, contents.mainFrame)
          row.drawn = drawn
          assert.equal(drawn?.geometrySerial, applied.serial)
          assert.equal(drawn?.attachment, grant?.attachment)
          assert.equal(drawn?.nativeEpoch, grant?.nativeEpoch)
          const canvas: unknown = await contents.executeJavaScript(
            "(()=>{const c=document.querySelector('#first canvas');return {width:c.width,height:c.height}})()",
          )
          row.canvas = canvas
          assert.deepEqual(canvas, { width, height })
          const after: Record<string, unknown> = {}
          row.after = after
          await facts(after)
          assert(Number(after.frameCopies) > Number(before.frameCopies))
          assert.equal(after.failure, 0)
          assert.equal(after.rendererHealth, 0)
          row.outcome = 'drawn'
          row.sameActor = firstTarget.isCurrent() && processPort.pid === utilityPid
          assert.equal(row.sameActor, true)
          row.stage = 'parser-feed'
          const marker = `large-viewport-parser-${width}`
          await feedPresentationProbeOutput(
            host,
            firstHandle,
            first.instanceId,
            new TextEncoder().encode(`\x1b[H${marker}`),
          )
          row.stage = 'parser-read'
          const parserProgress = new TextDecoder()
            .decode(await host.read(firstHandle, 1, 1))
            .includes(marker)
          row.parserProgress = parserProgress
          const parserAfter: Record<string, unknown> = {}
          row.parserAfter = parserAfter
          row.stage = 'parser-facts'
          await facts(parserAfter)
          assert.equal(parserAfter.failure, 0)
          assert.equal(parserAfter.rendererHealth, 0)
          assert(Number(parserAfter.ioAppliedSequence) > Number(after.ioAppliedSequence))
          row.stage = 'shrink-update'
          const shrink: Record<string, unknown> = {}
          row.shrink = shrink
          await recover(false, shrink)
          row.stage = 'hide-reveal'
          const hideReveal: Record<string, unknown> = {}
          row.hideReveal = hideReveal
          await recover(true, hideReveal)
          assert(parserProgress, 'same actor parser continues after large viewport')
          assert.equal(shrink.outcome, 'drawn')
          assert.equal(hideReveal.outcome, 'drawn')
          assert(firstTarget.isCurrent() && processPort.pid === utilityPid)
          row.stage = 'complete'
        } catch (error) {
          row.error = code(error)
          throw error
        } finally {
          writeSync(2, `native-presenter:large-viewport ${JSON.stringify(row)}\n`)
        }
      }
      largeViewportDiagnostic = {
        observationOwner: 'presenter',
        uiShrinkRecoveryQualified: false,
        physicalDisplayQualified: false,
        cases,
      }
    }
    const copied = (await host.inspect(firstHandle, 1, 1)).frameCopies
    assert(
      pixelPresentation ? copied > 0 : copied === 0,
      'copy count distinguishes compatibility',
    )
    const statuses = (await contents.executeJavaScript(
      'window.nativeStatuses.map(s=>s.mode)',
    )) as string[]
    assert(statuses.includes(pixelPresentation ? 'native-pixels' : 'native-gpu'))
    let contextLossReported = false
    let contextLossNativeOccluded = false,
      occludedCompletedFrames = 0,
      occludedFeeds = 0
    if (!pixelPresentation) {
      phase('context-loss')
      const triggered: unknown = await contents.executeJavaScript(
        `(()=>{const canvas=document.querySelector('#first canvas'),gl=canvas?.getContext('webgl2'),extension=gl?.getExtension('WEBGL_lose_context');if(!extension)return false;extension.loseContext();return true})()`,
      )
      assert.equal(triggered, true)
      const contextDeadline = performance.now() + 10000
      while (!contextLossReported) {
        contextLossReported = (await contents.executeJavaScript(
          `window.nativeStatuses.some(s=>s.viewId===${JSON.stringify(view)}&&s.mode==='unavailable')`,
        )) as boolean
        if (performance.now() > contextDeadline)
          throw new Error('presenter-context-loss-timeout')
        if (!contextLossReported) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert(currentGrant)
      const attachment = currentGrant.attachment
      while (firstTarget.isCurrent()) {
        if (performance.now() > contextDeadline)
          throw new Error('presenter-loss-notification-timeout')
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      await host.inspect(firstHandle, 1, 1)
      const take = async (): Promise<number> => {
        const frame = await host!.takeFrame(firstHandle, 1, 1, attachment)
        if (!frame) return 0
        await frame.release()
        return 1
      }
      // Drain an already completed image, then keep the failed view ATTACHED.
      // Every subsequent feed dirties the terminal; a visible producer would
      // export frames. No observer pixel readback occurs in this phase.
      const warmUntil = performance.now() + 100
      while (performance.now() < warmUntil) {
        await take()
        await new Promise((r) => setTimeout(r, 5))
      }
      const occludedUntil = performance.now() + 700
      while (performance.now() < occludedUntil) {
        await feedPresentationProbeOutput(
          host,
          firstHandle,
          first.instanceId,
          new TextEncoder().encode(
            `\x1b[48;2;${occludedFeeds % 2 ? '30;150;80' : '90;40;170'}m\x1b[2J\x1b[Hcontext-loss-progress`,
          ),
        )
        occludedFeeds++
        occludedCompletedFrames += await take()
        await new Promise((r) => setTimeout(r, 25))
      }
      assert(
        occludedFeeds >= 10 && occludedCompletedFrames === 0,
        'unavailable attached producer stays occluded',
      )
      contextLossNativeOccluded = true
      await feedPresentationProbeOutput(
        host,
        firstHandle,
        first.instanceId,
        new TextEncoder().encode('\x1b[Hparser-after-context-loss'),
      )
      assert(
        new TextDecoder()
          .decode(await host.read(firstHandle, 1, 1))
          .includes('parser-after-context-loss'),
      )
    }
    const rendererHeartbeat = (await contents.executeJavaScript(
      `clearInterval(window.nativeHeartbeatTimer);const h=window.nativeHeartbeat,endedMs=performance.now();h.gaps.push(endedMs-h.last);({gaps:h.gaps,startedMs:h.startedMs,endedMs,timeOriginMs:h.timeOriginMs,intervalCount:h.intervalCount})`,
    )) as {
      gaps: number[]
      startedMs: number
      endedMs: number
      timeOriginMs: number
      intervalCount: number
    }
    const rendererGaps = rendererHeartbeat.gaps,
      mainEndedMs = performance.now()
    mainGaps.push(mainEndedMs - lastBeat)
    const gapSummary = (values: number[]) => {
      assert(
        values.length >= 2 &&
          values.length <= 12001 &&
          values.every((n) => Number.isFinite(n) && n >= 0),
      )
      const sorted = values.slice().sort((a, b) => a - b)
      return {
        samples: sorted.length,
        p99Ms: sorted[Math.ceil(sorted.length * 0.99) - 1]!,
        maxMs: sorted.at(-1)!,
      }
    }
    const responsiveness = {
      main: gapSummary(mainGaps),
      renderer: gapSummary(rendererGaps),
    }
    writeSync(
      2,
      `native-presenter:heartbeat ${JSON.stringify({
        responsiveness,
        main: presenterHeartbeatWindow(
          mainGaps,
          {
            startedMs: mainStartedMs,
            endedMs: mainEndedMs,
            timeOriginMs: performance.timeOrigin,
            intervalCount: samples,
          },
          heartbeatPhases,
        ),
        renderer: presenterHeartbeatWindow(
          rendererGaps,
          rendererHeartbeat,
          heartbeatPhases,
        ),
        phases: heartbeatPhases,
        phaseCount: heartbeatPhaseCount,
      })}\n`,
    )
    assert(
      responsiveness.main.maxMs <= 500 && responsiveness.renderer.maxMs <= 500,
      'presenter-heartbeat-maximum',
    )
    const nativeRenderer = await host.rendererInfo(firstHandle, first.instanceId)
    if (process.platform === 'linux') {
      assert(nativeRenderer.available, 'actual native GL diagnostics available')
      assert(
        pixelPresentation
          ? nativeRenderer.pixelFrames > 0
          : nativeRenderer.pixelFrames === 0,
        'native export counters distinguish GPU from readback',
      )
    }
    const stack = await nativeTerminalDiagnostics(app, process.env)
    clearInterval(beat)
    assert(samples > 1 && mainMaxGapMs <= 500)
    await presenter.detach(view)
    await presenter.detach(otherView)
    await host.end(firstHandle, first.instanceId)
    await host.end(secondHandle, second.instanceId)
    targets.dispose()
    router.dispose()
    assert.equal(processPort.pid, undefined, 'final utility exits')
    host.dispose()
    const destroyed = new Promise<void>((resolve) => contents.once('destroyed', resolve))
    targetWindow.destroy()
    await destroyed
    clearTimeout(timer)
    await new Promise<void>((resolve, reject) =>
      process.stdout.write(
        JSON.stringify({
          nativeUtilityBoundary: 'passed',
          nativePresenter: 'passed',
          mainPid: process.pid,
          utilityPid,
          platform: process.platform,
          arch: process.arch,
          electron: process.versions.electron,
          realGhostty: true,
          receiverSandboxed: true,
          receiverContextIsolated: true,
          hardwareGpuQualified: false,
          stack,
          nativeRenderer: { ...nativeRenderer, lastFrame: presentedFrame },
          producerCompletion:
            process.platform === 'linux'
              ? 'gl-finish-before-export'
              : 'metal-command-buffer-completed',
          nativePixelFrames: nativeRenderer.pixelFrames,
          orientationQualified: true,
          requestedPresentation:
            compatibility || linuxOptions?.presentationMode === 'pixels'
              ? 'pixels'
              : 'auto',
          selectedDevice: linuxOptions?.device ?? null,
          mode: pixelPresentation ? 'native-pixels' : 'native-gpu',
          routineGpuReadbacks: pixelPresentation ? null : copied,
          frameCopies: copied,
          contextLossReported,
          contextLossNativeOccluded,
          occludedCompletedFrames,
          occludedFeeds,
          compatibilitySampleUploadBytes,
          compatibilityInvalidExtentRefused,
          compatibilityExtent,
          ...(largeViewportDiagnostic ? { largeViewportDiagnostic } : {}),
          translucentAlphaQualified: false,
          colorMaximumDifference,
          colorReference: 'opaque-css-srgb-midtones',
          scales: [1, 2, 1],
          equalSizeSerial: true,
          hiddenParsing: true,
          retainedReparent: true,
          independentViews: 2,
          colors,
          mainMaxGapMs,
          responsiveness,
          responsivenessMaximumInclusiveMs: 500,
          finalUtilityExit: true,
          controlledCapacityQualified: false,
          manualMultiDisplayQualified: false,
          observerReadback: 'capture-page-only',
        }) + '\n',
        (error) => (error ? reject(error) : resolve()),
      ),
    )
    app.exit(failed ? 1 : 0)
  })
  .catch(async (error: unknown) => {
    console.error(
      'native-presenter:failed',
      JSON.stringify({
        stage,
        name: error instanceof Error ? error.name : 'unknown',
        message: error instanceof Error ? error.message.slice(0, 512) : undefined,
      }),
    )
    if (window && !window.isDestroyed()) {
      try {
        const status: unknown = await window.webContents.executeJavaScript(
          '({statuses:window.nativeStatuses?.slice(-8).map(s=>({mode:s.mode,reason:s.reason})),canvases:Array.from(document.querySelectorAll("canvas")).map(c=>({width:c.width,height:c.height}))})',
        )
        console.error('native-presenter:failure-state', JSON.stringify(status))
      } catch {
        /* Preserve the original failure. */
      }
    }
    if (timer) clearTimeout(timer)
    targets?.dispose()
    router?.dispose()
    host?.dispose()
    window?.destroy()
    app.exit(1)
  })
