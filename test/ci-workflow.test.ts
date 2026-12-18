import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'
import { parse } from 'yaml'

const workflowSource = readFileSync(
  new URL('../.github/workflows/ci.yml', import.meta.url),
  'utf8',
)
const codeqlSource = readFileSync(
  new URL('../.github/workflows/codeql.yml', import.meta.url),
  'utf8',
)
const releaseValidatorSource = readFileSync(
  new URL('../scripts/validate-release-pr.mts', import.meta.url),
  'utf8',
)

interface WorkflowJob {
  if?: string
  name: string
  'runs-on': string
  needs?: string | string[]
  permissions?: Record<string, string>
  steps: Array<{
    env?: Record<string, string>
    name: string
    run?: string
    uses?: string
    with?: Record<string, unknown>
  }>
}

const workflow = parse(workflowSource) as {
  concurrency: { group: string; 'cancel-in-progress': boolean }
  jobs: Record<string, WorkflowJob>
}
const codeqlWorkflow = parse(codeqlSource) as {
  jobs: Record<string, WorkflowJob>
}

const ordinaryCondition =
  "always() && needs.release-version-integrity.result == 'skipped'"
const releasePrIdentityCondition = [
  "github.event_name == 'pull_request'",
  "github.actor == 'github-actions[bot]'",
  "github.event.pull_request.user.login == 'github-actions[bot]'",
  'github.event.pull_request.base.ref == github.event.repository.default_branch',
  'github.event.pull_request.head.repo.full_name == github.repository',
  "startsWith(github.event.pull_request.head.ref, 'release/v')",
].join(' && ')
const releaseValidatorCheckout = [
  'scripts/validate-release-pr.mts',
  ...[...releaseValidatorSource.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)].map(
    (match) => `scripts/${match[1]}`,
  ),
].join('\n')

const ordinaryJobs = [
  ['verify', 'Verification (Linux)', 'npm run verify'],
  ['electron-smoke', 'Electron smoke (Linux)', 'xvfb-run -a npm run smoke'],
  [
    'macos-electron-smoke',
    'Electron correctness (macOS arm64; temporary reduced gate)',
    'npm run smoke:macos:ci',
  ],
  ['codeql', 'CodeQL analysis', undefined],
] as const

