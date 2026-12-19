import { ESLint, Linter } from 'eslint'
import tseslint from 'typescript-eslint'
import { describe, expect, it } from 'vitest'

const eslint = new ESLint()
const linter = new Linter()

async function messagesForPath(filePath: string, source: string) {
  const config = (await eslint.calculateConfigForFile(filePath)) as {
    rules: Record<string, Linter.RuleEntry>
  }
  const rules: Record<string, Linter.RuleEntry> = {}
  if (config.rules['no-restricted-imports']) {
    rules['no-restricted-imports'] = config.rules['no-restricted-imports']
  }
  if (config.rules['no-restricted-syntax']) {
    rules['no-restricted-syntax'] = config.rules['no-restricted-syntax']
  }
  return linter.verify(source, {
    languageOptions: { parser: tseslint.parser },
    rules,
  })
}

async function messages(owner: string, source: string) {
  return messagesForPath(`src/main/pty/${owner}.ts`, source)
}

describe('PTY owner dependency direction', () => {
  it.each([
    'pty-contract',
    'pty-launch-admission',
    'pty-stream-attachment',
    'pty-session-observation',
    'pty-session-lifetime',
  ])('keeps %s inward and without spawning authority', async (owner) => {
    for (const path of [
      './pty-supervisor',
      './pty-supervisor.ts',
      './pty-session-lifetime',
      './pty-session-observation',
      './pty-stream-attachment',
      './pty-launch-admission',
      '../harness/harness-provider',
      '../harness/providers/codex',
    ]) {
      for (const source of [
        `import { Dependency } from '${path}'`,
        `import type { Dependency } from '${path}'`,
        `export type { Dependency } from '${path}'`,
        `type Dependency = import('${path}').Dependency`,
        `const dependency = import('${path}')`,
        `const dependency = require('${path}')`,
      ])
        expect(await messages(owner, source), source).toEqual([
          expect.objectContaining({ severity: 2 }),
        ])
    }
    for (const source of [
      'host.spawnPty({})',
      "const spawn = host['spawnPty']",
      'host.persistentTerminals?.create(spec)',
      'host.persistentTerminals?.terminateExact(target)',
      "const port = host['persistentTerminals']",
      'const { persistentTerminals } = host',
      "import pty from 'node-pty'",
      "const fs = import('node:fs')",
    ]) {
      expect(await messages(owner, source), source).toEqual([
        expect.objectContaining({ severity: 2 }),
      ])
    }
    for (const path of [
      './pty-contract',
      '../harness/harness-provider-contract',
      '../project-host/project-host',
      '../../shared/host-path',
    ]) {
      expect(await messages(owner, `import type { Contract } from '${path}'`)).toEqual([])
    }
  })

  it('keeps spawning and composition at the supervisor facade', async () => {
    expect(await messages('pty-supervisor', 'host.spawnPty({})')).toEqual([])
    expect(
      await messages('pty-supervisor', 'host.persistentTerminals?.create(spec)'),
    ).toEqual([])
    expect(
      await messages(
        'pty-supervisor',
        'host.persistentTerminals?.terminateExact(target)',
      ),
    ).toEqual([])
    expect(
      await messages('pty-supervisor', 'const { persistentTerminals } = host'),
    ).toEqual([])
    expect(
      await messages(
        'pty-supervisor',
        "import { PtySessionLifetime } from './pty-session-lifetime'",
      ),
    ).toEqual([])
  })

  it('rejects non-supervisor application access to persistentTerminals', async () => {
    for (const caller of [
      'src/main/project-coordinator.ts',
      'src/main/ipc/features/terminal.ts',
      'src/main/agent/remote-agent-client.ts',
      'src/renderer/src/App.tsx',
    ]) {
      for (const source of [
        'host.persistentTerminals?.probe()',
        'host.persistentTerminals?.create(spec)',
        'host.persistentTerminals?.attach(target)',
        'host.persistentTerminals?.terminateExact(target)',
        "const port = host['persistentTerminals']",
        'const { persistentTerminals } = host',
      ]) {
        expect(await messagesForPath(caller, source), `${caller}: ${source}`).toEqual([
          expect.objectContaining({ severity: 2 }),
        ])
      }
    }
  })

  it('keeps PersistentTerminalPort inward without concrete SSH, provider, supervisor, or renderer imports', async () => {
    const portFile = 'src/main/project-host/persistent-terminal-port.ts'
    for (const forbidden of [
      './ssh-host',
      './ssh-tmux-sessions',
      './local-host',
      './project-host',
      '../pty/pty-supervisor',
      '../harness/harness-provider',
      '../../renderer/src/App',
      'ssh2',
      'electron',
    ]) {
      for (const source of [
        `import { X } from '${forbidden}'`,
        `import type { X } from '${forbidden}'`,
        `type X = import('${forbidden}').X`,
        `const x = import('${forbidden}')`,
      ]) {
        expect(await messagesForPath(portFile, source), source).toEqual([
          expect.objectContaining({ severity: 2 }),
        ])
      }
    }
    for (const allowed of ['../../shared/host-path', '../../shared/disposer']) {
      expect(
        await messagesForPath(portFile, `import type { X } from '${allowed}'`),
      ).toEqual([])
    }
  })
})
