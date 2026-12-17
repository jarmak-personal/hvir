import { describe, expect, it, vi } from 'vitest'

import {
  ElectronClipboardFilePaste,
  GNOME_COPIED_FILES_FORMAT,
  MAX_NATIVE_FILE_CLIPBOARD_BYTES,
  URI_LIST_FORMAT,
  terminalPathFromFileClipboardText,
} from '../src/main/terminal/electron-clipboard-file-paste'
import { terminalClipboardFilePasteText } from '../src/preload/terminal-clipboard-file-paste'
import { resolveTerminalFilePaste } from '../src/renderer/src/terminal/terminal-file-paste'
import type { HvirApi } from '../src/shared'

const FILE = { name: 'requirements.txt' } as File

describe('terminal clipboard file paste preload capability', () => {
  it.each([
    '/home/user/project/requirements.txt',
    '/home/user/project/file with spaces.txt',
    'C:\\Users\\user\\project\\requirements.txt',
  ])('returns one local absolute path unchanged: %s', (candidate) => {
    const readNativePath = vi.fn(() => candidate)

    expect(terminalClipboardFilePasteText(FILE, readNativePath)).toBe(candidate)
    expect(readNativePath).toHaveBeenCalledExactlyOnceWith(FILE)
  })

  it.each([
    '',
    'requirements.txt',
    './requirements.txt',
    'file:///home/user/project/requirements.txt',
    '\\server\\share\\requirements.txt',
    '/home/user/project/requirements\n.txt',
    '/home/user/project/requirements\u001b.txt',
  ])(
    'rejects unresolved, non-absolute, remote, or control-bearing text: %s',
    (candidate) => {
      expect(terminalClipboardFilePasteText(FILE, () => candidate)).toBeUndefined()
    },
  )
})

