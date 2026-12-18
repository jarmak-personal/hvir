import { join } from 'node:path'
import { ESLint, Linter } from 'eslint'
import ts from 'typescript'
import tseslint from 'typescript-eslint'
import { afterEach, describe, expect, it } from 'vitest'
import { checkModuleDirections } from '../scripts/architecture-module-directions.mts'
import {
  collectModuleGraph,
  type ModuleGraph,
} from '../scripts/architecture-module-graph.mts'
import { moduleReferences } from '../scripts/architecture-module-resolution.mts'
import { collectInventory } from '../scripts/architecture-inventory.mts'
import { ordinaryPolicy, repository } from './fixtures/architecture/repository'

const root = process.cwd()
const eslint = new ESLint()
const linter = new Linter()
const fixtures: ReturnType<typeof repository>[] = []
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.dispose()
})

function graph(owner: string, target: string | undefined, source: string): ModuleGraph {
  const references = moduleReferences(
    ts.createSourceFile(owner, source, ts.ScriptTarget.Latest, true),
  )
  return {
    scope: { roots: [], configs: [], exclusions: [] },
    modules: target ? [owner, target] : [owner],
    edges: target
      ? references.map((ref) => ({
          ...ref,
          from: owner,
          to: target,
          kind: ref.erased ? 'type-only' : 'runtime',
        }))
      : [],
    loading: target
      ? []
      : references.map((ref) => ({ ...ref, from: owner, disposition: 'external' })),
    staticComponents: [],
    runtimeComponents: [],
    violations: [],
  }
}
async function requiredConfig(owner: string) {
  const config = await eslint.calculateConfigForFile(owner)
  if (!config) throw new Error(`Missing ESLint configuration for ${owner}`)
  return config
}
async function originalMessages(owner: string, source: string) {
  const config = await requiredConfig(owner)
  return linter.verify(
    source,
    {
      files: ['**/*.{ts,tsx,js,mjs}'],
      languageOptions: { parser: tseslint.parser },
      plugins: config.plugins,
      rules: Object.fromEntries(
        Object.entries(config.rules ?? {}).filter(([name]) =>
          [
            'no-restricted-imports',
            'no-restricted-syntax',
            'smoke-ownership/inward',
            'native-terminal-ownership/inward',
          ].includes(name),
        ),
      ),
    },
    { filename: owner },
  )
}

