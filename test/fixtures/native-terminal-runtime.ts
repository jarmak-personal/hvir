import { EventEmitter } from 'node:events'
import type { NativeTerminalHostMessage } from '../../src/shared/native-terminal'
import type { Frame, Status } from '@hvir/native-terminal/engine'

export function status(): Status {
  return {
    ioAppliedSequence: 0n,
    ioAppliedMutation: 0n,
    inputFailure: 0,
    appliedSequence: 0n,
    replySequence: 0n,
    queuedReplyBytes: 0,
    failure: 0,
    closing: false,
    rendererHealth: 0,
    presentationFailure: 0,
    frameCopies: 0n,
    geometryFailureSerial: 0n,
    appliedAppearanceSerial: 0n,
    appearanceFailureSerial: 0n,
    geometry: {
      serial: 1n,
      columns: 80,
      rows: 24,
      width: 800,
      height: 600,
      cellWidth: 10,
      cellHeight: 20,
      contentWidth: 800,
      contentHeight: 480,
      paddingLeft: 0,
      paddingTop: 0,
      backingScale: 1,
    },
  }
}
export function frame(): Frame {
  return {
    lease: 9007199254740993n,
    snapshotMutation: 0n,
    screen: 0,
    streamSequence: 2n,
    geometrySerial: 1n,
    kind: 1,
    width: 800,
    height: 600,
    fourcc: 1,
    premultiplied: true,
    colorSpace: 2,
    origin: 1,
    modifier: 0n,
    planeCount: 0,
    planes: [],
    surface: Buffer.from([1, 2, 3, 4]),
  }
}

export interface Call {
  id: number
  operation: string
  args: unknown[]
}
export class Engine extends EventEmitter {
  readonly calls: Call[] = []
  postMessage(call: Call): void {
    this.calls.push(structuredClone(call))
  }
}
export class Port extends EventEmitter {
  readonly messages: NativeTerminalHostMessage[] = []
  postMessage(message: NativeTerminalHostMessage): void {
    this.messages.push(structuredClone(message))
  }
  send(id: number, command: unknown, epoch = 'epoch'): void {
    this.emit('message', { data: { kind: 'request', epoch, id, command } })
  }
  cancel(id: number): void {
    this.emit('message', { data: { kind: 'cancel', epoch: 'epoch', id } })
  }
  result(id: number) {
    return this.messages.find((message) => message.kind === 'result' && message.id === id)
  }
}
