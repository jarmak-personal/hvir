import type { UtilityProcess } from 'electron'
import { expect, it, vi } from 'vitest'
import { observeNativeInputSend } from '../src/main/smoke/native-terminal-utility-observation'

vi.mock('electron', () => ({ utilityProcess: {} }))

it('suspends only at the first paste send for the captured worker epoch', () => {
  const events: string[] = []
  const postMessage = vi.fn(() => {
    events.push('send')
  })
  const child = { postMessage } as unknown as UtilityProcess
  const observer = observeNativeInputSend(child, 'epoch', () => events.push('stop'))
  const request = {
    kind: 'request',
    id: 4,
    epoch: 'epoch',
    command: { kind: 'input', input: { kind: 'paste' } },
  }
  child.postMessage({ ...request, epoch: 'previous' })
  child.postMessage({ ...request, command: { kind: 'resize' } })
  expect(observer.sent()).toBeUndefined()
  child.postMessage(request)
  child.postMessage({ ...request, id: 5 })
  expect(events).toEqual(['send', 'send', 'stop', 'send', 'send'])
  expect(observer.sent()).toEqual({ epoch: 'epoch', id: 4 })
  observer.dispose()
  expect(child).toHaveProperty('postMessage', postMessage)
})

it('does not report a failed physical send as pending native input', () => {
  const child = {
    postMessage: () => {
      throw new Error('closed')
    },
  } as unknown as UtilityProcess
  const observer = observeNativeInputSend(child, 'epoch', () => undefined)
  expect(() =>
    child.postMessage({
      kind: 'request',
      id: 1,
      epoch: 'epoch',
      command: { kind: 'input', input: { kind: 'paste' } },
    }),
  ).toThrow('closed')
  expect(observer.sent()).toBeUndefined()
  observer.dispose()
})