describe('CI workflow', () => {
  it('prepares native artifacts between dependency installation and unpackaged smoke', () => {
    for (const id of ['electron-smoke', 'macos-electron-smoke']) {
      const steps = workflow.jobs[id]!.steps.map((step) => step.run)
      const prepare = steps.indexOf('npm run native:prepare')
      expect(steps.indexOf('npm ci')).toBeGreaterThanOrEqual(0)
      expect(prepare).toBeGreaterThan(steps.indexOf('npm ci'))
      expect(
        steps.findIndex((command) => command?.includes('npm run smoke')),
      ).toBeGreaterThan(prepare)
    }
    expect(workflow.jobs['electron-smoke']).toMatchObject({
      env: {
        HVIR_NATIVE_TERMINAL_OZONE: 'x11',
        HVIR_NATIVE_TERMINAL_PRESENTATION: 'pixels',
      },
    })
  })

  it('scopes the Ubuntu sandbox permission to the unpackaged Electron before smoke', () => {
    const steps = workflow.jobs['electron-smoke']!.steps.map((step) => step.run ?? '')
    const profile = steps.findIndex((step) => step.includes('sudo apparmor_parser -r'))
    expect(profile).toBeGreaterThan(steps.indexOf('npm run native:prepare'))
    expect(profile).toBeLessThan(
      steps.findIndex((step) => step.includes('xvfb-run -a npm run smoke')),
    )
    expect(steps[profile]).toContain('apparmor_restrict_unprivileged_userns')
    expect(steps[profile]).toContain(
      'electron="$GITHUB_WORKSPACE/node_modules/electron/dist/electron"',
    )
    expect(steps[profile]).toContain('profile "hvir-ci-electron" "$electron"')
    expect(steps[profile]).toContain('userns,')
    expect(steps.join('\n')).not.toMatch(
      /--no-sandbox|ELECTRON_DISABLE_SANDBOX|sysctl -w/,
    )
  })

  it('runs only for pull-request candidates on main and epic branches', () => {
    expect(workflowSource).toMatch(/^on:\n {2}pull_request:\n/m)
    expect(workflowSource).toContain("      - 'epic/**'")
    expect(workflowSource).not.toMatch(/^ {2}push:/m)
  })

  it('tests every ordinary required job from the default merge-ref checkout', () => {
    for (const [id, name, command] of ordinaryJobs) {
      const job = workflow.jobs[id]
      if (!job) throw new Error(`Missing CI job: ${id}`)
      expect(job.name).toBe(name)
      expect(job.needs).toBe('release-version-integrity')
      expect(job.if).toBe(ordinaryCondition)
      const checkout = job.steps.find((step) =>
        step.uses?.startsWith('actions/checkout@'),
      )
      expect(checkout).toBeDefined()
      expect(checkout?.with?.ref).toBeUndefined()
      if (command) {
        expect(job.steps.map((step) => step.run?.trimEnd().split('\n').at(-1))).toContain(
          command,
        )
      }
    }
    expect(workflow.jobs.codeql?.permissions).toEqual({
      actions: 'read',
      contents: 'read',
      packages: 'read',
      'security-events': 'write',
    })
  })

  it('keeps the exact version-only validator as the sole ordinary-job skip path', () => {
    const integrity = workflow.jobs['release-version-integrity']
    if (!integrity) throw new Error('Missing release version integrity job')
    expect(integrity.if).toBe(releasePrIdentityCondition)
    expect(integrity.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
    })
    expect(integrity.steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'Check out trusted release validation',
          uses: 'actions/checkout@v7',
          with: {
            ref: '${{ github.event.pull_request.base.sha }}',
            'persist-credentials': false,
            'sparse-checkout': releaseValidatorCheckout,
            'sparse-checkout-cone-mode': false,
          },
        }),
        expect.objectContaining({
          name: 'Validate version-only release change',
          run: 'node scripts/validate-release-pr.mts',
        }),
      ]),
    )
    for (const [id] of ordinaryJobs) {
      expect(workflow.jobs[id]).toMatchObject({
        needs: 'release-version-integrity',
        if: ordinaryCondition,
      })
    }
  })

  it('always reports one coherent-attempt aggregate and fails every incomplete branch', () => {
    const aggregate = workflow.jobs['merge-acceptance']
    if (!aggregate) throw new Error('Missing merge acceptance job')
    expect(aggregate.name).toBe('Merge acceptance')
    expect(aggregate.if).toBe('always()')
    expect(aggregate.permissions).toEqual({
      actions: 'read',
      contents: 'read',
    })
    expect(aggregate.needs).toEqual([
      'release-version-integrity',
      'verify',
      'electron-smoke',
      'macos-electron-smoke',
      'codeql',
      'agent-clients',
    ])
    expect(aggregate.steps[0]).toEqual({
      name: 'Check out exact head for base ancestry proof',
      uses: 'actions/checkout@v7',
      with: {
        ref: '${{ github.event.pull_request.head.sha }}',
        'fetch-depth': 0,
        'persist-credentials': false,
      },
    })
    expect(aggregate.steps).toContainEqual({
      name: 'Require one coherent CI attempt',
      env: { GITHUB_TOKEN: '${{ github.token }}' },
      run: 'node scripts/ci-attempt-evidence.mts',
    })
    const step = aggregate.steps.find(
      (candidate) => candidate.name === 'Require exact candidate ancestry',
    )
    expect(step?.env).toEqual({
      BASE_SHA: '${{ github.event.pull_request.base.sha }}',
      HEAD_SHA: '${{ github.event.pull_request.head.sha }}',
    })
    expect(step?.run).toContain('if [[ ! "$BASE_SHA" =~ ^[0-9a-f]{40}$')
    expect(step?.run).toContain('if [ "$(git rev-parse HEAD)" != "$HEAD_SHA" ]')
    expect(step?.run).toContain(
      'if ! git merge-base --is-ancestor "$BASE_SHA" "$HEAD_SHA"',
    )
  })

  it('executes every candidate-identity acceptance branch', async () => {
    const aggregate = workflow.jobs['merge-acceptance']
    const script = aggregate?.steps.find(
      (candidate) => candidate.name === 'Require exact candidate ancestry',
    )?.run
    if (!script) throw new Error('Missing merge acceptance decision')

    const repository = await mkdtemp(join(tmpdir(), 'hvir-merge-acceptance-'))
    onTestFinished(() => rm(repository, { recursive: true, force: true }))
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd: repository, encoding: 'utf8' }).trim()
    git('init', '--initial-branch=main')
    git('config', 'user.email', 'ci@example.invalid')
    git('config', 'user.name', 'CI')
    git('commit', '--allow-empty', '-m', 'base')
    const baseSha = git('rev-parse', 'HEAD')
    git('commit', '--allow-empty', '-m', 'head')
    const headSha = git('rev-parse', 'HEAD')
    git('switch', '--quiet', '--create', 'diverged', baseSha)
    git('commit', '--allow-empty', '-m', 'diverged')
    const divergedSha = git('rev-parse', 'HEAD')
    git('switch', '--quiet', '--detach', headSha)

    const ordinaryEnvironment = {
      BASE_SHA: baseSha,
      HEAD_SHA: headSha,
    }
    const runAggregate = (overrides: Record<string, string> = {}): number | null =>
      spawnSync('bash', ['-c', script], {
        cwd: repository,
        env: { ...process.env, ...ordinaryEnvironment, ...overrides },
      }).status

    expect(runAggregate()).toBe(0)
    const rejectedCases: Array<Record<string, string>> = [
      { BASE_SHA: divergedSha },
      { BASE_SHA: 'not-a-sha' },
      { HEAD_SHA: baseSha },
    ]
    for (const rejected of rejectedCases) {
      expect(runAggregate(rejected)).toBe(1)
    }
  })

  it('removes hosted capacity while retaining controlled capacity commands', () => {
    expect(workflow.jobs['capacity-smoke']).toBeUndefined()
    expect(workflowSource).not.toContain('npm run smoke:capacity')
    const packageJson = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { scripts: Record<string, string> }
    expect(packageJson.scripts['performance:capacity']).toBeDefined()
    expect(packageJson.scripts.gauntlet).toContain('phase8-gauntlet.sh')
  })

  it('leaves standalone CodeQL with scheduled security ownership only', () => {
    expect(codeqlSource).toMatch(/^on:\n {2}schedule:/m)
    expect(codeqlSource).not.toMatch(/^ {2}(push|pull_request|workflow_dispatch):/m)
    expect(codeqlWorkflow.jobs.analyze?.if).toBeUndefined()
    expect(codeqlWorkflow.jobs.analyze?.name).toBe('Analyze JavaScript and TypeScript')
  })

  it('records the comparable candidate and default-branch workload counts', () => {
    expect(Object.keys(workflow.jobs)).toHaveLength(7)
    const dependencyInstalls = Object.values(workflow.jobs).flatMap((job) =>
      (job.steps ?? []).filter((step) => step.run === 'npm ci'),
    )
    expect(dependencyInstalls).toHaveLength(3)
    expect(workflowSource).not.toMatch(/^ {2}push:/m)
    expect(codeqlSource).not.toMatch(/^ {2}push:/m)
  })

  it('keeps cancellation scoped to the current pull request', () => {
    const linuxCache = workflow.jobs['electron-smoke']?.steps.find(
      (step) => step.name === 'Cache native Ghostty development runtime',
    )
    const macosCache = workflow.jobs['macos-electron-smoke']?.steps.find(
      (step) => step.name === 'Cache native Ghostty development runtime',
    )
    const cacheWarmer = parse(
      readFileSync(
        new URL('../.github/workflows/native-terminal-cache.yml', import.meta.url),
        'utf8',
      ),
    ) as { jobs: Record<string, WorkflowJob> }
    const warmCache = cacheWarmer.jobs['warm-cache']?.steps.find(
      (step) => step.name === 'Cache native Ghostty development runtime',
    )
    expect(linuxCache).toMatchObject({ uses: 'actions/cache@v6' })
    expect(macosCache).toMatchObject({ uses: 'actions/cache@v6' })
    expect(warmCache).toMatchObject({
      uses: 'actions/cache@v6',
      with: linuxCache?.with,
    })
    expect(macosCache?.with).toEqual(linuxCache?.with)
    expect(workflow.concurrency).toEqual({
      group: 'ci-${{ github.event.pull_request.number || github.ref }}',
      'cancel-in-progress': true,
    })
  })
})

