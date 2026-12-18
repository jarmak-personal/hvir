/**
 * Bounded streaming tail collector for atomic tmux metadata + scrollback capture
 * + refresh-client acknowledgement (ADR-098).
 *
 * Retains only the newest `<= 1 MiB` UTF-8 tail in memory while allowing the
 * single-turn tmux control command to finish and deliver `HVIR_REFRESH_DONE`.
 */

import {
  PERSISTENT_TERMINAL_CAPTURE_MAX_BYTES,
  PERSISTENT_TERMINAL_CAPTURE_MAX_LINES,
  type PersistentTerminalSessionMetadata,
} from './persistent-terminal-port'
import type { ExecStreamHandle } from './project-host'
import { abortError } from './ssh-abort'
import {
  CAPTURE_BEGIN_MARKER,
  META_LINE_PREFIX,
  REFRESH_DONE_MARKER,
  TMUX_FIELD_SEP,
} from './ssh-tmux-commands'
import {
  boundCapturedScrollback,
  parseAtomicCaptureOutput,
  parseMetadataFields,
  type ParsedAtomicCapture,
} from './ssh-tmux-parsers'

const MAX_HEADER_BYTES = 16 * 1024
const REFRESH_SENTINEL_SLACK_BYTES = 128
const MAX_CAPTURE_WIRE_BYTES = 16 * 1024 * 1024
const TAIL_BUFFER_LIMIT_BYTES =
  PERSISTENT_TERMINAL_CAPTURE_MAX_BYTES + REFRESH_SENTINEL_SLACK_BYTES

export function collectAtomicCaptureStream(
  stream: ExecStreamHandle,
  opts: {
    readonly signal: AbortSignal
    readonly preHydrationTruncated: boolean
  },
): Promise<ParsedAtomicCapture> {
  if (opts.signal.aborted) {
    stream.dispose()
    return Promise.reject(abortError())
  }
  return new Promise<ParsedAtomicCapture>((resolve, reject) => {
    let settled = false
    let headerPhase = true
    let headerText = ''
    let stderrText = ''
    let metadata: PersistentTerminalSessionMetadata | undefined
    const tailChunks: Buffer[] = []
    let tailBytes = 0
    let tailTruncated = false
    let totalWireBytes = 0
    let wireOverflow = false

    const cleanup = (): void => {
      opts.signal.removeEventListener('abort', onAbort)
      void stopOut()
      void stopErr()
      void stopError()
      void stopExit()
    }
    const finishResolve = (value: ParsedAtomicCapture): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const finishReject = (reason: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(reason)
    }

    const pushTailBytes = (chunk: Buffer): void => {
      if (chunk.length === 0) return
      tailChunks.push(chunk)
      tailBytes += chunk.length
      if (tailBytes > TAIL_BUFFER_LIMIT_BYTES) {
        tailTruncated = true
        let excess = tailBytes - TAIL_BUFFER_LIMIT_BYTES
        while (excess > 0 && tailChunks.length > 0) {
          const first = tailChunks[0]!
          if (first.length <= excess) {
            tailChunks.shift()
            tailBytes -= first.length
            excess -= first.length
          } else {
            tailChunks[0] = first.subarray(excess)
            tailBytes -= excess
            excess = 0
          }
        }
      }
    }

    const onAbort = (): void => {
      stream.dispose()
      finishReject(abortError())
    }

    const stopOut = stream.onStdout((chunk) => {
      if (settled || wireOverflow) return
      const byteLen = Buffer.byteLength(chunk, 'utf8')
      totalWireBytes += byteLen
      if (totalWireBytes > MAX_CAPTURE_WIRE_BYTES) {
        wireOverflow = true
        stream.dispose()
        finishResolve({
          status: 'unavailable',
          reason: 'Remote scrollback capture exceeded wire safety limit.',
        })
        return
      }
      if (!headerPhase) {
        pushTailBytes(Buffer.from(chunk, 'utf8'))
        return
      }
      headerText += chunk
      const metaIndex = headerText.indexOf(META_LINE_PREFIX)
      if (metaIndex >= 0) {
        const metaEnd = headerText.indexOf('\n', metaIndex)
        if (metaEnd >= 0) {
          const afterMeta = headerText.slice(metaEnd + 1)
          const beginSentinel = `${CAPTURE_BEGIN_MARKER}\n`
          if (afterMeta.startsWith(beginSentinel)) {
            const rawMeta = headerText.slice(metaIndex + META_LINE_PREFIX.length, metaEnd)
            const sep = rawMeta.includes(TMUX_FIELD_SEP) ? TMUX_FIELD_SEP : '\t'
            const parsedMeta = parseMetadataFields(rawMeta.split(sep), sep)
            if (parsedMeta) {
              metadata = parsedMeta
              headerPhase = false
              const initialBody = afterMeta.slice(beginSentinel.length)
              headerText = ''
              if (initialBody.length > 0) {
                pushTailBytes(Buffer.from(initialBody, 'utf8'))
              }
              return
            }
          }
        }
      }
      if (Buffer.byteLength(headerText, 'utf8') > MAX_HEADER_BYTES) {
        stream.dispose()
        finishResolve({
          status: 'unavailable',
          reason: 'Remote scrollback capture header exceeded bounds.',
        })
      }
    })

    const stopErr = stream.onStderr((chunk) => {
      if (stderrText.length < 4096) {
        stderrText += chunk.slice(0, 4096 - stderrText.length)
      }
    })

    const stopError = stream.onError((error) => {
      stream.dispose()
      finishReject(error)
    })

    const stopExit = stream.onExit(({ code, signal }) => {
      if (settled) return
      if (headerPhase || !metadata) {
        finishResolve(
          parseAtomicCaptureOutput(
            {
              code,
              signal,
              stdout: headerText,
              stderr: stderrText,
            },
            opts.preHydrationTruncated,
          ),
        )
        return
      }
      const tailBuf = Buffer.concat(tailChunks, tailBytes)
      tailChunks.length = 0
      tailBytes = 0
      let start = 0
      // Skip any leading UTF-8 continuation bytes left after front-dropping older bytes.
      while (start < tailBuf.length && (tailBuf[start]! & 0xc0) === 0x80) start++
      let tailText = tailBuf.subarray(start).toString('utf8')
      const refreshSuffix = `${REFRESH_DONE_MARKER}\n`
      if (tailText.endsWith(refreshSuffix)) {
        tailText = tailText.slice(0, -refreshSuffix.length)
      } else if (tailText.endsWith(REFRESH_DONE_MARKER)) {
        tailText = tailText.slice(0, -REFRESH_DONE_MARKER.length)
      } else {
        finishResolve({
          status: 'unavailable',
          reason: 'Atomic capture ended before refresh-client completed.',
        })
        return
      }
      if (tailTruncated) {
        const firstNewline = tailText.indexOf('\n')
        if (firstNewline >= 0 && firstNewline + 1 < tailText.length) {
          tailText = tailText.slice(firstNewline + 1)
        }
      }
      const bounded = boundCapturedScrollback(
        tailText,
        tailTruncated ||
          opts.preHydrationTruncated ||
          metadata.historySize > PERSISTENT_TERMINAL_CAPTURE_MAX_LINES,
      )
      finishResolve({
        status: 'ok',
        metadata,
        hydration: {
          available: true,
          scrollback: bounded.scrollback,
          historyTruncated: bounded.truncated,
        },
      })
    })

    opts.signal.addEventListener('abort', onAbort, { once: true })
  })
}
