import { BrowserWindow, webContents, type WebContents } from 'electron'
import type { ExtensionApplicationRuntime } from '../extensions/extension-application'
import {
  EXTENSION_LIMITS,
  type ExtensionManifest,
} from '../../shared/extensions/contract'
import { DEFAULT_EXTENSION_PRESENTATION } from '../extensions/guest-owner'
import type { RendererResourceScopes } from '../renderer-resource-scopes'
import type { ProjectHost } from '../project-host/project-host'
import { joinHostPath, type HostPath } from '../../shared/host-path'

/** Observer-loss fixtures are captured with the ordinary package, never shipped. */
export async function prepareExtensionReplacementFixtures(
  host: ProjectHost,
  root: HostPath,
): Promise<void> {
  const path = joinHostPath(root, 'hvir-extension.json')
  const manifest = JSON.parse(
    (await host.readFile(path)).toString('utf8'),
  ) as ExtensionManifest
  const views = [...manifest.views]
  for (const mode of ['open', 'close']) {
    views.push({
      id: `replace-${mode}`,
      title: `Replace document ${mode}`,
      entry: `replace-${mode}.html`,
      placement: 'application',
      representations: ['view'],
    })
    await host.writeFile(
      joinHostPath(root, `replace-${mode}.html`),
      `<script src="replace-${mode}.js"></script>`,
    )
    await host.writeFile(
      joinHostPath(root, `replace-${mode}.js`),
      `setTimeout(() => { document.open(); document.write('<body>replacement</body>'); ${mode === 'close' ? 'document.close();' : ''} }, 0);`,
    )
  }
  await host.writeFile(path, JSON.stringify({ ...manifest, views }))
}

export async function verifyExtensionDocumentReplacement(
  win: BrowserWindow,
  extensions: ExtensionApplicationRuntime,
  scopes: RendererResourceScopes,
  installationId: string,
): Promise<void> {
  const owner = scopes.currentOwner(win.webContents.id)
  for (const mode of ['open', 'close']) {
    const view = await extensions.guests!.open(owner, installationId, `replace-${mode}`)
    const deadline = Date.now() + EXTENSION_LIMITS.requestTimeoutMs
    while (
      Date.now() < deadline &&
      !extensions.guests!.snapshot(owner).find((entry) => entry.id === view.id)?.failure
    )
      await pause(20)
    if (
      !extensions
        .guests!.snapshot(owner)
        .find((entry) => entry.id === view.id)
        ?.failure?.includes('replaced its page')
    )
      throw new Error(
        `Initial document.${mode} did not fail only the affected view closed`,
      )
    if (
      !(await win.webContents.executeJavaScript(
        'Boolean(document.querySelector(".app-shell"))',
      ))
    )
      throw new Error('Document replacement blocked the trusted workbench')
    await extensions.guests!.close(owner, view.id)
  }
}

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** Appended only to the owned smoke copy, never the shipped reference package. */
export const EXTENSION_LIFECYCLE_PROBE_SCRIPT = `
  window.extensionInitialTicks = 0;
  window.extensionRenderFrames = 0;
  const frame = () => { window.extensionRenderFrames++; requestAnimationFrame(frame); };
  requestAnimationFrame(frame);
  window.extensionRenderClicks = 0;
  window.extensionRenderReplies = 0;
  const renderControl = document.createElement('button');
  renderControl.id = 'extension-render-control';
  renderControl.textContent = 'Render control';
  renderControl.style.cssText = 'position:fixed;left:0;top:0;width:120px;height:36px;z-index:999';
  renderControl.addEventListener('click', () => {
    window.extensionRenderClicks++;
    renderControl.textContent = 'Click ' + window.extensionRenderClicks;
    window.hvirExtension.send({kind:'request',id:'render-' + window.extensionRenderClicks,capability:'presentation.read'});
  });
  window.hvirExtension.onMessage(message => {
    if(message.kind === 'result' && message.id.startsWith('render-') && message.ok) window.extensionRenderReplies++;
  });
  document.body.append(renderControl);
  window.extensionLifecycleEvents = [];
  const nativeVisibility = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState').get;
  document.addEventListener('freeze', () => {
    const observation = { kind: 'freeze', at: performance.now(), ticks: window.extensionInitialTicks };
    window.extensionLifecycleEvents.push(observation);
    if (window.extensionLifecycleEvents.length > 16) window.extensionLifecycleEvents.shift();
    try {
      observation.frames = window.extensionRenderFrames;
      observation.visible = nativeVisibility.call(document);
    } catch { observation.visibilityReadFailed = true; }
  });
  document.addEventListener('resume', () => {
    const observation = { kind: 'resume', at: performance.now(), ticks: window.extensionInitialTicks };
    window.extensionLifecycleEvents.push(observation);
    if (window.extensionLifecycleEvents.length > 16) window.extensionLifecycleEvents.shift();
    try {
      observation.frames = window.extensionRenderFrames;
      observation.visible = nativeVisibility.call(document);
    } catch { observation.visibilityReadFailed = true; }
  });
  window.addEventListener('visibilitychange', event => {
    if (!event.isTrusted) return;
    const visible = nativeVisibility.call(document);
    window.extensionLifecycleEvents.push({ kind: visible === 'visible' ? 'native-visible' : 'native-hidden', at: performance.now(), ticks: window.extensionInitialTicks, frames: window.extensionRenderFrames, visible });
    if (window.extensionLifecycleEvents.length > 16) window.extensionLifecycleEvents.shift();
  }, true);
  window.addEventListener('visibilitychange', event => {
    if (!event.isTrusted || !window.extensionHostileVisibility) return;
    event.stopImmediatePropagation();
    const until = performance.now() + 200;
    while (performance.now() < until) {}
  }, true);
  setInterval(() => window.extensionInitialTicks++, 20);
`

