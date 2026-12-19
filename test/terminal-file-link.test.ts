import { describe, expect, it, vi } from 'vitest'

import { asHostId, hostPath } from '../src/shared'
import {
  detectTerminalFileLinks,
  detectTerminalExternalLinks,
  isTerminalExternalTarget,
  detectTerminalWebLinks,
  normalizeTerminalWebTarget,
  parseTerminalFileTarget,
  resolveTerminalFileTarget,
} from '../src/shared/terminal-link-targets'
import {
  activateTerminalFileTarget,
  activateTerminalLink,
} from '../src/renderer/src/terminal/terminal-file-link'

const root = hostPath(asHostId('remote'), '/srv/project')

describe('terminal file links', () => {
  it('detects conservative path forms and line decorations', () => {
    expect(detectTerminalFileLinks('at src/main.ts:12:4 and README.md.')).toEqual([
      { target: 'src/main.ts:12:4', start: 3, end: 18 },
      { target: 'README.md', start: 24, end: 32 },
    ])
  })

  it('strips bare trailing colons from detected paths', () => {
    const text =
      'open /srv/project/icon.svg: and README.md: plus (/srv/project/nested/file.ts):'
    const links = detectTerminalFileLinks(text)

    expect(links.map(({ target }) => target)).toEqual([
      '/srv/project/icon.svg',
      'README.md',
      '/srv/project/nested/file.ts',
    ])
    for (const link of links) {
      expect(text.slice(link.start, link.end + 1)).toBe(link.target)
    }
    expect(resolveTerminalFileTarget(links[0]?.target ?? '', root)).toEqual({
      path: hostPath(asHostId('remote'), '/srv/project/icon.svg'),
    })
  })

  it('preserves line decorations before trailing colons', () => {
    const text = 'src/main.ts:12: message src/main.ts:12:4:'
    const links = detectTerminalFileLinks(text)

    expect(links.map(({ target }) => target)).toEqual([
      'src/main.ts:12',
      'src/main.ts:12:4',
    ])
    for (const link of links) {
      expect(text.slice(link.start, link.end + 1)).toBe(link.target)
    }
    expect(links.map(({ target }) => resolveTerminalFileTarget(target, root))).toEqual([
      {
        path: hostPath(asHostId('remote'), '/srv/project/src/main.ts'),
        line: 12,
      },
      {
        path: hostPath(asHostId('remote'), '/srv/project/src/main.ts'),
        line: 12,
        column: 4,
      },
    ])
  })

  it('parses file URIs and line positions', () => {
    expect(parseTerminalFileTarget('file:///srv/project/a%20b.ts')).toEqual({
      path: '/srv/project/a b.ts',
    })
    expect(parseTerminalFileTarget('./src/main.ts:9:2')).toEqual({
      path: './src/main.ts',
      line: 9,
      column: 2,
    })
  })

  it('resolves relative paths and retains the host for absolute outside paths', () => {
    expect(resolveTerminalFileTarget('src/main.ts:9', root)).toEqual({
      path: hostPath(asHostId('remote'), '/srv/project/src/main.ts'),
      line: 9,
    })
    expect(resolveTerminalFileTarget('/srv/project/README.md', root)?.path.path).toBe(
      '/srv/project/README.md',
    )
    expect(resolveTerminalFileTarget('../secret', root)?.path).toEqual(
      hostPath(root.hostId, '/srv/secret'),
    )
    expect(resolveTerminalFileTarget('/etc/passwd', root)?.path).toEqual(
      hostPath(root.hostId, '/etc/passwd'),
    )
  })

  it('rejects non-file protocols and home expansion', () => {
    expect(resolveTerminalFileTarget('https://example.com/a.ts', root)).toBeUndefined()
    expect(resolveTerminalFileTarget('~/a.ts', root)).toBeUndefined()
  })

  it('marks only bare filenames without slashes as bareName while preserving line and column', () => {
    expect(resolveTerminalFileTarget('design.md', root)).toEqual({
      path: hostPath(asHostId('remote'), '/srv/project/design.md'),
      bareName: 'design.md',
    })
    expect(resolveTerminalFileTarget('design.md:42:7', root)).toEqual({
      path: hostPath(asHostId('remote'), '/srv/project/design.md'),
      line: 42,
      column: 7,
      bareName: 'design.md',
    })
    expect(resolveTerminalFileTarget('./design.md', root)).toEqual({
      path: hostPath(asHostId('remote'), '/srv/project/design.md'),
    })
    expect(resolveTerminalFileTarget('docs/design.md', root)).toEqual({
      path: hostPath(asHostId('remote'), '/srv/project/docs/design.md'),
    })
    expect(resolveTerminalFileTarget('/srv/project/design.md', root)).toEqual({
      path: hostPath(asHostId('remote'), '/srv/project/design.md'),
    })
    expect(resolveTerminalFileTarget('file:///srv/project/design.md', root)).toEqual({
      path: hostPath(asHostId('remote'), '/srv/project/design.md'),
    })
  })
})

