// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { builtInProfiles } from '../src/main/harness/harness-profile-store'
import { harnessProviderCatalog } from '../src/main/harness/harness-provider'
import {
  asHarnessProfileId,
  asHostId,
  hostPath,
  type HarnessProfile,
  type HarnessProviderDescriptor,
  type TerminalRecoverySession,
} from '../src/shared'
import { NativeTerminalPane } from '../src/renderer/src/terminal/native-terminal-pane'
import {
  persistentSshAllowsInput,
  persistentSshRailAllowsWorking,
  persistentSshStatusLabel,
} from '../src/renderer/src/terminal/persistent-ssh-policy'
import {
  partitionPersistentRecoveryRecords,
  reconstructPersistentSshSessions,
} from '../src/renderer/src/terminal/terminal-recovery-planner'
import { useTerminalAttentionController } from '../src/renderer/src/terminal/use-terminal-attention-controller'
import type { TerminalSession } from '../src/renderer/src/terminal/terminal-workspace-model'

const SSH_ROOT = hostPath(asHostId('ssh:remote-box'), '/srv/repo')
const LOCAL_ROOT = hostPath(asHostId('local'), '/local/repo')

const PROVIDER: HarnessProviderDescriptor = harnessProviderCatalog().find(
  (provider) => provider.capabilities.exactResume,
)!

const PROFILE: HarnessProfile = {
  ...builtInProfiles().find((profile) => profile.providerId === PROVIDER.id)!,
  launchRevision: 5,
}

function record(
  id: string,
  overrides: Partial<TerminalRecoverySession> = {},
): TerminalRecoverySession {
  return {
    id,
    hostId: SSH_ROOT.hostId,
    cwd: SSH_ROOT,
    providerId: PROVIDER.id,
    profileId: PROFILE.id,
    launchRevision: 1,
    recoverySkipCount: 0,
    title: 'Claude',
    active: false,
    position: 0,
    updatedAt: 100,
    ...overrides,
  }
}

let activeRoot: Root | undefined
let activeContainer: HTMLElement | undefined

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount()
    })
    activeRoot = undefined
  }
  activeContainer?.remove()
  activeContainer = undefined
  vi.useRealTimers()
})

describe('persistent SSH status labels and input/working policy', () => {
  it('renders truthful status labels for every persistent SSH state without inventing exit codes', () => {
    expect(
      persistentSshStatusLabel(
        { state: 'live' },
        { attached: true, attaching: false, connectionState: 'connected' },
      ),
    ).toBe('Attached')
    expect(
      persistentSshStatusLabel(
        { state: 'live' },
        { attached: false, attaching: true, connectionState: 'connected' },
      ),
    ).toBe('Reattaching…')
    expect(
      persistentSshStatusLabel(
        { state: 'unknown' },
        { attached: false, attaching: false, connectionState: 'disconnected' },
      ),
    ).toBe('Disconnected · remote state unknown')
    expect(
      persistentSshStatusLabel(
        { state: 'live' },
        {
          attached: false,
          attaching: false,
          connectionState: 'connected',
          unavailableMessage: 'Terminal connection lost · Reattach to inspect',
        },
      ),
    ).toBe('Terminal connection lost · Reattach to inspect')
    expect(
      persistentSshStatusLabel(
        { state: 'termination-pending' },
        { attached: false, attaching: false, connectionState: 'disconnected' },
      ),
    ).toBe('Termination pending · remote state unconfirmed')
    expect(
      persistentSshStatusLabel(
        { state: 'termination-pending' },
        { attached: false, attaching: false, connectionState: 'connected' },
      ),
    ).toBe('Termination pending · retry to confirm')
    expect(
      persistentSshStatusLabel(
        { state: 'confirmed-exited', exitCode: 137 },
        { attached: false, attaching: false, connectionState: 'connected' },
      ),
    ).toBe('Remote process exited (137)')
    expect(
      persistentSshStatusLabel(
        { state: 'confirmed-exited', signal: 'SIGTERM' },
        { attached: false, attaching: false, connectionState: 'connected' },
      ),
    ).toBe('Remote process exited (SIGTERM)')
    expect(
      persistentSshStatusLabel(
        { state: 'confirmed-exited' },
        { attached: false, attaching: false, connectionState: 'connected' },
      ),
    ).toBe('Remote process exited')
    expect(
      persistentSshStatusLabel(
        { state: 'confirmed-absent' },
        { attached: false, attaching: false, connectionState: 'connected' },
      ),
    ).toBe('Remote session ended')
  })

  it('admits input and live working state only when attached and connected in live state', () => {
    expect(
      persistentSshAllowsInput({
        persistence: { state: 'live' },
        attached: true,
        attaching: false,
        connectionState: 'connected',
      }),
    ).toBe(true)
    for (const bad of [
      {
        persistence: { state: 'live' as const },
        attached: false,
        attaching: false,
        connectionState: 'connected' as const,
      },
      {
        persistence: { state: 'live' as const },
        attached: true,
        attaching: true,
        connectionState: 'connected' as const,
      },
      {
        persistence: { state: 'unknown' as const },
        attached: false,
        attaching: false,
        connectionState: 'disconnected' as const,
      },
      {
        persistence: { state: 'termination-pending' as const },
        attached: true,
        attaching: false,
        connectionState: 'connected' as const,
      },
      {
        persistence: { state: 'confirmed-exited' as const, exitCode: 0 },
        attached: true,
        attaching: false,
        connectionState: 'connected' as const,
      },
      {
        persistence: { state: 'confirmed-absent' as const },
        attached: true,
        attaching: false,
        connectionState: 'connected' as const,
      },
    ]) {
      expect(persistentSshAllowsInput(bad)).toBe(false)
    }

    expect(
      persistentSshRailAllowsWorking({
        persistence: { state: 'live' },
        connectionState: 'connected',
        dormant: false,
        attached: true,
      }),
    ).toBe(true)
    expect(
      persistentSshRailAllowsWorking({
        persistence: { state: 'live' },
        connectionState: 'disconnected',
        dormant: false,
        attached: false,
      }),
    ).toBe(false)
    expect(
      persistentSshRailAllowsWorking({
        persistence: { state: 'unknown' },
        connectionState: 'connected',
        dormant: true,
        attached: false,
      }),
    ).toBe(false)
  })
})