interface LifecycleEvent {
  kind: string
  at: number
  ticks: number
  frames?: number
  visible?: string
  visibilityReadFailed?: boolean
}
interface LifecycleObservation {
  ticks: number
  visible?: string
  oneShot?: number
  events: LifecycleEvent[]
}
interface ObservedEngineCommands {
  readonly commands: string[]
  frozenAcks: number
}
const engineCommands = new WeakMap<WebContents, ObservedEngineCommands>()

function observeEngineCommands(guest: WebContents): void {
  if (engineCommands.has(guest)) return
  const record: ObservedEngineCommands = { commands: [], frozenAcks: 0 }
  engineCommands.set(guest, record)
  const send = guest.debugger.sendCommand.bind(guest.debugger)
  // Test-owned observation of the existing fixed production transport, no changed commands.
  guest.debugger.sendCommand = async (...args: Parameters<typeof send>) => {
    const result: unknown = await send(...args)
    if (args[0] === 'Page.setWebLifecycleState') {
      const state = (args[1] as { state?: string } | undefined)?.state
      if (state === 'frozen') record.frozenAcks++
      record.commands.push(`${Date.now()} ACK ${JSON.stringify(args[1])}`)
      if (record.commands.length > 16) record.commands.shift()
    }
    return result
  }
}

async function observation(guest: WebContents): Promise<LifecycleObservation> {
  const result = (await guest.debugger.sendCommand('Runtime.evaluate', {
    expression:
      "({ticks:window.extensionInitialTicks,visible:Object.getOwnPropertyDescriptor(Document.prototype,'visibilityState').get.call(document),oneShot:window.extensionRetainedOneShot,events:window.extensionLifecycleEvents})",
    returnByValue: true,
  })) as { result: { value: LifecycleObservation } }
  return result.result.value
}

async function waitForFreeze(
  guest: WebContents,
  requireInvalidation = false,
): Promise<LifecycleObservation> {
  const deadline = Date.now() + EXTENSION_LIMITS.requestTimeoutMs
  while (Date.now() < deadline) {
    const value = await observation(guest)
    const visible = value.events.findLastIndex(
      (event) => event.kind === 'native-visible' || event.kind === 'resume',
    )
    if (
      (!requireInvalidation || visible >= 0) &&
      value.events.some((event, index) => index > visible && event.kind === 'freeze')
    )
      return value
    await pause(50)
  }
  throw new Error(
    `Guest never observed native freeze: ${JSON.stringify({ observation: await observation(guest), commands: engineCommands.get(guest)?.commands })}`,
  )
}

/**
 * Chromium 150 thawed display:none webviews on parent hide/show/resize, requiring a
 * fresh freeze event after native-visible; Chromium 156 preserves hidden+frozen state
 * across window restore so re-applying frozen ACKs without firing another freeze event.
 */
async function waitForFreezeAfterWindowRestore(
  guest: WebContents,
  priorFrozenAcks: number,
): Promise<{ observation: LifecycleObservation; invalidated: boolean }> {
  const deadline = Date.now() + EXTENSION_LIMITS.requestTimeoutMs
  let reappliedAt: number | undefined
  while (Date.now() < deadline) {
    const value = await observation(guest)
    const invalidationIndex = value.events.findLastIndex(
      (event) => event.kind === 'native-visible' || event.kind === 'resume',
    )
    if (invalidationIndex >= 0) {
      if (
        value.events.some(
          (event, index) => index > invalidationIndex && event.kind === 'freeze',
        )
      )
        return { observation: value, invalidated: true }
    } else if ((engineCommands.get(guest)?.frozenAcks ?? 0) > priorFrozenAcks) {
      reappliedAt ??= Date.now()
      if (Date.now() - reappliedAt >= 300 && value.visible === 'hidden')
        return { observation: value, invalidated: false }
    }
    await pause(50)
  }
  throw new Error(
    `Guest never observed native freeze after window restore: ${JSON.stringify({ observation: await observation(guest), commands: engineCommands.get(guest)?.commands })}`,
  )
}

export async function startExtensionTimer(guest: WebContents): Promise<void> {
  observeEngineCommands(guest)
  await guest.executeJavaScript(
    'window.extensionLifecycleEvents = []; window.extensionSmokeTicks = 0; setInterval(() => window.extensionSmokeTicks++, 20)',
  )
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if ((await ticks(guest)) >= 2) return
    await pause(100)
  }
  throw new Error('Visible guest timer positive control did not run')
}

