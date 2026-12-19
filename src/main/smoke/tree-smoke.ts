/**
 * Shared browser-side helper string for smoke scenarios locating rows inside the
 * virtualized Files rail (`.tree-scroll`). Checks mounted rows first, then steps
 * through the scroll container one viewport at a time so off-screen virtualized
 * entries mount before matching.
 */
export const FIND_VIRTUAL_TREE_ROW_SCRIPT = `
const findVirtualTreeRow = async (selector, predicate) => {
  const match = () => [...document.querySelectorAll(selector)].find(predicate);
  const immediate = match();
  if (immediate) return immediate;
  const scroller = document.querySelector('.files-panel .tree-scroll');
  if (!scroller) return undefined;
  const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  if (maxScroll <= 0) return match();
  const step = Math.max(150, scroller.clientHeight - 50);
  const candidates = [maxScroll, 0];
  for (let top = step; top < maxScroll; top += step) {
    candidates.push(top);
  }
  const waitFrame = () => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(resolve))
  );
  for (const top of candidates) {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new Event('scroll'));
    await waitFrame();
    const found = match();
    if (found) return found;
  }
  return undefined;
};
`
