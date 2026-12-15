import { validNativeTerminalAppearance } from '../shared/native-terminal-appearance'
import { drainNativeTerminalEffects } from './native-terminal-effects'
import {
  validNativeTerminalQueryOperation,
  type NativeTerminalQueryOperation,
} from '../shared/native-terminal-query-operations'
import type { NativeQueryEngineResult } from './native-terminal-query'
/** One real caller thread. This entry never imports Electron or project capabilities. */
import { isMarkedAsUntransferable, parentPort, workerData } from 'node:worker_threads'
import engine, { type Host } from '@hvir/native-terminal/engine'
import { normalizeNativeTerminalPixels } from './native-terminal-pixels'
import { nativeTerminalPackedPixelLayout } from '../shared/native-terminal-presentation'
import {
  validNativeTerminalLinuxOptions,
  validNativeTerminalExportMode,
} from '../shared/native-terminal-linux'
import type { NativeTerminalWorkerOptions } from '../shared/native-terminal'
import {
  validNativeTerminalSelectionContext,
  validNativeTerminalSelectionOperation,
} from '../shared/native-terminal-selection'

if (!parentPort) throw new Error('Native terminal engine requires its owner worker')
const options = workerData as Pick<NativeTerminalWorkerOptions, 'library' | 'linux'>
if (
  options.linux !== undefined &&
  (process.platform !== 'linux' || !validNativeTerminalLinuxOptions(options.linux))
)
  throw new Error('native-linux-config-invalid')
const opened = options.linux
  ? engine.open(options.library, {
      ...(options.linux.device.kind === 'drm-render-node'
        ? { renderNode: options.linux.device.node.path }
        : {}),
      presentationMode: options.linux.presentationMode,
    })
  : engine.open(options.library)
if (opened.result || !opened.host) throw new Error(`native-open:${opened.result}`)
const host: Host = opened.host
const frameNotifications =
  options.linux?.presentationMode === 'auto' &&
  engine.subscribeFrameReady?.(host, () => parentPort?.postMessage({ kind: 'frame-ready' }))
    ?.result === 0