/** Privileged observations use the existing private engine transport: frozen page tasks cannot run. */
export async function verifyHiddenExtensionLifecycle(
  win: BrowserWindow,
  guest: WebContents,
  sibling: WebContents,
): Promise<void> {
  await startExtensionTimer(sibling)
  await win.webContents.executeJavaScript(
    'window.extensionSmokeTicks = 0; setInterval(() => window.extensionSmokeTicks++, 20)',
  )
  const siblingBefore = await ticks(sibling)
  const parentBefore = (await win.webContents.executeJavaScript(
    'window.extensionSmokeTicks',
  )) as number
  const native = await waitForFreeze(guest)
  const frozen = await ticks(guest)
  await pause(2200)
  if (
    (await ticks(sibling)) <= siblingBefore ||
    (await win.webContents.executeJavaScript('window.extensionSmokeTicks')) <=
      parentBefore
  )
    throw new Error('Hidden lifecycle froze an active sibling or trusted workbench')
  if ((await ticks(guest)) !== frozen)
    throw new Error(
      `Inactive guest timer continued running: ${JSON.stringify({ before: native, after: await observation(guest), commands: engineCommands.get(guest)?.commands })}`,
    )
  if (!guest.getBackgroundThrottling())
    throw new Error('Guest disabled engine background throttling')
  const bounds = win.getBounds()
  await guest.debugger.sendCommand('Runtime.evaluate', {
    expression:
      'window.extensionLifecycleEvents = []; window.extensionHostileVisibility = true; window.extensionRetainedOneShot = 0; setTimeout(() => window.extensionRetainedOneShot++, 500)',
  })
  const priorFrozenAcks = engineCommands.get(guest)?.frozenAcks ?? 0
  win.hide()
  await pause(50)
  win.show()
  win.setSize(bounds.width + 20, bounds.height + 20)
  win.focus()
  const { observation: restoreObservation, invalidated } =
    await waitForFreezeAfterWindowRestore(guest, priorFrozenAcks)
  const restored = await ticks(guest)
  await pause(2200)
  const afterRestore = await observation(guest)
  const afterTicks = await ticks(guest)
  const trailingInvalidation = afterRestore.events.findLastIndex(
    (event) => event.kind === 'native-visible' || event.kind === 'resume',
  )
  const unrefrozenInvalidation =
    trailingInvalidation >= 0 &&
    !afterRestore.events.some(
      (event, index) => index > trailingInvalidation && event.kind === 'freeze',
    )
  if (
    afterTicks !== restored ||
    unrefrozenInvalidation ||
    (!invalidated &&
      (restored !== frozen ||
        afterRestore.visible !== 'hidden' ||
        afterRestore.oneShot !== 0))
  )
    throw new Error(
      `Window restore or sizing resumed an inactive guest: ${JSON.stringify({ invalidated, before: restoreObservation, ticks: restored, after: afterRestore, afterTicks, commands: engineCommands.get(guest)?.commands })}`,
    )
  console.log(
    `[smoke] hidden native invalidation re-freeze ${JSON.stringify({ invalidated, events: restoreObservation.events, ticksBefore: restored, ticksAfter: afterTicks, commands: engineCommands.get(guest)?.commands })}`,
  )
  win.setBounds(bounds)
  await pause(150)
  await guest.debugger.sendCommand('Runtime.evaluate', {
    expression: `
    window.hvirExtension.onMessage(m => { if(m.kind === 'result' && m.id === 'hidden-refresh') window.extensionHiddenReply = m });
    window.hvirExtension.send({kind:'request',id:'hidden-refresh',capability:'presentation.read'});
  `,
  })
  for (const appearance of ['light', 'dark', 'light']) {
    await win.webContents.executeJavaScript(
      `document.querySelector('[aria-label="Use ${appearance} theme"]').click()`,
    )
    await pause(50)
  }
  // Selection resumes the same guest; its latest hvir presentation is delivered once active.
  await win.webContents.executeJavaScript(
    `document.querySelector('.tab-main[title="hvir Reference · Extension reference"]').click()`,
  )
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const result = (await guest.debugger.sendCommand('Runtime.evaluate', {
      expression: `({ticks:window.extensionSmokeTicks, appearance:document.documentElement.style.colorScheme, hidden:window.extensionHiddenReply, oneShot:window.extensionRetainedOneShot})`,
      returnByValue: true,
    })) as {
      result: {
        value: {
          ticks: number
          appearance: string
          hidden?: { ok: boolean; error?: string }
          oneShot: number
        }
      }
    }
    if (
      result.result.value.ticks > frozen &&
      result.result.value.appearance === 'light' &&
      result.result.value.oneShot === 1
    ) {
      if (
        result.result.value.hidden?.ok !== false ||
        !result.result.value.hidden.error?.includes('Hidden')
      )
        throw new Error('Hidden guest obtained refresh work')
      await win.webContents.executeJavaScript(
        `document.querySelector('.tab-main[title="hvir Reference · Reference detail"]').click()`,
      )
      return
    }
    await pause(100)
  }
  throw new Error('Guest did not resume with its latest presentation')
}

