import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LocalHost } from '../src/main/project-host/local-host'
import { MAX_EXEC_STREAM_WRITE_BYTES } from '../src/main/project-host/project-host'
import { asHostId, hostPath, localPath, type WatchEvent } from '../src/shared'

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function waitFor(
  pred: () => boolean | Promise<boolean>,
  timeoutMs = 4000,
): Promise<void> {
  const start = Date.now()
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await delay(50)
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (reason) {
    if ((reason as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw reason
  }
}

describe('LocalHost', () => {
  let dir: string
  let host: LocalHost

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hvir-test-'))
    host = new LocalHost()
    await host.connect()
  })

  afterEach(async () => {
    await host.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  it('writes then reads a file, host-qualified', async () => {
    const p = localPath(join(dir, 'hello.txt'))
    await host.writeFile(p, 'hi there')
    expect(await host.readTextFile(p)).toBe('hi there')
    expect((await host.readFile(p)).toString('utf8')).toBe('hi there')
  })

  it('advertises recoverable deletion only with an injected trash port', async () => {
    expect(host.fileDeletion).toEqual({ capability: 'unavailable' })
    const trashItem = vi.fn(() => Promise.resolve())
    const recoverable = new LocalHost({ trashItem })
    const path = localPath(join(dir, 'trash-me.txt'))
    await writeFile(path.path, 'trash')

    expect(recoverable.fileDeletion.capability).toBe('recoverable')
    if (recoverable.fileDeletion.capability !== 'recoverable') {
      throw new Error('Expected recoverable deletion')
    }
    await recoverable.fileDeletion.trashEntry(path)
    expect(trashItem).toHaveBeenCalledWith(path)
    await recoverable.dispose()
  })

  it('creates exclusive empty files and directories with approved modes', async () => {
    const file = localPath(join(dir, 'created.txt'))
    const directory = localPath(join(dir, 'created-dir'))

    await host.createFileExclusive(file, { mode: 0o644 })
    await host.createDirectoryExclusive(directory, { mode: 0o755 })

    await expect(host.readFile(file)).resolves.toHaveLength(0)
    expect(await host.stat(file)).toMatchObject({ type: 'file', size: 0 })
    expect((await host.stat(file)).mode & 0o777).toBe(0o644)
    expect(await host.stat(directory)).toMatchObject({ type: 'dir' })
    expect((await host.stat(directory)).mode & 0o777).toBe(0o755)
  })

  it('never replaces an existing entry during exclusive creation', async () => {
    const file = localPath(join(dir, 'existing.txt'))
    const directory = localPath(join(dir, 'existing-dir'))
    await host.writeFile(file, 'keep')
    await mkdir(directory.path)

    await expect(host.createFileExclusive(file, { mode: 0o644 })).rejects.toMatchObject({
      code: 'EEXIST',
    })
    await expect(
      host.createDirectoryExclusive(directory, { mode: 0o755 }),
    ).rejects.toMatchObject({ code: 'EEXIST' })
    await expect(host.readTextFile(file)).resolves.toBe('keep')
    await expect(host.readdir(directory)).resolves.toEqual([])
  })

  it('streams to an exclusive staging file and atomically refuses replacement', async () => {
    const staging = localPath(join(dir, '.hvir-import-stage'))
    const destination = localPath(join(dir, 'existing.txt'))
    await writeFile(destination.path, 'winner')
    let created = 0

    await host.fileTransfer.writeFileChunksExclusive(staging, chunks('source'), {
      mode: 0o755,
      onCreated: () => {
        created += 1
      },
    })
    await expect(
      host.fileTransfer.renameNoReplace(staging, destination),
    ).rejects.toMatchObject({ code: 'EEXIST' })

    expect(created).toBe(1)
    expect(await host.readTextFile(destination)).toBe('winner')
    expect(await host.readTextFile(staging)).toBe('source')
    expect((await host.stat(staging)).mode & 0o777).toBe(0o755)
  })

  it('atomically refuses to replace an existing directory', async () => {
    const staging = localPath(join(dir, '.hvir-import-directory'))
    const destination = localPath(join(dir, 'existing-directory'))
    await mkdir(staging.path)
    await mkdir(destination.path)

    await expect(
      host.fileTransfer.renameNoReplace(staging, destination),
    ).rejects.toMatchObject({ code: 'EEXIST' })
    await expect(host.stat(staging)).resolves.toMatchObject({ type: 'dir' })
    await expect(host.stat(destination)).resolves.toMatchObject({ type: 'dir' })
  })

  it('atomically moves entries between directories without replacement', async () => {
    const sourceParent = localPath(join(dir, 'source'))
    const destinationParent = localPath(join(dir, 'destination'))
    await mkdir(sourceParent.path)
    await mkdir(destinationParent.path)
    const source = localPath(join(sourceParent.path, 'entry.txt'))
    const destination = localPath(join(destinationParent.path, 'entry.txt'))
    await writeFile(source.path, 'preserved')

    await host.fileTransfer.renameNoReplace(source, destination)

    await expect(host.stat(source)).rejects.toThrow()
    await expect(host.readTextFile(destination)).resolves.toBe('preserved')

    await writeFile(source.path, 'source')
    await expect(
      host.fileTransfer.renameNoReplace(source, destination),
    ).rejects.toMatchObject({ code: 'EEXIST' })
    await expect(host.readTextFile(source)).resolves.toBe('source')
    await expect(host.readTextFile(destination)).resolves.toBe('preserved')
  })

  it('rejects an invalid atomic rename binding before reporting submission', async () => {
    const source = localPath(join(dir, 'binding-source.txt'))
    const destination = localPath(join(dir, 'binding-destination.txt'))
    await writeFile(source.path, 'preserved')
    const bindingRequire = createRequire(import.meta.url)
    const bindingPath = bindingRequire.resolve('@hvir/rename-noreplace')
    const originalBinding: unknown = bindingRequire('@hvir/rename-noreplace')
    const cachedBinding = bindingRequire.cache[bindingPath]
    if (!cachedBinding) throw new Error('Expected the atomic rename binding to be cached')
    cachedBinding.exports = { metadata: () => 'invalid' }
    const onSubmitted = vi.fn()

    try {
      await expect(
        host.fileTransfer.renameNoReplace(source, destination, { onSubmitted }),
      ).rejects.toThrow('Atomic no-replace helper exports do not match hvir')
    } finally {
      cachedBinding.exports = originalBinding
    }

    expect(onSubmitted).not.toHaveBeenCalled()
    await expect(host.readTextFile(source)).resolves.toBe('preserved')
    await expect(host.stat(destination)).rejects.toThrow()
  })

  it('rejects exclusive creation before an aborted effect begins', async () => {
    const controller = new AbortController()
    controller.abort()
    const file = localPath(join(dir, 'cancelled.txt'))

    await expect(
      host.createFileExclusive(file, { mode: 0o644, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    await expect(host.stat(file)).rejects.toThrow()
  })

  it('rejects an aborted atomic write without publishing the file', async () => {
    const p = localPath(join(dir, 'aborted.txt'))
    const controller = new AbortController()
    controller.abort()

    await expect(
      host.writeFile(p, 'never published', { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    await expect(host.stat(p)).rejects.toThrow()
  })

  it('preserves an externally changed file when an atomic save is stale', async () => {
    const p = localPath(join(dir, 'conflict.txt'))
    await host.writeFile(p, 'original')
    const opened = await host.stat(p)
    await writeFile(p.path, 'external')
    const changedTime = new Date(opened.mtimeMs + 10_000)
    await utimes(p.path, changedTime, changedTime)

    await expect(
      host.writeFile(p, 'mine', { expectedMtimeMs: opened.mtimeMs }),
    ).rejects.toThrow('changed since it was opened')
    expect(await host.readTextFile(p)).toBe('external')
  })

  it('removes only the observed version of a file', async () => {
    const p = localPath(join(dir, 'remove.txt'))
    await host.writeFile(p, 'original')
    const opened = await host.stat(p)
    await writeFile(p.path, 'external')
    const changedTime = new Date(opened.mtimeMs + 10_000)
    await utimes(p.path, changedTime, changedTime)

    await expect(host.removeFile(p, { expectedMtimeMs: opened.mtimeMs })).rejects.toThrow(
      'changed since it was opened',
    )
    expect(await host.readTextFile(p)).toBe('external')

    await host.removeFile(p, { expectedMtimeMs: changedTime.getTime() })
    await expect(host.stat(p)).rejects.toThrow()
  })

  it('allows idempotent cleanup of an already-absent file', async () => {
    const p = localPath(join(dir, 'already-removed.txt'))

    await expect(host.removeFile(p, { ignoreMissing: true })).resolves.toBeUndefined()
  })

  it('lists directory entries with types', async () => {
    await writeFile(join(dir, 'a.txt'), 'a')
    await mkdir(join(dir, 'sub'))
    const entries = await host.readdir(localPath(dir))
    const byName = Object.fromEntries(entries.map((e) => [e.name, e.type]))
    expect(byName['a.txt']).toBe('file')
    expect(byName['sub']).toBe('dir')
  })

  it('stats a file', async () => {
    const p = localPath(join(dir, 's.txt'))
    await host.writeFile(p, 'abc')
    const s = await host.stat(p)
    expect(s.type).toBe('file')
    expect(s.size).toBe(3)
    expect(typeof s.mtimeMs).toBe('number')
  })

  it('execs a command and captures stdout', async () => {
    const r = await host.exec('/bin/echo', ['hello'])
    expect(r.code).toBe(0)
    expect(r.stdout.trim()).toBe('hello')
    expect(r.stderr).toBe('')
  })

  const posixIt = process.platform === 'win32' ? it.skip : it
  posixIt('isolates each buffered command from the app process group', async () => {
    const result = await host.exec('/bin/sh', [
      '-c',
      `printf '%s|' "$$"; /bin/ps -o pgid= -p "$$"`,
    ])
    const [pid, processGroupId] = result.stdout.split('|').map((value) => Number(value))

    expect(pid).toBeGreaterThan(0)
    expect(processGroupId).toBe(pid)
  })

  posixIt(
    'kills an isolated buffered command and its descendants when aborted',
    async () => {
      const descendantMarker = join(dir, 'buffered-exec-descendant.pid')
      const controller = new AbortController()
      const execution = host.exec(
        process.execPath,
        [
          '-e',
          [
            `const { spawn } = require('node:child_process')`,
            `const { writeFileSync } = require('node:fs')`,
            `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })`,
            `writeFileSync(${JSON.stringify(descendantMarker)}, String(child.pid))`,
            `setInterval(() => {}, 1000)`,
          ].join(';'),
        ],
        { signal: controller.signal },
      )
      let descendantPid: number | undefined
      try {
        await waitFor(async () => {
          try {
            descendantPid = Number(await readFile(descendantMarker, 'utf8'))
            return Number.isSafeInteger(descendantPid) && descendantPid > 0
          } catch {
            return false
          }
        })

        controller.abort()
        await expect(execution).rejects.toMatchObject({ name: 'AbortError' })
        await waitFor(() => !processExists(descendantPid!))
      } finally {
        controller.abort()
        await execution.catch(() => undefined)
        if (descendantPid && processExists(descendantPid)) {
          process.kill(descendantPid, 'SIGKILL')
        }
      }
    },
  )

  posixIt('disposes active buffered commands with their descendants', async () => {
    const descendantMarker = join(dir, 'disposed-exec-descendant.pid')
    const execution = host.exec(process.execPath, [
      '-e',
      [
        `const { spawn } = require('node:child_process')`,
        `const { writeFileSync } = require('node:fs')`,
        `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })`,
        `writeFileSync(${JSON.stringify(descendantMarker)}, String(child.pid))`,
        `setInterval(() => {}, 1000)`,
      ].join(';'),
    ])
    let descendantPid: number | undefined
    try {
      await waitFor(async () => {
        try {
          descendantPid = Number(await readFile(descendantMarker, 'utf8'))
          return Number.isSafeInteger(descendantPid) && descendantPid > 0
        } catch {
          return false
        }
      })

      await host.dispose()

      await expect(execution).rejects.toThrow('disposed during buffered exec')
      await waitFor(() => !processExists(descendantPid!))
    } finally {
      await execution.catch(() => undefined)
      if (descendantPid && processExists(descendantPid)) {
        process.kill(descendantPid, 'SIGKILL')
      }
    }
  })

  it('applies explicit environment values and unsets inherited names', async () => {
    const inheritedName = 'HVIR_LOCAL_HOST_UNSET_TEST'
    const overriddenName = 'HVIR_LOCAL_HOST_UNSET_OVERRIDE_TEST'
    const previous = process.env[inheritedName]
    const previousOverride = process.env[overriddenName]
    process.env[inheritedName] = 'inherited'
    process.env[overriddenName] = 'inherited'
    try {
      const result = await host.exec(
        process.execPath,
        [
          '-e',
          `process.stdout.write(JSON.stringify([process.env.${inheritedName}, process.env.HVIR_LOCAL_HOST_SET_TEST, process.env.${overriddenName}]))`,
        ],
        {
          env: {
            HVIR_LOCAL_HOST_SET_TEST: 'profile value',
            [overriddenName]: 'explicit value',
          },
          unsetEnv: [inheritedName, overriddenName],
        },
      )
      expect(JSON.parse(result.stdout)).toEqual([null, 'profile value', 'explicit value'])
    } finally {
      if (previous === undefined) delete process.env[inheritedName]
      else process.env[inheritedName] = previous
      if (previousOverride === undefined) delete process.env[overriddenName]
      else process.env[overriddenName] = previousOverride
    }
  })

  it('feeds stdin to an exec', async () => {
    const r = await host.exec('cat', [], { input: 'piped-input' })
    expect(r.stdout).toBe('piped-input')
  })

  it('reads text prefixes below and at a byte limit, then discloses truncation', async () => {
    const path = localPath(join(dir, 'file.txt'))
    await writeFile(path.path, 'abc')
    await expect(host.readTextFilePrefix(path, 4)).resolves.toMatchObject({
      content: 'abc',
      byteLength: 3,
      complete: true,
    })
    await writeFile(path.path, 'abcd')
    await expect(host.readTextFilePrefix(path, 4)).resolves.toMatchObject({
      content: 'abcd',
      byteLength: 4,
      complete: true,
    })
    await writeFile(path.path, 'abcde')
    await expect(host.readTextFilePrefix(path, 4)).resolves.toMatchObject({
      content: 'abcd',
      byteLength: 4,
      complete: false,
    })
  })

  it('rejects a bounded text read whose owning effect is already revoked', async () => {
    const path = localPath(join(dir, 'revoked-read.txt'))
    await writeFile(path.path, 'draft')
    const controller = new AbortController()
    controller.abort()

    await expect(
      host.readTextFilePrefix(path, 4, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('reports malformed UTF-8 observed by a bounded local read', async () => {
    const path = localPath(join(dir, 'invalid-utf8.txt'))
    await writeFile(path.path, Buffer.from([0xff]))

    await expect(host.readTextFilePrefix(path, 4)).resolves.toMatchObject({
      complete: true,
      validUtf8: false,
    })
  })

  it('decodes multibyte output split across process chunks', async () => {
    const script = [
      'process.stdout.write(Buffer.from([0xe2]))',
      'setTimeout(() => process.stdout.write(Buffer.from([0x82, 0xac])), 20)',
    ].join(';')
    const result = await host.exec(process.execPath, ['-e', script])

    expect(result.stdout).toBe('€')
    expect(result.stdout).not.toContain('�')
  })

  it('returns a bounded prefix when buffered output reaches a record limit', async () => {
    const script = "process.stdout.write('one\\0two\\0three\\0')"
    const result = await host.exec(process.execPath, ['-e', script], {
      allowTruncatedOutput: true,
      maxStdoutNulRecords: 2,
    })

    expect(result.outputTruncated).toBe(true)
    expect(result.stdout).toContain('one\0two\0')
  })

  it('decodes multibyte streaming output split across chunks', async () => {
    const script = [
      'process.stdout.write(Buffer.from([0xf0, 0x9f]))',
      'setTimeout(() => process.stdout.write(Buffer.from([0x98, 0x80])), 20)',
    ].join(';')
    const stream = host.execStream(process.execPath, ['-e', script])
    let stdout = ''
    stream.onStdout((chunk) => {
      stdout += chunk
    })
    await new Promise<void>((resolve, reject) => {
      stream.onError(reject)
      stream.onExit(() => resolve())
    })

    expect(stdout).toBe('😀')
    stream.dispose()
  })

  it('applies streaming environment values after inherited unsets', async () => {
    const name = 'HVIR_LOCAL_HOST_STREAM_OVERRIDE_TEST'
    const previous = process.env[name]
    process.env[name] = 'inherited'
    try {
      const stream = host.execStream(
        process.execPath,
        ['-e', `process.stdout.write(process.env.${name} ?? 'missing')`],
        {
          env: { [name]: 'explicit value' },
          unsetEnv: [name],
        },
      )
      let stdout = ''
      stream.onStdout((chunk) => {
        stdout += chunk
      })
      await new Promise<void>((resolve, reject) => {
        stream.onError(reject)
        stream.onExit(() => resolve())
      })

      expect(stdout).toBe('explicit value')
      stream.dispose()
    } finally {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    }
  })

  it('closes stdin when buffered exec has no input', async () => {
    const r = await host.exec('cat', [])
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
  })

  it('streams output and closes stdin when no input is supplied', async () => {
    const stream = host.execStream('cat', [])
    let stdout = ''
    stream.onStdout((chunk) => {
      stdout += chunk
    })

    const result = await new Promise<{ code: number | null; signal: string | null }>(
      (resolve, reject) => {
        stream.onError(reject)
        stream.onExit(resolve)
      },
    )

    expect(result).toEqual({ code: 0, signal: null })
    expect(stdout).toBe('')
    stream.dispose()
  })

  it('supports bounded duplex streaming when explicitly requested', async () => {
    const stream = host.execStream('cat', [], { keepStdinOpen: true })
    let stdout = ''
    stream.onStdout((chunk) => {
      stdout += chunk
    })
    const exited = new Promise<void>((resolve, reject) => {
      stream.onError(reject)
      stream.onExit(() => resolve())
    })

    await stream.write('first ')
    await stream.end('second')
    await exited

    expect(stdout).toBe('first second')
    stream.dispose()
  })

  it('rejects oversized or unrequested streaming stdin writes', async () => {
    const closed = host.execStream('cat', [])
    await expect(closed.write('unexpected')).rejects.toThrow('stdin is not open')
    closed.dispose()

    const duplex = host.execStream('cat', [], { keepStdinOpen: true })
    await expect(
      duplex.write('x'.repeat(MAX_EXEC_STREAM_WRITE_BYTES + 1)),
    ).rejects.toThrow('byte limit')
    await duplex.end()
    duplex.dispose()
  })

  it('rejects streaming stdin writes without crashing when a live child closes fd 0', async () => {
    const script = [
      "const fs = require('node:fs')",
      'fs.closeSync(0)',
      "process.stdout.write('ready\\n')",
      'setInterval(() => {}, 1000)',
    ].join(';')
    const stream = host.execStream(process.execPath, ['-e', script], {
      keepStdinOpen: true,
    })
    const errors: Error[] = []
    stream.onError((error) => errors.push(error))
    let stdout = ''
    stream.onStdout((chunk) => {
      stdout += chunk
    })
    try {
      await waitFor(() => stdout.includes('ready'))
      await expect(stream.write('hello')).rejects.toMatchObject({ code: 'EPIPE' })
      await delay(50)
      await expect(stream.write('after')).rejects.toThrow('stdin is not open')
      expect(errors).toEqual([])
    } finally {
      stream.dispose()
    }
  })

  it('rejects streaming stdin end without crashing when a live child closes fd 0', async () => {
    const script = [
      "const fs = require('node:fs')",
      'fs.closeSync(0)',
      "process.stdout.write('ready\\n')",
      'setInterval(() => {}, 1000)',
    ].join(';')
    const stream = host.execStream(process.execPath, ['-e', script], {
      keepStdinOpen: true,
    })
    let stdout = ''
    stream.onStdout((chunk) => {
      stdout += chunk
    })
    try {
      await waitFor(() => stdout.includes('ready'))
      await expect(stream.end('hello')).rejects.toMatchObject({ code: 'EPIPE' })
      await delay(50)
    } finally {
      stream.dispose()
    }
  })

  it('completes buffered exec through child exit when git exits before consuming stdin', async () => {
    const nonRepo = join(dir, 'non-repo')
    await mkdir(nonRepo)
    const entry = `${'a'.repeat(215)}.txt`
    const paths = Array.from(
      { length: 512 },
      (_, index) => `${String(index).padStart(4, '0')}/${entry}`,
    )
    const input = `${paths.join('\0')}\0`
    expect(Buffer.byteLength(input, 'utf8')).toBe(115_200)

    const result = await host.exec(
      'git',
      ['-C', nonRepo, 'check-ignore', '-z', '--stdin'],
      {
        input,
        env: { GIT_CEILING_DIRECTORIES: dir },
      },
    )
    await delay(50)

    expect(result.code).toBe(128)
    expect(result.stderr).toMatch(/not a git repository/i)
  })

  it('delivers large buffered stdin completely when the child reads until EOF', async () => {
    const payload = 'x'.repeat(115_200)
    const result = await host.exec('cat', [], { input: payload })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(payload)
  })

  it('reports streaming spawn errors instead of emitting an unhandled error', async () => {
    const stream = host.execStream('/definitely/not/a/real/hvir-command', [])
    const error = await new Promise<Error>((resolve) => stream.onError(resolve))
    expect(error.message).toMatch(/ENOENT/)
    stream.dispose()
  })

  it('rejects a path belonging to a foreign host', async () => {
    const foreign = hostPath(asHostId('remote'), '/x')
    await expect(host.stat(foreign)).rejects.toThrow(/host 'remote'/)
  })

  it('stats a symlink without following it', async () => {
    await writeFile(join(dir, 'target.txt'), 'target')
    await symlink('target.txt', join(dir, 'link.txt'))
    expect((await host.stat(localPath(join(dir, 'link.txt')))).type).toBe('symlink')
  })

  it('browses a symlinked directory after resolving its in-project target', async () => {
    await mkdir(join(dir, 'target'))
    await writeFile(join(dir, 'target', 'inside.txt'), 'visible')
    await symlink('target', join(dir, 'linked'), 'dir')
    const link = localPath(join(dir, 'linked'))

    expect((await host.stat(link)).type).toBe('symlink')
    expect((await host.stat(await host.realpath(link))).type).toBe('dir')
    expect((await host.readdir(link)).map((entry) => entry.name)).toEqual(['inside.txt'])
  })

  it('writes a resolved file target without replacing its symlink', async () => {
    await writeFile(join(dir, 'target.txt'), 'before')
    await symlink('target.txt', join(dir, 'linked.txt'))
    const link = localPath(join(dir, 'linked.txt'))
    const target = await host.realpath(link)

    await host.writeFile(target, 'after')

    expect((await host.stat(link)).type).toBe('symlink')
    expect((await host.readFile(link)).toString('utf8')).toBe('after')
  })

  it('canonicalizes symlinked paths for confinement checks', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'hvir-outside-'))
    await writeFile(join(outside, 'secret.txt'), 'secret')
    await symlink(outside, join(dir, 'escape'), 'dir')
    try {
      const canonicalOutside = await realpath(outside)
      expect(
        (await host.realpath(localPath(join(dir, 'escape', 'secret.txt')))).path,
      ).toBe(join(canonicalOutside, 'secret.txt'))
    } finally {
      await rm(outside, { recursive: true })
    }
  })

  it('emits watch events on file creation', { timeout: 10000 }, async () => {
    const events: WatchEvent[] = []
    const stop = host.watch(localPath(dir), (e) => events.push(e))
    await delay(400) // let chokidar finish its initial scan
    await writeFile(join(dir, 'watched.txt'), 'v1')
    await waitFor(() => events.some((e) => e.type === 'add'))
    await stop()
    const added = events.find((e) => e.type === 'add')
    expect(added?.path.path.endsWith('watched.txt')).toBe(true)
    expect(added?.path.hostId).toBe(host.hostId)
  })

  it('multiplexes shallow root and expanded-directory watch interests', async () => {
    const expanded = join(dir, 'expanded')
    const collapsed = join(dir, 'collapsed')
    const nested = join(collapsed, 'nested')
    await mkdir(expanded)
    await mkdir(nested, { recursive: true })
    const events: WatchEvent[] = []
    const stop = host.watch(localPath(dir), (event) => events.push(event), {
      recursive: false,
      additionalPaths: [localPath(expanded)],
    })
    await delay(400)

    await writeFile(join(expanded, 'visible.txt'), 'visible')
    await writeFile(join(nested, 'hidden.txt'), 'hidden')
    await waitFor(() =>
      events.some((event) => event.path.path.endsWith('/expanded/visible.txt')),
    )
    await delay(200)
    await stop()

    expect(
      events.some((event) => event.path.path.endsWith('/collapsed/nested/hidden.txt')),
    ).toBe(false)
  })

  it('does not observe churn below an unexpanded home-shaped root', async () => {
    const deepFiles: string[] = []
    for (let index = 0; index < 40; index++) {
      const nested = join(dir, `folder-${index}`, 'nested', 'deep')
      await mkdir(nested, { recursive: true })
      const file = join(nested, 'content.txt')
      await writeFile(file, 'before')
      deepFiles.push(file)
    }
    const events: WatchEvent[] = []
    const stop = host.watch(localPath(dir), (event) => events.push(event), {
      recursive: false,
    })
    await delay(400)

    await Promise.all(deepFiles.map((file) => writeFile(file, 'after')))
    await writeFile(join(dir, 'visible.txt'), 'visible')
    await waitFor(() => events.some((event) => event.path.path.endsWith('/visible.txt')))
    await delay(200)
    await stop()

    expect(events.some((event) => event.path.path.endsWith('/content.txt'))).toBe(false)
  })

  it(
    'prunes excluded directory names from recursive watches',
    { timeout: 10000 },
    async () => {
      const ignored = join(dir, 'node_modules')
      const visible = join(dir, 'src')
      await mkdir(ignored)
      await mkdir(visible)
      const events: WatchEvent[] = []
      const stop = host.watch(localPath(dir), (event) => events.push(event), {
        excludeDirectoryNames: ['node_modules'],
      })
      await delay(400)

      await writeFile(join(ignored, 'ignored.js'), 'ignored')
      await writeFile(join(visible, 'visible.js'), 'visible')
      await waitFor(() => events.some((event) => event.path.path.endsWith('visible.js')))
      await delay(200)
      await stop()

      expect(events.some((event) => event.path.path.includes('node_modules'))).toBe(false)
    },
  )
})

async function* chunks(value: string): AsyncIterable<Uint8Array> {
  await Promise.resolve()
  yield Buffer.from(value)
}
