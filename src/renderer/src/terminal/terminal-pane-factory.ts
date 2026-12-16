import { createNativeTerminalPane } from './native-terminal-pane'
import type { TerminalPane } from './terminal-pane'

export function createTerminalRuntimePane(): Promise<TerminalPane> {
  // Defer mounting until the attaching React commit has completed.
  return Promise.resolve(createNativeTerminalPane())
}