describe('persistent SSH recovery partitioning and reconstruction', () => {
  it('separates protected persistent SSH records from local and confirmed-loss recovery candidates', () => {
    const records = [
      record('ssh-live', { persistence: { state: 'live' } }),
      record('ssh-launching', { persistence: { state: 'launching' } }),
      record('ssh-unknown', { persistence: { state: 'unknown' } }),
      record('ssh-term', { persistence: { state: 'termination-pending' } }),
      record('ssh-exited', {
        persistence: { state: 'confirmed-exited', exitCode: 0 },
      }),
      record('ssh-absent', { persistence: { state: 'confirmed-absent' } }),
      record('local-term', { hostId: LOCAL_ROOT.hostId, cwd: LOCAL_ROOT }),
    ]
    const partitioned = partitionPersistentRecoveryRecords(records)
    expect(partitioned.protectedPersistent.map((entry) => entry.id)).toEqual([
      'ssh-live',
      'ssh-launching',
      'ssh-unknown',
      'ssh-term',
    ])
    expect(partitioned.recoverable.map((entry) => entry.id)).toEqual([
      'ssh-exited',
      'ssh-absent',
      'local-term',
    ])
  })

  it('reconstructs protected SSH sessions profile-independently, quiet after restart, and keeps hidden rows dormant', () => {
    const records = [
      record('ssh-visible', {
        profileId: asHarnessProfileId('deleted-profile'),
        launchRevision: 1,
        active: true,
        position: 0,
        attention: 'working',
        persistence: { state: 'live' },
      }),
      record('ssh-hidden', {
        profileId: PROFILE.id,
        launchRevision: 1, // differs from PROFILE.launchRevision (5)
        active: false,
        position: 1,
        attention: 'idle',
        persistence: { state: 'unknown' },
      }),
      record('ssh-pending-term', {
        profileId: PROFILE.id,
        launchRevision: 1,
        active: false,
        position: 2,
        persistence: { state: 'termination-pending' },
      }),
    ]

    // When workspace is visible and host is connected: only visible row wakes to Reattaching…; hidden rows stay dormant.
    const visibleConnected = reconstructPersistentSshSessions({
      records,
      providers: [PROVIDER],
      profiles: [PROFILE],
      probes: [],
      splitLayout: { secondaryIds: [] },
      connectionState: 'connected',
      visible: true,
    })
    expect(visibleConnected.sessions).toHaveLength(3)
    expect(visibleConnected.sessions[0]).toMatchObject({
      id: 'ssh-visible',
      dormant: false,
      status: 'Reattaching…',
      attention: undefined,
      resumeOnStart: false,
    })
    expect(visibleConnected.sessions[1]).toMatchObject({
      id: 'ssh-hidden',
      dormant: true,
      attention: undefined,
      resumeOnStart: false,
    })
    expect(visibleConnected.sessions[2]).toMatchObject({
      id: 'ssh-pending-term',
      dormant: true,
      attention: undefined,
      status: 'Termination pending · retry to confirm',
    })

    // When workspace is NOT visible: ALL rows remain dormant (zero pane creation for off-workspace rows).
    const offWorkspace = reconstructPersistentSshSessions({
      records,
      providers: [PROVIDER],
      profiles: [PROFILE],
      probes: [],
      splitLayout: { secondaryIds: [] },
      connectionState: 'connected',
      visible: false,
    })
    expect(offWorkspace.sessions.every((session) => session.dormant)).toBe(true)
  })
})

