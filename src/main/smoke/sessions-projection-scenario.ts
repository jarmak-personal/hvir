import { localPath } from '../../shared'
import { verifySessionsProjectionSmoke } from './sessions-projection'
import type { SmokeRendererReadiness } from './renderer-readiness-observer'

export function verifySessionsProjectionScenario(
  options: Omit<
    Parameters<typeof verifySessionsProjectionSmoke>[0],
    'replacementReady' | 'captureDirectory'
  > & {
    readonly readiness: SmokeRendererReadiness
  },
): Promise<string> {
  const { readiness, ...projection } = options
  return readiness.withReplacement(projection.initialOwner, (replacementReady) =>
    verifySessionsProjectionSmoke({
      ...projection,
      replacementReady,
      captureDirectory: process.env.HVIR_SESSIONS_CAPTURE_DIR
        ? localPath(process.env.HVIR_SESSIONS_CAPTURE_DIR)
        : undefined,
    }),
  )
}
