/** These scenarios print a link at the top left of a cleared terminal. Exercise
 * the native pane's pointer sequence, including the platform activation modifier. */
export const terminalLinkGesture = `
  {
    const canvas = document.querySelector('.terminal-deck:not([hidden]) .terminal-surface.active .native-terminal-pane canvas');
    if (canvas instanceof HTMLCanvasElement) {
      const rect = canvas.getBoundingClientRect();
      const mac = navigator.platform.includes('Mac');
      for (const type of ['pointermove', 'pointerdown', 'pointerup']) {
        canvas.dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true,
          clientX: rect.left + 24, clientY: rect.top + 8,
          button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerdown' ? 1 : 0,
          ctrlKey: !mac, metaKey: mac,
        }));
      }
    }
  }
`