describe('focused native client verification', () => {
  const source = readFileSync(
    new URL('../.github/workflows/agent-clients.yml', import.meta.url),
    'utf8',
  )
  const clients = parse(source) as {
    jobs: Record<
      string,
      WorkflowJob & {
        strategy?: { matrix: { include: { target: string; os: string }[] } }
      }
    >
  }
  it('builds and executes all four exact-source targets with the pinned focused toolchain', () => {
    const build = clients.jobs.build
    if (!build) throw new Error('Missing native build job')
    expect(build.strategy?.matrix.include).toEqual([
      { target: 'linux-x64', os: 'ubuntu-24.04' },
      { target: 'linux-arm64', os: 'ubuntu-24.04-arm' },
      { target: 'macos-x64', os: 'macos-15-intel' },
      { target: 'macos-arm64', os: 'macos-15' },
    ])
    expect(
      build.steps.find((step) => step.uses?.startsWith('actions/checkout@'))?.with?.ref,
    ).toBe('${{ inputs.source_sha }}')
    const commands = build.steps.map((step) => step.run).filter(Boolean)
    expect(commands).toHaveLength(3)
    expect(commands[0]).toContain(
      'rustup toolchain install 1.99.0 --profile minimal --component rustfmt --component clippy',
    )
    expect(commands.slice(1)).toEqual([
      'node scripts/build-agent-client.mts "$TARGET"',
      'node scripts/probe-agent-client.mts "out/agent-clients/$TARGET/hvir-agent"',
    ])
    expect(clients.jobs.acceptance?.needs).toEqual(['select', 'build'])
    expect(clients.jobs.acceptance?.steps[0]?.run).toContain('[ "$BUILD" = success ]')
    expect(workflow.jobs['agent-clients']?.needs).toBe('release-version-integrity')
    expect(
      workflow.jobs['merge-acceptance']?.steps.find(
        (step) => step.name === 'Require focused client verification',
      )?.run,
    ).toContain('[ "$CLIENTS" = success ]')
  })
  it('selects maintained client producer/probe inputs and leaves unrelated changes to ordinary verification', () => {
    const pattern = source.match(/grep -Eq '([^']+)'/)?.[1]
    expect(pattern).toBeDefined()
    const selected = new RegExp(pattern!)
    for (const path of [
      'packages/hvir-agent/Cargo.lock',
      'src/shared/host-path.ts',
      'scripts/build-agent-client.mts',
      'scripts/probe-agent-client.mts',
      'scripts/probe-agent-ssh-client.mts',
      'scripts/agent-client-artifacts.mjs',
      'scripts/assemble-agent-clients.mts',
      'build/native/sign-runtime-payloads.cjs',
      '.github/workflows/agent-clients.yml',
      '.github/workflows/release.yml',
      'electron-builder.yml',
      'LICENSE',
    ])
      expect(selected.test(path)).toBe(true)
    for (const path of [
      'docs/unrelated.md',
      'src/renderer/src/unrelated.tsx',
      'scripts/unrelated.mts',
    ])
      expect(selected.test(path)).toBe(false)
  })
})

