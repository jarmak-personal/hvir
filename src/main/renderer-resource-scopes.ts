import { hostPathEquals, type HostPath } from '../shared'

export class RendererOwnerRevokedError extends Error {
  readonly code = 'RENDERER_OWNER_REVOKED'

  constructor(message: string) {
    super(message)
    this.name = 'RendererOwnerRevokedError'
  }
}

export function isRendererOwnerRevokedError(error: unknown): boolean {
  return error instanceof RendererOwnerRevokedError
}

export interface RendererOwner {
  readonly id: number
  readonly generation: number
}

export type RendererResourceQualifier =
  | {
      readonly lifetime: 'renderer'
      readonly type:
        | 'mermaid-render'
        | 'extension-views'
        | 'extension-package-import'
        | 'extension-program-connection'
        | 'extension-setup'
        | 'extension-demand'
        | 'attention'
        | 'ssh-prompt-presentation'
        | 'diagnostic-report'
        | 'filename-search'
        | 'external-file-grant'
        | 'project-folder-picker'
        | 'sessions-observation'
    }
  | {
      readonly lifetime: 'workspace'
      readonly type:
        | 'extension-context'
        | 'pty-session'
        | 'web-pane'
        | 'html-preview'
        | 'image-paste'
        | 'project-file-operation'
        | 'document-review'
        | 'document-review-delivery'
      readonly root: HostPath
      readonly id: string
    }

export interface RendererResourceLease {
  /** Unregister after the resource ended itself, without invoking its disposer. */
  readonly release: () => void
  /** Revoke and dispose the resource now. Safe to repeat. */
  readonly dispose: () => Promise<void>
}

export interface RendererResourceRegistrationOptions {
  /** Reuse an equivalent existing registration for an intentionally idempotent resource. */
  readonly duplicate?: 'reuse'
  /** Transfer a live main-owned resource to the next renderer generation. */
  readonly rollover?: (owner: RendererOwner) => boolean
}

export interface RendererOwnerTransition {
  readonly owner: RendererOwner
  readonly cleanup: Promise<void>
}

interface ResourceRecord {
  key: string
  owner: RendererOwner
  qualifier: RendererResourceQualifier
  readonly dispose: () => void | Promise<void>
  readonly rollover?: (owner: RendererOwner) => boolean
  transferred: boolean
  active: boolean
}

/**
 * Central lifetime registry for main-owned resources presented to a renderer.
 * Revocation removes authority synchronously, then tears resources down in LIFO order.
 */
export class RendererResourceScopes {
  private readonly generations = new Map<number, number>()
  private readonly activeOwners = new Map<number, RendererOwner>()
  private readonly resources = new Map<string, ResourceRecord>()
  private readonly cleanups = new Set<Promise<void>>()
  private readonly ipcBlockedOwners = new Set<string>()

  activateOwner(id: number): RendererOwner {
    const active = this.activeOwners.get(id)
    if (active) return active
    const owner = { id, generation: (this.generations.get(id) ?? 0) + 1 }
    this.generations.set(id, owner.generation)
    this.activeOwners.set(id, owner)
    return owner
  }

  currentOwner(id: number): RendererOwner {
    const owner = this.activeOwners.get(id)
    if (!owner) {
      throw new RendererOwnerRevokedError(`Renderer owner ${id} is not active`)
    }
    return owner
  }

  currentIpcOwner(id: number): RendererOwner {
    const owner = this.currentOwner(id)
    if (this.ipcBlockedOwners.has(ownerKey(owner))) {
      throw new RendererOwnerRevokedError(
        `Renderer owner ${owner.id}:${owner.generation} is not ready for IPC`,
      )
    }
    return owner
  }

  resumeOwnerIpc(owner: RendererOwner): void {
    this.assertCurrent(owner)
    this.ipcBlockedOwners.delete(ownerKey(owner))
  }

  isCurrent(owner: RendererOwner): boolean {
    const current = this.activeOwners.get(owner.id)
    return current?.generation === owner.generation
  }

  assertCurrent(owner: RendererOwner): void {
    if (!this.isCurrent(owner)) {
      throw new RendererOwnerRevokedError(
        `Renderer owner ${owner.id}:${owner.generation} has been revoked`,
      )
    }
  }

  rolloverOwner(id: number): RendererOwnerTransition {
    const previous = this.activeOwners.get(id)
    if (previous) {
      this.activeOwners.delete(id)
      this.ipcBlockedOwners.delete(ownerKey(previous))
    }
    const records = previous
      ? this.take((record) => sameOwner(record.owner, previous))
      : []
    const owner = this.activateOwner(id)
    this.ipcBlockedOwners.add(ownerKey(owner))
    const disposed: ResourceRecord[] = []
    const failures: unknown[] = []
    for (const record of records) {
      try {
        if (record.rollover?.(owner)) {
          record.owner = owner
          record.key = resourceKey(owner, record.qualifier)
          record.transferred = true
          record.active = true
          this.resources.set(record.key, record)
          continue
        }
      } catch (error) {
        failures.push(error)
      }
      disposed.push(record)
    }
    return {
      owner,
      cleanup: this.trackCleanup(this.disposeRecords(disposed, failures)),
    }
  }

  revokeOwner(id: number): Promise<void> {
    const owner = this.activeOwners.get(id)
    if (!owner) return Promise.resolve()
    this.activeOwners.delete(id)
    this.ipcBlockedOwners.delete(ownerKey(owner))
    return this.trackCleanup(
      this.disposeRecords(this.take((record) => sameOwner(record.owner, owner))),
    )
  }