parentPort.postMessage({
  kind: 'ready',
  ...(frameNotifications ? { frameNotifications: true } : {}),
})
parentPort.on(
  'message',
  (request: { id: number; operation: string; args: unknown[] }) => {
    try {
      const { operation, args } = request
      let value: unknown
      let pixelsTransfer: ArrayBuffer | undefined
      switch (operation) {
        case 'query':
          value = invokeNativeQueryEngine(host, BigInt(String(args[0])), args[1])
          break
        case 'create':
          value = engine.createBegin(host, Number(args[0]), Number(args[1]))
          break
        case 'feed':
          value = engine.feed(
            host,
            BigInt(String(args[0])),
            BigInt(String(args[1])),
            args[2] as Uint8Array,
          )
          break
        case 'appearance':
          if (!validNativeTerminalAppearance(args[2]))
            throw new Error('native-appearance-invalid')
          value = engine.appearance(
            host,
            BigInt(String(args[0])),
            BigInt(String(args[1])),
            args[2],
          )
          break
        case 'resize':
          value = engine.resize(
            host,
            BigInt(String(args[0])),
            BigInt(String(args[1])),
            Number(args[2]),
            Number(args[3]),
            args[4] === undefined ? 1 : Number(args[4]),
          )
          break
        case 'key':
          value = engine.key(
            host,
            BigInt(String(args[0])),
            Number(args[1]),
            Number(args[2]),
            Number(args[3]),
            String(args[4]),
            65536,
          )
          break
        case 'input': {
          const selectionContext = args[4]
          if (
            selectionContext !== undefined &&
            !validNativeTerminalSelectionContext(selectionContext)
          )
            throw new Error('native-selection-context-invalid')
          const id = BigInt(String(args[0]))
          let input: ReturnType<typeof engine.input>
          try {
            input = engine.input(
              host,
              id,
              args[1] as Parameters<typeof engine.input>[2],
              args[2] === true,
              args[3] as Parameters<typeof engine.input>[4],
              selectionContext && {
                screen: selectionContext.screen,
                geometrySerial: BigInt(selectionContext.geometrySerial),
              },
            )
          } catch (error) {
            // This reserved NAPI code is emitted only by input_text's allocation
            // before the facade is called. Do not extend this catch to cloning.
            if (
              !(error instanceof Error) ||
              !('code' in error) ||
              error.code !== 'HVIR_INPUT_ALLOCATION_UNSENT'
            )
              throw error
            value = { result: 7, requestedMutation: 0n, capacity: 0 }
            break
          }
          value = input
          const requested = input.requestedMutation
          if (input.result === 0 && requested !== undefined && requested > 0n) {
            const observed = engine.inspect(host, id)
            const status = observed.status
            // Reuse the same instance's applied fence when it is already available.
            if (
              observed.result === 0 &&
              status?.inputFailure === 0 &&
              status.ioAppliedMutation >= requested
            )
              value = { ...input, appliedMutation: requested }
          }
          break
        }
        case 'selection': {
          const operation = args[1]
          if (!validNativeTerminalSelectionOperation(operation))
            throw new Error('native-selection-command-invalid')
          const id = BigInt(String(args[0]))
          switch (operation.kind) {
            case 'command':
              value = engine.selection(host, id, operation.action, {
                screen: operation.context.screen,
                geometrySerial: BigInt(operation.context.geometrySerial),
              })
              break
            case 'begin':
              value = engine.extractBegin(host, id, BigInt(operation.selectionSerial), {
                screen: operation.context.screen,
                geometrySerial: BigInt(operation.context.geometrySerial),
              })
              break
            case 'next':
              value = engine.extractNext(host, id, BigInt(operation.cursor))
              break
            case 'finish':
              value = engine.extractFinish(host, id, BigInt(operation.cursor))
              break
            case 'close':
              value = engine.extractClose(host, id, BigInt(operation.cursor))
              break
            case 'link-row-begin': {
              const result = engine.linkRowBegin(host, id, {
                ...operation.query,
                geometrySerial: BigInt(operation.query.geometrySerial),
              })
              value = result.link
                ? {
                    ...result,
                    link: {
                      ...result.link,
                      uri: new TextDecoder('utf-8', { fatal: true }).decode(
                        result.link.uri,
                      ),
                    },
                  }
                : result
              break
            }
          }
          break
        }
        case 'visibility':
          value = engine.visibility(host, BigInt(String(args[0])), args[1] === true)
          break
        case 'presentation-mode':
          if (!validNativeTerminalExportMode(args[1]))
            throw new Error('native-mode-invalid')
          value = engine.presentationMode(
            host,
            BigInt(String(args[0])),
            args[1] === 'pixels' ? 1 : 0,
          )
          break
        case 'renderer-info':
          value = engine.rendererInfo(host, BigInt(String(args[0])))
          break
        case 'pixels': {
          const layout = nativeTerminalPackedPixelLayout(Number(args[3]), Number(args[4]))
          if (!layout) throw new Error('native-pixel-format')
          const copied = engine.copyFrame(
            host,
            BigInt(String(args[0])),
            BigInt(String(args[1])),
            layout.byteLength,
          )
          if (!copied.result) {
            const data = copied.data
            if (
              !(data instanceof Uint8Array) ||
              !(data.buffer instanceof ArrayBuffer) ||
              isMarkedAsUntransferable(data.buffer) ||
              data.byteOffset !== 0 ||
              data.byteLength !== data.buffer.byteLength ||
              data.byteLength !== layout.byteLength ||
              copied.stride !== layout.stride
            )
              throw new Error('native-pixel-format')
            normalizeNativeTerminalPixels(data, layout.stride, Number(args[2]))
            pixelsTransfer = data.buffer
          }
          value = copied
          break
        }
        case 'inspect':
          value = engine.inspect(host, BigInt(String(args[0])))
          break
        case 'read':
          value = engine.read(host, BigInt(String(args[0])), 65536)
          break
        case 'drain':
          value = engine.drain(host, BigInt(String(args[0])), 65536)
          break
        case 'effects':
          value = drainNativeTerminalEffects(() =>
            engine.event(host, BigInt(String(args[0]))),
          )
          break
        case 'link': {
          const query =
            args[1] as import('../shared/native-terminal-link').NativeTerminalLinkQuery
          const result = engine.link(host, BigInt(String(args[0])), {
            ...query,
            expectedSequence: BigInt(query.expectedSequence),
            expectedMutation: BigInt(query.expectedMutation),
            expectedGeometrySerial: BigInt(query.expectedGeometrySerial),
          })
          value =
            result.result === 6
              ? { result: 0, unavailable: 6 }
              : result.link
                ? {
                    result: result.result,
                    link: {
                      ...result.link,
                      uri: new TextDecoder('utf-8', { fatal: true }).decode(
                        result.link.uri,
                      ),
                    },
                  }
                : { result: result.result }
          break
        }
        case 'frame':
          value = engine.takeFrame(host, BigInt(String(args[0])))
          break
        case 'release':
          value = engine.releaseFrame(
            host,
            BigInt(String(args[0])),
            BigInt(String(args[1])),
          )
          break
        case 'retire-frame-begin':
          value = engine.retireFrameBegin(
            host,
            BigInt(String(args[0])),
            BigInt(String(args[1])),
          )
          break
        case 'retire-frame-status': {
          const retired = engine.retireFrameStatus(
            host,
            BigInt(String(args[0])),
            BigInt(String(args[1])),
            BigInt(String(args[2])),
          )
          value = { result: retired.result, retirementStatus: retired.status }
          break
        }
        case 'destroy':
          value = engine.destroy(host, BigInt(String(args[0])))
          break
        case 'close':
          value = engine.close(host)
          break
        default:
          throw new Error('Unknown native terminal operation')
      }
      if (pixelsTransfer)
        parentPort?.postMessage({ id: request.id, value }, [pixelsTransfer])
      else parentPort?.postMessage({ id: request.id, value })
    } catch {
      // Allocation may fail after native mutation. Never pretend the job was unapplied.
      parentPort?.postMessage({ id: request.id, fatal: true })
      process.exitCode = 1
      parentPort?.close()
    }
  },
)