describe('terminal native file clipboard capability', () => {
  it.each([
    ['copy\nfile:///home/user/Downloads/requirements.txt\n', 'gnome'],
    ['cut\r\nfile:///home/user/Downloads/file%20with%20spaces.txt\r\n', 'gnome'],
    ['# copied file\r\nfile:///home/user/Downloads/requirements.txt\r\n', 'uri-list'],
  ] as const)('decodes one local file URI from %s', (text, kind) => {
    expect(terminalPathFromFileClipboardText(text, kind)).toMatch(
      /^\/home\/user\/Downloads\//,
    )
  })

  it.each([
    ['copy\nfile:///one\nfile:///two\n', 'gnome'],
    ['copy\nhttps://example.com/file.txt\n', 'gnome'],
    ['move\nfile:///home/user/file.txt\n', 'gnome'],
    ['file://remote-host/home/user/file.txt\n', 'uri-list'],
    ['file:///home/user/file.txt?query\n', 'uri-list'],
    ['file:///home/user/file%0Aname.txt\n', 'uri-list'],
  ] as const)(
    'rejects unsafe or non-singular native clipboard text: %s',
    (text, kind) => {
      expect(terminalPathFromFileClipboardText(text, kind)).toBeUndefined()
    },
  )

  it('prefers the GNOME operation-bearing format and reads only its bounded bytes', async () => {
    const gnomeRaw = `electron application/osclipboard;format="${GNOME_COPIED_FILES_FORMAT}"`
    const getType = vi.fn((format: string) => {
      expect(format).toBe(gnomeRaw)
      return Promise.resolve(
        new Blob(['copy\nfile:///home/user/Downloads/requirements.txt\n']),
      ) as never
    })
    const reader = new ElectronClipboardFilePaste(
      {
        read: () => Promise.resolve([{ types: [URI_LIST_FORMAT, gnomeRaw], getType }]),
      },
      'linux',
    )

    expect(await reader.read()).toBe('/home/user/Downloads/requirements.txt')
    expect(getType).toHaveBeenCalledTimes(1)
  })

  it('accepts a parameterized URI-list format as the Linux fallback', async () => {
    const format = 'text/uri-list;charset=utf-8'
    const reader = new ElectronClipboardFilePaste(
      {
        read: () =>
          Promise.resolve([
            {
              types: [format],
              getType: (received: string) => {
                expect(received).toBe(format)
                return Promise.resolve(
                  new Blob(['file:///home/user/Downloads/requirements.txt\r\n']),
                ) as never
              },
            },
          ]),
      },
      'linux',
    )

    expect(await reader.read()).toBe('/home/user/Downloads/requirements.txt')
  })

  it('falls back to URI-list when Electron cannot read the GNOME-specific atom', async () => {
    const getType = vi.fn((format: string) => {
      if (format === GNOME_COPIED_FILES_FORMAT) {
        return Promise.reject(new Error('unknown X11 atom')) as never
      }
      expect(format).toBe(URI_LIST_FORMAT)
      return Promise.resolve(
        new Blob(['file:///home/user/Downloads/requirements.txt\r\n']),
      ) as never
    })
    const reader = new ElectronClipboardFilePaste(
      {
        read: () =>
          Promise.resolve([
            { types: [GNOME_COPIED_FILES_FORMAT, URI_LIST_FORMAT], getType },
          ]),
      },
      'linux',
    )

    expect(await reader.read()).toBe('/home/user/Downloads/requirements.txt')
    expect(getType).toHaveBeenCalledTimes(2)
  })

  it('fails closed instead of bypassing invalid GNOME data through URI-list', async () => {
    const getType = vi.fn((format: string) => {
      if (format === GNOME_COPIED_FILES_FORMAT) {
        return Promise.resolve(new Blob(['copy\nfile:///one\nfile:///two\n'])) as never
      }
      return Promise.resolve(
        new Blob(['file:///home/user/Downloads/requirements.txt\r\n']),
      ) as never
    })
    const reader = new ElectronClipboardFilePaste(
      {
        read: () =>
          Promise.resolve([
            { types: [GNOME_COPIED_FILES_FORMAT, URI_LIST_FORMAT], getType },
          ]),
      },
      'linux',
    )

    expect(await reader.read()).toBeUndefined()
    expect(getType).toHaveBeenCalledExactlyOnceWith(GNOME_COPIED_FILES_FORMAT)
  })

  it('does not read native formats outside Linux or when data is oversized', async () => {
    const getType = vi.fn(
      () =>
        Promise.resolve(
          new Blob([new Uint8Array(MAX_NATIVE_FILE_CLIPBOARD_BYTES + 1)]),
        ) as never,
    )
    const source = {
      read: () => Promise.resolve([{ types: [URI_LIST_FORMAT], getType }]),
    }

    expect(await new ElectronClipboardFilePaste(source, 'darwin').read()).toBeUndefined()
    expect(getType).not.toHaveBeenCalled()
    expect(await new ElectronClipboardFilePaste(source, 'linux').read()).toBeUndefined()
    expect(getType).toHaveBeenCalledTimes(1)
  })
})

describe('Ghostty terminal file paste selection', () => {
  it('uses the synchronous preload capability for a browser File', () => {
    const invoke = vi.fn()
    const resolveTerminalClipboardFilePaste = vi.fn(
      () => '/home/user/Downloads/requirements.txt',
    )
    const api = { invoke, resolveTerminalClipboardFilePaste } as Pick<
      HvirApi,
      'invoke' | 'resolveTerminalClipboardFilePaste'
    >

    expect(resolveTerminalFilePaste(api, FILE)).toBe(
      '/home/user/Downloads/requirements.txt',
    )
    expect(resolveTerminalClipboardFilePaste).toHaveBeenCalledExactlyOnceWith(FILE)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('requests the native clipboard capability when Chromium exposes no File', async () => {
    const invoke = vi.fn(() => Promise.resolve('/home/user/Downloads/requirements.txt'))
    const resolveTerminalClipboardFilePaste = vi.fn()
    const api = { invoke, resolveTerminalClipboardFilePaste } as Pick<
      HvirApi,
      'invoke' | 'resolveTerminalClipboardFilePaste'
    >

    await expect(resolveTerminalFilePaste(api, undefined)).resolves.toBe(
      '/home/user/Downloads/requirements.txt',
    )
    expect(invoke).toHaveBeenCalledExactlyOnceWith('terminal:resolve-file-clipboard', {})
    expect(resolveTerminalClipboardFilePaste).not.toHaveBeenCalled()
  })
})
