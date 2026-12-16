import { ClipboardItem, clipboard, type Clipboard } from 'electron'

const RESTORABLE_TYPES = [
  'text/plain',
  'text/html',
  'text/rtf',
  'image/png',
  'electron application/bookmark',
] as const

/** Snapshot standard clipboard payloads for smoke cleanup without touching raw OS aliases. */
export async function captureClipboardRestore(
  target: Clipboard = clipboard,
): Promise<() => Promise<void>> {
  const items = await target.read()
  const entries: Record<string, Blob | Electron.ClipboardBookmark>[] = []
  for (const item of items) {
    const record: Record<string, Blob | Electron.ClipboardBookmark> = {}
    for (const type of RESTORABLE_TYPES) {
      if (!item.types.includes(type)) continue
      try {
        record[type] = await item.getType(type)
      } catch {
        // Ignore formats that became unreadable between read() and getType().
      }
    }
    if (Object.keys(record).length > 0) entries.push(record)
  }
  return async () => {
    target.clear()
    if (entries.length > 0) {
      await target.write(entries.map((record) => new ClipboardItem(record)))
    }
  }
}