describe('resolved adapter for existing dependency direction policy', () => {
  it.each([
    "import { NativeTerminalHost } from '../terminal/native-terminal-host'",
    "import type { NativeTerminalSessions } from '../terminal/native-terminal-sessions'",
    "type Owner = import('../terminal/native-terminal-application').NativeTerminalApplication",
    "void import('../terminal/native-terminal-process')",
  ])(
    'keeps supervisor preparation independent of concrete native owners: %s',
    async (source) => {
      const messages = await originalMessages('src/main/pty/pty-supervisor.ts', source)
      expect(messages.some((message) => message.severity === 2)).toBe(true)
    },
  )

  it('anchors native ownership to the repository when an ancestor is named src', async () => {
    const cwd = join(root, 'src', 'hvir')
    const nested = new Linter({ cwd })
    const config = await requiredConfig('src/main/terminal/native-terminal-host.ts')
    const check = (owner: string, source: string) =>
      nested.verify(
        source,
        {
          files: ['**/*.ts'],
          languageOptions: { parser: tseslint.parser },
          plugins: config.plugins,
          rules: { 'native-terminal-ownership/inward': 'error' },
        },
        { filename: join(cwd, owner) },
      )
    expect(
      check(
        'packages/native-terminal/resource.d.ts',
        "import type { Frame } from './engine'",
      ),
    ).toEqual([])
    expect(
      check('src/main/other.ts', "import binding from '@hvir/native-terminal/engine'"),
    ).toContainEqual(
      expect.objectContaining({ ruleId: 'native-terminal-ownership/inward' }),
    )
  })
  it.each([
    ['src/main/terminal/other.ts', '@hvir/native-terminal/engine'],
    ['src/renderer/src/terminal/other.ts', '@hvir/native-terminal/resource'],
    ['src/workers/native-terminal-runtime.ts', '@hvir/native-terminal/engine'],
    ['src/main/terminal/native-terminal-process.ts', '@hvir/native-terminal/engine'],
  ])('keeps native loading behind its exact process owner: %s', async (owner, target) => {
    for (const source of [
      `import binding from '${target}'`,
      `void import('${target}')`,
      `require('${target}')`,
    ]) {
      expect(
        await checkModuleDirections(graph(owner, undefined, source), root),
      ).toContainEqual(
        expect.objectContaining({ rule: 'native-terminal-ownership/inward' }),
      )
    }
  })
  for (const target of [
    'scripts/native-terminal/artifacts.mts',
    'scripts/node-pty/apply.mjs',
  ]) {
    it.each([
      `import { value } from '../../../${target}'`,
      `import type { Value } from '../../../${target}'`,
      `type Value = import('../../../${target}').Value`,
      `void import('../../../${target}')`,
    ])(
      `keeps contributor tooling ${target} out of application imports: %s`,
      async (source) => {
        const violations = await checkModuleDirections(
          graph('src/main/terminal/runtime.ts', target, source),
          root,
        )
        expect(violations).toContainEqual(
          expect.objectContaining({
            rule: 'no-restricted-syntax',
            to: target,
          }),
        )
      },
    )
  }

  it.each([
    [
      'src/main/viewer/mermaid-render-owner.ts',
      'src/main/viewer/electron-mermaid-computation.ts',
      './electron-mermaid-computation',
    ],
    [
      'src/renderer/src/mermaid-computation.ts',
      'src/preload/index.ts',
      '../../preload/index',
    ],
    [
      'src/renderer/src/viewer/rendered-workload-policy.ts',
      'src/renderer/src/viewer/mermaid-client.ts',
      './mermaid-client',
    ],
    [
      'src/shared/extensions/guest-client.mjs',
      'src/main/extensions/guest-owner.ts',
      '../../main/extensions/guest-owner',
    ],
    [
      'src/shared/extensions/guest-client.mjs',
      'src/preload/extension-guest.ts',
      '../../preload/extension-guest',
    ],
    [
      'src/shared/extensions/connector-output.mjs',
      'packages/skillager-extension/src/bridge.mjs',
      '../../../packages/skillager-extension/src/bridge',
    ],
    [
      'packages/skillager-extension/src/app.ts',
      'src/main/extensions/guest-owner.ts',
      '../../../src/main/extensions/guest-owner',
    ],
    [
      'src/main/extensions/guest-owner.ts',
      'packages/skillager-extension/src/catalog.mjs',
      '../../../packages/skillager-extension/src/catalog',
    ],
    [
      'src/main/extensions/extension-authoring.ts',
      'packages/extension-authoring/clock/clock.js',
      '../../../packages/extension-authoring/clock/clock',
    ],
    [
      'packages/extension-authoring/clock/clock.ts',
      'src/main/extensions/guest-owner.ts',
      '../../../src/main/extensions/guest-owner',
    ],
    [
      'src/main/extensions/extension-authoring.ts',
      'src/main/project-host/local-extension-storage.ts',
      '../project-host/local-extension-storage',
    ],
    [
      'src/shared/presentation/tokens.ts',
      'src/renderer/src/settings/settings-model.ts',
      '../../renderer/src/settings/settings-model',
    ],
    [
      'src/shared/presentation/tokens.ts',
      'src/preload/extension-guest.ts',
      '../../preload/extension-guest',
    ],
    [
      'src/shared/presentation/tokens.ts',
      'packages/extension-reference/reference.js',
      '../../../packages/extension-reference/reference',
    ],
    [
      'src/main/extensions/guest-owner.ts',
      'packages/extension-storage/index.js',
      '@hvir/extension-storage',
    ],
    [
      'src/main/project-host/local-host.ts',
      'packages/extension-storage/index.js',
      '@hvir/extension-storage',
    ],
    [
      'src/main/extensions/guest-owner.ts',
      'src/main/extensions/electron-guest-surface.ts',
      './electron-guest-surface',
    ],
    [
      'src/main/extensions/package-store.ts',
      'src/main/project-host/local-extension-storage.ts',
      '../project-host/local-extension-storage',
    ],
    [
      'src/main/index.ts',
      'packages/extension-reference/reference.js',
      '../../packages/extension-reference/reference',
    ],
    [
      'src/shared/extensions/contract.ts',
      'packages/extension-reference/reference.js',
      '../../../packages/extension-reference/reference',
    ],
    [
      'src/renderer/src/sessions/sessions-command-port.ts',
      'src/renderer/src/terminal/sessions-terminal-command-coordinator.ts',
      '../terminal/sessions-terminal-command-coordinator',
    ],
    [
      'src/renderer/src/sessions/sessions-command-port.ts',
      'src/renderer/src/sessions/SessionsOverview.tsx',
      './SessionsOverview',
    ],
    ['src/shared/diagnostics.ts', 'src/shared/ipc.ts', '../shared/ipc'],
    [
      'src/main/harness/harness-provider-contract.ts',
      'src/main/harness/providers/codex.ts',
      './providers/codex',
    ],
    [
      'src/main/pty/pty-stream-attachment.ts',
      'src/main/pty/pty-supervisor.ts',
      './pty-supervisor',
    ],
    [
      'src/renderer/src/viewer/find-worker-protocol.ts',
      'src/renderer/src/viewer/find-worker.ts',
      './find-worker',
    ],
    [
      'src/renderer/src/viewer/find-match-index.ts',
      'src/renderer/src/viewer/find-decorations.ts',
      './find-decorations',
    ],
    [
      'src/renderer/src/viewer/find.worker.ts',
      'src/renderer/src/viewer/codemirror-find-target.ts',
      './codemirror-find-target',
    ],
    [
      'src/renderer/src/viewer/highlight-protocol.ts',
      'src/renderer/src/viewer/SourceView.tsx',
      './SourceView',
    ],
    [
      'src/renderer/src/viewer/SourceView.tsx',
      'src/main/Harness/provider.ts',
      '../../../main/Harness/provider',
    ],
    [
      'scripts/require-release-ci-evidence.mts',
      'scripts/architecture-github.mts',
      './architecture-github.mts',
    ],
    [
      'scripts/ci-attempt-evidence.mts',
      'scripts/architecture-authorization.mts',
      './architecture-authorization.mts',
    ],
    [
      'scripts/release-github-evidence.mts',
      'scripts/architecture-github.mts',
      './architecture-github.mts',
    ],
    ['src/main/smoke/viewer-content.ts', 'src/main/smoke/index.ts', './index'],
    [
      'src/main/harness/harness-provider.ts',
      'src/main/smoke/viewer-content.ts',
      '../smoke/viewer-content',
    ],
  ])(
    'preserves normal ESLint and resolves aliases for %s',
    async (owner, target, specifier) => {
      for (const form of [
        (path: string) => `import { Dependency } from '${path}'`,
        (path: string) => `import type { Dependency } from '${path}'`,
        (path: string) => `export type { Dependency } from '${path}'`,
        (path: string) => `type Dependency = import('${path}').Dependency`,
        (path: string) => `void import('${path}')`,
        (path: string) => `require('${path}')`,
      ]) {
        const original = form(specifier)
        // The old case-sensitive expression selector does not itself cover differently
        // cased harness spelling; the inherited static rule still owns that ban.
        if (!(specifier.includes('/Harness/') && /^(void|require|type)/.test(original)))
          expect(await originalMessages(owner, original)).not.toEqual([])
        expect(
          await checkModuleDirections(graph(owner, target, original), root),
          original,
        ).not.toEqual([])
        expect(
          await checkModuleDirections(
            graph(owner, target, form('@alias/Dependency')),
            root,
          ),
          original,
        ).not.toEqual([])
        expect(
          await checkModuleDirections(
            graph(owner.replace(/\.tsx?$/, '.mjs'), target, form('@alias/Dependency')),
            root,
          ),
          original,
        ).not.toEqual([])
      }
    },
  )

  it.each([
    [
      'src/main/diagnostics/diagnostic-evidence.ts',
      'src/main/diagnostics/diagnostic-intake.ts',
    ],
    [
      'src/main/diagnostics/diagnostic-intake.ts',
      'src/main/diagnostics/diagnostic-journal.ts',
    ],
    [
      'src/main/diagnostics/diagnostic-report-evidence.ts',
      'src/main/diagnostics/diagnostic-intake.ts',
    ],
    [
      'src/main/diagnostics/diagnostic-journal.ts',
      'src/main/diagnostics/diagnostic-report-evidence.ts',
    ],
    ['src/main/ipc/authority-port.ts', 'src/main/diagnostics/runtime-diagnostics.ts'],
    ['src/main/ipc/authority-router.ts', 'src/main/ipc/deps.ts'],
    ['src/main/diagnostics/runtime-diagnostics.ts', 'src/main/ipc/authority-router.ts'],
    [
      'src/renderer/src/viewer/viewer-read-policy.ts',
      'src/renderer/src/viewer/viewer-workspace-model.ts',
    ],
    [
      'src/renderer/src/viewer/viewer-path-rebind.ts',
      'src/renderer/src/viewer/viewer-workspace-model.ts',
    ],
    [
      'src/renderer/src/tree/use-path-copy-action.ts',
      'src/renderer/src/tree/use-file-create-actions.ts',
    ],
    [
      'src/renderer/src/tree/use-file-manager-reveal.ts',
      'src/renderer/src/tree/use-file-create-actions.ts',
    ],
    [
      'src/renderer/src/tree/file-action-menu.ts',
      'src/renderer/src/tree/use-file-manager-reveal.ts',
    ],
    [
      'src/renderer/src/tree/file-action-menu.ts',
      'src/renderer/src/tree/use-path-copy-action.ts',
    ],
    [
      'src/renderer/src/document-review/use-document-review-delivery.ts',
      'src/renderer/src/document-review/use-document-review-interaction.ts',
    ],
    [
      'src/renderer/src/document-review/document-review-workspace.ts',
      'src/renderer/src/document-review/document-review-workspace-controller.ts',
    ],
    [
      'scripts/project-management/project-token-fields.ts',
      'scripts/project-management/canonical-project.ts',
    ],
    [
      'scripts/project-management/canonical-project-item.ts',
      'scripts/project-management/project-token-fields.ts',
    ],
  ])(
    'blocks both runtime and erased ownership inversions from %s',
    async (owner, target) => {
      for (const source of [
        "import { Contract } from '@alias/owner'",
        "import type { Contract } from '@alias/owner'",
        "type Contract = import('@alias/owner').Contract",
        "const owner = require('@alias/owner')",
      ])
        expect(
          await checkModuleDirections(graph(owner, target, source), root),
        ).toContainEqual(expect.objectContaining({ from: owner, to: target, line: 1 }))
    },
  )

  it('preserves import-name restrictions without banning unrelated Electron types', async () => {
    const owner = 'src/main/ipc/feature.ts'
    for (const source of [
      "import { ipcRenderer } from 'electron'",
      "import type { ipcRenderer } from 'electron'",
      "export { ipcRenderer } from 'electron'",
      "type X = import('electron').ipcRenderer",
    ])
      expect(
        await checkModuleDirections(graph(owner, undefined, source), root),
      ).not.toEqual([])
    for (const source of [
      "import { ipcMain } from 'electron'",
      "import type { WebContents } from 'electron'",
      "type X = import('electron').WebContents",
    ])
      expect(await checkModuleDirections(graph(owner, undefined, source), root)).toEqual(
        [],
      )
  })

  it('allows only the exact dynamic smoke bootstrap and inward scenario composition', async () => {
    expect(
      await checkModuleDirections(
        graph(
          'src/main/index.mjs',
          'src/main/smoke/scenarios.ts',
          "void import('@alias/scenarios')",
        ),
        root,
      ),
    ).not.toEqual([])
    expect(
      await checkModuleDirections(
        graph(
          'src/main/index.ts',
          'src/main/smoke/scenarios.ts',
          "void import('@alias/scenarios')",
        ),
        root,
      ),
    ).toEqual([])
    expect(
      await checkModuleDirections(
        graph(
          'src/main/index.ts',
          'src/main/smoke/scenarios.ts',
          "import { run } from '@alias/scenarios'",
        ),
        root,
      ),
    ).not.toEqual([])
    expect(
      await checkModuleDirections(
        graph(
          'src/main/smoke/scenarios.ts',
          'src/main/smoke/index.ts',
          "import { run } from '@alias/root'",
        ),
        root,
      ),
    ).toEqual([])
    expect(
      await checkModuleDirections(
        graph(
          'src/main/smoke/fixture.ts',
          'src/main/smoke/index.d.ts',
          "import type { X } from '@alias/root'",
        ),
        root,
      ),
    ).not.toEqual([])
  })

  it('does not transfer exact native-host exemptions to alternate source paths', async () => {
    for (const owner of [
      'src/main/project-host/local-host.mjs',
      'src/main/project-host/local-host.d.ts',
      'src/main/project-host/local-host.cts',
    ])
      expect(
        await checkModuleDirections(
          graph(owner, undefined, "import fs from 'node:fs'"),
          root,
        ),
      ).not.toEqual([])
    expect(
      await checkModuleDirections(
        graph(
          'src/main/project-host/local-host.ts',
          undefined,
          "import fs from 'node:fs'",
        ),
        root,
      ),
    ).toEqual([])
    expect(
      await checkModuleDirections(
        graph(
          'src/preload/bridge.mjs',
          undefined,
          "import { ipcRenderer } from 'electron'",
        ),
        root,
      ),
    ).toEqual([])
    expect(
      await checkModuleDirections(
        graph('src/preload/bridge.mjs', undefined, "import fs from 'node:fs'"),
        root,
      ),
    ).not.toEqual([])
  })

  it('checks the resolved declaration name and retains case-sensitive viewer leaves', async () => {
    expect(
      await checkModuleDirections(
        graph(
          'src/renderer/src/viewer/SourceView.tsx',
          'src/renderer/src/viewer/FileViewer.d.ts',
          "import type { X } from '@alias/viewer'",
        ),
        root,
      ),
    ).not.toEqual([])
    expect(
      await checkModuleDirections(
        graph(
          'src/renderer/src/viewer/highlight-protocol.ts',
          'src/renderer/src/viewer/source-coordinate.ts',
          "import type { X } from './source-coordinate'",
        ),
        root,
      ),
    ).toEqual([])
  })

  it('enforces an actual configured type alias across JS maintained source', async () => {
    const repo = repository()
    fixtures.push(repo)
    repo.write(
      'tsconfig.base.json',
      JSON.stringify({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'Bundler',
          verbatimModuleSyntax: true,
          paths: { '@root': ['./src/main/smoke/index.d.ts'] },
        },
      }),
    )
    for (const environment of ['node', 'web'])
      repo.write(
        `tsconfig.${environment}.json`,
        JSON.stringify({ extends: './tsconfig.base.json' }),
      )
    repo.write('src/main/smoke/index.d.ts', 'export interface X {}')
    repo.write('src/main/smoke/fixture.mts', "type X = import('@root').X")
    const resolved = collectModuleGraph(
      repo.root,
      collectInventory(repo.root, ordinaryPolicy()),
      ordinaryPolicy(),
    )
    expect(resolved.violations).toEqual([])
    expect(await checkModuleDirections(resolved, root)).toContainEqual(
      expect.objectContaining({
        rule: 'smoke-ownership/inward',
        to: 'src/main/smoke/index.d.ts',
      }),
    )
  })

  it('fails malformed rules instead of accepting an empty effective policy', async () => {
    const repo = repository()
    fixtures.push(repo)
    repo.write(
      'eslint.config.mjs',
      "export default [{ files: ['**/*.ts'], rules: { 'no-restricted-imports': ['error', { malformed: true }] } }]",
    )
    await expect(
      checkModuleDirections(graph('src/a.ts', 'src/b.ts', "import './b'"), repo.root),
    ).rejects.toThrow()
  })

  it('applies maintained tooling suffixes without requiring an omitted lint extension', async () => {
    for (const owner of ['scripts/example.jsx', 'scripts/example.cts'])
      expect(
        await checkModuleDirections(
          graph(owner, 'scripts/leaf.ts', "import './leaf'"),
          root,
        ),
      ).toEqual([])
  })

  it('rejects concrete terminal and SSH owner imports from agent subscribers while permitting leaf contracts', async () => {
    for (const owner of [
      'src/main/agent/agent-application.ts',
      'src/main/agent/remote-client-owner.ts',
    ]) {
      for (const [target, specifier] of [
        [
          'src/main/terminal/terminal-lifecycle-publication.ts',
          '../terminal/terminal-lifecycle-publication',
        ],
        ['src/main/pty/pty-supervisor.ts', '../pty/pty-supervisor'],
        ['src/main/terminal/session-registry.ts', '../terminal/session-registry'],
        ['src/main/project-host/ssh-host.ts', '../project-host/ssh-host'],
      ] as const) {
        for (const source of [
          `import { x } from '${specifier}'`,
          `import type { X } from '${specifier}'`,
          `type X = import('${specifier}').X`,
          `void import('${specifier}')`,
        ]) {
          const violations = await checkModuleDirections(
            graph(owner, target, source),
            root,
          )
          expect(violations.length).toBeGreaterThan(0)
        }
      }
      for (const [target, specifier] of [
        [
          'src/main/terminal/terminal-lifecycle-contract.ts',
          '../terminal/terminal-lifecycle-contract',
        ],
        ['src/main/pty/pty-contract.ts', '../pty/pty-contract'],
        ['src/main/project-host/project-host.ts', '../project-host/project-host'],
      ] as const) {
        expect(
          await checkModuleDirections(
            graph(owner, target, `import type { X } from '${specifier}'`),
            root,
          ),
        ).toEqual([])
      }
    }
  })

  it('keeps terminal-lifecycle-contract strictly inward with no concrete publisher or state owner imports', async () => {
    const owner = 'src/main/terminal/terminal-lifecycle-contract.ts'
    for (const [target, specifier] of [
      [
        'src/main/terminal/terminal-lifecycle-publication.ts',
        './terminal-lifecycle-publication',
      ],
      ['src/main/pty/pty-supervisor.ts', '../pty/pty-supervisor'],
      ['src/main/terminal/session-registry.ts', './session-registry'],
      ['src/main/project-host/ssh-host.ts', '../project-host/ssh-host'],
    ] as const) {
      for (const source of [
        `import { x } from '${specifier}'`,
        `import type { X } from '${specifier}'`,
        `type X = import('${specifier}').X`,
      ]) {
        const violations = await checkModuleDirections(graph(owner, target, source), root)
        expect(violations.length).toBeGreaterThan(0)
      }
    }
    expect(
      await checkModuleDirections(
        graph(
          owner,
          'src/shared/host-path.ts',
          "import type { HostId } from '../../shared/host-path'",
        ),
        root,
      ),
    ).toEqual([])
  })

  it('keeps sessions-command-port strictly inward with only shared contract imports', async () => {
    const owner = 'src/renderer/src/sessions/sessions-command-port.ts'
    for (const [target, specifier] of [
      [
        'src/renderer/src/terminal/persistent-ssh-policy.ts',
        '../terminal/persistent-ssh-policy',
      ],
      ['src/renderer/src/terminal/terminal-runtime.ts', '../terminal/terminal-runtime'],
      [
        'src/renderer/src/sessions/use-sessions-persistent-commands.ts',
        './use-sessions-persistent-commands',
      ],
      [undefined, 'react'],
    ] as const) {
      for (const source of [
        `import { x } from '${specifier}'`,
        `import type { X } from '${specifier}'`,
        `type X = import('${specifier}').X`,
        `void import('${specifier}')`,
      ]) {
        const violations = await checkModuleDirections(graph(owner, target, source), root)
        expect(violations.length).toBeGreaterThan(0)
      }
    }
    expect(
      await checkModuleDirections(
        graph(
          owner,
          'src/shared/index.ts',
          "import type { SessionsProjectionRow } from '../../../shared'",
        ),
        root,
      ),
    ).toEqual([])
  })

  it('rejects reverse imports from terminal supervisor, registry, and lifecycle publication to agent owners', async () => {
    for (const owner of [
      'src/main/pty/pty-supervisor.ts',
      'src/main/pty/pty-contract.ts',
      'src/main/terminal/terminal-lifecycle-publication.ts',
      'src/main/terminal/session-registry.ts',
      'src/main/terminal/session-persistence-store.ts',
      'src/main/terminal/persistent-ssh-lifecycle.ts',
    ]) {
      for (const [target, specifier] of [
        ['src/main/agent/remote-client-owner.ts', '../agent/remote-client-owner'],
        ['src/main/agent/agent-application.ts', '../agent/agent-application'],
        ['src/main/agent/remote-client-cache.ts', '../agent/remote-client-cache'],
        ['src/main/agent/remote-agent-discovery.ts', '../agent/remote-agent-discovery'],
      ] as const) {
        for (const source of [
          `import { x } from '${specifier}'`,
          `import type { X } from '${specifier}'`,
          `type X = import('${specifier}').X`,
          `void import('${specifier}')`,
        ]) {
          const violations = await checkModuleDirections(
            graph(owner, target, source),
            root,
          )
          expect(violations.length).toBeGreaterThan(0)
        }
      }
      expect(
        await checkModuleDirections(
          graph(
            owner,
            'src/main/terminal/terminal-lifecycle-contract.ts',
            owner.startsWith('src/main/terminal/')
              ? "import type { TerminalLifecycleEvent } from './terminal-lifecycle-contract'"
              : "import type { TerminalLifecycleEvent } from '../terminal/terminal-lifecycle-contract'",
          ),
          root,
        ),
      ).toEqual([])
      for (const [target, specifier] of [
        ['src/main/harness/remote-image-paste.ts', '../harness/remote-image-paste'],
        [
          'src/main/harness/remote-image-paste-storage.ts',
          '../harness/remote-image-paste-storage',
        ],
      ] as const) {
        for (const source of [
          `import { x } from '${specifier}'`,
          `import type { X } from '${specifier}'`,
          `type X = import('${specifier}').X`,
        ]) {
          const violations = await checkModuleDirections(
            graph(owner, target, source),
            root,
          )
          expect(violations.length).toBeGreaterThan(0)
        }
      }
    }
  })

  it('rejects concrete terminal and SSH owner imports from remote-image-paste while permitting leaf contracts', async () => {
    for (const owner of [
      'src/main/harness/remote-image-paste.ts',
      'src/main/harness/remote-image-paste-storage.ts',
    ]) {
      for (const [target, specifier] of [
        [
          'src/main/terminal/terminal-lifecycle-publication.ts',
          '../terminal/terminal-lifecycle-publication',
        ],
        ['src/main/pty/pty-supervisor.ts', '../pty/pty-supervisor'],
        ['src/main/terminal/session-registry.ts', '../terminal/session-registry'],
        [
          'src/main/terminal/persistent-ssh-lifecycle.ts',
          '../terminal/persistent-ssh-lifecycle',
        ],
        ['src/main/project-host/ssh-host.ts', '../project-host/ssh-host'],
        [
          'src/main/project-host/ssh-tmux-sessions.ts',
          '../project-host/ssh-tmux-sessions',
        ],
      ] as const) {
        for (const source of [
          `import { x } from '${specifier}'`,
          `import type { X } from '${specifier}'`,
          `type X = import('${specifier}').X`,
          `void import('${specifier}')`,
        ]) {
          const violations = await checkModuleDirections(
            graph(owner, target, source),
            root,
          )
          expect(violations.length).toBeGreaterThan(0)
        }
      }
      for (const [target, specifier] of [
        [
          'src/main/terminal/terminal-lifecycle-contract.ts',
          '../terminal/terminal-lifecycle-contract',
        ],
        ['src/main/pty/pty-contract.ts', '../pty/pty-contract'],
        ['src/main/project-host/project-host.ts', '../project-host/project-host'],
      ] as const) {
        expect(
          await checkModuleDirections(
            graph(owner, target, `import type { X } from '${specifier}'`),
            root,
          ),
        ).toEqual([])
      }
    }
  })
})
