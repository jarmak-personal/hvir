/**
 * Pure bounded hydration payload formatting for persistent SSH attachment
 * into a fresh native libghostty terminal state (ADR-098).
 */

export const NATIVE_HYDRATION_MAX_BYTES = 1024 * 1024
export const NATIVE_HYDRATION_MAX_TITLE_CHARS = 512

export interface NativeTerminalHydrationInput {
  readonly scrollback: string
  readonly rows: number
  readonly title?: string
}

/**
 * Formats bounded normal-screen scrollback so it scrolls strictly above the
 * initial viewport before live `tmux attach-session` emits `\x1b[H\x1b[2J`,
 * then seeds the latest remote pane title through a sanitized OSC 2 sequence.
 */
export function formatPersistentHydrationPayload(
  input: NativeTerminalHydrationInput,
): string {
  const parts: string[] = []
  if (input.scrollback.length > 0) {
    const trimmedTrailingLine = stripSingleTrailingNewline(input.scrollback)
    const normalizedLines = normalizeLfToCrLf(trimmedTrailingLine)
    const boundedScrollback = boundHydrationScrollback(normalizedLines)
    if (boundedScrollback.length > 0) {
      const safeRows = clampRows(input.rows)
      // Terminate any truncated string escape and reset SGR before scrolling
      // every hydrated line above the visible viewport.
      parts.push(boundedScrollback, '\x1b\\\x1b[0m', '\r\n'.repeat(safeRows), '\x1b[H')
    }
  }
  const cleanTitle = sanitizeOscTitle(input.title)
  if (cleanTitle.length > 0) {
    parts.push(`\x1b]2;${cleanTitle}\x07`)
  }
  return parts.join('')
}

export function sanitizeOscTitle(title: string | undefined): string {
  if (!title) return ''
  let sanitized = ''
  for (const ch of title) {
    const code = ch.charCodeAt(0)
    if (code <= 0x1f || code === 0x7f) continue
    sanitized += ch
    if (sanitized.length >= NATIVE_HYDRATION_MAX_TITLE_CHARS) break
  }
  return sanitized.trim()
}

function clampRows(rows: number): number {
  if (!Number.isInteger(rows) || rows < 1) return 24
  return Math.min(rows, 1000)
}

function stripSingleTrailingNewline(value: string): string {
  if (value.endsWith('\r\n')) return value.slice(0, -2)
  if (value.endsWith('\n')) return value.slice(0, -1)
  return value
}

function normalizeLfToCrLf(value: string): string {
  return value.replace(/\r?\n/g, '\r\n')
}

function boundHydrationScrollback(text: string): string {
  if (!text) return ''
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= NATIVE_HYDRATION_MAX_BYTES) return text
  let start = buf.length - NATIVE_HYDRATION_MAX_BYTES
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++
  const sliced = buf.subarray(start).toString('utf8')
  const firstNewline = sliced.indexOf('\n')
  if (firstNewline >= 0 && firstNewline + 1 < sliced.length) {
    return sliced.slice(firstNewline + 1)
  }
  return sliced
}