describe('auto-update auto-merge PR workflow', () => {
  it('advances one behind same-repo auto-merge PR from trusted main without checking out PR code', () => {
    const source = readFileSync(
      new URL('../.github/workflows/auto-update-prs.yml', import.meta.url),
      'utf8',
    )
    const parsed = parse(source) as {
      on: { push?: { branches?: string[] }; workflow_dispatch?: unknown }
      concurrency: { group: string; 'cancel-in-progress': boolean }
      jobs: Record<
        string,
        WorkflowJob & { environment?: { name: string; deployment: boolean } }
      >
    }
    expect(parsed.on.push?.branches).toEqual(['main'])
    expect(parsed.on).toHaveProperty('workflow_dispatch')
    expect(parsed.concurrency['cancel-in-progress']).toBe(false)

    const job = parsed.jobs['update-next-pr']
    expect(job?.if).toBe("github.ref == 'refs/heads/main'")
    expect(job?.environment).toEqual({ name: 'project-automation', deployment: false })
    expect(source).not.toMatch(/actions\/checkout|gh pr checkout/)
    expect(source).not.toMatch(/^\s+run:.*\$\{\{/m)

    const run = job?.steps[0]?.run ?? ''
    expect(run).toContain('select(.isDraft == false)')
    expect(run).toContain('select(.autoMergeRequest != null)')
    expect(run).toContain(
      'select(.headRepositoryOwner.login == env.GITHUB_REPOSITORY_OWNER)',
    )
    expect(run).toContain('gh pr update-branch "$pr" --repo "$GITHUB_REPOSITORY"')
  })
})