async function ticks(guest: WebContents): Promise<number> {
  const result = (await guest.debugger.sendCommand('Runtime.evaluate', {
    expression: 'window.extensionSmokeTicks',
    returnByValue: true,
  })) as { result: { value: number } }
  return result.result.value
}

/** Same production owner, surface, preload and IPC; only trusted embedding differs. */
function createExtensionGuestFixture(
  extensions: ExtensionApplicationRuntime,
  scopes: RendererResourceScopes,
) {
  const fixture = new BrowserWindow({
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  })
  const owner = scopes.activateOwner(fixture.webContents.id)
  let guest: WebContents | undefined
  extensions.surface.installWindowLifecycle(fixture, () => owner)
  fixture.webContents.on('will-attach-webview', (event, preferences, params) => {
    if (!extensions.surface.claim(owner, preferences, params)) event.preventDefault()
  })
  fixture.webContents.on('did-attach-webview', (_event, contents) => {
    if (!extensions.surface.attached(owner, contents, () => undefined))
      contents.close({ waitForBeforeUnload: false })
    else guest = contents
  })
  return { fixture, owner, guest: () => guest }
}

/** Hold only real freeze dispatch, so native show can overtake it on the same retained page. */
export async function verifyExtensionRenderResume(
  extensions: ExtensionApplicationRuntime,
  scopes: RendererResourceScopes,
  installationId: string,
): Promise<void> {
  const failures: string[] = []
  for (const placement of ['top', 'viewer'] as const)
    await verifyExtensionPlacementRenderResume(
      extensions,
      scopes,
      installationId,
      placement,
      failures,
    )
  if (failures.length) throw new Error(failures.join('\n'))
}

