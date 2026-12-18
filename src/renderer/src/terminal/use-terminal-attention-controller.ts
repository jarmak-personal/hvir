import { useCallback, useEffect, useRef } from 'react'

import {
  nextTerminalAttention,
  terminalActionableAttentionCount,
  terminalIdleAttentionAfterInput,
  terminalOutputAttentionDecision,
  terminalWorkingCount,
  type TerminalAttention,
  type TerminalIdleAttentionState,
} from './terminal-attention'
import type { TerminalSession } from './terminal-workspace-model'

/**
 * Bounded initial-repaint suppression window after same-app persistent SSH
 * reattachment so tmux's initial screen redraw never manufactures Working on an
 * armed turn (ADR-098).
 */
export const PERSISTENT_REATTACH_REPAINT_WINDOW_MS = 250

export function useTerminalAttentionController({
  idleThresholdMs,
  onUpdateSession,
}: {
  readonly idleThresholdMs: number
  readonly onUpdateSession: (
    id: string,
    update: (session: TerminalSession) => TerminalSession,
  ) => void
}) {
  const updateRef = useRef(onUpdateSession)
  const idleThresholdRef = useRef(idleThresholdMs)
  const appFocused = useRef(document.hasFocus())
  const focusedTerminal = useRef<string | undefined>(undefined)
  const idleTimers = useRef(new Map<string, number>())
  const idleStates = useRef(new Map<string, TerminalIdleAttentionState>())
  const pausedDetached = useRef(new Set<string>())
  const reattachRepaintUntil = useRef(new Map<string, number>())
  updateRef.current = onUpdateSession
  idleThresholdRef.current = idleThresholdMs

  const clearTimer = useCallback((id: string): void => {
    const timer = idleTimers.current.get(id)
    if (timer !== undefined) window.clearTimeout(timer)
    idleTimers.current.delete(id)
  }, [])

  const reset = useCallback((): void => {
    for (const timer of idleTimers.current.values()) window.clearTimeout(timer)
    idleTimers.current.clear()
    idleStates.current.clear()
    pausedDetached.current.clear()
    reattachRepaintUntil.current.clear()
    focusedTerminal.current = undefined
  }, [])

  useEffect(() => {
    const focused = (): void => {
      appFocused.current = true
      focusedTerminal.current =
        document.activeElement instanceof Element
          ? document.activeElement.closest<HTMLElement>('[data-terminal-session]')
              ?.dataset['terminalSession']
          : undefined
    }
    const blurred = (): void => {
      appFocused.current = false
      focusedTerminal.current = undefined
    }
    const trackFocus = (event: FocusEvent): void => {
      const terminal =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>('[data-terminal-session]')
          : null
      focusedTerminal.current = terminal?.dataset['terminalSession']
    }
    const trackPointer = (event: PointerEvent): void => {
      if (
        event.target instanceof Element &&
        !event.target.closest('[data-terminal-session]')
      ) {
        focusedTerminal.current = undefined
      }
    }
    window.addEventListener('focus', focused)
    window.addEventListener('blur', blurred)
    window.addEventListener('focusin', trackFocus)
    window.addEventListener('pointerdown', trackPointer, true)
    return () => {
      window.removeEventListener('focus', focused)
      window.removeEventListener('blur', blurred)
      window.removeEventListener('focusin', trackFocus)
      window.removeEventListener('pointerdown', trackPointer, true)
      reset()
    }
  }, [reset])

  const focusSession = useCallback(
    (id: string): void => {
      clearTimer(id)
      pausedDetached.current.delete(id)
      reattachRepaintUntil.current.delete(id)
      focusedTerminal.current = id
    },
    [clearTimer],
  )

  const forgetSession = useCallback(
    (id: string): void => {
      clearTimer(id)
      idleStates.current.delete(id)
      pausedDetached.current.delete(id)
      reattachRepaintUntil.current.delete(id)
      if (focusedTerminal.current === id) focusedTerminal.current = undefined
    },
    [clearTimer],
  )

  const raiseAttention = useCallback((id: string, attention: TerminalAttention): void => {
    const focused = focusedTerminal.current === id && appFocused.current
    updateRef.current(id, (session) => {
      const nextAttention = nextTerminalAttention(session.attention, attention, focused)
      return nextAttention === session.attention
        ? session
        : { ...session, attention: nextAttention }
    })
  }, [])

  const recordInput = useCallback((id: string, data: string): void => {
    reattachRepaintUntil.current.delete(id)
    const current = idleStates.current.get(id) ?? 'initial'
    idleStates.current.set(id, terminalIdleAttentionAfterInput(current, data))
  }, [])

  const scheduleIdleTimer = useCallback(
    (id: string): void => {
      clearTimer(id)
      idleTimers.current.set(
        id,
        window.setTimeout(() => {
          idleTimers.current.delete(id)
          reattachRepaintUntil.current.delete(id)
          idleStates.current.set(id, 'settled')
          if (focusedTerminal.current !== id || !appFocused.current) {
            raiseAttention(id, 'idle')
          }
        }, idleThresholdRef.current),
      )
    },
    [clearTimer, raiseAttention],
  )

  /**
   * ADR-098: pause detached transport silence so offline silence neither fires
   * Ready while disconnected nor claims live Working progress.
   */
  const pauseDetachedSession = useCallback(
    (id: string): void => {
      clearTimer(id)
      reattachRepaintUntil.current.delete(id)
      const currentState = idleStates.current.get(id)
      if (currentState === 'armed') {
        pausedDetached.current.add(id)
      } else if (currentState === 'settled') {
        // A settled turn has already completed; reset to initial so a later
        // reattachment screen repaint cannot manufacture a spurious Working state.
        idleStates.current.set(id, 'initial')
      }
      updateRef.current(id, (session) =>
        session.attention === 'working' ? { ...session, attention: undefined } : session,
      )
    },
    [clearTimer],
  )

  /**
   * ADR-098: resume live idle observation on same-app reattach so a turn that
   * became quiet during the outage raises Ready once without letting tmux's
   * initial attach repaint manufacture a Working transition.
   */
  const resumeReattachedSession = useCallback(
    (id: string): void => {
      if (!pausedDetached.current.delete(id)) return
      if (idleStates.current.get(id) !== 'armed') return
      const repaintWindowMs = Math.min(
        PERSISTENT_REATTACH_REPAINT_WINDOW_MS,
        Math.floor(idleThresholdRef.current / 2),
      )
      if (repaintWindowMs > 0) {
        reattachRepaintUntil.current.set(id, Date.now() + repaintWindowMs)
      } else {
        reattachRepaintUntil.current.delete(id)
      }
      if (focusedTerminal.current === id && appFocused.current) return
      scheduleIdleTimer(id)
    },
    [scheduleIdleTimer],
  )

  const recordOutput = useCallback(
    (id: string): void => {
      if (pausedDetached.current.has(id)) {
        // Flushed attach bytes arriving while the detached turn is still paused
        // cannot manufacture Working or clear the paused armed turn.
        return
      }
      const repaintUntil = reattachRepaintUntil.current.get(id)
      if (repaintUntil !== undefined) {
        if (Date.now() < repaintUntil) {
          // Suppress initial tmux attach repaint so an armed turn that went
          // quiet during the outage settles to Ready once without Working.
          return
        }
        reattachRepaintUntil.current.delete(id)
      }
      const focused = focusedTerminal.current === id && appFocused.current
      clearTimer(id)
      const decision = terminalOutputAttentionDecision(
        idleStates.current.get(id) ?? 'initial',
      )
      if (!decision.notify || focused) return
      raiseAttention(id, 'working')
      if (!decision.scheduleIdle) return
      scheduleIdleTimer(id)
    },
    [clearTimer, raiseAttention, scheduleIdleTimer],
  )

  return {
    reset,
    focusSession,
    forgetSession,
    pauseDetachedSession,
    resumeReattachedSession,
    raiseAttention,
    recordInput,
    recordOutput,
  }
}

export function useTerminalAttentionRollup({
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
}): void {
  const attentions = sessions.map((session) => session.attention)
  const actionable = terminalActionableAttentionCount(attentions)
  const working = terminalWorkingCount(attentions)
  useEffect(() => {
    onRollup(workspaceId, { actionable, working })
  }, [actionable, onRollup, working, workspaceId])
  useEffect(
    () => () => onRollup(workspaceId, { actionable: 0, working: 0 }),
    [onRollup, workspaceId],
  )
}
