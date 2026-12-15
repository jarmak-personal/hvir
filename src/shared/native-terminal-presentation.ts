/** Main-issued presentation authority. No process-local resource appears here. */
export interface NativeTerminalViewGrant {
  readonly viewId: string
  readonly attachment: number
  readonly nativeEpoch: string
  readonly geometrySerial: number
  readonly width: number
  readonly height: number
  readonly backingScale: number
}
/** Refit resource identity; never permission to draw or accept input. */
export type NativeTerminalCanvasRefit = Pick<
  NativeTerminalViewGrant,
  'attachment' | 'nativeEpoch'
>
export interface NativeTerminalPresentedFrame {
  readonly nativeTerminal: NativeTerminalViewGrant
  /** Screen sampled with this native snapshot; not historic text authority. */
  readonly screen: 0 | 1
  readonly origin: number
  readonly colorSpace: number
}
export interface NativeTerminalPixelFrame extends NativeTerminalPresentedFrame {
  readonly bytes: Uint8Array
  readonly stride: number
  /** Compatibility-only RGBA straight alpha, normalized top-left off UI loops. */
  readonly premultiplied: false
}
export type NativeTerminalPresentationMode =
  'native-gpu' | 'native-pixels' | 'unavailable'
export interface NativeTerminalPresentationStatus {
  readonly viewId: string
  readonly mode: NativeTerminalPresentationMode
  readonly producerDriven?: true
  readonly reason?:
    | 'import-unavailable'
    | 'renderer-lost'
    | 'native-lost'
    | 'pixel-bound'
    | 'geometry-failed'
}
export type NativeTerminalPresentationAcknowledgement =
  | {
      readonly kind: 'pixels'
      readonly ticket: string
      readonly accepted: boolean
      readonly discarded?: 'local-ineligible'
      readonly grant?: NativeTerminalViewGrant
    }
  | { readonly kind: 'renderer-failure'; readonly grant: NativeTerminalViewGrant }
  | {
      readonly kind: 'drawn'
      readonly grant: NativeTerminalViewGrant
      readonly screen: 0 | 1
    }
/** Packed image arithmetic follows the existing maximum backing extent. Actual
 * terminal grants still require32..8192; tiny images remain valid for normalization. */
export function nativeTerminalPackedPixelLayout(
  width: number,
  height: number,
): { stride: number; byteLength: number } | undefined {
  if (
    ![width, height].every(
      (value) => Number.isInteger(value) && value >= 1 && value <= 8192,
    )
  )
    return
  const stride = width * 4,
    byteLength = stride * height
  if (!Number.isSafeInteger(stride) || !Number.isSafeInteger(byteLength)) return
  return { stride, byteLength }
}

export const NATIVE_TERMINAL_PRESENTATION = {
  grantChannel: 'native-terminal:presentation-grant',
  pixelsChannel: 'native-terminal:presentation-pixels',
  statusChannel: 'native-terminal:presentation-status',
  acknowledgementChannel: 'native-terminal:presentation-ack',
  maximumViews: 32,
  gpuFrameHintIntervalMs: 8,
  gpuFrameHintWaitMs: 12,
  gpuFallbackPollIntervalMs: 48,
  compatibilityIntervalMs: 67,
} as const

/** Trusted renderer registers a mount; only a matching main grant permits drawing. */
export interface NativeTerminalPresentationApi {
  mount(viewId: string, elementId: string): void
  unmount(viewId: string): void
  /** Local readiness can withdraw authority; only a newer main grant restores it. */
  setEligible(viewId: string, eligible: boolean): void
  onStatus(listener: (status: NativeTerminalPresentationStatus) => void): () => void
}
export function validNativeTerminalScale(value: number): boolean {
  return Number.isFinite(value) && value >= 1 && value <= 4
}
export function validNativeTerminalViewGrant(
  value: unknown,
): value is NativeTerminalViewGrant {
  if (!value || typeof value !== 'object') return false
  const g = value as NativeTerminalViewGrant
  return (
    typeof g.viewId === 'string' &&
    /^[a-f0-9-]{36}$/.test(g.viewId) &&
    typeof g.nativeEpoch === 'string' &&
    /^[a-f0-9-]{36}$/.test(g.nativeEpoch) &&
    [g.attachment, g.geometrySerial].every((n) => Number.isSafeInteger(n) && n > 0) &&
    [g.width, g.height].every((n) => Number.isInteger(n) && n >= 32 && n <= 8192) &&
    validNativeTerminalScale(g.backingScale)
  )
}
export function sameNativeTerminalView(
  a: NativeTerminalViewGrant,
  b: NativeTerminalViewGrant,
): boolean {
  return (
    a.viewId === b.viewId &&
    a.attachment === b.attachment &&
    a.nativeEpoch === b.nativeEpoch &&
    a.geometrySerial === b.geometrySerial &&
    a.width === b.width &&
    a.height === b.height &&
    a.backingScale === b.backingScale
  )
}
