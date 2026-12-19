const OS_CLIPBOARD_FORMAT_PATTERN = /^electron application\/osclipboard;format="(.+)"$/iu

/** Formats a raw OS clipboard identifier using Electron's custom MIME syntax. */
export function osClipboardFormat(format: string): string {
  return `electron application/osclipboard;format=${JSON.stringify(format)}`
}

/** Extracts the raw OS clipboard format from Electron's custom MIME syntax. */
export function extractOsClipboardFormat(type: string): string | undefined {
  const match = OS_CLIPBOARD_FORMAT_PATTERN.exec(type)
  return match?.[1]
}

/** Returns the lowercased base MIME type without optional parameters. */
export function normalizeClipboardMime(type: string): string {
  return type.split(';', 1)[0]!.trim().toLowerCase()
}