async function verifyExtensionPlacementRenderResume(
  extensions: ExtensionApplicationRuntime,
  scopes: RendererResourceScopes,
  installationId: string,
  surface: 'top' | 'viewer',
  failures: string[],
): Promise<void> {
  const { fixture, owner } = createExtensionGuestFixture(extensions, scopes)
  const guests: WebContents[] = []
  fixture.webContents.on('did-attach-webview', (_event, guest) => guests.push(guest))
  const events: { event: string; at: number; native?: object }[] = []
  const started = Date.now()
  const mark = (event: string, native?: object): void => {
    events.push({ event, at: Date.now() - started, ...(native ? { native } : {}) })
    if (events.length > 16) events.shift()
  }
  fixture.on('show', () => mark('show'))
  fixture.on('hide', () => mark('hide'))
  fixture.on('focus', () => mark('focus'))
  fixture.on('blur', () => mark('blur'))
  fixture.on('minimize', () => mark('minimize'))
  fixture.on('restore', () => mark('restore'))
  let snapshot: () => object = () => ({ surface })
  let release: (() => void) | undefined
  let releaseActive: (() => void) | undefined
  const wait = async (
    label: string,
    ready: () => boolean | Promise<boolean>,
  ): Promise<void> => {
    const deadline = Date.now() + EXTENSION_LIMITS.requestTimeoutMs
    while (Date.now() < deadline) {
      if (await ready()) return
      await pause(20)
    }
    console.log(
      `[smoke] native restoration timeout ${JSON.stringify({ label, ...snapshot(), events })}`,
    )
    throw new Error(`Native render restoration timed out: ${label}`)
  }
  const read = async (guest: WebContents) => {
    const result = (await guest.debugger.sendCommand('Runtime.evaluate', {
      expression: `({visible:Object.getOwnPropertyDescriptor(Document.prototype,'visibilityState').get.call(document),frames:window.extensionRenderFrames,ticks:window.extensionInitialTicks,clicks:window.extensionRenderClicks,replies:window.extensionRenderReplies,events:window.extensionLifecycleEvents.slice(-16)})`,
      returnByValue: true,
    })) as {
      result: {
        value: {
          visible: string
          frames: number
          ticks: number
          clicks: number
          replies: number
          events: LifecycleEvent[]
        }
      }
    }
    return result.result.value
  }
  try {
    fixture.show()
    fixture.focus()
    await wait('native foreground', () => extensions.surface.foreground(owner))
    const view = await extensions.guests!.open(
      owner,
      installationId,
      'reference',
      undefined,
      {
        context: { surface },
      },
    )
    const hidden = await extensions.guests!.open(
      owner,
      installationId,
      'detail',
      undefined,
      { select: false },
    )
    await fixture.loadURL(
      `data:text/html,${encodeURIComponent(
        [view, hidden]
          .map(
            (entry) =>
              `<webview id="${entry.id}" name="${entry.id}" partition="${entry.partition}" src="${entry.url}" style="width:300px;height:300px;display:${entry === view ? 'flex' : 'none'}"></webview>`,
          )
          .join(''),
      )}`,
    )
    await wait('captured documents loaded', () =>
      [view, hidden].every((entry) =>
        guests.some((guest) => guest.getURL() === entry.url && !guest.isLoading()),
      ),
    )
    const guest = guests.find((entry) => entry.getURL() === view.url)!
    const sibling = guests.find((entry) => entry.getURL() === hidden.url)!
    const placement = (visible: boolean): void =>
      extensions.guests!.presentation(
        owner,
        view.id,
        DEFAULT_EXTENSION_PRESENTATION,
        visible,
        false,
      )
    const display = async (visible: boolean): Promise<void> => {
      const layout: unknown = await fixture.webContents
        .executeJavaScript(`new Promise((resolve,reject)=>{
        const target=document.getElementById(${JSON.stringify(view.id)}),shown=${JSON.stringify(visible)};
        let observer,timer;
        const finish=(error,value)=>{observer?.disconnect();clearTimeout(timer);if(error)reject(error);else resolve(value);};
        try {
          if(!target?.isConnected)throw new Error('Extension layout target unavailable');
          const requestedAt=performance.now();
          observer=new IntersectionObserver(entries=>{
            try {
              const entry=entries.find(value=>value.target===target&&value.time>=requestedAt);
              if(!entry)return;
              const positive=entry.isIntersecting&&entry.intersectionRect.width>0&&entry.intersectionRect.height>0;
              if(shown?!positive:entry.isIntersecting)return;
              finish(undefined,{shown,intersecting:entry.isIntersecting,width:entry.boundingClientRect.width,height:entry.boundingClientRect.height,intersectionWidth:entry.intersectionRect.width,intersectionHeight:entry.intersectionRect.height,requestedAt,observedAt:entry.time,epochMs:performance.timeOrigin+entry.time});
            } catch(error){finish(error);}
          });
          observer.observe(target);
          timer=setTimeout(()=>finish(new Error('Extension layout acknowledgement timed out')),${EXTENSION_LIMITS.requestTimeoutMs});
          target.style.display=shown?'flex':'none';
        } catch(error){finish(error);}
      })`)
      // Embedder geometry acknowledgement, not a browser-side native visibility ACK.
      mark(visible ? 'layout-intersecting' : 'layout-nonintersecting', { layout })
      try {
        console.log(
          `[smoke] extension layout acknowledgement ${JSON.stringify({ surface, visible, layout })}`,
        )
      } catch {
        // Optional logging must not change the acknowledged setup.
      }
    }
    let positiveControl: Awaited<ReturnType<typeof read>> | undefined
    snapshot = () => ({
      surface,
      foreground: extensions.surface.foreground(owner),
      shown: !fixture.isDestroyed() && fixture.isVisible(),
      focused: !fixture.isDestroyed() && fixture.isFocused(),
      minimized: !fixture.isDestroyed() && fixture.isMinimized(),
      guestAlive: !guest.isDestroyed(),
      positiveControl,
    })
    // Navigation/attachment can withdraw the native authority admitted before loading.
    fixture.show()
    fixture.focus()
    await wait('loaded documents native foreground', () =>
      extensions.surface.foreground(owner),
    )
    placement(true)
    await wait('visible positive control', async () => {
      positiveControl = await read(guest)
      return (
        positiveControl.visible === 'visible' &&
        positiveControl.frames > 2 &&
        positiveControl.ticks > 2
      )
    })
    const nativeClick = async (): Promise<void> => {
      const before = await read(guest)
      guest.sendInputEvent({
        type: 'mouseDown',
        x: 30,
        y: 18,
        button: 'left',
        clickCount: 1,
      })
      guest.sendInputEvent({
        type: 'mouseUp',
        x: 30,
        y: 18,
        button: 'left',
        clickCount: 1,
      })
      await wait(
        'native input and public reply',
        async () => (await read(guest)).replies > before.replies,
      )
    }
    await nativeClick()
    const siblingInitial = await read(sibling)
    extensions.guests!.runnable(hidden.id, 'render-restoration-probe', true)
    await wait(
      'hidden finite work positive control',
      async () => (await read(sibling)).ticks > siblingInitial.ticks,
    )
    let focus = webContents.getFocusedWebContents()?.id
    let hold = false
    let activeAcks = 0
    let frozenAcks = 0
    let holdActive = false
    let activeSent = 0
    let frozenSent = 0
    let currentBackground: boolean | undefined
    let diagnosticPreviousActive = 0
    let previousFrozenAck = 0
    snapshot = () => ({
      surface,
      background: currentBackground,
      activeSent,
      frozenSent,
      activeAcks,
      frozenAcks,
      previousActive: diagnosticPreviousActive,
      previousFrozen: previousFrozenAck,
      foreground: extensions.surface.foreground(owner),
      shown: !fixture.isDestroyed() && fixture.isVisible(),
      focused: !fixture.isDestroyed() && fixture.isFocused(),
      minimized: !fixture.isDestroyed() && fixture.isMinimized(),
      guestAlive: !guest.isDestroyed(),
      throttled: guest.isDestroyed() ? null : guest.getBackgroundThrottling(),
    })
    const send = guest.debugger.sendCommand.bind(guest.debugger)
    guest.debugger.sendCommand = async (...args: Parameters<typeof send>) => {
      const state = (args[1] as { state?: string } | undefined)?.state
      if (hold && args[0] === 'Page.setWebLifecycleState' && state === 'frozen') {
        hold = false
        await new Promise<void>((resolve) => {
          release = resolve
          mark('held-freeze')
        })
      }
      if (args[0] === 'Page.setWebLifecycleState') {
        if (state === 'active') activeSent++
        if (state === 'frozen') frozenSent++
        mark(state === 'active' ? 'active-sent' : 'frozen-sent', snapshot())
      }
      const result: unknown = await send(...args)
      if (args[0] === 'Page.setWebLifecycleState' && state === 'active') {
        if (holdActive) {
          holdActive = false
          await new Promise<void>((resolve) => {
            releaseActive = resolve
          })
        }
        activeAcks++
        mark('active-ack', snapshot())
      }
      if (args[0] === 'Page.setWebLifecycleState' && state === 'frozen') {
        frozenAcks++
        mark('frozen-ack', snapshot())
      }
      return result
    }
    for (const background of [false, true]) {
      currentBackground = background
      // Establish native authority before the transaction, never during restoration.
      fixture.focus()
      await wait('transaction native foreground', () =>
        extensions.surface.foreground(owner),
      )
      hold = true
      release = undefined
      placement(false)
      await display(false)
      await wait('real frozen dispatch held', () => !!release)
      // Observe browser-applied hidden state without executing the held guest.
      await wait('native hide before visible layout', () => {
        if (guest.isDestroyed()) return false
        const frame = guest.mainFrame
        return (
          !frame.isDestroyed() && !frame.detached && frame.visibilityState === 'hidden'
        )
      })
      await display(true)
      fixture.focus()
      await wait('native foreground before visible placement', () =>
        extensions.surface.foreground(owner),
      )
      placement(true)
      await wait(
        'native show before frozen dispatch',
        async () => (await read(guest)).visible === 'visible',
      )
      await wait('native foreground before focus capture', () =>
        extensions.surface.foreground(owner),
      )
      focus = webContents.getFocusedWebContents()?.id
      if (background) {
        let hiddenEvent = false
        fixture.once('hide', () => {
          hiddenEvent = true
        })
        fixture.hide() // Production owner retains viewer placement but withdraws top placement.
        await wait('native background withdrawal', () => hiddenEvent)
      }
      const previousAcks = activeAcks
      const previousFrozen = frozenAcks
      diagnosticPreviousActive = previousAcks
      previousFrozenAck = previousFrozen
      mark('release-freeze')
      release!()
      if (background) {
        await wait('background native command', () =>
          surface === 'top' ? frozenAcks > previousFrozen : activeAcks > previousAcks,
        )
        const before = await read(guest)
        const nativeBefore = {
          ...snapshot(),
          events: events.map((event) => ({ ...event })),
        }
        await pause(350)
        const after = await read(guest)
        const nativeAfter = {
          ...snapshot(),
          events: events.map((event) => ({ ...event })),
        }
        if (
          after.visible !== 'hidden' ||
          after.frames !== before.frames ||
          (surface === 'top' && after.ticks !== before.ticks)
        ) {
          let parent: unknown = { available: false }
          try {
            parent = await fixture.webContents.executeJavaScript(
              `(()=>{const view=document.getElementById(${JSON.stringify(view.id)}),style=view&&getComputedStyle(view),bounds=view?.getBoundingClientRect();return{available:true,nativeVisibility:Object.getOwnPropertyDescriptor(Document.prototype,'visibilityState').get.call(document),publicVisibility:document.visibilityState,focused:document.hasFocus(),webviewConnected:view?.isConnected??false,display:style?.display??null,visibility:style?.visibility??null,width:bounds?.width??null,height:bounds?.height??null};})()`,
            )
          } catch {
            // A diagnostic failure must not replace the original rendering failure.
          }
          const evidence = { before, after, nativeBefore, nativeAfter, parent }
          console.log(
            `[smoke] background native rendering failure ${JSON.stringify(evidence)}`,
          )
          failures.push(
            `Background return revived the hidden ${surface} guest: ${JSON.stringify(evidence)}`,
          )
        }
        fixture.show()
        fixture.focus()
        await wait('restored native foreground', () =>
          extensions.surface.foreground(owner),
        )
        placement(true)
      }
      await wait(
        'latest active acknowledgement',
        () => activeAcks > previousAcks && guest.getBackgroundThrottling(),
      )
      if (!background && webContents.getFocusedWebContents()?.id !== focus)
        failures.push('Native restoration moved focus')
      await nativeClick()
      const before = await read(guest)
      const siblingBefore = await read(sibling)
      await pause(350)
      const after = await read(guest)
      const siblingAfter = await read(sibling)
      // Capturing a page can itself heal native visibility. Observe frames first.
      if (
        after.visible !== 'visible' ||
        after.frames <= before.frames ||
        after.ticks <= before.ticks
      )
        failures.push(
          `Visible guest did not resume native rendering: ${JSON.stringify({ before, after })}`,
        )
      // Chromium window restore can mark display:none inner pages visible.
      // The original adapter has the same state; finite work may run timers,
      // but hidden siblings must never gain animation frames from this repair.
      if (
        (!background && siblingAfter.visible !== 'hidden') ||
        siblingAfter.frames !== siblingBefore.frames ||
        !sibling.getBackgroundThrottling()
      ) {
        await pause(350)
        const settled = await read(sibling)
        const evidence = {
          surface,
          background,
          siblingBefore,
          siblingAfter,
          settled,
          throttling: sibling.getBackgroundThrottling(),
        }
        console.log(
          `[smoke] hidden sibling rendering failure ${JSON.stringify(evidence)}`,
        )
        failures.push(
          `Visible restoration enabled hidden sibling drawing: ${JSON.stringify(evidence)}`,
        )
      }
      console.log(
        `[smoke] native render restoration ${JSON.stringify({ surface, background, before, after, siblingBefore, siblingAfter })}`,
      )
    }
    // Native window loss must hide the page even while the active result has
    // not reached the serialized driver; no compositor override may survive.
    holdActive = true
    placement(true)
    await wait('active acknowledgement held', () => !!releaseActive)
    if (!guest.getBackgroundThrottling())
      throw new Error('Native active hold retained a temporary drawing override')
    let hiddenEvent = false
    fixture.once('hide', () => {
      hiddenEvent = true
    })
    fixture.hide()
    await wait('window withdrawal during active acknowledgement', () => hiddenEvent)
    if (!guest.getBackgroundThrottling())
      throw new Error('Window withdrawal retained the drawing override')
    const heldBefore = await read(guest)
    await pause(350)
    const heldAfter = await read(guest)
    console.log(
      `[smoke] native held-active withdrawal ${JSON.stringify({ surface, heldBefore, heldAfter })}`,
    )
    if (heldAfter.visible !== 'hidden' || heldAfter.frames !== heldBefore.frames)
      failures.push(
        `Hidden ${surface} kept native-visible or drawing while the active acknowledgement was held`,
      )
    const previousActive = activeAcks
    const previousFrozen = frozenAcks
    releaseActive!()
    await wait('background owner catches up after active acknowledgement', () =>
      surface === 'top' ? frozenAcks > previousFrozen : activeAcks > previousActive + 1,
    )
    const backgroundBefore = await read(guest)
    await pause(350)
    const backgroundAfter = await read(guest)
    if (
      backgroundAfter.visible !== 'hidden' ||
      backgroundAfter.frames !== backgroundBefore.frames ||
      (surface === 'top' && backgroundAfter.ticks !== backgroundBefore.ticks)
    )
      failures.push(
        `Pending active result restored native visibility or drawing for hidden ${surface}: ${JSON.stringify({ backgroundBefore, backgroundAfter })}`,
      )
    console.log(
      `[smoke] native pending-active withdrawal ${JSON.stringify({ surface, backgroundBefore, backgroundAfter })}`,
    )
    await sibling.debugger.sendCommand('Runtime.evaluate', {
      expression: 'window.extensionLifecycleEvents = []',
    })
    extensions.guests!.runnable(hidden.id, 'render-restoration-probe', false)
    await waitForFreeze(sibling)
    const frozen = await read(sibling)
    await pause(350)
    if ((await read(sibling)).ticks !== frozen.ticks)
      throw new Error('Hidden admitted work survived demand withdrawal')
  } finally {
    release?.()
    releaseActive?.()
    try {
      await scopes.revokeOwner(owner.id)
    } finally {
      if (!fixture.isDestroyed()) fixture.destroy()
    }
  }
}

