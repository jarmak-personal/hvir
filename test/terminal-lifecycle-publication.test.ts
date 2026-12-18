import { describe, expect, it } from 'vitest'

import { asHostId, hostPath } from '../src/shared'
import { TerminalLifecyclePublication } from '../src/main/terminal/terminal-lifecycle-publication'
import type { TerminalLifecycleEvent } from '../src/main/terminal/terminal-lifecycle-contract'

const SSH_HOST_ID = asHostId('ssh-dev')
const SSH_WORKSPACE = hostPath(SSH_HOST_ID, '/srv/repo')

describe('TerminalLifecyclePublication', () => {
  it('distinguishes attached, detached, termination-pending, terminated, and confirmed loss while enforcing unsubscribe, disposal, and stale-generation rules', () => {
    const pub = new TerminalLifecyclePublication()
    const received: TerminalLifecycleEvent[] = []
    const unsub = pub.subscribe((event) => received.push(event))

    const base = {
      hostId: SSH_HOST_ID,
      terminalId: 'term-1',
      ownerLineage: 'lineage-1',
      remoteIncarnation: 'inc-1',
      workspaceRoot: SSH_WORKSPACE,
      connectionGeneration: 'gen-1',
      occurredAt: 100,
    }
    expect(pub.publish({ ...base, attachmentGeneration: 2, phase: 'attached' })).toBe(
      true,
    )
    expect(pub.snapshot().sessions).toHaveLength(1)
    expect(pub.snapshot().sessions[0]?.phase).toBe('attached')

    // Older attachmentGeneration is rejected.
    expect(pub.publish({ ...base, attachmentGeneration: 1, phase: 'detached' })).toBe(
      false,
    )
    // Current/newer generation is accepted.
    expect(pub.publish({ ...base, attachmentGeneration: 2, phase: 'detached' })).toBe(
      true,
    )
    // Termination-pending blocks attaching the same incarnation.
    expect(pub.publish({ ...base, phase: 'termination-pending' })).toBe(true)
    expect(pub.publish({ ...base, attachmentGeneration: 3, phase: 'attached' })).toBe(
      false,
    )
    // Confirmed termination settles this incarnation; further events for inc-1 are rejected.
    expect(pub.publish({ ...base, phase: 'terminated' })).toBe(true)
    expect(pub.publish({ ...base, attachmentGeneration: 4, phase: 'attached' })).toBe(
      false,
    )
    expect(pub.snapshot().sessions).toEqual([])

    // Unsubscribed consumer never receives events for a newer incarnation.
    void unsub()
    expect(
      pub.publish({
        ...base,
        remoteIncarnation: 'inc-2',
        attachmentGeneration: 1,
        phase: 'attached',
      }),
    ).toBe(true)
    expect(
      pub.publish({
        ...base,
        remoteIncarnation: 'inc-2',
        attachmentGeneration: 1,
        phase: 'confirmed-exited',
        exitCode: 137,
      }),
    ).toBe(true)
    expect(received.map((e) => e.phase)).toEqual([
      'attached',
      'detached',
      'termination-pending',
      'terminated',
    ])

    // Disposed publisher rejects all further publications and clears snapshots.
    pub.dispose()
    expect(
      pub.publish({
        ...base,
        remoteIncarnation: 'inc-3',
        attachmentGeneration: 1,
        phase: 'attached',
      }),
    ).toBe(false)
    expect(pub.snapshot().sessions).toEqual([])
  })
})
