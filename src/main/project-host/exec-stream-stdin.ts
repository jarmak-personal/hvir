import { MAX_EXEC_STREAM_WRITE_BYTES } from './project-host'

export interface ExecStreamStdinTarget {
  write(data: string, callback: (error?: Error | null) => void): unknown
  end(data: string | undefined, callback: (error?: Error | null) => void): unknown
}

export interface ExecStreamStdinController {
  assertWritable(data?: string): void
  write(target: ExecStreamStdinTarget, data: string): Promise<void>
  end(target: ExecStreamStdinTarget, data?: string): Promise<void>
  close(reason: unknown): void
  dispose(reason: unknown): void
}

/**
 * Shared settle-once stdin lifecycle for LocalHost and SshHost exec streams.
 *
 * Ensures pending write/end operations reject exactly once when the underlying
 * pipe or SSH channel fails, closes, or is disposed.
 */
export function createExecStreamStdin(keepStdinOpen: boolean): ExecStreamStdinController {
  let stdinOpen = keepStdinOpen
  let disposed = false
  const pending = new Set<(error: Error) => void>()

  const assertWritable = (data?: string): void => {
    if (disposed) throw new Error('Exec stream is disposed')
    if (!stdinOpen) throw new Error('Exec stream stdin is not open')
    if (
      data !== undefined &&
      Buffer.byteLength(data, 'utf8') > MAX_EXEC_STREAM_WRITE_BYTES
    ) {
      throw new Error(
        `Exec stream write exceeds ${MAX_EXEC_STREAM_WRITE_BYTES} byte limit`,
      )
    }
  }

  const failPending = (reason: unknown): void => {
    stdinOpen = false
    const error = asError(reason)
    for (const fail of [...pending]) fail(error)
  }

  const submit = (
    operation: (done: (error?: Error | null) => void) => void,
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      let settled = false
      const settle = (error?: Error | null): void => {
        if (settled) return
        settled = true
        pending.delete(fail)
        if (error) {
          stdinOpen = false
          reject(error)
        } else {
          resolve()
        }
      }
      const fail = (error: Error): void => settle(error)
      pending.add(fail)
      try {
        operation(settle)
      } catch (error) {
        settle(asError(error))
      }
    })

  return {
    assertWritable,
    write(target, data) {
      try {
        assertWritable(data)
      } catch (error) {
        return Promise.reject(asError(error))
      }
      return submit((done) => target.write(data, done))
    },
    end(target, data) {
      try {
        assertWritable(data)
      } catch (error) {
        return Promise.reject(asError(error))
      }
      stdinOpen = false
      return submit((done) => target.end(data, done))
    },
    close(reason) {
      failPending(reason)
    },
    dispose(reason) {
      disposed = true
      failPending(reason)
    },
  }
}

function asError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason))
}