export async function verifyInitiallyHiddenExtension(
  extensions: ExtensionApplicationRuntime,
  scopes: RendererResourceScopes,
  installationId: string,
): Promise<void> {
  const captured = createExtensionGuestFixture(extensions, scopes)
  const { fixture, owner } = captured
  let disposeReadiness = (): void => undefined
  try {
    const view = await extensions.guests!.open(owner, installationId, 'reference')
    // Attachment can still have the initial about:blank context. Observe the exact
    // captured document's completed navigation before any privileged evaluation.
    const loaded = new Promise<WebContents>((resolve, reject) => {
      const timer = setTimeout(() => {
        disposeReadiness()
        reject(new Error('Initially hidden captured document did not finish loading'))
      }, EXTENSION_LIMITS.requestTimeoutMs)
      const attached = (_event: Electron.Event, guest: WebContents): void => {
        const ready = (): void => {
          if (guest.getURL() !== view.url) return
          disposeReadiness()
          resolve(guest)
        }
        const closed = (): void => {
          disposeReadiness()
          reject(
            new Error(
              'Initially hidden guest closed before its captured document loaded',
            ),
          )
        }
        disposeReadiness = (): void => {
          clearTimeout(timer)
          fixture.webContents.removeListener('did-attach-webview', attached)
          guest.removeListener('did-finish-load', ready)
          guest.removeListener('destroyed', closed)
        }
        guest.on('did-finish-load', ready)
        guest.once('destroyed', closed)
      }
      disposeReadiness = (): void => {
        clearTimeout(timer)
        fixture.webContents.removeListener('did-attach-webview', attached)
      }
      fixture.webContents.once('did-attach-webview', attached)
    })
    void loaded.catch(() => undefined)
    await fixture.loadURL(
      `data:text/html,${encodeURIComponent(`<webview style="display:flex;width:300px;height:300px" src="${view.url}" name="${view.id}" partition="${view.partition}"></webview>`)}`,
    )
    const guest = await loaded
    const read = async (): Promise<{
      state: string
      ticks?: number
      status?: string
    }> => {
      const result = (await guest.debugger.sendCommand('Runtime.evaluate', {
        expression:
          "({state:document.readyState,ticks:window.extensionInitialTicks,status:document.getElementById('status')?.textContent})",
        returnByValue: true,
      })) as { result: { value: { state: string; ticks?: number; status?: string } } }
      return result.result.value
    }
    observeEngineCommands(guest)
    await waitForFreeze(guest)
    const initial = await read()
    if (initial.state !== 'complete' || typeof initial.ticks !== 'number')
      throw new Error('Initially hidden guest did not finish its captured document')
    await pause(2200)
    if ((await read()).ticks !== initial.ticks)
      throw new Error('Initially hidden document ran timers after loading')
    extensions.guests!.presentation(
      owner,
      view.id,
      DEFAULT_EXTENSION_PRESENTATION,
      true,
      true,
    )
    fixture.showInactive()
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const next = await read()
      if (next.ticks! > initial.ticks && next.status === 'Connected · contract 1.0')
        return
      await pause(100)
    }
    throw new Error('Initially hidden guest could not resume public negotiation')
  } finally {
    disposeReadiness()
    try {
      await scopes.revokeOwner(owner.id)
    } finally {
      if (!fixture.isDestroyed()) fixture.destroy()
    }
  }
}