  register(
    owner: RendererOwner,
    qualifier: RendererResourceQualifier,
    dispose: () => void | Promise<void>,
    options: RendererResourceRegistrationOptions = {},
  ): RendererResourceLease {
    this.assertCurrent(owner)
    const key = resourceKey(owner, qualifier)
    const existing = this.resources.get(key)
    if (existing) {
      if (options.duplicate === 'reuse') return this.lease(existing)
      throw new Error(`Renderer ${qualifier.type} resource is already registered`)
    }
    const record: ResourceRecord = {
      key,
      owner,
      qualifier,
      dispose,
      rollover: options.rollover,
      transferred: false,
      active: true,
    }
    this.resources.set(key, record)
    return this.lease(record)
  }

  hasTransferredResource(
    owner: RendererOwner,
    qualifier: RendererResourceQualifier,
  ): boolean {
    return this.resources.get(resourceKey(owner, qualifier))?.transferred === true
  }

  claimTransferredResource(
    owner: RendererOwner,
    qualifier: RendererResourceQualifier,
  ): RendererResourceLease | undefined {
    this.assertCurrent(owner)
    const record = this.resources.get(resourceKey(owner, qualifier))
    if (!record?.transferred) return undefined
    record.transferred = false
    return this.lease(record)
  }

  private lease(record: ResourceRecord): RendererResourceLease {
    return {
      release: () => this.release(record),
      dispose: () => this.disposeRecord(record),
    }
  }

  async disposeResource(
    owner: RendererOwner,
    type: RendererResourceQualifier['type'],
    id?: string,
  ): Promise<boolean> {
    const records = this.take(
      (record) =>
        sameOwner(record.owner, owner) &&
        record.qualifier.type === type &&
        (id === undefined ||
          (record.qualifier.lifetime === 'workspace' && record.qualifier.id === id)),
    )
    await this.disposeRecords(records)
    return records.length > 0
  }

  reassignWorkspaceResource(
    owner: RendererOwner,
    type: Extract<RendererResourceQualifier, { lifetime: 'workspace' }>['type'],
    id: string,
    sourceRoot: HostPath,
    targetRoot: HostPath,
  ): void {
    this.assertCurrent(owner)
    const currentKey = resourceKey(owner, {
      lifetime: 'workspace',
      type,
      root: sourceRoot,
      id,
    })
    const record = this.resources.get(currentKey)
    if (!record)
      throw new Error(`Renderer ${type} resource is not owned by the source workspace`)
    const qualifier: RendererResourceQualifier = {
      lifetime: 'workspace',
      type,
      root: targetRoot,
      id,
    }
    const nextKey = resourceKey(owner, qualifier)
    if (this.resources.has(nextKey)) {
      throw new Error(
        `Renderer ${type} resource is already registered in the target workspace`,
      )
    }
    this.resources.delete(currentKey)
    record.key = nextKey
    record.qualifier = qualifier
    this.resources.set(nextKey, record)
  }

  revokeWorkspace(root: HostPath): Promise<void> {
    return this.trackCleanup(
      this.disposeRecords(
        this.take(
          (record) =>
            record.qualifier.lifetime === 'workspace' &&
            hostPathEquals(record.qualifier.root, root),
        ),
      ),
    )
  }

  async dispose(): Promise<void> {
    this.activeOwners.clear()
    this.ipcBlockedOwners.clear()
    await this.trackCleanup(this.disposeRecords(this.take(() => true)))
    await Promise.allSettled([...this.cleanups])
  }

  private release(record: ResourceRecord): void {
    if (!record.active) return
    record.active = false
    if (this.resources.get(record.key) === record) this.resources.delete(record.key)
  }

  private disposeRecord(record: ResourceRecord): Promise<void> {
    if (!record.active) return Promise.resolve()
    this.release(record)
    return this.trackCleanup(Promise.resolve().then(record.dispose))
  }

  private take(predicate: (record: ResourceRecord) => boolean): ResourceRecord[] {
    const records = [...this.resources.values()].filter(predicate).reverse()
    for (const record of records) this.release(record)
    return records
  }

  private async disposeRecords(
    records: readonly ResourceRecord[],
    initialFailures: readonly unknown[] = [],
  ): Promise<void> {
    const failures: unknown[] = [...initialFailures]
    for (const record of records) {
      try {
        await record.dispose()
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Renderer resource cleanup failed')
    }
  }

  private trackCleanup(cleanup: Promise<void>): Promise<void> {
    this.cleanups.add(cleanup)
    void cleanup.then(
      () => this.cleanups.delete(cleanup),
      () => this.cleanups.delete(cleanup),
    )
    return cleanup
  }
}

function sameOwner(left: RendererOwner, right: RendererOwner): boolean {
  return left.id === right.id && left.generation === right.generation
}

function ownerKey(owner: RendererOwner): string {
  return `${owner.id}:${owner.generation}`
}

function resourceKey(owner: RendererOwner, qualifier: RendererResourceQualifier): string {
  return JSON.stringify(
    qualifier.lifetime === 'renderer'
      ? [owner.id, owner.generation, qualifier.type]
      : [
          owner.id,
          owner.generation,
          qualifier.type,
          qualifier.root.hostId,
          qualifier.root.path,
          qualifier.id,
        ],
  )
}
