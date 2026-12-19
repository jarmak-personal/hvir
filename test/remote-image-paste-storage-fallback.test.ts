import { execFile } from 'node:child_process'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  writeFile as fsWriteFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ElectronClipboardPngSource } from '../src/main/harness/electron-clipboard-image'
import {
  RemoteImagePasteStorage,
  type RemoteImagePasteCoordinator,
} from '../src/main/harness/remote-image-paste'
import type { IpcRegistrar } from '../src/main/ipc/authority-router'
import { registerImagePasteIpc } from '../src/main/ipc/features/image-paste'
import type { ProjectHost } from '../src/main/project-host'
import type { RendererOwner } from '../src/main/renderer-resource-scopes'
import { asHostId, type HostPath } from '../src/shared'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []
const OWNER: RendererOwner = { id: 7, generation: 3 }
const REMOTE_ID = asHostId('ssh-test')

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function posixStorageHost(envOverrides: Record<string, string>): ProjectHost {
  return {
    hostId: REMOTE_ID,
    exec: async (cmd: string, args: readonly string[]) => {
      const { stdout, stderr } = await execFileAsync(cmd, [...args], {
        env: { ...process.env, ...envOverrides },
      })
      return { code: 0, signal: null, stdout, stderr }
    },
    writeFile: async (target: HostPath, bytes: Uint8Array) => {
      await fsWriteFile(target.path, bytes, { mode: 0o600 })
    },
    removeFile: async (target: HostPath) => {
      await rm(target.path, { force: true })
    },
    stat: async (target: HostPath) => {
      const s = await lstat(target.path)
      return {
        type: s.isFile() ? ('file' as const) : ('other' as const),
        size: s.size,
        mtimeMs: s.mtimeMs,
        mode: s.mode,
      }
    },
  } as unknown as ProjectHost
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('ElectronClipboardPngSource Linux osclipboard and JPEG formats', () => {
  it('reads Linux osclipboard image/png and JPEG clipboard entries in priority order', async () => {
    const pngBytes = Buffer.from([1, 2, 3])
    const jpegBytes = Buffer.from([4, 5, 6])
    const decodedPng = {
      isEmpty: () => false,
      getSize: () => ({ width: 4, height: 5 }),
      toPNG: () => pngBytes,
    } as unknown as Electron.NativeImage
    const decodeImage = vi.fn(() => decodedPng)

    const osPngSource = new ElectronClipboardPngSource(
      {
        read: () =>
          Promise.resolve([
            {
              types: [
                'electron application/osclipboard;format="image/jpeg"',
                'electron application/osclipboard;format="image/png"',
              ],
              getType: (type: string) =>
                Promise.resolve(
                  new Blob([type.includes('png') ? pngBytes : jpegBytes]),
                ) as never,
            },
          ]),
      },
      decodeImage,
    )

    expect(await osPngSource.read()).toEqual({ width: 4, height: 5, bytes: pngBytes })
    expect(decodeImage).toHaveBeenCalledWith(pngBytes)

    decodeImage.mockClear()
    const jpegOnlySource = new ElectronClipboardPngSource(
      {
        read: () =>
          Promise.resolve([
            {
              types: ['image/jpeg'],
              getType: () =>
                Promise.resolve(new Blob([jpegBytes], { type: 'image/jpeg' })) as never,
            },
          ]),
      },
      decodeImage,
    )

    expect(await jpegOnlySource.read()).toEqual({ width: 4, height: 5, bytes: pngBytes })
    expect(decodeImage).toHaveBeenCalledWith(jpegBytes)
  })
})

describe('registerImagePasteIpc', () => {
  it('maps context-menu image paste outcomes and cancels only the exact owner request', async () => {
    const signals: AbortSignal[] = []
    const pendingPaste = deferred<{ outcome: 'failed'; reason: 'target-changed' }>()
    const paste = vi
      .fn<RemoteImagePasteCoordinator['paste']>()
      .mockResolvedValueOnce({ outcome: 'path-inserted' })
      .mockResolvedValueOnce({ outcome: 'forward-key' })
      .mockResolvedValueOnce({ outcome: 'failed', reason: 'image-too-large' })
      .mockResolvedValueOnce({ outcome: 'failed', reason: 'transfer-failed' })
      .mockImplementationOnce((_id, _owner, options) => {
        if (options?.signal) signals.push(options.signal)
        return pendingPaste.promise
      })
    const pasteOrForward = vi.fn<RemoteImagePasteCoordinator['pasteOrForward']>()
    let invokeHandler:
      | ((
          request: { readonly id: string; readonly requestId: string },
          context: { owner: () => RendererOwner },
        ) => Promise<unknown>)
      | undefined
    let cancelHandler:
      | ((
          request: { readonly requestId: string },
          context: { owner: () => RendererOwner },
        ) => void)
      | undefined
    const registrar = {
      handle: vi.fn((channel: string, handler: typeof invokeHandler) => {
        if (channel === 'terminal:paste-clipboard-image') invokeHandler = handler
      }),
      handleSend: vi.fn((channel: string, handler: typeof cancelHandler) => {
        if (channel === 'terminal:paste-clipboard-image-cancel') cancelHandler = handler
      }),
    } as unknown as IpcRegistrar

    registerImagePasteIpc(registrar, {
      remoteImagePaste: { paste, pasteOrForward },
    })

    const context = { owner: () => OWNER }
    await expect(
      invokeHandler?.({ id: 'terminal-1', requestId: 'req-1' }, context),
    ).resolves.toBe('inserted')
    await expect(
      invokeHandler?.({ id: 'terminal-1', requestId: 'req-2' }, context),
    ).resolves.toBe('no-image')
    await expect(
      invokeHandler?.({ id: 'terminal-1', requestId: 'req-3' }, context),
    ).resolves.toBe('image-too-large')
    await expect(
      invokeHandler?.({ id: 'terminal-1', requestId: 'req-4' }, context),
    ).resolves.toBe('transfer-failed')
    expect(paste.mock.calls[0]?.[0]).toBe('terminal-1')
    expect(paste.mock.calls[0]?.[1]).toEqual(OWNER)
    expect(paste.mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal)

    const inflight = invokeHandler?.({ id: 'terminal-1', requestId: 'req-5' }, context)
    expect(signals).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(false)
    // A foreign owner or generation cannot cancel this request.
    cancelHandler?.(
      { requestId: 'req-5' },
      { owner: () => ({ id: OWNER.id, generation: OWNER.generation + 1 }) },
    )
    expect(signals[0]?.aborted).toBe(false)
    cancelHandler?.({ requestId: 'req-5' }, context)
    expect(signals[0]?.aborted).toBe(true)
    pendingPaste.resolve({ outcome: 'failed', reason: 'target-changed' })
    await expect(inflight).resolves.toBe('target-changed')
  })
})

describe('RemoteImagePasteStorage parent fallbacks on POSIX shell', () => {
  it('falls back to TMPDIR when XDG_RUNTIME_DIR does not exist and normalizes trailing slashes', async () => {
    const fakeTmp = await mkdtemp(join(tmpdir(), 'hvir-img-fallback-'))
    tempDirs.push(fakeTmp)
    const missingRuntime = join(fakeTmp, 'missing-xdg-runtime')
    const host = posixStorageHost({
      XDG_RUNTIME_DIR: missingRuntime,
      TMPDIR: `${fakeTmp}/`,
    })
    const storage = new RemoteImagePasteStorage()
    const payload = new Uint8Array([137, 80, 78, 71])
    const staged = await storage.stage(host, payload, new AbortController().signal)

    expect(staged.path).toMatch(
      new RegExp(`^${fakeTmp}/hvir-\\d+/image-paste/paste\\.[A-Za-z0-9]+/image\\.png$`),
    )
    expect(staged.path).not.toContain('//')
    expect((await lstat(staged.path)).mode & 0o777).toBe(0o600)
    await storage.remove(host, staged)
    await expect(lstat(staged.path)).rejects.toThrow()
  })

  it('falls back from unwritable XDG_RUNTIME_DIR to TMPDIR and from unwritable TMPDIR to /tmp', async () => {
    const fakeBase = await mkdtemp(join(tmpdir(), 'hvir-img-perms-'))
    tempDirs.push(fakeBase)
    const unwritableRuntime = join(fakeBase, 'ro-xdg')
    const writableTmp = join(fakeBase, 'rw-tmp')
    const unwritableTmp = join(fakeBase, 'ro-tmp')
    await mkdir(unwritableRuntime, { mode: 0o700 })
    await mkdir(writableTmp, { mode: 0o700 })
    await mkdir(unwritableTmp, { mode: 0o700 })
    await chmod(unwritableRuntime, 0o500)
    await chmod(unwritableTmp, 0o500)

    const payload = new Uint8Array([137, 80, 78, 71])
    try {
      // 1. Existing unwritable XDG_RUNTIME_DIR -> falls back to writable TMPDIR
      const storage1 = new RemoteImagePasteStorage()
      const host1 = posixStorageHost({
        XDG_RUNTIME_DIR: unwritableRuntime,
        TMPDIR: writableTmp,
      })
      const staged1 = await storage1.stage(host1, payload, new AbortController().signal)
      expect(staged1.path).toMatch(
        new RegExp(
          `^${writableTmp}/hvir-\\d+/image-paste/paste\\.[A-Za-z0-9]+/image\\.png$`,
        ),
      )
      expect((await lstat(staged1.path)).mode & 0o777).toBe(0o600)
      await storage1.remove(host1, staged1)
      await expect(lstat(staged1.path)).rejects.toThrow()

      // 2. Both XDG_RUNTIME_DIR and TMPDIR unwritable -> falls back to /tmp
      const storage2 = new RemoteImagePasteStorage()
      const host2 = posixStorageHost({
        XDG_RUNTIME_DIR: unwritableRuntime,
        TMPDIR: unwritableTmp,
      })
      const staged2 = await storage2.stage(host2, payload, new AbortController().signal)
      expect(staged2.path).toMatch(
        /^\/tmp\/hvir-\d+\/image-paste\/paste\.[A-Za-z0-9]+\/image\.png$/,
      )
      expect((await lstat(staged2.path)).mode & 0o777).toBe(0o600)
      await storage2.remove(host2, staged2)
      await expect(lstat(staged2.path)).rejects.toThrow()

      // 3. Persistent SSH with unwritable TMPDIR -> falls back to /tmp
      const storage3 = new RemoteImagePasteStorage()
      const staged3 = await storage3.stage(host2, payload, new AbortController().signal, {
        persistent: true,
      })
      expect(staged3.path).toMatch(
        /^\/tmp\/hvir-\d+\/image-paste\/paste\.[A-Za-z0-9]+\/image\.png$/,
      )
      expect((await lstat(staged3.path)).mode & 0o777).toBe(0o600)
      await storage3.remove(host2, staged3)
      await expect(lstat(staged3.path)).rejects.toThrow()

      // 4. Write-only, non-searchable (0200) directories fail -x and fall back safely
      const writeOnlyRuntime = join(fakeBase, 'wo-xdg')
      const writeOnlyTmp = join(fakeBase, 'wo-tmp')
      await mkdir(writeOnlyRuntime, { mode: 0o700 })
      await mkdir(writeOnlyTmp, { mode: 0o700 })
      await chmod(writeOnlyRuntime, 0o200)
      await chmod(writeOnlyTmp, 0o200)
      try {
        const storage4 = new RemoteImagePasteStorage()
        const host4 = posixStorageHost({
          XDG_RUNTIME_DIR: writeOnlyRuntime,
          TMPDIR: writableTmp,
        })
        const staged4 = await storage4.stage(host4, payload, new AbortController().signal)
        expect(staged4.path).toMatch(
          new RegExp(
            `^${writableTmp}/hvir-\\d+/image-paste/paste\\.[A-Za-z0-9]+/image\\.png$`,
          ),
        )
        expect((await lstat(staged4.path)).mode & 0o777).toBe(0o600)
        await storage4.remove(host4, staged4)
        await expect(lstat(staged4.path)).rejects.toThrow()

        const storage5 = new RemoteImagePasteStorage()
        const host5 = posixStorageHost({
          XDG_RUNTIME_DIR: writeOnlyRuntime,
          TMPDIR: writeOnlyTmp,
        })
        const staged5 = await storage5.stage(host5, payload, new AbortController().signal)
        expect(staged5.path).toMatch(
          /^\/tmp\/hvir-\d+\/image-paste\/paste\.[A-Za-z0-9]+\/image\.png$/,
        )
        expect((await lstat(staged5.path)).mode & 0o777).toBe(0o600)
        await storage5.remove(host5, staged5)
        await expect(lstat(staged5.path)).rejects.toThrow()
      } finally {
        await chmod(writeOnlyRuntime, 0o700).catch(() => undefined)
        await chmod(writeOnlyTmp, 0o700).catch(() => undefined)
      }
    } finally {
      await chmod(unwritableRuntime, 0o700).catch(() => undefined)
      await chmod(unwritableTmp, 0o700).catch(() => undefined)
    }
  })
})
