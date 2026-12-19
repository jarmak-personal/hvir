import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const releaseWorkflow = readFileSync(
  new URL('../.github/workflows/release.yml', import.meta.url),
  'utf8',
)
const release = parse(releaseWorkflow) as {
  on: {
    workflow_dispatch: {
      inputs: Record<
        string,
        {
          default?: boolean
          options?: string[]
          required?: boolean
          type?: string
        }
      >
    }
  }
  jobs: Record<
    string,
    {
      environment?: string
      needs?: string | string[]
      outputs?: Record<string, string>
      permissions?: Record<string, string>
      'runs-on'?: string
      strategy?: {
        'fail-fast'?: boolean
        matrix?: { include: Array<Record<string, string>> }
      }
      steps?: Array<{
        env?: Record<string, string>
        id?: string
        if?: string
        name?: string
        run?: string
        uses?: string
        with?: Record<string, string | number | boolean>
      }>
      uses?: string
      with?: Record<string, string>
    }
  >
}

describe('release workflow', () => {
  it('dispatches current/patch/minor/major releases with an optional draft flag', () => {
    expect(Object.keys(release.on)).toEqual(['workflow_dispatch'])
    expect(release.on.workflow_dispatch.inputs.bump).toMatchObject({
      required: true,
      type: 'choice',
      options: ['current', 'patch', 'minor', 'major'],
    })
    expect(release.on.workflow_dispatch.inputs.draft).toMatchObject({
      required: false,
      default: false,
      type: 'boolean',
    })
    expect(releaseWorkflow).not.toMatch(/\bnpm publish\b/)
  })

  it('prepares a direct version bump or retries current from the default branch', () => {
    const prepare = release.jobs.prepare!
    expect(prepare.outputs).toEqual({
      version: '${{ steps.version.outputs.version }}',
      tag: '${{ steps.version.outputs.tag }}',
      sha: '${{ steps.version.outputs.sha }}',
    })
    const steps = prepare.steps ?? []
    expect(steps.some((step) => step.name === 'Require the default branch')).toBe(true)
    const selectStep = steps.find((step) => step.id === 'version')
    expect(selectStep?.run).toContain('npm version "$BUMP" --no-git-tag-version')
    expect(selectStep?.run).toContain('git commit -m "Bump hvir to $version"')
    expect(selectStep?.run).toContain('git push origin "HEAD:refs/heads/$DEFAULT_BRANCH"')
  })

  it('builds remote agent clients, Linux x64/arm64, and signed macOS arm64 in parallel after prepare', () => {
    expect(release.jobs['agent-clients']).toMatchObject({
      needs: 'prepare',
      uses: './.github/workflows/agent-clients.yml',
      with: { source_sha: '${{ needs.prepare.outputs.sha }}' },
    })

    const linux = release.jobs['build-linux']!
    expect(linux.needs).toEqual(['prepare', 'agent-clients'])
    expect(
      linux.strategy?.matrix?.include.map((entry) => [entry.release_arch, entry.os]),
    ).toEqual([
      ['x64', 'ubuntu-22.04'],
      ['arm64', 'ubuntu-22.04-arm'],
    ])
    const linuxRun = (linux.steps ?? []).map((step) => step.run ?? '').join('\n')
    expect(linuxRun).toContain('scripts/native-terminal/build.mts')
    expect(linuxRun).toContain('scripts/native-terminal/bindings.mts')
    expect(linuxRun).toContain('scripts/native-terminal/package.mts')
    expect(linuxRun).toContain('scripts/assemble-agent-clients.mts')
    expect(linuxRun).toContain('scripts/inspect-packaged-runtime.mts')
    expect(linuxRun).toContain('scripts/native-terminal/inspect-package.mts')

    const macos = release.jobs['build-macos']!
    expect(macos.needs).toEqual(['prepare', 'agent-clients'])
    expect(macos['runs-on']).toBe('macos-15')
    expect(macos.environment).toBe('native-release-signing')
    const macosSteps = macos.steps ?? []
    const credsIndex = macosSteps.findIndex(
      (step) => step.name === 'Require macOS signing credentials',
    )
    const buildIndex = macosSteps.findIndex(
      (step) => step.name === 'Build signed and notarized package',
    )
    const cleanupIndex = macosSteps.findIndex(
      (step) => step.name === 'Remove notary credential',
    )
    expect(credsIndex).toBeGreaterThanOrEqual(0)
    expect(credsIndex).toBeLessThan(buildIndex)
    expect(macosSteps[cleanupIndex]?.if).toBe('always()')
    const macosRun = macosSteps.map((step) => step.run ?? '').join('\n')
    expect(macosRun).toContain('npm run pack:mac:arm64:signed')
    expect(macosRun).toContain('xcrun stapler staple')
    expect(macosRun).toContain('xcrun stapler validate')
    expect(macosRun).toContain('pkgutil --check-signature')
    expect(macosRun).toContain('codesign --verify --deep --strict')
    expect(macosRun).toContain('scripts/inspect-packaged-runtime.mts')
    expect(macosRun).toContain('scripts/native-terminal/inspect-package.mts')
  })

  it('assembles release metadata, tags exact release source via release PAT, and publishes via GITHUB_TOKEN', () => {
    const publish = release.jobs.publish!
    expect(publish.needs).toEqual(['prepare', 'build-linux', 'build-macos'])
    expect(publish.environment).toBe('native-release-signing')
    expect(publish.permissions).toEqual({ contents: 'write' })
    const publishSteps = publish.steps ?? []
    const createStep = publishSteps.find(
      (step) => step.name === 'Create or update GitHub Release',
    )
    expect(createStep?.env).toMatchObject({
      GH_TOKEN: '${{ github.token }}',
      RELEASE_REF_WRITE_TOKEN:
        '${{ secrets.RELEASE_PUSH_TOKEN || secrets.IMMUTABLE_RELEASES_READ_TOKEN || github.token }}',
      RELEASE_SHA: '${{ needs.prepare.outputs.sha }}',
      TAG: '${{ needs.prepare.outputs.tag }}',
    })
    const publishRun = publishSteps.map((step) => step.run ?? '').join('\n')
    expect(publishRun).toContain('npm run assemble:native-release')
    expect(publishRun).toContain('sha256sum --check SHA256SUMS')
    expect(publishRun).toContain('GH_TOKEN="$RELEASE_REF_WRITE_TOKEN" gh api')
    expect(publishRun).toContain('"repos/$GITHUB_REPOSITORY/git/refs"')
    expect(publishRun).toContain('gh release create "$TAG"')
    expect(publishRun).toContain('--verify-tag')
    expect(publishRun).not.toContain('--target "$RELEASE_SHA"')
    expect(publishRun).toContain('--draft')
    expect(publishRun).toContain('gh release edit "$TAG"')
    expect(publishRun).toContain('--draft=false')
  })
})
