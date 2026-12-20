import { verifyRenderedResponsiveness } from './rendered-responsiveness'
import { verifyWideDirectoryResponsiveness } from './wide-directory'
import { FIND_VIRTUAL_TREE_ROW_SCRIPT } from './tree-smoke'
import { verifyPresentationFeedback } from './presentation-feedback'
import { focusSmokeWindow } from './window-focus'
import {
  capturePresentationVisuals,
  captureStatePresentationVisuals,
} from './presentation-visual'
import { verifyDiffReadability } from './diff-readability'
import { verifyLiveReloadScroll } from './viewer-live-reload'
import type { SmokeFailureCheckpoint } from './failure-evidence.mts'
import type { BrowserWindow } from 'electron'

import { HTML_PREVIEW_SCHEME, dirnameHostPath, type HostPath } from '../../shared'
import type { ProjectHost } from '../project-host'
import {
  verifyExternalDocuments,
  type ExternalDocumentProjectState,
} from './external-documents'
import type { PtySupervisor } from '../pty/pty-supervisor'
import { verifyFilenameSearch } from './filename-search'
import { verifyTerminalBareNamePicker } from './terminal-bare-name-picker'
import { verifyJsonLines } from './viewer-jsonl'

/** Exercise real renderer, worker, CodeMirror, and Chromium viewer contracts in isolation. */
export async function verifyViewerContent(options: {
  readonly checkpoint: (checkpoint: SmokeFailureCheckpoint) => void
  readonly win: BrowserWindow
  readonly supervisor: PtySupervisor
  readonly projectState: ExternalDocumentProjectState
  readonly host: ProjectHost
  readonly liveReloadPath: HostPath
  readonly largeJsonPath: HostPath
  readonly largeTextPath: HostPath
  readonly liveReloadBefore: string
}): Promise<string> {
  const { win, host, liveReloadPath, largeJsonPath, largeTextPath, liveReloadBefore } =
    options
  try {
    // Establish real Chromium keyboard modality before moving focus to the
    // active tab. Programmatic focus alone does not guarantee :focus-visible.
    await focusSmokeWindow(win)
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' })
    await verifyRenderedResponsiveness(win, host, dirnameHostPath(liveReloadPath))
    const viewerStatus = (await win.webContents.executeJavaScript(`
        new Promise((resolve, reject) => {
          const poll = () => {
            const file = [...document.querySelectorAll('.file-row')]
              .find((node) =>
                node.querySelector('.tree-file-name')?.textContent?.trim() === 'AGENTS.md'
              );
            if (!file) {
              return setTimeout(poll, 50);
            }
            file.click();
            const waitForRender = () => {
              const rendered = document.querySelector('.markdown-body');
              const activeMode = document.querySelector('.mode-control button.active')?.textContent || '';
              if (activeMode.trim() !== 'rendered') {
                const renderedMode = [...document.querySelectorAll('.mode-control button')]
                  .find((node) => node.textContent?.trim() === 'rendered');
                renderedMode?.click();
              }
              if (rendered && activeMode.trim() === 'rendered') {
                const source = [...document.querySelectorAll('.mode-control button')]
                  .find((node) => node.textContent?.trim() === 'source');
                if (!source) return reject(new Error('source mode control missing'));
                source.click();
                const waitForSource = () => {
                  const status = document.querySelector('.source-meta')?.textContent || '';
                  if (document.querySelector('.cm-editor') && status.includes('markdown')) {
                    const tab = document.querySelector('.viewer-tab.active .tab-main');
                    tab?.focus({ focusVisible: true });
                    if (!tab || getComputedStyle(tab).boxShadow === 'none') {
                      return reject(new Error('viewer tab focus ring is missing'));
                    }
                    return resolve('rendered→source · ' + status + ' · tab focus ring');
                  }
                  setTimeout(waitForSource, 50);
                };
                waitForSource();
                return;
              }
              setTimeout(waitForRender, 50);
            };
            waitForRender();
          };
          poll();
        })
      `)) as string
    console.log(`[smoke] ProjectHost tree + CodeMirror/Shiki worker OK (${viewerStatus})`)
    const filenameSearchStatus = await verifyFilenameSearch(win)
    console.log(`[smoke] filename search OK (${filenameSearchStatus})`)

    const renderedFixture = (await win.webContents.executeJavaScript(`
        (async () => {
          ${FIND_VIRTUAL_TREE_ROW_SCRIPT}
          const openWhenReady = async (suffix) => {
            for (;;) {
              const node = await findVirtualTreeRow(
                '.tree-row',
                (candidate) => candidate.getAttribute('title')?.endsWith(suffix),
              );
              if (node) {
                const closedDirectory = node.classList.contains('directory-row') &&
                  node.querySelector('.tree-chevron')?.textContent?.trim() === '›';
                if (!node.classList.contains('directory-row') || closedDirectory) node.click();
                return;
              }
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          };
          await openWhenReady('/test');
          await openWhenReady('/test/fixtures');
          await openWhenReady('/test/fixtures/rendered.md');
          for (;;) {
            const tasks = document.querySelectorAll('.task-list-item-checkbox');
            const image = document.querySelector('img[alt="Repository image fixture"]');
            const toml = [...document.querySelectorAll('.markdown-body pre.shiki')]
              .find((node) => node.textContent?.includes('[language_catalog_fixture]'));
            const mermaidDiagrams = document.querySelectorAll('.mermaid-diagram svg');
            if (mermaidDiagrams.length === 1 &&
                document.querySelector('.markdown-body .shiki') &&
                toml?.querySelector('span') &&
                image?.getAttribute('src')?.startsWith('blob:') &&
                image.complete && image.naturalWidth > 0 &&
                tasks.length === 4 &&
                document.querySelectorAll('.task-list-item-checkbox:checked').length === 1) {
              if (document.querySelectorAll('.task-list-item-checkbox.inapplicable').length !== 1) {
                throw new Error('GitLab inapplicable task did not render');
              }
              const renderedTab = [...document.querySelectorAll('.viewer-tab')]
                .find((node) => node.querySelector('.tab-name')?.textContent?.trim() === 'rendered.md');
              renderedTab?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
              const body = document.querySelector('.markdown-body');
              body?.dispatchEvent(new Event('scroll', { bubbles: true }));
              if (document.querySelectorAll('.mermaid-diagram svg').length !== 1) {
                throw new Error('scroll destroyed the canonical Mermaid diagram');
              }
              await openWhenReady('/test/fixtures/rendered-mmd.md');
              for (;;) {
                const activeTitle = document.querySelector('.viewer-tab.active .tab-name')?.textContent?.trim();
                if (activeTitle === 'rendered-mmd.md' &&
                    document.querySelectorAll('.mermaid-diagram svg').length === 1) {
                  return 'lazy TOML Shiki + canonical Mermaid + mmd alias + ProjectHost image + task lists + stable scroll';
                }
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        })()
      `)) as string
    console.log(`[smoke] rendered Markdown fixture OK (${renderedFixture})`)

    const extendedSourceStatus = (await win.webContents.executeJavaScript(`
        (async () => {
          ${FIND_VIRTUAL_TREE_ROW_SCRIPT}
          const fixtures = [
            { suffix: '/test/fixtures/Dockerfile.dev', name: 'Dockerfile.dev', language: 'docker' },
            { suffix: '/test/fixtures/highlight.toml', name: 'highlight.toml', language: 'toml' },
          ];
          const results = [];
          for (const fixture of fixtures) {
            let row;
            while (!row) {
              row = await findVirtualTreeRow(
                '.tree-row',
                (node) => node.getAttribute('title')?.endsWith(fixture.suffix),
              );
              if (!row) await new Promise((resolve) => setTimeout(resolve, 50));
            }
            row.click();
            for (;;) {
              const active = document.querySelector('.viewer-tab.active .tab-name')?.textContent?.trim();
              const status = document.querySelector('.source-meta')?.textContent || '';
              const colored = document.querySelector('.cm-content [style*="color"]');
              if (active === fixture.name && status.includes(fixture.language) && colored) {
                results.push(fixture.name + ':' + fixture.language);
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          }
          return results.join(' · ');
        })()
      `)) as string
    console.log(`[smoke] lazy source grammar workers OK (${extendedSourceStatus})`)

    const richerViewerStatus = (await win.webContents.executeJavaScript(`
        (async () => {
          ${FIND_VIRTUAL_TREE_ROW_SCRIPT}
          const openWhenReady = async (suffix) => {
            for (;;) {
              const node = await findVirtualTreeRow(
                '.tree-row',
                (candidate) => candidate.getAttribute('title')?.endsWith(suffix),
              );
              if (node) {
                node.click();
                return;
              }
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          };
          await openWhenReady('/test/fixtures/rendered.csv');
          for (;;) {
            const cells = [...document.querySelectorAll('.csv-view td')]
              .map((node) => node.textContent || '');
            if (cells.includes('Ada Lovelace') && cells.includes('compiler pioneer')) break;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          await openWhenReady('/test/fixtures/rendered-image.svg');
          for (;;) {
            const image = document.querySelector('.image-view img');
            if (image?.getAttribute('src')?.startsWith('blob:') && image.complete) {
              return 'worker CSV table + repository image view';
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        })()
      `)) as string
    console.log(`[smoke] richer rendered views OK (${richerViewerStatus})`)
    await verifyPresentationFeedback(win)
    console.log(
      '[smoke] presentation state feedback OK (dark/light tasks · checkbox accent · progress states · live halo)',
    )
    await capturePresentationVisuals(win, host)
    await captureStatePresentationVisuals(win, host)

    const stablePngSource = (await win.webContents.executeJavaScript(`
        (async () => {
          ${FIND_VIRTUAL_TREE_ROW_SCRIPT}
          const openWhenReady = async (suffix) => {
            for (;;) {
              const node = await findVirtualTreeRow(
                '.tree-row',
                (candidate) => candidate.getAttribute('title')?.endsWith(suffix),
              );
              if (node) {
                const closedDirectory = node.classList.contains('directory-row') &&
                  node.querySelector('.tree-chevron')?.textContent?.trim() === '›';
                if (!node.classList.contains('directory-row') || closedDirectory) node.click();
                return;
              }
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          };
          await openWhenReady('/build');
          await openWhenReady('/build/icons-linux');
          await openWhenReady('/build/icons-linux/64x64.png');
          return await new Promise((resolve, reject) => {
            const waitForImage = () => {
                  const image = document.querySelector('.image-view img');
                  const source = image?.getAttribute('src') || '';
                  const activeTitle = document.querySelector('.viewer-tab.active .tab-name')?.textContent?.trim();
                  if (activeTitle === '64x64.png' && image?.getAttribute('alt') === '64x64.png' &&
                      image.complete && image.naturalWidth > 0 && source.startsWith('blob:')) {
                    const probe = { image, source, changed: false, reason: '', observer: undefined };
                    probe.observer = new MutationObserver((mutations) => {
                      if (!image.isConnected || document.querySelector('.image-view img') !== image) {
                        probe.changed = true;
                        probe.reason = 'image replaced or disconnected';
                        return;
                      }
                      if (mutations.some((mutation) =>
                        mutation.type === 'attributes' && mutation.target === image &&
                        mutation.attributeName === 'src'
                      )) {
                        probe.changed = true;
                        probe.reason = 'source attribute changed';
                      }
                    });
                    probe.observer.observe(document.querySelector('.viewer-body'), {
                      attributes: true,
                      attributeFilter: ['src'],
                      childList: true,
                      subtree: true,
                    });
                    globalThis.__hvirPngStabilityProbe = probe;
                    const split = document.querySelector('[aria-label="Split viewer right"]');
                    if (!split) return reject(new Error('PNG stability split control missing'));
                    split.click();
                    let openedLiveReload = false;
                    const scrollToBottom = () => {
                      const scroller = document.querySelector('.files-panel .tree-scroll');
                      if (scroller) {
                        scroller.scrollTop = scroller.scrollHeight;
                        scroller.dispatchEvent(new Event('scroll'));
                      }
                    };
                    scrollToBottom();
                    const waitForLiveReload = () => {
                      const current = document.querySelector('.image-view img');
                      if (probe.changed || current !== image || current?.getAttribute('src') !== source) {
                        return reject(new Error('repository PNG changed while opening watch witness'));
                      }
                      const secondary = document.querySelector('[data-viewer-pane="secondary"]');
                      const liveReloadFile = [...document.querySelectorAll('.file-row')]
                        .find((node) => node.getAttribute('title') === ${JSON.stringify(liveReloadPath.path)});
                      if (secondary && liveReloadFile && !openedLiveReload) {
                        secondary.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
                        openedLiveReload = true;
                        return setTimeout(() => {
                          liveReloadFile.click();
                          const scroller = document.querySelector('.files-panel .tree-scroll');
                          if (scroller) {
                            scroller.scrollTop = 0;
                            scroller.dispatchEvent(new Event('scroll'));
                          }
                          waitForLiveReload();
                        }, 50);
                      }
                      if (!openedLiveReload) scrollToBottom();
                      const activePath = secondary?.querySelector('.viewer-tab.active .tab-main')
                        ?.getAttribute('title');
                      const sourceContent = secondary?.querySelector('.cm-content')?.textContent || '';
                      if (activePath === ${JSON.stringify(liveReloadPath.path)} &&
                          sourceContent.includes('line 0')) {
                        return resolve(source);
                      }

                      setTimeout(waitForLiveReload, 50);
                    };
                    return waitForLiveReload();
                  }
                  setTimeout(waitForImage, 50);
                };
                waitForImage();
          });
        })()
      `)) as string
    await host.writeFile(
      liveReloadPath,
      liveReloadBefore.replace('line 0\n', 'line 0 unrelated PNG stability marker\n'),
    )
    const pngStability = (await win.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const finish = (result) => {
            const probe = globalThis.__hvirPngStabilityProbe;
            probe?.observer?.disconnect();
            delete globalThis.__hvirPngStabilityProbe;
            const secondary = document.querySelector('[data-viewer-pane="secondary"]');
            const witnessTab = [...(secondary?.querySelectorAll('.viewer-tab') || [])]
              .find((node) => node.querySelector('.tab-main')?.getAttribute('title') ===
                ${JSON.stringify(liveReloadPath.path)});
            const close = witnessTab?.querySelector('.tab-close') ||
              secondary?.querySelector('[aria-label="Close secondary viewer"]');
            close?.click();
            const closeDeadline = Date.now() + 5000;
            const resolveWhenClosed = () => {
              if (!document.querySelector('[data-viewer-pane="secondary"]')) {
                return resolve(result);
              }
              if (Date.now() > closeDeadline) {
                return resolve({
                  ...result,
                  stable: false,
                  reason: (result.reason ? result.reason + '; ' : '') +
                    'watch witness pane did not close',
                });
              }
              setTimeout(resolveWhenClosed, 25);
            };
            resolveWhenClosed();
          };
          const poll = () => {
            const probe = globalThis.__hvirPngStabilityProbe;
            if (!probe) return finish({ stable: false, processed: false, reason: 'probe missing' });
            const current = document.querySelector('.image-view img');
            const stable = !probe.changed && current === probe.image &&
              current?.getAttribute('src') === probe.source &&
              current.complete && current.naturalWidth > 0;
            if (!stable) {
              return finish({
                stable: false,
                processed: false,
                sourceUnchanged: current?.getAttribute('src') === ${JSON.stringify(stablePngSource)},
                reason: probe.reason || 'repository PNG changed before watch witness refreshed',
              });
            }
            const secondary = document.querySelector('[data-viewer-pane="secondary"]');
            const content = secondary?.querySelector('.cm-content')?.textContent || '';
            if (content.includes('unrelated PNG stability marker')) {
              return finish({
                stable: true,
                processed: true,
                sourceUnchanged: current.getAttribute('src') === ${JSON.stringify(stablePngSource)},
                reason: '',
              });
            }

            setTimeout(poll, 50);
          };
          poll();
        })
      `)) as {
      stable: boolean
      processed: boolean
      sourceUnchanged?: boolean
      reason?: string
    }
    if (
      !pngStability.stable ||
      !pngStability.processed ||
      !pngStability.sourceUnchanged
    ) {
      throw new Error(
        `unrelated watch scope evidence failed: ${JSON.stringify(pngStability)}`,
      )
    }
    await host.writeFile(liveReloadPath, liveReloadBefore)
    console.log(
      '[smoke] renderer processed unrelated watch while repository PNG stayed mounted and visible',
    )

    const renderedLinkStatus = (await win.webContents.executeJavaScript(`
        (async () => {
          ${FIND_VIRTUAL_TREE_ROW_SCRIPT}
          const link = (text) => [...document.querySelectorAll('.markdown-body a')]
            .find((node) => node.textContent?.trim() === text);
          let missingActivated = false;
          const renderedTab = [...document.querySelectorAll('.viewer-tab')]
            .find((node) => node.querySelector('.tab-name')?.textContent?.trim() === 'rendered.md');
          renderedTab?.querySelector('.tab-main')?.click();
          for (;;) {
            if (document.querySelector('.viewer-empty.error')) {
              const originalTab = [...document.querySelectorAll('.viewer-tab')]
                .find((node) => node.querySelector('.tab-name')?.textContent?.trim() === 'rendered.md');
              originalTab?.querySelector('.tab-main')?.click();
              for (;;) {
                const yaml = link('Open the YAML fixture');
                if (yaml) {
                  yaml.click();
                  break;
                }
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
              break;
            }
            const missing = missingActivated ? undefined : link('Missing target');
            if (missing && !missingActivated) {
              missingActivated = true;
              missing.click();
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          for (;;) {
            const title = document.querySelector('.viewer-tab.active .tab-name')?.textContent || '';
            const keys = [...document.querySelectorAll('.json-key')]
              .map((node) => node.textContent || '');
            const fixturesOpen = Boolean(
              await findVirtualTreeRow(
                '.directory-row',
                (node) => node.getAttribute('title')?.endsWith('/test/fixtures') &&
                  node.querySelector('.tree-chevron')?.textContent?.trim() === '⌄',
              ),
            );
            if (title.includes('rendered.yml') && keys.some((key) => key.includes('name')) && fixturesOpen) {
              return 'internal tab · YAML tree · tree preserved · ' + location.protocol;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        })()
      `)) as string
    console.log(`[smoke] rendered link routing + YAML OK (${renderedLinkStatus})`)

    const sandboxPolicy = (await win.webContents.executeJavaScript(`
        (async () => {
          ${FIND_VIRTUAL_TREE_ROW_SCRIPT}
          const openWhenReady = async (suffix) => {
            for (;;) {
              const node = await findVirtualTreeRow(
                '.tree-row',
                (candidate) => candidate.getAttribute('title')?.endsWith(suffix),
              );
              if (node) {
                const closedDirectory = node.classList.contains('directory-row') &&
                  node.querySelector('.tree-chevron')?.textContent?.trim() === '›';
                if (!node.classList.contains('directory-row') || closedDirectory) node.click();
                return;
              }
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          };
          await openWhenReady('/test');
          await openWhenReady('/test/fixtures');
          await openWhenReady('/test/fixtures/html-sandbox-attack.html');
          for (;;) {
            const frame = document.querySelector('.html-preview');
            if (frame) return frame.getAttribute('sandbox') || '';
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        })()
      `)) as string
    if (sandboxPolicy !== 'allow-scripts') {
      throw new Error(`unsafe HTML sandbox policy: ${sandboxPolicy}`)
    }
    const iframe = await (async () => {
      for (;;) {
        const frame = win.webContents.mainFrame.frames.find((candidate) =>
          candidate.url.startsWith(`${HTML_PREVIEW_SCHEME}://document/`),
        )
        if (frame) return frame
        await new Promise<void>((resolve) => setTimeout(resolve, 25))
      }
    })()
    const sandboxProbe = await (async (): Promise<{
      ran?: string
      node?: string
      navigation?: string
      popup?: string
      preHead?: string
    }> => {
      for (;;) {
        const probe = (await iframe.executeJavaScript(`({
            ran: document.body?.dataset.ran,
            node: document.body?.dataset.node,
            navigation: document.body?.dataset.navigation,
            popup: document.body?.dataset.popup,
            preHead: globalThis.preHeadRan
          })`)) as {
          ran?: string
          node?: string
          navigation?: string
          popup?: string
          preHead?: string
        }
        if (probe.ran) return probe
        await new Promise<void>((resolve) => setTimeout(resolve, 50))
      }
    })()
    if (
      iframe.origin !== 'null' ||
      sandboxProbe.ran !== 'yes' ||
      sandboxProbe.node !== 'blocked' ||
      sandboxProbe.navigation !== 'blocked' ||
      sandboxProbe.popup !== 'blocked' ||
      sandboxProbe.preHead !== 'yes'
    ) {
      throw new Error(
        `HTML sandbox escape probe failed (${iframe.origin} ${JSON.stringify(sandboxProbe)})`,
      )
    }
    console.log('[smoke] sandboxed HTML blocked node, navigation, and popups')

    const jsonStatus = (await win.webContents.executeJavaScript(`
        (async () => {
          ${FIND_VIRTUAL_TREE_ROW_SCRIPT}
          let file;
          while (!file) {
            file = await findVirtualTreeRow(
              '.file-row',
              (node) => node.getAttribute('title') === ${JSON.stringify(largeJsonPath.path)},
            );
            if (!file) await new Promise((resolve) => setTimeout(resolve, 50));
          }
          file.click();
          return await new Promise((resolve, reject) => {
            const waitForTree = () => {
              const summary = document.querySelector('.json-tree summary')?.textContent || '';
              const renderedNodes = document.querySelectorAll('.json-tree details').length;
              if (summary.includes('[50000]') && renderedNodes > 1) {
                if (renderedNodes > 205) return reject(new Error('JSON tree rendered eagerly: ' + renderedNodes));
                return resolve(renderedNodes + ' nodes for 50000 entries');
              }
              setTimeout(waitForTree, 50);
            };
            waitForTree();
          });
        })()
      `)) as string
    console.log(`[smoke] worker-backed lazy JSON OK (${jsonStatus})`)
    await verifyJsonLines(win, host, largeJsonPath)

    const largeFileStatus = (await win.webContents.executeJavaScript(`
        (async () => {
          ${FIND_VIRTUAL_TREE_ROW_SCRIPT}
          let file;
          while (!file) {
            file = await findVirtualTreeRow(
              '.file-row',
              (node) => node.getAttribute('title') === ${JSON.stringify(largeTextPath.path)},
            );
            if (!file) await new Promise((resolve) => setTimeout(resolve, 50));
          }
          const started = performance.now();
          file.click();
          return await new Promise((resolve) => {
            requestAnimationFrame(() => {
              const firstFrameMs = Math.round(performance.now() - started);
              const waitForPreview = () => {
                const preview = document.querySelector('.large-file-preview');
                const meta = document.querySelector('.source-meta')?.textContent || '';
                if (preview && meta.includes('preview')) {
                  return resolve(meta + ' · first-frame evidence ' + firstFrameMs + 'ms');
                }
                setTimeout(waitForPreview, 50);
              };
              waitForPreview();
            });
          });
        })()
      `)) as string
    console.log(`[smoke] bounded large-file view OK (${largeFileStatus})`)

    const { before: scrollBefore, after: scrollAfter } = await verifyLiveReloadScroll({
      win,
      host,
      path: liveReloadPath,
      contents: liveReloadBefore,
      checkpoint: options.checkpoint,
    })
    console.log(`[smoke] clean tab live-reload preserved scroll (${scrollAfter}px)`)

    await win.webContents.executeJavaScript(`
      [...document.querySelectorAll('[data-viewer-pane]')].find(node =>
        node.querySelector('.viewer-tab.active .tab-main')?.getAttribute('title') === ${JSON.stringify(liveReloadPath.path)})?.querySelector('.cm-content')?.focus();
    `)
    await win.webContents.insertText('saved marker\n')
    await win.webContents.executeJavaScript(`
        new Promise((resolve, reject) => {
          const poll = () => {
            if (document.querySelector('.viewer-tab.active .tab-status')?.textContent?.includes('●')) {
              return resolve(true);
            }
            setTimeout(poll, 25);
          };
          poll();
        })
      `)
    const saveModifier = process.platform === 'darwin' ? 'meta' : 'control'
    win.webContents.sendInputEvent({
      type: 'keyDown',
      keyCode: 'S',
      modifiers: [saveModifier],
    })
    win.webContents.sendInputEvent({
      type: 'keyUp',
      keyCode: 'S',
      modifiers: [saveModifier],
    })
    await (async (): Promise<void> => {
      for (;;) {
        if ((await host.readTextFile(liveReloadPath)).includes('saved marker')) return
        await new Promise<void>((resolve) => setTimeout(resolve, 25))
      }
    })()
    console.log('[smoke] source edit + Ctrl+S save OK')
    const bareNameStatus = await verifyTerminalBareNamePicker(
      win,
      host,
      options.supervisor,
      dirnameHostPath(liveReloadPath),
    )
    await verifyExternalDocuments(win, host, options.supervisor, options.projectState)

    const diffReadability = await verifyDiffReadability(
      win,
      host,
      dirnameHostPath(liveReloadPath),
      options.projectState.get().activeWorkspaceId,
      options.checkpoint,
    )
    const wideDirectoryStatus = await verifyWideDirectoryResponsiveness(
      win,
      host,
      dirnameHostPath(liveReloadPath),
    )
    const result = [
      diffReadability,
      wideDirectoryStatus,
      viewerStatus,
      filenameSearchStatus,
      bareNameStatus,
      renderedFixture,
      richerViewerStatus,
      'stable PNG watch scope',
      renderedLinkStatus,
      'HTML sandboxed',
      jsonStatus,
      largeFileStatus,
      `reload ${scrollBefore}→${scrollAfter}px`,
      'minor save',
    ].join(' · ')
    console.log(`[smoke] viewer content OK (${result})`)
    console.log('HVIR_SMOKE_OK')
    return result
  } catch (error) {
    let state: unknown = { unavailable: true }
    try {
      state = await readViewerContentState(win)
    } catch {
      // Preserve the original failure when the renderer is no longer inspectable.
    }
    throw new Error(
      `Viewer content failed: ${
        error instanceof Error ? error.message : String(error)
      }; state=${JSON.stringify(state)}`,
      { cause: error },
    )
  }
}

function readViewerContentState(win: BrowserWindow): Promise<unknown> {
  return win.webContents.executeJavaScript(`
    (() => {
      return {
        activeTab: Boolean(document.querySelector('.viewer-tab.active')),
        sourceStatus: Boolean(document.querySelector('.source-meta')),
        rendered: Boolean(document.querySelector('.markdown-body')),
        codeMirror: Boolean(document.querySelector('.cm-editor')),
        mergeView: Boolean(document.querySelector('.cm-mergeView')),
        htmlPreview: Boolean(document.querySelector('.html-preview')),
        jsonNodes: document.querySelectorAll('.json-tree details').length,
        largePreview: Boolean(document.querySelector('.large-file-preview')),
        tabStatus: Boolean(document.querySelector('.viewer-tab.active .tab-status')),
        treeRows: document.querySelectorAll('.file-row').length
      };
    })()
  `) as Promise<unknown>
}
