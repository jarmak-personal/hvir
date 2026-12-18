// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  PERSISTENT_REATTACH_REPAINT_WINDOW_MS,
  useTerminalAttentionController,
  useTerminalAttentionRollup,
} from '../src/renderer/src/terminal/use-terminal-attention-controller'
import type { TerminalSession } from '../src/renderer/src/terminal/terminal-workspace-model'
import { asHarnessProfileId, asHarnessProviderId, localPath } from '../src/shared'

let controller: ReturnType<typeof useTerminalAttentionController> | undefined
let host: HTMLDivElement
let root: Root
let session: TerminalSession

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hasFocus').mockReturnValue(false)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  session = terminalSession()
  act(() => {
    root.render(
      <AttentionControllerProbe
        onUpdateSession={(id, update) => {
          if (id === session.id) session = update(session)
        }}
      />,
    )
  })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  controller = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('terminal attention controller', () => {
  it('advances unfocused submitted-turn output from working to ready at the threshold', () => {
    act(() => {
      controller?.recordInput(session.id, '\r')
      controller?.recordOutput(session.id)
    })
    expect(session.attention).toBe('working')

    act(() => {
      vi.advanceTimersByTime(999)
    })
    expect(session.attention).toBe('working')

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(session.attention).toBe('idle')
  })

  it('publishes Working separately from actionable attention and clears both on cleanup', () => {
    const onRollup = vi.fn()
    const sessions = [
      { ...terminalSession(), attention: 'working' as const },
      { ...terminalSession(), id: 'terminal-2', attention: 'idle' as const },
      { ...terminalSession(), id: 'terminal-3', attention: 'bell' as const },
    ]

    act(() => {
      root.render(
        <AttentionRollupProbe
          workspaceId="workspace:local:/repo"
          sessions={sessions}
          onRollup={onRollup}
        />,
      )
    })
    expect(onRollup).toHaveBeenLastCalledWith('workspace:local:/repo', {
      actionable: 2,
      working: 1,
    })

    act(() => root.render(<></>))
    expect(onRollup).toHaveBeenLastCalledWith('workspace:local:/repo', {
      actionable: 0,
      working: 0,
    })
  })

  it('pauses armed persistent SSH turn while detached and raises Ready once on same-app reattach', () => {
    act(() => {
      controller?.recordInput(session.id, '\r')
      controller?.recordOutput(session.id)
    })
    expect(session.attention).toBe('working')

    // SSH disconnects while remote turn continues and becomes quiet during the outage.
    act(() => {
      controller?.pauseDetachedSession(session.id)
    })
    // No false live Working while offline, and long offline silence never fires Ready.
    expect(session.attention).toBeUndefined()
    act(() => {
      vi.advanceTimersByTime(10_000)
    })
    expect(session.attention).toBeUndefined()

    // Same-app reattach resumes live idle observation and raises Ready once.
    act(() => {
      controller?.resumeReattachedSession(session.id)
    })
    act(() => {
      vi.advanceTimersByTime(999)
    })
    expect(session.attention).toBeUndefined()
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(session.attention).toBe('idle')

    // Focus clears Ready; subsequent detach + reattach repaint cannot manufacture Working or duplicate Ready.
    act(() => {
      controller?.focusSession(session.id)
      session = { ...session, attention: undefined }
      controller?.pauseDetachedSession(session.id)
      // Unfocus before second reattach.
      controller?.focusSession('other-terminal')
      controller?.resumeReattachedSession(session.id)
      controller?.recordOutput(session.id)
      vi.advanceTimersByTime(2_000)
    })
    expect(session.attention).toBeUndefined()
  })

  it('starts quiet after restart when in-memory turn evidence is unavailable until a fresh submission', () => {
    // Simulate application restart (fresh controller / reset in-memory turn state).
    act(() => {
      controller?.reset()
      controller?.resumeReattachedSession(session.id)
      // Hydration/repaint output arrives after restart without a new user submission.
      controller?.recordOutput(session.id)
      vi.advanceTimersByTime(5_000)
    })
    expect(session.attention).toBeUndefined()

    // A fresh live submission after reattach still works normally.
    act(() => {
      controller?.recordInput(session.id, '\r')
      controller?.recordOutput(session.id)
    })
    expect(session.attention).toBe('working')
    act(() => {
      vi.advanceTimersByTime(1_000)
    })
    expect(session.attention).toBe('idle')
  })

  it('does not raise Working from initial tmux attach repaint on an armed turn and still fires Ready once', () => {
    const transitions: Array<TerminalSession['attention']> = []
    act(() => {
      root.render(
        <AttentionControllerProbe
          onUpdateSession={(id, update) => {
            if (id !== session.id) return
            const next = update(session)
            if (next !== session) {
              session = next
              transitions.push(next.attention)
            }
          }}
        />,
      )
    })

    act(() => {
      controller?.recordInput(session.id, '\r')
      controller?.recordOutput(session.id)
    })
    expect(session.attention).toBe('working')

    // Detach while remote turn is armed; remote agent finishes during the outage.
    act(() => {
      controller?.pauseDetachedSession(session.id)
    })
    expect(session.attention).toBeUndefined()
    transitions.length = 0

    // Initial tmux attach repaint arrives both right before and immediately after reattach.
    act(() => {
      controller?.recordOutput(session.id)
      controller?.resumeReattachedSession(session.id)
      controller?.recordOutput(session.id)
      vi.advanceTimersByTime(PERSISTENT_REATTACH_REPAINT_WINDOW_MS - 1)
      controller?.recordOutput(session.id)
    })
    expect(session.attention).toBeUndefined()
    expect(transitions).toEqual([])

    // Resumed idle timer fires Ready once at the threshold without ever raising Working.
    act(() => {
      vi.advanceTimersByTime(1_000 - (PERSISTENT_REATTACH_REPAINT_WINDOW_MS - 1))
    })
    expect(session.attention).toBe('idle')
    expect(transitions).toEqual(['idle'])
  })

  it('still resumes Working when genuine post-repaint live output arrives after same-app reattach', () => {
    act(() => {
      controller?.recordInput(session.id, '\r')
      controller?.recordOutput(session.id)
      controller?.pauseDetachedSession(session.id)
      controller?.resumeReattachedSession(session.id)
      // Initial attach repaint is suppressed.
      controller?.recordOutput(session.id)
    })
    expect(session.attention).toBeUndefined()

    // Genuine live output after the repaint window resumes Working and settles to Ready once quiet.
    act(() => {
      vi.advanceTimersByTime(PERSISTENT_REATTACH_REPAINT_WINDOW_MS)
      controller?.recordOutput(session.id)
    })
    expect(session.attention).toBe('working')

    act(() => {
      vi.advanceTimersByTime(999)
    })
    expect(session.attention).toBe('working')

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(session.attention).toBe('idle')
  })
})

function AttentionControllerProbe({
  onUpdateSession,
}: {
  readonly onUpdateSession: Parameters<
    typeof useTerminalAttentionController
  >[0]['onUpdateSession']
}) {
  controller = useTerminalAttentionController({
    idleThresholdMs: 1_000,
    onUpdateSession,
  })
  return null
}

function AttentionRollupProbe({
  workspaceId,
  sessions,
  onRollup,
}: {
  readonly workspaceId: string
  readonly sessions: readonly TerminalSession[]
  readonly onRollup: (
    workspaceId: string,
    rollup: { readonly actionable: number; readonly working: number },
  ) => void
}) {
  useTerminalAttentionRollup({ workspaceId, sessions, onRollup })
  return null
}

function terminalSession(): TerminalSession {
  return {
    id: 'terminal-1',
    providerId: asHarnessProviderId('codex'),
    profileId: asHarnessProfileId('codex-default'),
    launchRevision: 1,
    capabilities: {
      sessionIdentity: 'discovered',
      exactResume: true,
      contextPresentation: 'none',
    },
    fallbackTitle: 'Codex · repo',
    title: 'Codex · repo',
    status: 'pid 73',
    resumeOnStart: false,
    pane: 'primary',
    cwd: localPath('/repo'),
  }
}