/** The existing designated native caller owns every borrowed result and physical cursor. */
function invokeNativeQueryEngine(
  host: Host,
  id: bigint,
  value: unknown,
): NativeQueryEngineResult {
  if (!validNativeTerminalQueryOperation(value))
    throw new Error('native-query-operation-invalid')
  const operation: NativeTerminalQueryOperation = value
  const context =
    'context' in operation
      ? {
          screen: operation.context.screen,
          geometrySerial: BigInt(operation.context.geometrySerial),
        }
      : undefined
  switch (operation.kind) {
    case 'query-context':
      return engine.queryContext(host, id)
    case 'query-begin':
      return engine.queryBegin(host, id, operation.text, operation.caseSensitive)
    case 'query-step':
      return engine.queryStep(host, id, BigInt(operation.query))
    case 'query-page':
      return engine.queryPage(
        host,
        id,
        BigInt(operation.query),
        BigInt(operation.revision),
        operation.offset,
        operation.capacity,
      )
    case 'query-close':
      return engine.queryClose(host, id, BigInt(operation.query))
    case 'query-clear-reveal':
      return engine.queryClearReveal(host, id, BigInt(operation.query))
    case 'resolve-begin':
      return engine.queryResolveBegin(
        host,
        id,
        BigInt(operation.query),
        BigInt(operation.occurrence),
        operation.reveal,
        context!,
      )
    case 'range-begin': {
      const source = operation.source
      const range =
        source.kind === 'match'
          ? {
              kind: 'match' as const,
              query: BigInt(source.query),
              occurrence: BigInt(source.occurrence),
            }
          : {
              kind: 'semantic' as const,
              start: BigInt(source.start),
              ...(source.end === undefined ? {} : { end: BigInt(source.end) }),
            }
      return engine.rangeBegin(host, id, range, context!)
    }
    case 'boundary-resolve-begin':
      return engine.semanticBoundaryResolveBegin(
        host,
        id,
        BigInt(operation.boundary),
        operation.reveal,
        context!,
      )
    case 'boundary-close':
      return engine.semanticBoundaryClose(host, id, BigInt(operation.boundary))
    case 'next':
      return engine.extractNext(host, id, BigInt(operation.cursor))
    case 'finish':
      return engine.extractFinish(host, id, BigInt(operation.cursor))
    case 'close':
      return engine.extractClose(host, id, BigInt(operation.cursor))
  }
}
