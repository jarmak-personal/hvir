import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

const GRACEFUL_EXIT_MS = 10_000
const FORCE_EXIT_MS = 1_000

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    return false
  }
}

async function waitForGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs
  while (signalGroup(pid, 0)) {
    if (performance.now() >= deadline) return false
    await delay(25)
  }
  return true
}

async function stopGroup(pid: number, signal: NodeJS.Signals): Promise<void> {
  if (!signalGroup(pid, signal) || (await waitForGroupExit(pid, GRACEFUL_EXIT_MS))) return
  if (!signalGroup(pid, 'SIGKILL') || (await waitForGroupExit(pid, FORCE_EXIT_MS))) return
  throw new Error('native-development: process group survived SIGKILL')
}

/** Own the detached group until the tool and its descendants have settled. */
export async function runDevelopmentProcess(
  args: readonly string[],
  cwd: string,
  env = process.env,
): Promise<void> {
  const child = spawn(process.execPath, [...args], {
    cwd,
    env,
    stdio: 'inherit',
    detached: true,
  })
  const pid = child.pid
  let interrupted = false
  let groupStop: Promise<void> | undefined
  let rejectLeader: (reason: unknown) => void = () => undefined
  const leader = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      rejectLeader = reject
      child.once('error', reject)
      child.once('exit', (code, signal) => resolve({ code, signal }))
    },
  )
  const interrupt = (signal: NodeJS.Signals) => {
    if (interrupted || pid === undefined) return
    interrupted = true
    groupStop ??= stopGroup(pid, signal)
    void groupStop.catch(rejectLeader)
  }
  const sigint = () => interrupt('SIGINT')
  const sigterm = () => interrupt('SIGTERM')
  const exit = () => {
    if (pid === undefined) return
    try {
      signalGroup(pid, 'SIGTERM')
    } catch {
      // This final synchronous hook cannot wait or surface cleanup errors.
    }
  }
  process.on('SIGINT', sigint)
  process.on('SIGTERM', sigterm)
  process.on('SIGHUP', sigterm)
  process.on('exit', exit)
  try {
    const { code, signal } = await leader
    // The leader can exit first, with compiler or Electron children still running.
    if (pid !== undefined) {
      groupStop ??= stopGroup(pid, 'SIGTERM')
      await groupStop
    }
    if (code !== 0 || signal || interrupted)
      throw new Error(`native-development: child failed (${signal ?? code})`)
  } finally {
    process.off('SIGINT', sigint)
    process.off('SIGTERM', sigterm)
    process.off('SIGHUP', sigterm)
    process.off('exit', exit)
  }
}
