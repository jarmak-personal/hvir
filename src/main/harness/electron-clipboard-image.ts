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

const SUPPORTED_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg'] as const

/** Reads the application host clipboard only when called for an explicit gesture. */
export class ElectronClipboardPngSource implements ClipboardPngSource {
  constructor(
    private readonly source: ClipboardImageReader = clipboard,
    private readonly decodeImage: (buffer: Buffer) => Electron.NativeImage = (buffer) =>
      nativeImage.createFromBuffer(buffer),
  ) {}

  async read(): Promise<ClipboardPng | 'too-large' | undefined> {
    const items = await this.source.read()
    for (const candidate of candidateImageEntries(items)) {
      const blob = await candidate.item.getType(candidate.type)
      if (!(blob instanceof Blob) || blob.size === 0) continue
      if (blob.size > REMOTE_IMAGE_PASTE_MAX_BYTES) return 'too-large'
      const raw = Buffer.from(await blob.arrayBuffer())
      if (raw.byteLength === 0) continue
      if (raw.byteLength > REMOTE_IMAGE_PASTE_MAX_BYTES) return 'too-large'
      const image = this.decodeImage(raw)
      if (image.isEmpty()) continue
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
    return undefined
  }
}

function candidateImageEntries(
  items: readonly Pick<Electron.ClipboardItem, 'types' | 'getType'>[],
): readonly {
  readonly item: Pick<Electron.ClipboardItem, 'types' | 'getType'>
  readonly type: string
}[] {
  const entries: {
    readonly item: Pick<Electron.ClipboardItem, 'types' | 'getType'>
    readonly type: string
  }[] = []
  for (const mime of SUPPORTED_IMAGE_MIME_TYPES) {
    for (const item of items) {
      for (const type of item.types) {
        if (directMime(type) === mime) entries.push({ item, type })
      }
    }
    for (const item of items) {
      for (const type of item.types) {
        if (osClipboardMime(type) === mime) entries.push({ item, type })
      }
    }
  }
  return entries
}

function directMime(type: string): string {
  return type.split(';', 1)[0]!.trim().toLowerCase()
}

function osClipboardMime(type: string): string | undefined {
  const match = /^electron application\/osclipboard;format="(.+)"$/iu.exec(type)
  return match?.[1] ? directMime(match[1]) : undefined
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
