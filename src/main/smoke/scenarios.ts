import { runSmoke } from '.'
import type { ElectronSmokeDependencies } from './bootstrap-contract'
import { runNativePtySmoke } from './native-pty'
import { SmokeInterruptionCheckpoint } from './interruption-checkpoint'
import { verifyProductionAppQuitShutdown } from './shutdown-lifecycle'
import {
  parseElectronSmokeScenario,
  type ElectronSmokeMode,
  type ElectronSmokeScenario,
} from './scenario-selection.mts'

export type ElectronSmokeScenarioDependencies = Omit<
  ElectronSmokeDependencies,
  'mode' | 'interruptionCheckpoint'
> & {
  readonly scenario: string | undefined
}

export async function runElectronSmokeScenario(
  dependencies: ElectronSmokeScenarioDependencies,
): Promise<number | null> {
  const { scenario: requestedScenario, ...rendererDependencies } = dependencies
  const scenario = parseElectronSmokeScenario(requestedScenario)
  const interruptionCheckpoint = SmokeInterruptionCheckpoint.fromEnvironment()
  try {
    if (scenario === 'pty-native') {
      return await runNativePtySmoke(
        rendererDependencies.projectRoot,
        interruptionCheckpoint,
      )
    }

    rendererDependencies.htmlPreviews.register()
    const code = await runSmoke({
      ...rendererDependencies,
      interruptionCheckpoint,
      mode: rendererMode(scenario),
    })
    if (
      code === 0 &&
      scenario === 'renderer-authority' &&
      rendererDependencies.startProductionWorkbench
    ) {
      await verifyProductionAppQuitShutdown({
        startProductionWorkbench: rendererDependencies.startProductionWorkbench,
        extensions: rendererDependencies.extensions,
      })
      return null
    }
    return code
  } finally {
    interruptionCheckpoint.dispose()
  }
}

function rendererMode(
  scenario: Exclude<ElectronSmokeScenario, 'pty-native'>,
): ElectronSmokeMode {
  return scenario === 'diagnostic-report-restart' ? 'platform-contracts' : scenario
}
