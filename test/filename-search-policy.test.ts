import { describe, expect, it } from 'vitest'

import {
  matchExactFilename,
  rankFilenameMatches,
  sortFilenameMatchesByMtime,
} from '../src/main/filename-search/filename-search-policy'
import { localPath } from '../src/shared'

describe('filename search policy', () => {
  it('matches literal basenames without case and ranks exact, prefix, then substring', () => {
    const ranked = rankFilenameMatches(
      [
        file('src/my-README.md'),
        file('docs/readme-guide.md'),
        file('README.md'),
        file('src/other.ts'),
      ],
      'readme.md',
    )

    expect(ranked.results.map((result) => result.path.path)).toEqual([
      '/workspace/README.md',
      '/workspace/src/my-README.md',
    ])
  })

  it('uses filename and relative parent path as deterministic tie breakers', () => {
    const ranked = rankFilenameMatches(
      [file('z/readme.md'), file('a/README.md'), file('b/readme.md-notes')],
      'readme.md',
    )

    expect(ranked.results.map((result) => result.parentPath)).toEqual(['a', 'z', 'b'])
  })

  it('treats punctuation literally and bounds returned matches', () => {
    const ranked = rankFilenameMatches(
      [file('a/file[1].ts'), file('b/file1.ts'), file('c/file[2].ts')],
      '[',
      1,
    )

    expect(ranked.results.map((result) => result.name)).toEqual(['file[1].ts'])
    expect(ranked.truncated).toBe(true)
  })

  it('matches a complete basename with a case-insensitive star wildcard', () => {
    const files = [
      file('docs/001-intro.md'),
      file('docs/010-architecture.MD'),
      file('docs/100-later.md'),
      file('docs/my-010-notes.md'),
      file('src/010-architecture.ts'),
    ]

    expect(
      rankFilenameMatches(files, '*.md').results.map((result) => result.name),
    ).toEqual(['001-intro.md', '010-architecture.MD', '100-later.md', 'my-010-notes.md'])

    const ranked = rankFilenameMatches(files, '0*.md')

    expect(ranked.results.map((result) => result.name)).toEqual([
      '001-intro.md',
      '010-architecture.MD',
    ])
  })

  it('keeps non-star wildcard syntax literal', () => {
    const ranked = rankFilenameMatches(
      [file('docs/file?.md'), file('docs/file1.md'), file('docs/file[1].md')],
      'file?.md',
    )

    expect(ranked.results.map((result) => result.name)).toEqual(['file?.md'])
  })

  it('matches exact bare filenames without case and without fuzzy or wildcard expansion', () => {
    const files = [
      file('docs/design.md'),
      file('notes/Design.MD'),
      file('docs/design.md.bak'),
      file('docs/my-design.md'),
      file('docs/other.md'),
    ]

    expect(
      matchExactFilename(files, 'design.md').results.map((result) => result.path.path),
    ).toEqual(['/workspace/docs/design.md', '/workspace/notes/Design.MD'])
    expect(matchExactFilename(files, '*.md').results).toEqual([])
    expect(matchExactFilename(files, 'docs/design.md').results).toEqual([])
    expect(matchExactFilename(files, '.').results).toEqual([])
    expect(matchExactFilename(files, '..').results).toEqual([])
    const bounded = matchExactFilename(files, 'design.md', 1)
    expect(bounded.results).toHaveLength(1)
    expect(bounded.truncated).toBe(true)
  })

  it('sorts multi-match entries by modification time descending with deterministic tie-breaks', () => {
    const sorted = sortFilenameMatchesByMtime([
      { file: file('z/design.md'), mtimeMs: 1_000 },
      { file: file('a/design.md'), mtimeMs: 3_000 },
      { file: file('m/design.md') },
      { file: file('b/design.md'), mtimeMs: 3_000 },
      { file: file('c/design.md') },
    ])

    expect(
      sorted.map((result) => `${result.parentPath}:${result.mtimeMs ?? 'none'}`),
    ).toEqual(['a:3000', 'b:3000', 'z:1000', 'c:none', 'm:none'])
  })
})

function file(relativePath: string) {
  const slash = relativePath.lastIndexOf('/')
  return {
    path: localPath(`/workspace/${relativePath}`),
    name: relativePath.slice(slash + 1),
    parentPath: slash < 0 ? '.' : relativePath.slice(0, slash),
  }
}
