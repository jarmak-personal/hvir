import type { TerminalPane } from './terminal-pane'
import { terminalColorThemeEquals, TERMINAL_COLOR_KEYS } from './terminal-palette'
import type { NativeTerminalAppearance } from '../../../shared/native-terminal-appearance'
import type { TerminalRuntimeOptions } from './terminal-runtime-options'

export function runtimeCanInteract(
  options: Pick<TerminalRuntimeOptions, 'active' | 'presentation'>,
): boolean {
  return options.active && options.presentation === 'visible'
}

/** Synchronize the latest presentation options after asynchronous pane construction. */
export function synchronizePanePresentationOptions(
  pane: TerminalPane,
  options: TerminalRuntimeOptions,
): void {
  pane.setAppearance(nativePaneAppearance(options))
}

/** Apply mutable presentation settings without replacing the pane or its native state. */
export function applyLivePaneOptions(
  pane: TerminalPane | undefined,
  previous: TerminalRuntimeOptions,
  next: TerminalRuntimeOptions,
): void {
  const typographyChanged =
    next.typography.fontFamily !== previous.typography.fontFamily ||
    next.typography.fontSize !== previous.typography.fontSize
  if (pane) {
    if (
      typographyChanged ||
      !terminalColorThemeEquals(next.theme, previous.theme) ||
      next.cursorDefaults.shape !== previous.cursorDefaults.shape ||
      next.cursorDefaults.blink !== previous.cursorDefaults.blink ||
      next.ligatures !== previous.ligatures
    )
      pane.setAppearance(nativePaneAppearance(next))
  }
}

/** Map the existing palette/settings once; native receives no free-form config. */
export function nativePaneAppearance(
  options: Pick<
    TerminalRuntimeOptions,
    'theme' | 'typography' | 'cursorDefaults' | 'ligatures'
  >,
): NativeTerminalAppearance {
  const colors = TERMINAL_COLOR_KEYS.map((key) =>
    Number.parseInt(options.theme[key].slice(1), 16),
  )
  const background = colors[0]!
  const brightness =
    ((background >>> 16) * 299 +
      ((background >>> 8) & 255) * 587 +
      (background & 255) * 114) /
    1000
  return {
    ...options.typography,
    ligatures: options.ligatures,
    cursorShape: options.cursorDefaults.shape,
    cursorBlink: options.cursorDefaults.blink,
    appearance: brightness < 128 ? 'dark' : 'light',
    colors,
  }
}
