import type { BrowserWindow } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { localPath } from '../src/shared'
import type { ProjectHost } from '../src/main/project-host'
import { verifyDiffReadability } from '../src/main/smoke/diff-readability'
import { verifyDiffCopy } from '../src/main/smoke/diff-copy'

const native = vi.hoisted(() => {
  const data: Record<string, Blob | { title: string; url: string }> = {}
  return {
    image: new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
    data,
  }
})
vi.mock('electron', () => ({
  ClipboardItem: class FakeClipboardItem {
    readonly types: string[]
    constructor(readonly entries: Record<string, Blob | { title: string; url: string }>) {
      this.types = Object.keys(entries)
    }
    getType(type: string) {
      if (!(type in this.entries)) return Promise.reject(new Error(`Missing ${type}`))
      return Promise.resolve(this.entries[type])
    }
  },
  clipboard: {
    read: () => {
      const types = Object.keys(native.data)
      if (types.length === 0) return Promise.resolve([])
      const snapshot = { ...native.data }
      return Promise.resolve([
        {
          types,
          getType: (type: string) => Promise.resolve(snapshot[type]),
        },
      ])
    },
    clear: () => {
      native.data = {}
    },
    write: (
      items: Array<{ entries: Record<string, Blob | { title: string; url: string }> }>,
    ) => {
      native.data = items.length > 0 ? { ...items[0]!.entries } : {}
      return Promise.resolve()
    },
  },
}))
vi.mock('../src/main/smoke/diff-copy', () => ({ verifyDiffCopy: vi.fn() }))

function textBlob(value: string, type: string): Blob {
  return new Blob([value], { type })
}

beforeEach(() => {
  vi.clearAllMocks()
  native.data = {
    'text/plain': textBlob('prior clipboard', 'text/plain'),
    'text/html': textBlob('<b>prior clipboard</b>', 'text/html'),
    'text/rtf': textBlob('{\\rtf1 prior clipboard}', 'text/rtf'),
    'image/png': native.image,
  }
})

// This adapter-level suite proves restoration and partial-startup cleanup, not browser selection.
describe('diff readability owned resources', () => {
  it.each(
    ['success', 'presentation', 'copy', 'fixture-startup'].flatMap((outcome) =>
      ['text-only', 'rich'].map((kind) => ({ outcome, kind })),
    ),
  )(
    'restores the $kind clipboard and disposable Git/filesystem state after $outcome',
    async ({ outcome, kind }) => {
      if (kind === 'text-only') {
        native.data = { 'text/plain': textBlob('prior clipboard', 'text/plain') }
      }
      const original = { ...native.data }
      const failure = new Error('named acceptance failure')
      const files = new Set<string>()
      const indexed = new Set<string>()
      let writes = 0
      const host = {
        writeFile: vi.fn<ProjectHost['writeFile']>(async (path) => {
          await Promise.resolve()
          files.add(path.path)
          if (outcome === 'fixture-startup' && ++writes === 2) throw failure
        }),
        exec: vi.fn<ProjectHost['exec']>(async (command, args) => {
          await Promise.resolve()
          const path = args.at(-1)!
          if (command === 'rm') files.delete(path)
          else if (args.includes('add')) indexed.add(path)
          else if (args.includes('update-index')) indexed.delete(path)
          return { code: 0, signal: null, stdout: '', stderr: '' }
        }),
      }
      const win = {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          mainFrame: { isDestroyed: () => false, postMessage: vi.fn() },
          executeJavaScript: vi.fn().mockResolvedValue(undefined),
        },
      }
      // Reject the presentation action once; subsequent renderer cleanup can still run.
      if (outcome === 'presentation') {
        win.webContents.executeJavaScript.mockRejectedValueOnce(failure)
      }
      vi.mocked(verifyDiffCopy).mockImplementation(async () => {
        await Promise.resolve()
        native.data = { 'text/plain': textBlob('copied fixture', 'text/plain') }
        if (outcome !== 'success') throw failure
      })
      const result = verifyDiffReadability(
        win as unknown as BrowserWindow,
        host,
        localPath('/fixture'),
        'fixture-workspace',
        vi.fn(),
      )
      if (outcome === 'success') await expect(result).resolves.toContain('exact copy')
      else await expect(result).rejects.toBe(failure)
      expect(win.webContents.mainFrame.postMessage.mock.calls).toEqual(
        outcome === 'fixture-startup'
          ? []
          : ['ts', 'json', 'md'].map((extension) => [
              'agent:document-opened',
              {
                workspace: 'fixture-workspace',
                root: localPath('/fixture'),
                path: localPath(`/fixture/.hvir-smoke-diff.${extension}`),
              },
            ]),
      )
      expect(files.size).toBe(0)
      expect(indexed.size).toBe(0)
      expect(native.data).toEqual(original)
    },
  )

  it.each<Record<string, Blob | { title: string; url: string }>>([
    {},
    { 'text/html': textBlob('<b>HTML only</b>', 'text/html') },
    { 'image/png': native.image },
    { 'text/plain': textBlob('', 'text/plain') },
    { 'text/html': textBlob('', 'text/html') },
    ...(process.platform === 'darwin'
      ? [
          {
            'text/plain': textBlob('https://example.test/page', 'text/plain'),
            'electron application/bookmark': {
              title: 'prior bookmark',
              url: 'https://example.test/page',
            },
          },
        ]
      : []),
  ])(
    'restores %o exactly after startup failure without introducing formats',
    async (original) => {
      native.data = original
      const host = {
        writeFile: vi
          .fn<ProjectHost['writeFile']>()
          .mockRejectedValue(new Error('startup failed')),
        exec: vi
          .fn<ProjectHost['exec']>()
          .mockResolvedValue({ code: 0, signal: null, stdout: '', stderr: '' }),
      }
      await expect(
        verifyDiffReadability(
          {} as BrowserWindow,
          host,
          localPath('/fixture'),
          'fixture-workspace',
          vi.fn(),
        ),
      ).rejects.toThrow('startup failed')
      expect(native.data).toEqual(original)
    },
  )
})
