import type { Disposer } from '../../../shared'
import type { TerminalPane, TerminalLinkActivation, TerminalEvent } from './terminal-pane'
import type { TerminalPaneEventCoordinator } from './terminal-pane-event-coordinator'
import { writeClipboardFromOsc } from './terminal-clipboard-write'
/** Applies terminal product effects to the owning runtime. */
export function terminalRuntimeEffectListener(
  events: Pick<TerminalPaneEventCoordinator, 'handle'>,
  ports: { title(title: string): void; bell(): void; live(): boolean },
): (event: TerminalEvent) => void {
  return (event) => {
    const effect = events.handle(event)
    if (effect && 'title' in effect) ports.title(effect.title)
    else if (effect && 'bell' in effect) ports.bell()
    else if (effect && 'clipboardWrite' in effect && ports.live())
      writeClipboardFromOsc(effect.clipboardWrite)
  }
}

/** Native panes already own input and expose only product listeners to the runtime. */
export function paneListeners(
  pane: TerminalPane,
  owner: () => {
    onInput(text: string): void
    onLink(link: TerminalLinkActivation): void
  },
  event: (event: TerminalEvent) => void,
  surface: { canFocus(): boolean },
): Disposer[] {
  return [
    pane.onInput((text) => {
      if (surface.canFocus()) owner().onInput(text)
    }),
    ...(pane.onEffect ? [pane.onEffect(event)] : []),
    ...(pane.onLink ? [pane.onLink((link) => owner().onLink(link))] : []),
  ]
}
