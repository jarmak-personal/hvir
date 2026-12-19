import { clipboard } from 'electron'

import { normalizeClipboardMime, osClipboardFormat } from '../electron-clipboard-format'
import {
  MAX_CLIPBOARD_FILE_LIST_BYTES,
  readClipboardFileList,
  type ClipboardFileListFormat,
  type ClipboardFileListSource,
} from './clipboard-file-list'

export { osClipboardFormat } from '../electron-clipboard-format'

export interface ClipboardItemReader {
  read(): Promise<readonly Pick<Electron.ClipboardItem, 'types' | 'getType'>[]>
}

/** Electron edge read only by the explicit Files paste command. */
export class ElectronClipboardFileSource {
  constructor(private readonly source: ClipboardItemReader = clipboard) {}

  async readPaths(
    platform: NodeJS.Platform = process.platform,
  ): Promise<readonly string[]> {
    const items = await this.source.read()
    const buffers = new Map<ClipboardFileListFormat, Uint8Array>()
    const available = new Set<string>()
    const formats: readonly ClipboardFileListFormat[] =
      platform === 'darwin'
        ? ['NSFilenamesPboardType', 'public.file-url']
        : platform === 'linux'
          ? ['text/uri-list']
          : []

    for (const format of formats) {
      const match = findClipboardFormat(items, format, platform)
      if (!match) continue
      available.add(format)
      let bytes: Uint8Array
      try {
        const blob = await match.item.getType(match.type)
        if (!(blob instanceof Blob)) continue
        if (blob.size > MAX_CLIPBOARD_FILE_LIST_BYTES) {
          throw new Error('The clipboard file list exceeds the 1 MiB limit')
        }
        bytes = new Uint8Array(await blob.arrayBuffer())
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === 'The clipboard file list exceeds the 1 MiB limit'
        ) {
          throw error
        }
        continue
      }
      buffers.set(format, bytes)
    }

    const snapshot: ClipboardFileListSource = {
      availableFormats: () => [...available],
      readBuffer: (format) => buffers.get(format) ?? new Uint8Array(),
    }
    return readClipboardFileList(snapshot, platform)
  }
}

function findClipboardFormat(
  items: readonly Pick<Electron.ClipboardItem, 'types' | 'getType'>[],
  format: ClipboardFileListFormat,
  platform: NodeJS.Platform,
): { item: Pick<Electron.ClipboardItem, 'types' | 'getType'>; type: string } | undefined {
  const candidates =
    format === 'NSFilenamesPboardType'
      ? [osClipboardFormat('NSFilenamesPboardType'), 'NSFilenamesPboardType']
      : format === 'public.file-url'
        ? [
            osClipboardFormat('public.file-url'),
            'public.file-url',
            ...(platform === 'darwin' ? ['text/uri-list'] : []),
          ]
        : ['text/uri-list', osClipboardFormat('text/uri-list')]

  for (const candidate of candidates) {
    for (const item of items) {
      const exact = item.types.find((type) => type === candidate)
      if (exact) return { item, type: exact }
    }
  }

  if (format === 'text/uri-list') {
    for (const item of items) {
      const parameterized = item.types.find(
        (type) => normalizeClipboardMime(type) === 'text/uri-list',
      )
      if (parameterized) return { item, type: parameterized }
    }
  }
  return undefined
}
