import { clipboard, nativeImage } from 'electron'

import type { WorkbenchRuntime } from '../workbench-runtime'
import {
  REMOTE_IMAGE_PASTE_MAX_BYTES,
  REMOTE_IMAGE_PASTE_MAX_DIMENSION,
  REMOTE_IMAGE_PASTE_MAX_PIXELS,
  type ClipboardPng,
  type ClipboardPngSource,
  RemoteImagePasteCoordinator,
  type RemoteImagePasteCoordinatorOptions,
} from './remote-image-paste'

export interface ClipboardImageReader {
  read(): Promise<readonly Pick<Electron.ClipboardItem, 'types' | 'getType'>[]>
}

/** Reads the application host clipboard only when called for an explicit gesture. */
export class ElectronClipboardPngSource implements ClipboardPngSource {
  constructor(
    private readonly source: ClipboardImageReader = clipboard,
    private readonly decodeImage: (buffer: Buffer) => Electron.NativeImage = (buffer) =>
      nativeImage.createFromBuffer(buffer),
  ) {}

  async read(): Promise<ClipboardPng | 'too-large' | undefined> {
    const items = await this.source.read()
    const item = items.find((candidate) => candidate.types.includes('image/png'))
    if (!item) return undefined
    const blob = await item.getType('image/png')
    if (blob.size === 0) return undefined
    if (blob.size > REMOTE_IMAGE_PASTE_MAX_BYTES) return 'too-large'
    const raw = Buffer.from(await blob.arrayBuffer())
    if (raw.byteLength === 0) return undefined
    if (raw.byteLength > REMOTE_IMAGE_PASTE_MAX_BYTES) return 'too-large'
    const image = this.decodeImage(raw)
    if (image.isEmpty()) return undefined
    const { width, height } = image.getSize(1)
    if (
      width < 1 ||
      height < 1 ||
      width > REMOTE_IMAGE_PASTE_MAX_DIMENSION ||
      height > REMOTE_IMAGE_PASTE_MAX_DIMENSION ||
      width * height > REMOTE_IMAGE_PASTE_MAX_PIXELS
    ) {
      return 'too-large'
    }
    const bytes = image.toPNG()
    return bytes.byteLength > REMOTE_IMAGE_PASTE_MAX_BYTES
      ? 'too-large'
      : { width, height, bytes }
  }
}

export function createElectronRemoteImagePasteCoordinator(
  options: Omit<RemoteImagePasteCoordinatorOptions, 'clipboard'>,
): RemoteImagePasteCoordinator {
  return new RemoteImagePasteCoordinator({
    ...options,
    clipboard: new ElectronClipboardPngSource(),
  })
}

export function installRemoteImagePaste(
  runtime: Pick<WorkbenchRuntime, 'own'>,
  options: Omit<RemoteImagePasteCoordinatorOptions, 'clipboard'>,
): RemoteImagePasteCoordinator {
  return runtime.own(
    'remote image paste coordinator',
    createElectronRemoteImagePasteCoordinator(options),
    (coordinator) => coordinator.dispose(),
  )
}
