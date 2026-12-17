import { fileURLToPath } from 'node:url'

import { clipboard } from 'electron'

import { terminalClipboardFilePastePath } from '../../shared'

export const GNOME_COPIED_FILES_FORMAT = 'x-special/gnome-copied-files'
export const URI_LIST_FORMAT = 'text/uri-list'
export const MAX_NATIVE_FILE_CLIPBOARD_BYTES = 64 * 1024

export const electronSystemClipboard = {
  writeText: (text: string): void => {
    void clipboard.writeText(text).catch(() => {})
  },
}

export interface NativeFileClipboardSource {
  read(): Promise<readonly Pick<Electron.ClipboardItem, 'types' | 'getType'>[]>
}

/** Read one local file path from Linux file-manager clipboard formats. */
export class ElectronClipboardFilePaste {
  constructor(
    private readonly source: NativeFileClipboardSource = clipboard,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  async read(): Promise<string | undefined> {
    if (this.platform !== 'linux') return undefined

    const items = await this.source.read()
    const gnomeFormat = findClipboardEntry(items, (type) => {
      const lower = type.toLowerCase()
      return (
        lower === GNOME_COPIED_FILES_FORMAT ||
        extractOsClipboardFormat(type)?.toLowerCase() === GNOME_COPIED_FILES_FORMAT
      )
    })
    if (gnomeFormat) {
      const gnomePath = await this.readFormat(gnomeFormat.item, gnomeFormat.type, 'gnome')
      if (gnomePath !== undefined) return gnomePath ?? undefined
    }

    const uriListFormat = findClipboardEntry(items, (type) => {
      const lower = type.toLowerCase()
      const raw = extractOsClipboardFormat(type)?.toLowerCase()
      return (
        lower.split(';', 1)[0] === URI_LIST_FORMAT ||
        raw?.split(';', 1)[0] === URI_LIST_FORMAT
      )
    })
    return uriListFormat
      ? ((await this.readFormat(uriListFormat.item, uriListFormat.type, 'uri-list')) ??
          undefined)
      : undefined
  }

  private async readFormat(
    item: Pick<Electron.ClipboardItem, 'types' | 'getType'>,
    format: string,
    kind: 'gnome' | 'uri-list',
  ): Promise<string | null | undefined> {
    let bytes: Uint8Array
    try {
      const blob = await item.getType(format)
      if (!(blob instanceof Blob)) return undefined
      if (blob.size === 0) return undefined
      if (blob.size > MAX_NATIVE_FILE_CLIPBOARD_BYTES) return null
      bytes = new Uint8Array(await blob.arrayBuffer())
    } catch {
      return undefined
    }
    if (bytes.byteLength === 0) return undefined
    if (bytes.byteLength > MAX_NATIVE_FILE_CLIPBOARD_BYTES) return null

    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      return terminalPathFromFileClipboardText(text, kind) ?? null
    } catch {
      return null
    }
  }
}

function findClipboardEntry(
  items: readonly Pick<Electron.ClipboardItem, 'types' | 'getType'>[],
  predicate: (type: string) => boolean,
): { item: Pick<Electron.ClipboardItem, 'types' | 'getType'>; type: string } | undefined {
  for (const item of items) {
    const type = item.types.find(predicate)
    if (type) return { item, type }
  }
  return undefined
}

function extractOsClipboardFormat(type: string): string | undefined {
  const match = /^electron application\/osclipboard;format="(.+)"$/iu.exec(type)
  return match?.[1]
}

export function terminalPathFromFileClipboardText(
  text: string,
  kind: 'gnome' | 'uri-list',
): string | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))

  const uriLines = kind === 'gnome' ? gnomeUriLines(lines) : lines
  if (!uriLines || uriLines.length !== 1) return undefined

  try {
    const url = new URL(uriLines[0]!)
    if (url.protocol !== 'file:' || url.search || url.hash) return undefined
    return terminalClipboardFilePastePath(fileURLToPath(url))
  } catch {
    return undefined
  }
}

function gnomeUriLines(lines: readonly string[]): readonly string[] | undefined {
  const operation = lines[0]?.toLowerCase()
  if (operation !== 'copy' && operation !== 'cut') return undefined
  return lines.slice(1)
}