describe('terminal web links', () => {
  it('detects scheme-less loopback server links with their positions', () => {
    expect(detectTerminalWebLinks('serving at localhost:5174')).toEqual([
      { target: 'localhost:5174', start: 11, end: 24 },
    ])
    expect(detectTerminalWebLinks('open 127.0.0.1:8082/reef?tab=1 now')).toEqual([
      { target: '127.0.0.1:8082/reef?tab=1', start: 5, end: 29 },
    ])
    expect(detectTerminalWebLinks('bound to 0.0.0.0:3000.')).toEqual([
      { target: '0.0.0.0:3000', start: 9, end: 20 },
    ])
    expect(detectTerminalWebLinks('IPv6 [::1]:4173/app')).toEqual([
      { target: '[::1]:4173/app', start: 5, end: 18 },
    ])
    expect(detectTerminalWebLinks('all interfaces [::]:4173')).toEqual([
      { target: '[::]:4173', start: 15, end: 23 },
    ])
    expect(detectTerminalWebLinks('query localhost:5173?mode=agent')).toEqual([
      { target: 'localhost:5173?mode=agent', start: 6, end: 30 },
    ])
  })

  it('claims schemed loopback URLs before the built-in detector and skips lookalikes', () => {
    expect(detectTerminalWebLinks('see http://localhost:8082/reef')).toEqual([
      { target: 'http://localhost:8082/reef', start: 4, end: 29 },
    ])
    expect(detectTerminalWebLinks('see http://localhost/reef')).toEqual([
      { target: 'http://localhost/reef', start: 4, end: 24 },
    ])
    expect(detectTerminalWebLinks('ratio 12:34 and time 08:15:00')).toEqual([])
    expect(detectTerminalWebLinks('remote-host:8080/path')).toEqual([])
    expect(detectTerminalWebLinks('invalid localhost:65536')).toEqual([])
    expect(detectTerminalWebLinks('claimed http://localhost:65536')).toEqual([
      { target: 'http://localhost:65536', start: 8, end: 29 },
    ])
    expect(detectTerminalWebLinks('claimed http://user:pass@localhost:5173/')).toEqual([
      { target: 'http://user:pass@localhost:5173/', start: 8, end: 39 },
    ])
    expect(detectTerminalFileLinks('see http://localhost:8082/reef')).toEqual([])
  })

  it('normalizes clicked loopback targets to http URLs', () => {
    expect(normalizeTerminalWebTarget('localhost:8082/reef')).toBe(
      'http://localhost:8082/reef',
    )
    expect(normalizeTerminalWebTarget('127.0.0.1:5174')).toBe('http://127.0.0.1:5174/')
    expect(normalizeTerminalWebTarget('localhost:8082/reef).')).toBe(
      'http://localhost:8082/reef',
    )
    expect(normalizeTerminalWebTarget('[::1]:4173/app')).toBe('http://[::1]:4173/app')
    expect(normalizeTerminalWebTarget('0.0.0.0:3000')).toBe('http://localhost:3000/')
    expect(normalizeTerminalWebTarget('http://user:pass@localhost:5173/')).toBeUndefined()
    expect(normalizeTerminalWebTarget('localhost:65536')).toBeUndefined()
    expect(normalizeTerminalWebTarget('src/main.ts:9')).toBeUndefined()
    expect(normalizeTerminalWebTarget('example.com:8080/x')).toBeUndefined()
  })
})

it.each([
  '/tmp/code.ts',
  '/tmp-lookalike/plan.md',
  '/agents/report.json',
  '/sibling/main.ts',
  '/scratch/plan.md',
])('retains the host for %s', (path) => {
  expect(resolveTerminalFileTarget(path, root)?.path).toEqual(hostPath(root.hostId, path))
})
it.each(['file:///scratch/report.md', 'file://localhost/scratch/report.md'])(
  'keeps the terminal host for %s',
  (uri) => {
    expect(resolveTerminalFileTarget(uri, root)?.path).toEqual(
      hostPath(root.hostId, '/scratch/report.md'),
    )
  },
)
it.each(['file://other/scratch/report.md', 'file://127.0.0.1/scratch/report.md'])(
  'claims but rejects foreign URI %s on activation',
  (uri) => {
    expect(detectTerminalFileLinks(uri)).toHaveLength(1)
    expect(resolveTerminalFileTarget(uri, root)).toBeUndefined()
  },
)