describe('persistent SSH attention pause and resume (ADR-098)', () => {
  it('pauses armed idle timer while detached, clears working, and raises Ready once on same-app reattach', () => {
    vi.useFakeTimers()
    let session: TerminalSession = {
      id: 'ssh-1',
      providerId: PROVIDER.id,
      profileId: PROFILE.id,
      launchRevision: 1,
      capabilities: PROVIDER.capabilities,
      fallbackTitle: 'Claude',
      title: 'Claude',
      status: 'Attached',
      identityStatus: 'none',
      resumeOnStart: false,
      persistence: { state: 'live' },
      pane: 'primary',
      cwd: SSH_ROOT,
    }
    let controller!: ReturnType<typeof useTerminalAttentionController>

    function Harness() {
      controller = useTerminalAttentionController({
        idleThresholdMs: 500,
        onUpdateSession: (_id, update) => {
          session = update(session)
        },
      })
      return null
    }

    activeContainer = document.createElement('div')
    document.body.appendChild(activeContainer)
    activeRoot = createRoot(activeContainer)
    act(() => {
      activeRoot?.render(<Harness />)
    })

    // Arm turn with Enter + output -> enters 'working'.
    act(() => {
      controller.recordInput('ssh-1', 'run tests\r')
      controller.recordOutput('ssh-1')
    })
    expect(session.attention).toBe('working')

    // Detach transport: working must clear and offline silence must NOT raise Ready.
    act(() => {
      controller.pauseDetachedSession('ssh-1')
    })
    expect(session.attention).toBeUndefined()

    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(session.attention).toBeUndefined()

    // Same-app reattach: live idle timer resumes and raises Ready ('idle') once if quiet.
    act(() => {
      controller.resumeReattachedSession('ssh-1')
    })
    expect(session.attention).toBeUndefined()

    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(session.attention).toBe('idle')
  })
})

describe('NativeTerminalPane persistent SSH input gating during reattach', () => {
  it('drops keystrokes and paste typed while attaching and delivers zero queued bytes after bind completes', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 640, 400),
    )
    const inputCalls: unknown[] = []
    const clipboardCalls: unknown[] = []
    const api: ConstructorParameters<typeof NativeTerminalPane>[0] = {
      mount: vi.fn(),
      unmount: vi.fn(),
      setEligible: vi.fn(),
      onStatus: vi.fn(() => vi.fn()),
    }
    const update = vi.fn(() => Promise.resolve())
    const port: ConstructorParameters<typeof NativeTerminalPane>[1] = {
      appearance: vi.fn(() => Promise.resolve(true)),
      attach: vi.fn(() =>
        Promise.resolve({ viewId: 'native-ssh-view', instanceId: 'pty-ssh-1' }),
      ),
      update,
      demand: vi.fn(() => Promise.resolve()),
      detach: vi.fn(() => Promise.resolve()),
      input: vi.fn((req: unknown) => {
        inputCalls.push(req)
        return Promise.resolve({ requestedMutation: inputCalls.length })
      }),
      clipboardPaste: vi.fn((sessionId: string, fallback: string) => {
        clipboardCalls.push({ sessionId, fallback })
      }),
      selection: vi.fn(() =>
        Promise.resolve({ hasSelection: false, selectionSerial: 0 }),
      ),
      readSelection: vi.fn(() =>
        Promise.resolve({ hasSelection: false, selectionSerial: 0 }),
      ),
      link: vi.fn(() => Promise.resolve({ pending: false })),
      readLink: vi.fn(() => Promise.resolve(undefined)),
      cancelSelection: vi.fn(),
    }

    const pane = new NativeTerminalPane(api, port)
    activeContainer = document.createElement('div')
    document.body.append(activeContainer)
    pane.mount(activeContainer)
    // Simulates TerminalRuntime mounting the pane while terminal:reattach-persistent is unresolved.
    pane.setInputAllowed(false)
    pane.setPresentation('visible')

    const host = activeContainer.querySelector<HTMLElement>('.native-terminal-pane')!
    host.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', bubbles: true }),
    )
    host.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }),
    )
    pane.paste('rm -rf /\n')

    expect(inputCalls).toHaveLength(0)
    expect(clipboardCalls).toHaveLength(0)

    // Attachment resolves: bind completes, geometry settles, and runtime unlocks input.
    await pane.bind('ssh-1')
    await vi.waitFor(() => expect(update).toHaveBeenCalled())
    pane.setInputAllowed(true)
    await Promise.resolve()
    await Promise.resolve()

    // Zero keystrokes or paste buffered during reattach may be delivered after attach completes.
    expect(inputCalls).toHaveLength(0)
    expect(clipboardCalls).toHaveLength(0)

    // Fresh input typed AFTER attachment completes IS delivered.
    host.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', bubbles: true }),
    )
    await vi.waitFor(() => expect(inputCalls.length).toBeGreaterThan(0))

    pane.dispose()
  })
})
