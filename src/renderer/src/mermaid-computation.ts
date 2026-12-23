import mermaid from 'mermaid'
import {
  assertMermaidRequest,
  assertMermaidOutput,
  MERMAID_LIMITS,
  type MermaidRenderRequest,
} from '../../shared/presentation/mermaid-contract'
import {
  admitMermaidSvg,
  inlineMermaidAppearance,
} from '../../shared/presentation/mermaid-svg'

const SECURE_MERMAID_KEYS = [
  'secure',
  'securityLevel',
  'startOnLoad',
  'maxTextSize',
  'maxEdges',
  'suppressErrorRendering',
  'theme',
  'themeVariables',
  'darkMode',
  'fontFamily',
  'altFontFamily',
  'fontSize',
  'layout',
  'arrowMarkerAbsolute',
  'legacyMathML',
  'forceLegacyMathML',
  'logLevel',
  'imageLabels',
  'linkSchemes',
]

// Main drives this one content-only function; there is no preload or outbound IPC bridge.
Object.assign(window, {
  renderDiagram: async (request: MermaidRenderRequest): Promise<string> => {
    assertMermaidRequest(request)
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: request.theme === 'light' ? 'default' : 'dark',
      imageLabels: false,
      linkSchemes: [],
      output: { cssVariables: false },
      secure: SECURE_MERMAID_KEYS,
      maxTextSize: MERMAID_LIMITS.sourceCharacters,
      limits: {
        maxSourceLength: MERMAID_LIMITS.sourceCharacters,
        maxOutputLength: MERMAID_LIMITS.outputCharacters,
      },
    })
    const { svg } = await mermaid.render(`diagram-${request.id}`, request.source)
    assertMermaidOutput(svg)
    const template = document.createElement('template')
    template.innerHTML = svg
    const root = template.content.firstElementChild as SVGElement | null
    if (!root || root.localName !== 'svg') throw new Error('Diagram output unavailable')
    document.body.replaceChildren(root)
    inlineMermaidAppearance(root)
    return admitMermaidSvg(root.outerHTML, `diagram-${request.id}`)
  },
})
