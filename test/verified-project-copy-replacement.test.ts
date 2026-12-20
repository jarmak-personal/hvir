import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  copyVerifiedProjectEntry,
  removeExactStagingTree,
  UNBOUNDED_PROJECT_FILE_COPY_LIMITS,
  type VerifiedProjectCopyDestination,
  type VerifiedProjectCopyProgress,
  type VerifiedProjectCopySource,
} from '../src/main/project-file-operations'
import { LocalHost } from '../src/main/project-host'
import { localPath } from '../src/shared'

describe('verified project copy replacement, rollback, and unbounded entry counts', () => {
  let directory: string
  let localHost: LocalHost

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'hvir-copy-replace-'))
    localHost = new LocalHost()
  })

  afterEach(async () => {
    await localHost.dispose()
    await rm(directory, { recursive: true, force: true })
  })

  it('lifts the 4,096-entry cap while preserving sequential stream concurrency and progress', async () => {
    const entryCount = 4_200
    const root = localPath('/virtual-source')
    const destinationDir = localPath('/virtual-dest')
    const fileContent = new Uint8Array([1, 2, 3])
    const names = Array.from({ length: entryCount }, (_, i) => `f-${i}.bin`)
    const fileSet = new Set(names.map((name) => `${root.path}/${name}`))

    let activeReadStreams = 0
    let maxReadStreams = 0
    const source: VerifiedProjectCopySource = {
      root,
      stat: (path) =>
        Promise.resolve(
          path.path === root.path
            ? { type: 'dir', size: 0, mode: 0o755, mtimeMs: 1_700_000_000_000 }
            : fileSet.has(path.path)
              ? {
                  type: 'file',
                  size: fileContent.byteLength,
                  mode: 0o644,
                  mtimeMs: 1_700_000_000_000,
                }
              : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
        ),
      readdir: (path) =>
        Promise.resolve(
          path.path === root.path
            ? names.map((name) => ({ name, type: 'file' as const }))
            : [],
        ),
      readFileChunks: () =>
        (async function* () {
          activeReadStreams += 1
          maxReadStreams = Math.max(maxReadStreams, activeReadStreams)
          try {
            await Promise.resolve()
            yield fileContent
          } finally {
            activeReadStreams -= 1
          }
        })(),
    }

    const stored = new Map<
      string,
      { type: 'dir' | 'file'; bytes?: Uint8Array; mode: number; mtimeMs: number }
    >()
    stored.set(destinationDir.path, {
      type: 'dir',
      mode: 0o755,
      mtimeMs: 1_700_000_000_000,
    })
    const destinationHost: VerifiedProjectCopyDestination = {
      stat: (path) => {
        const entry = stored.get(path.path)
        if (!entry) {
          return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
        }
        return Promise.resolve({
          type: entry.type,
          size: entry.bytes?.byteLength ?? 0,
          mode: entry.mode,
          mtimeMs: entry.mtimeMs,
        })
      },
      readdir: (path) => {
        const prefix = `${path.path}/`
        const children = [...stored.entries()]
          .filter(
            ([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'),
          )
          .map(([key, entry]) => ({
            name: key.slice(prefix.length),
            type: entry.type,
          }))
        return Promise.resolve(children)
      },
      createDirectoryExclusive: (path, opts) => {
        stored.set(path.path, {
          type: 'dir',
          mode: opts.mode,
          mtimeMs: 1_700_000_000_000,
        })
        opts.onCreated?.()
        return Promise.resolve()
      },
      fileTransfer: {
        readFileChunks: (path) =>
          (async function* () {
            await Promise.resolve()
            yield stored.get(path.path)!.bytes!
          })(),
        writeFileChunksExclusive: async (path, chunks, opts) => {
          const parts: Uint8Array[] = []
          for await (const chunk of chunks) parts.push(chunk)
          stored.set(path.path, {
            type: 'file',
            bytes: Buffer.concat(parts),
            mode: opts.mode,
            mtimeMs: 1_700_000_000_000,
          })
          opts.onCreated?.()
        },
        setMetadata: (path, opts) => {
          const entry = stored.get(path.path)!
          stored.set(path.path, {
            ...entry,
            mode: opts.mode,
            mtimeMs: opts.mtimeSeconds * 1_000,
          })
          return Promise.resolve()
        },
        renameNoReplace: (from, to) => {
          const prefix = `${from.path}/`
          for (const [key, value] of [...stored.entries()]) {
            if (key === from.path) {
              stored.delete(key)
              stored.set(to.path, value)
            } else if (key.startsWith(prefix)) {
              stored.delete(key)
              stored.set(`${to.path}/${key.slice(prefix.length)}`, value)
            }
          }
          return Promise.resolve()
        },
        removeDirectory: () => Promise.resolve(),
      },
    }

    const stages = new Set<VerifiedProjectCopyProgress['stage']>()
    const stageMax = new Map<
      VerifiedProjectCopyProgress['stage'],
      { completed: number; total?: number }
    >()
    const stringifySpy = vi.spyOn(JSON, 'stringify')
    let outcome
    try {
      outcome = await copyVerifiedProjectEntry({
        itemId: 'external:0',
        name: 'wide-tree',
        source,
        sourceType: 'directory',
        visibleDestinationDirectory: destinationDir,
        canonicalDestinationDirectory: destinationDir,
        destinationHost,
        signal: new AbortController().signal,
        assertCurrent: () => undefined,
        revalidateDestinationDirectory: () => Promise.resolve(destinationDir),
        limits: UNBOUNDED_PROJECT_FILE_COPY_LIMITS,
        createStagingId: () => 'wide-stage',
        cleanupStaging: () => Promise.resolve(),
        onProgress: (progress) => {
          stages.add(progress.stage)
          stageMax.set(progress.stage, {
            completed: progress.completedEntries,
            total: progress.totalEntries,
          })
        },
      })
    } finally {
      stringifySpy.mockRestore()
    }

    expect(stringifySpy).not.toHaveBeenCalled()
    expect(outcome.result).toMatchObject({
      status: 'completed',
      effect: 'copied-directory',
    })
    expect(outcome.entryCount).toBe(entryCount + 1)
    expect(maxReadStreams).toBe(1)
    expect([...stages]).toEqual(['scanning', 'transferring', 'finalizing', 'verifying'])
    expect(stageMax.get('scanning')).toEqual({
      completed: entryCount + 1,
      total: undefined,
    })
    expect(stageMax.get('transferring')).toEqual({
      completed: entryCount + 1,
      total: entryCount + 1,
    })
    expect(stageMax.get('finalizing')).toEqual({ completed: 1, total: 1 })
    expect(stageMax.get('verifying')).toEqual({
      completed: (entryCount + 1) * 2,
      total: (entryCount + 1) * 2,
    })
  })

  it('yields across verification batches and aborts promptly during verification', async () => {
    const fileCount = 140
    const sourceDir = join(directory, 'yield-source')
    const destDir = join(directory, 'yield-dest')
    await Promise.all([mkdir(sourceDir), mkdir(destDir)])
    await Promise.all(
      Array.from({ length: fileCount }, (_, index) =>
        writeFile(join(sourceDir, `f-${index}.txt`), `body-${index}`),
      ),
    )

    const controller = new AbortController()
    let sawEventLoopTurnDuringVerify = false
    let verifyStarted = false
    const outcome = await copyVerifiedProjectEntry({
      itemId: 'external:0',
      name: 'yield-source',
      source: {
        root: localPath(sourceDir),
        stat: (path) => localHost.stat(path),
        readdir: (path) => localHost.readdir(path),
        readFileChunks: (path, signal) =>
          localHost.fileTransfer.readFileChunks(path, { signal }),
      },
      sourceType: 'directory',
      visibleDestinationDirectory: localPath(destDir),
      canonicalDestinationDirectory: localPath(destDir),
      destinationHost: localHost,
      signal: controller.signal,
      assertCurrent: () => controller.signal.throwIfAborted(),
      revalidateDestinationDirectory: () => Promise.resolve(localPath(destDir)),
      limits: UNBOUNDED_PROJECT_FILE_COPY_LIMITS,
      createStagingId: () => 'verify-cancel',
      cleanupStaging: (path) => removeExactStagingTree(localHost, path),
      onProgress: (progress) => {
        if (progress.stage === 'verifying' && !verifyStarted) {
          verifyStarted = true
          setImmediate(() => {
            sawEventLoopTurnDuringVerify = true
            controller.abort(new Error('cancelled during verification'))
          })
        }
      },
    })

    expect(sawEventLoopTurnDuringVerify).toBe(true)
    expect(outcome.result).toMatchObject({ status: 'cancelled', effect: 'none' })
    expect(await readdir(destDir)).toEqual([])
  })

  it('prompts on race-time collision, restores on publish failure, and retains backup if restore fails', async () => {
    const sourceDir = join(directory, 'source')
    const raceDir = join(directory, 'race-dest')
    const rollbackDir = join(directory, 'rollback-dest')
    await Promise.all([mkdir(sourceDir), mkdir(raceDir), mkdir(rollbackDir)])
    const sourcePath = join(sourceDir, 'raced.txt')
    await writeFile(sourcePath, 'incoming')
    await writeFile(join(rollbackDir, 'raced.txt'), 'original-existing')

    const makeSource = (): VerifiedProjectCopySource => ({
      root: localPath(sourcePath),
      stat: (path) => localHost.stat(path),
      readdir: (path) => localHost.readdir(path),
      readFileChunks: (path, signal) =>
        localHost.fileTransfer.readFileChunks(path, { signal }),
    })

    // 1. Race-time conflict: destination appears right before publication
    const decisions: string[] = []
    const raceOutcome = await copyVerifiedProjectEntry({
      itemId: 'external:0',
      name: 'raced.txt',
      source: makeSource(),
      sourceType: 'file',
      visibleDestinationDirectory: localPath(raceDir),
      canonicalDestinationDirectory: localPath(raceDir),
      destinationHost: localHost,
      signal: new AbortController().signal,
      assertCurrent: () => undefined,
      revalidateDestinationDirectory: async () => {
        await writeFile(join(raceDir, 'raced.txt'), 'raced-winner').catch(() => undefined)
        return localPath(raceDir)
      },
      limits: UNBOUNDED_PROJECT_FILE_COPY_LIMITS,
      createStagingId: () => 'race-stage',
      cleanupStaging: (path) => removeExactStagingTree(localHost, path),
      resolveConflict: (conflict) => {
        decisions.push(conflict.name)
        return Promise.resolve('replace')
      },
    })
    expect(decisions).toEqual(['raced.txt'])
    expect(raceOutcome.result).toMatchObject({
      status: 'completed',
      effect: 'copied-file',
    })
    expect(await readFile(join(raceDir, 'raced.txt'), 'utf8')).toBe('incoming')
    await vi.waitFor(async () => {
      expect(await readdir(raceDir)).toEqual(['raced.txt'])
    })

    // 2. Replacement Leg 2 failure restores the original entry from backup
    const rollbackOutcome = await copyVerifiedProjectEntry({
      itemId: 'external:0',
      name: 'raced.txt',
      source: makeSource(),
      sourceType: 'file',
      visibleDestinationDirectory: localPath(rollbackDir),
      canonicalDestinationDirectory: localPath(rollbackDir),
      destinationHost: createFailingPublishHost(localHost, { failRestore: false }),
      signal: new AbortController().signal,
      assertCurrent: () => undefined,
      revalidateDestinationDirectory: () => Promise.resolve(localPath(rollbackDir)),
      limits: UNBOUNDED_PROJECT_FILE_COPY_LIMITS,
      createStagingId: () => 'rollback-stage',
      cleanupStaging: (path) => removeExactStagingTree(localHost, path),
      resolveConflict: () => Promise.resolve('replace'),
    })
    expect(rollbackOutcome.result).toMatchObject({ status: 'failed', effect: 'none' })
    expect(await readFile(join(rollbackDir, 'raced.txt'), 'utf8')).toBe(
      'original-existing',
    )
    expect(await readdir(rollbackDir)).toEqual(['raced.txt'])

    // 3. When BOTH Leg 2 and restore fail, preserve backup and report its exact path
    const unrecoverableOutcome = await copyVerifiedProjectEntry({
      itemId: 'external:0',
      name: 'raced.txt',
      source: makeSource(),
      sourceType: 'file',
      visibleDestinationDirectory: localPath(rollbackDir),
      canonicalDestinationDirectory: localPath(rollbackDir),
      destinationHost: createFailingPublishHost(localHost, { failRestore: true }),
      signal: new AbortController().signal,
      assertCurrent: () => undefined,
      revalidateDestinationDirectory: () => Promise.resolve(localPath(rollbackDir)),
      limits: UNBOUNDED_PROJECT_FILE_COPY_LIMITS,
      createStagingId: () => 'retained-stage',
      cleanupStaging: (path) => removeExactStagingTree(localHost, path),
      resolveConflict: () => Promise.resolve('replace'),
    })
    expect(unrecoverableOutcome.result).toMatchObject({
      status: 'failed',
      effect: 'none',
    })
    expect(unrecoverableOutcome.result.reason).toContain(
      '.hvir-import-replace-retained-stage',
    )
    expect(
      await readFile(join(rollbackDir, '.hvir-import-replace-retained-stage'), 'utf8'),
    ).toBe('original-existing')
  })

  it('yields during wide single-directory preflight and verifies children via fixed-size digest', async () => {
    const { preflight, digestManifestTree } =
      await import('../src/main/project-file-operations/verified-project-copy-manifest')
    const wideCount = 260
    const childNames = Array.from(
      { length: wideCount },
      (_, index) => `entry-${String(wideCount - index).padStart(4, '0')}.txt`,
    )
    const dirStat = {
      type: 'dir' as const,
      size: 0,
      mtimeMs: 1_700_000_000_000,
      mode: 0o755,
    }
    const fileStat = {
      type: 'file' as const,
      size: 1,
      mtimeMs: 1_700_000_000_000,
      mode: 0o644,
    }
    const rootPath = localPath('/virtual/wide')
    const makePort = (names: readonly string[]) => ({
      stat: (path: { readonly path: string }) =>
        Promise.resolve(path.path === rootPath.path ? dirStat : fileStat),
      readdir: () =>
        Promise.resolve(names.map((name) => ({ name, type: 'file' as const }))),
      readFileChunks: async function* () {
        await Promise.resolve()
        yield new Uint8Array([97])
      },
    })

    let preflightTimerTurns = 0
    const preflightProbe = setInterval(() => {
      preflightTimerTurns += 1
    }, 0)
    const plan = await preflight(
      makePort(childNames),
      rootPath,
      new AbortController().signal,
      UNBOUNDED_PROJECT_FILE_COPY_LIMITS,
    )
    clearInterval(preflightProbe)

    expect(plan.entries).toHaveLength(wideCount + 1)
    expect(plan.entries[0]?.childrenDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(preflightTimerTurns).toBeGreaterThan(0)

    const validDigest = await digestManifestTree(
      makePort(childNames),
      rootPath,
      new AbortController().signal,
      plan,
    )
    expect(validDigest).toMatch(/^[0-9a-f]{64}$/)

    await expect(
      digestManifestTree(
        makePort([...childNames, 'unexpected-extra.txt']),
        rootPath,
        new AbortController().signal,
        plan,
      ),
    ).rejects.toThrow('A directory manifest contains a missing or extra entry')

    // Cancellation during chunked wide-directory sorting stops promptly
    const abortController = new AbortController()
    const abortingPort = {
      ...makePort(childNames),
      readdir: () => {
        setImmediate(() => abortController.abort(new Error('cancelled-wide-sort')))
        return Promise.resolve(
          childNames.map((name) => ({ name, type: 'file' as const })),
        )
      },
    }
    await expect(
      preflight(
        abortingPort,
        rootPath,
        abortController.signal,
        UNBOUNDED_PROJECT_FILE_COPY_LIMITS,
      ),
    ).rejects.toThrow('cancelled-wide-sort')
  })
})

function createFailingPublishHost(
  localHost: LocalHost,
  options: { readonly failRestore: boolean },
): VerifiedProjectCopyDestination {
  const transfer = localHost.fileTransfer
  return {
    stat: (path) => localHost.stat(path),
    readdir: (path) => localHost.readdir(path),
    createDirectoryExclusive: (path, opts) =>
      localHost.createDirectoryExclusive(path, opts),
    fileTransfer: {
      readFileChunks: (path, opts) => transfer.readFileChunks(path, opts),
      writeFileChunksExclusive: (path, chunks, opts) =>
        transfer.writeFileChunksExclusive(path, chunks, opts),
      setMetadata: (path, opts) => transfer.setMetadata(path, opts),
      renameNoReplace: (source, destination, opts) => {
        if (
          source.path.includes('.hvir-import-') &&
          !source.path.includes('.hvir-import-replace-')
        ) {
          return Promise.reject(new Error('Simulated publish failure'))
        }
        if (options.failRestore && source.path.includes('.hvir-import-replace-')) {
          return Promise.reject(new Error('Simulated restore failure'))
        }
        return transfer.renameNoReplace(source, destination, opts)
      },
      removeDirectory: (path, opts) => transfer.removeDirectory(path, opts),
    },
  }
}
