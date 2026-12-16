import type { BrowserWindow } from 'electron'
import type { ExtensionApplicationRuntime } from '../extensions/extension-application'
import {
  EXTENSION_LIMITS,
  type ExtensionManifest,
} from '../../shared/extensions/contract'
import type { RendererResourceScopes } from '../renderer-resource-scopes'
import type { ProjectHost } from '../project-host/project-host'
import { joinHostPath, type HostPath } from '../../shared/host-path'

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** Observer-loss fixtures are captured with the ordinary package, never shipped. */
export async function prepareExtensionReplacementFixtures(
  host: ProjectHost,
  root: HostPath,
): Promise<void> {
  const path = joinHostPath(root, 'hvir-extension.json')
  const manifest = JSON.parse(
    (await host.readFile(path)).toString('utf8'),
  ) as ExtensionManifest
  const views = [...manifest.views]
  for (const mode of ['open', 'close']) {
    views.push({
      id: `replace-${mode}`,
      title: `Replace document ${mode}`,
      entry: `replace-${mode}.html`,
      placement: 'application',
      representations: ['view'],
    })
    await host.writeFile(
      joinHostPath(root, `replace-${mode}.html`),
      `<script src="replace-${mode}.js"></script>`,
    )
    await host.writeFile(
      joinHostPath(root, `replace-${mode}.js`),
      `setTimeout(() => { document.open(); document.write('<body>replacement</body>'); ${mode === 'close' ? 'document.close();' : ''} }, 0);`,
    )
  }
  await host.writeFile(path, JSON.stringify({ ...manifest, views }))
}

export async function verifyExtensionDocumentReplacement(
  win: BrowserWindow,
  extensions: ExtensionApplicationRuntime,
  scopes: RendererResourceScopes,
  installationId: string,
): Promise<void> {
  const owner = scopes.currentOwner(win.webContents.id)
  for (const mode of ['open', 'close']) {
    const view = await extensions.guests!.open(owner, installationId, `replace-${mode}`)
    const deadline = Date.now() + EXTENSION_LIMITS.requestTimeoutMs
    while (
      Date.now() < deadline &&
      !extensions.guests!.snapshot(owner).find((entry) => entry.id === view.id)?.failure
    )
      await pause(20)
    if (
      !extensions
        .guests!.snapshot(owner)
        .find((entry) => entry.id === view.id)
        ?.failure?.includes('replaced its page')
    )
      throw new Error(
        `Initial document.${mode} did not fail only the affected view closed`,
      )
    if (
      !(await win.webContents.executeJavaScript(
        'Boolean(document.querySelector(".app-shell"))',
      ))
    )
      throw new Error('Document replacement blocked the trusted workbench')
    await extensions.guests!.close(owner, view.id)
  }
}
