import type { NativeTerminalHost } from '../../src/main/terminal/native-terminal-host'

/** The presentation fixtures emit no reply requests and own no PTY or effect policy. */
export function feedPresentationProbeOutput(
  host: NativeTerminalHost,
  handle: string,
  instanceId: string,
  bytes: Uint8Array,
): Promise<void> {
  return host.feed(handle, instanceId, bytes, async () => {
    await host.drainEffectsProducer(handle, instanceId)
  })
}
