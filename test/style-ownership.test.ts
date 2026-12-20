import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { TREE_ROW_HEIGHT } from '../src/renderer/src/tree/directory-tree-model'

const expectedOrder = [
  'base.css',
  'projects.css',
  'provider-context.css',
  'sessions-overview.css',
  'sessions-collection.css',
  'sessions-terminal-detail.css',
  'health.css',
  'diagnostic-report.css',
  'shell.css',
  'viewer-tabs.css',
  'viewer-find.css',
  'terminal-shell.css',
  'terminal-move.css',
  'settings.css',
  'terminal-theme-gallery.css',
  'harness-settings.css',
  'composer-submit.css',
  'terminal-list.css',
  '../../shared/presentation/presentation.css',
  'workspace-state.css',
  'git-controls.css',
  'git-history.css',
  'git-graph.css',
  'git-inspector.css',
  'dialogs.css',
  'workspace-catalog.css',
  'tree.css',
  'context-menu.css',
  'file-operations.css',
  'path-copy.css',
  'terminal-context-menu.css',
  'viewer-content.css',
  'document-review.css',
  'viewer-workload.css',
  'terminal-pane.css',
  'terminal-search.css',
  'web-pane.css',
  'extension-views.css',
  'scrollbars.css',
] as const

describe('renderer style ownership', () => {
  it('declares one complete root-owned cascade order', () => {
    const root = process.cwd()
    const manifest = readFileSync(join(root, 'src/renderer/src/styles.css'), 'utf8')
    const imports = [...manifest.matchAll(/@import '([^']+)'/g)].map((match) =>
      match[1]!.replace('./styles/', ''),
    )
    const files = readdirSync(join(root, 'src/renderer/src/styles'))
      .filter((file) => file.endsWith('.css'))
      .sort()

    expect(imports).toEqual(expectedOrder)
    expect(imports.filter((file) => !file.startsWith('../')).sort()).toEqual(files)
    expect(manifest).toContain(
      'shared presentation contains only public tokens and primitives',
    )
    expect(
      readFileSync(
        join(root, 'src/shared/presentation/presentation.css'),
        'utf8',
      ).replace(/\/\*[\s\S]*?\*\/\n/g, ''),
    ).toBe("@import './tokens.css';\n@import './primitives.css';\n")
    expect(
      manifest
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/@import[^;]+;/g, '')
        .trim(),
    ).toBe('')
  })

  it('keeps scrollbar presentation in one cross-feature primitive', () => {
    const stylesRoot = join(process.cwd(), 'src/renderer/src/styles')
    const scrollbarOwners = readdirSync(stylesRoot)
      .filter((file) => file.endsWith('.css'))
      .filter((file) =>
        /scrollbar-(?:color|gutter|width)|::-(?:webkit-)?scrollbar/.test(
          readFileSync(join(stylesRoot, file), 'utf8'),
        ),
      )

    expect(scrollbarOwners).toEqual(['scrollbars.css'])
    const scrollbarPresentation = readFileSync(join(stylesRoot, 'scrollbars.css'), 'utf8')
    expect(scrollbarPresentation).toContain(
      'body:has(.hvir-scrollbar-obscuring) > .hvir-scrollbar.hvir-scrollbar',
    )
    expect(scrollbarPresentation).toContain('pointer-events: none')
  })

  it('bounds the project Working sweep and provides a static reduced-motion state', () => {
    const projects = readFileSync(
      join(process.cwd(), 'src/renderer/src/styles/projects.css'),
      'utf8',
    )

    expect(projects).toContain(
      'animation: project-name-working-sweep 6.5s linear infinite',
    )
    expect(projects).toContain('92.3076923077%,\n  100%')
    expect(projects).toContain('@media (prefers-reduced-motion: reduce)')
    expect(projects).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.project-name-working \{[\s\S]*?animation: none;[\s\S]*?text-decoration-style: dashed;[\s\S]*?\n {2}\}\n\}/u,
    )
  })

  it('bounds the Sessions detail reveal and disables it for reduced motion', () => {
    const detail = readFileSync(
      join(process.cwd(), 'src/renderer/src/styles/sessions-terminal-detail.css'),
      'utf8',
    )

    expect(detail).toContain(
      'animation: sessions-detail-reveal 280ms cubic-bezier(0.2, 0.8, 0.2, 1) both',
    )
    expect(detail).toContain(
      'animation: sessions-detail-panel-arrive 240ms 40ms ease-out both',
    )
    expect(detail).toMatch(
      /\.sessions-detail-terminal > \.sessions-detail-terminal-container \{\n[ ]{2}position: absolute;\n[ ]{2}inset: 0;/u,
    )
    expect(detail).toMatch(
      /\.sessions-detail-terminal \{[\s\S]*?min-width: 0;\n[ ]{2}min-height: 0;/u,
    )
    expect(detail).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.sessions-detail-backdrop,[\s\S]*?\.sessions-terminal-detail \{[\s\S]*?animation: none;/u,
    )
  })

  it('routes renderer typography through the owned font and scale tokens', () => {
    const root = process.cwd()
    const styleRoot = join(root, 'src/renderer/src/styles')
    const styles = readdirSync(styleRoot)
      .filter((file) => file.endsWith('.css'))
      .map((file) => readFileSync(join(styleRoot, file), 'utf8'))
      .join('\n')
    const base = readFileSync(join(styleRoot, 'base.css'), 'utf8')
    const sourceView = readFileSync(
      join(root, 'src/renderer/src/viewer/SourceView.tsx'),
      'utf8',
    )
    const diffPresentation = readFileSync(
      join(root, 'src/renderer/src/viewer/diff-presentation.ts'),
      'utf8',
    )

    expect(base).toContain('font-family: var(--hvir-interface-font)')
    const shared = readFileSync(join(root, 'src/shared/presentation/tokens.css'), 'utf8')
    expect(shared).toContain('ui-sans-serif, system-ui')
    expect(shared).toContain('ui-monospace')
    expect(base).not.toMatch(/--hvir-(?:interface-font|monospace-font|interface-scale):/)
    expect(styles).not.toMatch(/font-size:\s*[\d.]+px/u)
    expect(styles).not.toContain('JetBrains Mono')
    expect(styles).not.toContain('Inter,')
    expect(sourceView).toContain("fontFamily: 'var(--hvir-monospace-font)'")
    expect(sourceView).toContain('var(--hvir-interface-scale)')
    expect(diffPresentation).toContain("fontFamily: 'var(--hvir-monospace-font)'")
    expect(diffPresentation).toContain('var(--hvir-interface-scale)')
  })

  it('constrains virtualized directory tree error rows to the fixed modeled row height', () => {
    const tree = readFileSync(
      join(process.cwd(), 'src/renderer/src/styles/tree.css'),
      'utf8',
    )
    const match = /\.tree-error-row\s*\{([^}]*)\}/.exec(tree)
    expect(match).not.toBeNull()
    const rule = match![1]!
    expect(rule).toContain(`height: ${TREE_ROW_HEIGHT}px`)
    expect(rule).toContain(`line-height: ${TREE_ROW_HEIGHT}px`)
    expect(rule).toContain('overflow: hidden')
    expect(rule).toContain('text-overflow: ellipsis')
    expect(rule).toContain('white-space: nowrap')
    expect(rule).toContain('box-sizing: border-box')
  })
})
