import type { App } from 'electron'

const stages = [
  'native-package-path',
  'native-package-manifest',
  'native-package-identity',
  'native-package-file',
  'native-package-integrity',
  'native-package-unavailable',
  'construction',
] as const

export interface NativeStartupFacts {
  stage: (typeof stages)[number]
  appVersion: string
  electron: string
  compositing: 'enabled' | 'disabled' | 'unknown'
}

export function validStartupFacts(value: Record<string, unknown>): boolean {
  return (
    stages.some((stage) => stage === value['stage']) &&
    ['appVersion', 'electron'].every((key) => {
      const v = value[key]
      return typeof v === 'string' && validVersion(v) === v
    }) &&
    ['enabled', 'disabled', 'unknown'].some((status) => status === value['compositing'])
  )
}

function validVersion(value: string | undefined): string {
  return value && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value) ? value : 'unknown'
}

/** Only fixed stage names and normalized capabilities enter the diagnostic journal. */
export function nativeStartupFailure(
  error: unknown,
  application: Pick<App, 'getVersion'> & {
    getGPUFeatureStatus(): { gpu_compositing: string }
  },
  electron = process.versions.electron,
): NativeStartupFacts {
  const stage =
    stages.find((name) => error instanceof Error && error.message === name) ??
    'construction'
  let compositing: NativeStartupFacts['compositing'] = 'unknown'
  try {
    const status = application.getGPUFeatureStatus().gpu_compositing
    if (status === 'enabled') compositing = 'enabled'
    else if (typeof status === 'string' && /^(disabled|unavailable)/.test(status))
      compositing = 'disabled'
  } catch {
    // Startup may fail before Electron has a GPU process.
  }
  return {
    stage,
    appVersion: validVersion(application.getVersion()),
    electron: validVersion(electron),
    compositing,
  }
}
