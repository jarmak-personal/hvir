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