/** Fault only the fixed Page.enable operation on a real guest; preserve every other engine operation. */
export async function verifyExtensionEngineStartup(
  extensions: ExtensionApplicationRuntime,
  scopes: RendererResourceScopes,
  installationId: string,
  control: WebContents,
): Promise<void> {
  const admitted = await control.session.fetch(control.getURL())
  const admittedBytes = await admitted.text()
  if (!admitted.ok || !admittedBytes.includes('reference.js'))
    throw new Error('Engine startup Session.fetch positive asset control failed')
  for (const mode of ['refuse', 'close']) {
    const captured = createExtensionGuestFixture(extensions, scopes)
    const { fixture, owner } = captured
    let settle: (() => void) | undefined
    let setupStarted = false
    let observedAsset: Promise<string> | undefined
    let viewUrl = ''
    fixture.webContents.prependOnceListener(
      'did-attach-webview',
      (_event: Electron.Event, guest: WebContents) => {
        const send = guest.debugger.sendCommand.bind(guest.debugger)
        guest.debugger.sendCommand = (method, ...args) => {
          if (method !== 'Page.enable') return send(method, ...args)
          setupStarted = true
          if (mode === 'refuse') return Promise.reject(new Error('Owned setup refusal'))
          return new Promise((resolve) => {
            settle = () => resolve({})
          })
        }
        observedAsset = guest.session.fetch(viewUrl).then(
          (response) => response.text(),
          () => 'unavailable',
        )
      },
    )
    try {
      const view = await extensions.guests!.open(owner, installationId, 'reference')
      viewUrl = view.url
      await fixture.loadURL(
        `data:text/html,${encodeURIComponent(`<webview style="display:flex;width:300px;height:300px" src="${view.url}" name="${view.id}" partition="${view.partition}"></webview>`)}`,
      )
      const deadline = Date.now() + EXTENSION_LIMITS.requestTimeoutMs
      while (!setupStarted && Date.now() < deadline) await pause(20)
      if (!setupStarted) throw new Error('Guest engine setup never began')
      if (mode === 'close') {
        await extensions.guests!.close(owner, view.id)
        settle!() // A late fixed setup success cannot reopen captured asset authority.
      }
      while (
        Date.now() < deadline &&
        captured.guest() &&
        !captured.guest()!.isDestroyed()
      )
        await pause(20)
      if (captured.guest() && !captured.guest()!.isDestroyed())
        throw new Error('Failed or canceled engine setup retained a guest')
      if (
        mode === 'refuse' &&
        !extensions.guests!.snapshot(owner).find((entry) => entry.id === view.id)?.failure
      )
        throw new Error('Engine setup refusal lacked an actionable failed view')
      let timer: ReturnType<typeof setTimeout> | undefined
      const asset = await Promise.race([
        observedAsset!,
        new Promise<string>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('Canceled captured response did not settle')),
            EXTENSION_LIMITS.requestTimeoutMs,
          )
        }),
      ]).finally(() => clearTimeout(timer))
      if (asset === admittedBytes || asset.includes('reference.js'))
        throw new Error('Revoked engine setup served captured package bytes')
      console.log(`[smoke] fixed engine setup ${mode} released no captured bytes`)
    } finally {
      settle?.()
      try {
        await scopes.revokeOwner(owner.id)
      } finally {
        if (!fixture.isDestroyed()) fixture.destroy()
      }
    }
  }
}
