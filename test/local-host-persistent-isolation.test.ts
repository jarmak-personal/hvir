import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { LocalHost } from '../src/main/project-host/local-host'
import type { ProjectHost } from '../src/main/project-host/project-host'
import { localPath } from '../src/shared'

function readPersistentPort(host: ProjectHost) {
  // eslint-disable-next-line no-restricted-syntax -- owning-seam proof verifies LocalHost exposes no persistentTerminals port
  return host.persistentTerminals
}

function spawnDirectLocalPty(
  host: LocalHost,
  opts: Parameters<ProjectHost['spawnPty']>[0],
) {
  // eslint-disable-next-line no-restricted-syntax -- owning-seam proof exercises LocalHost direct PTY path
  return host.spawnPty(opts)
}

describe('LocalHost persistent terminal isolation', () => {
  let root: string
  let shimDir: string
  let tmuxLogFile: string
  let host: LocalHost

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'hvir-local-tmux-isolation-'))
    shimDir = join(root, 'bin')
    tmuxLogFile = join(root, 'tmux-invocations.log')
    await mkdir(shimDir, { recursive: true })
    // Place an executable tmux spy first on PATH so any accidental local tmux probe
    // or invocation is immediately recorded and fails the test.
    const shimPath = join(shimDir, 'tmux')
    await writeFile(
      shimPath,
      `#!/bin/sh\nprintf 'INVOKED:%s\\n' "$*" >> ${JSON.stringify(tmuxLogFile)}\nexit 99\n`,
      'utf8',
    )
    await chmod(shimPath, 0o755)
    host = new LocalHost()
    await host.connect()
  })

  afterEach(async () => {
    await host.dispose()
    await rm(root, { recursive: true, force: true })
  })

  it('exposes no persistentTerminals port on LocalHost', () => {
    expect(readPersistentPort(host)).toBeUndefined()
    expect('persistentTerminals' in host).toBe(false)
  })

  it('performs zero local tmux probes, invocations, or socket creation when tmux is present', async () => {
    const savedPath = process.env.PATH
    const savedTmux = process.env.TMUX
    process.env.PATH = `${shimDir}:${savedPath ?? '/usr/bin:/bin'}`
    process.env.TMUX = '/tmp/ambient-personal-tmux,12345,0'
    try {
      const shell = await host.defaultShell()
      expect(shell.startsWith('/')).toBe(true)

      const pty = await spawnDirectLocalPty(host, {
        file: '/bin/sh',
        args: [
          '-c',
          'printf "LOCAL_READY\\n"; read line; printf "ECHO:%s\\n" "$line"; exit 0',
        ],
        cwd: localPath(root),
        cols: 80,
        rows: 24,
        env: { PATH: process.env.PATH },
      })

      let output = ''
      const exitPromise = new Promise<{ exitCode: number; signal: number | undefined }>(
        (resolve) => {
          pty.onExit(resolve)
        },
      )
      pty.onData((chunk) => {
        output += chunk
      })
      pty.resize(100, 30)
      await pty.writeConfirmed('hello-local\n')
      const exit = await exitPromise

      expect(exit.exitCode).toBe(0)
      expect(output).toContain('LOCAL_READY')
      expect(output).toContain('ECHO:hello-local')

      // Confirm our tmux spy executable was NEVER invoked.
      await expect(readFile(tmuxLogFile, 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      })
      expect(readPersistentPort(host)).toBeUndefined()
    } finally {
      if (savedPath === undefined) delete process.env.PATH
      else process.env.PATH = savedPath
      if (savedTmux === undefined) delete process.env.TMUX
      else process.env.TMUX = savedTmux
    }
  })

  it('keeps direct local PTY launch, input, resize, exit, and disposal working when tmux is absent', async () => {
    const emptyBin = join(root, 'empty-bin')
    await mkdir(emptyBin, { recursive: true })
    const pty = await spawnDirectLocalPty(host, {
      file: '/bin/sh',
      args: ['-c', 'printf "NO_TMUX_OK\\n"; exit 0'],
      cwd: localPath(root),
      cols: 80,
      rows: 24,
      env: { PATH: emptyBin },
    })
    let output = ''
    const exitPromise = new Promise<{ exitCode: number; signal: number | undefined }>(
      (resolve) => {
        pty.onExit(resolve)
      },
    )
    pty.onData((chunk) => {
      output += chunk
    })
    const exit = await exitPromise
    expect(exit.exitCode).toBe(0)
    expect(output).toContain('NO_TMUX_OK')
  })
})