it('reports rejected URI activation visibly without opening a file or reading printed paths', () => {
  const alert = vi.fn()
  const open = vi.fn()
  vi.stubGlobal('window', { alert })
  try {
    detectTerminalFileLinks('file://other/scratch/report.md')
    expect(alert).not.toHaveBeenCalled()
    activateTerminalFileTarget('file://other/scratch/report.md', root, open)
    expect(alert).toHaveBeenCalledOnce()
    expect(open).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

describe('pinned external HTTP(S) link policy', () => {
  it('retains mature plain-provider length, trailing punctuation and inclusive UTF16 offsets', () => {
    const text =
      '🙂 see https://example.com/path?q=1). and http://a https://a, FTP://example.com'
    expect(detectTerminalExternalLinks(text)).toEqual([
      { target: 'https://example.com/path?q=1', start: 7, end: 34 },
      { target: 'https://a', start: 51, end: 59 },
    ])
    for (const link of detectTerminalExternalLinks(text))
      expect(text.slice(link.start, link.end + 1)).toBe(link.target)
    expect(isTerminalExternalTarget('http://a')).toBe(true)
    expect(detectTerminalExternalLinks('http://a')).toEqual([])
  })
  it.each([
    'https://example.com',
    'HTTP://example.com',
    'https://例.example/path',
    'http://user:pass@example.com/a',
    'https://example.com/é',
  ])('retains default explicit URI acceptance: %s', (target) => {
    expect(isTerminalExternalTarget(target)).toBe(true)
  })
  it.each([
    '',
    'http://',
    'https://example.com/a b',
    'https://example.com/\n',
    'https://example.com/\x7f',
    'javascript:alert(1)',
    'data:text/plain,example',
    'file:///tmp/file',
    'ftp://example.com',
    'mailto:a@example.com',
    'localhost:8080',
  ])('refuses the mature default non-HTTP/control target: %s', (target) => {
    expect(isTerminalExternalTarget(target)).toBe(false)
  })
  it('retains ASCII regex behavior for Unicode URL text rather than broadening it', () => {
    expect(detectTerminalExternalLinks('https://例.example/path')).toEqual([])
    expect(detectTerminalExternalLinks('https://example.com/é')).toEqual([
      { target: 'https://example.com/', start: 0, end: 19 },
    ])
  })
})

describe('terminal link activation host authority', () => {
  it('uses the captured SSH root for native file and loopback intent while web falls back to its current workspace', () => {
    const local = hostPath(asHostId('local'), '/current'),
      open = vi.fn(),
      web = vi.fn()
    activateTerminalLink(
      { kind: 'file', target: 'src/main.ts:2', workspaceRoot: root },
      'terminal',
      local,
      open,
      web,
    )
    expect(open).toHaveBeenLastCalledWith({
      path: hostPath(root.hostId, '/srv/project/src/main.ts'),
      line: 2,
    })
    activateTerminalLink(
      { kind: 'file', target: 'src/main.ts' },
      'terminal',
      local,
      open,
      web,
    )
    expect(open).toHaveBeenLastCalledWith({
      path: hostPath(local.hostId, '/current/src/main.ts'),
    })
    activateTerminalLink(
      { kind: 'loopback-http', target: 'localhost:8080', workspaceRoot: root },
      'terminal',
      local,
      open,
      web,
    )
    expect(web).toHaveBeenCalledExactlyOnceWith({
      terminalId: 'terminal',
      workspaceRoot: root,
      url: 'http://localhost:8080/',
    })
  })
  it('refuses invalid targets through the existing explicit activation policy', () => {
    const alert = vi.fn(),
      open = vi.fn(),
      web = vi.fn()
    vi.stubGlobal('window', { alert })
    try {
      activateTerminalLink(
        { kind: 'file', target: 'file://other/tmp/a', workspaceRoot: root },
        'terminal',
        root,
        open,
        web,
      )
      activateTerminalLink(
        {
          kind: 'loopback-http',
          target: 'http://user:pass@localhost:8080',
          workspaceRoot: root,
        },
        'terminal',
        root,
        open,
        web,
      )
      expect(alert).toHaveBeenCalledOnce()
      expect(open).not.toHaveBeenCalled()
      expect(web).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
