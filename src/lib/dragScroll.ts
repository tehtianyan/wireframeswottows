/**
 * AUTO-SCROLL WHILE DRAGGING (UAT b.iv).
 *
 * "Auto-scrolling the grid when a note is dragged above its top edge."
 *
 * Without it the wall has a reach limit rather than a size limit: the capture
 * board's panels scroll INTERNALLY and cap their height, so a note at the
 * bottom of a long panel cannot be dropped at the top of it at all — you can
 * see the destination or hold the note, never both. Nothing is refused and no
 * error appears; the gesture is simply impossible, which is the worst kind of
 * missing feature because it looks like one that does not exist.
 *
 * IT SCROLLS THE BOX UNDER THE POINTER, which is what makes it work for both
 * drags with one implementation. The capture board wants a panel scrolled; the
 * matrix wants the page scrolled; a quadrant cell wants its own cell scrolled.
 * All three are "the nearest scrollable ancestor of whatever is under the
 * pointer", so none of them has to be named here — and a layout added later
 * gets it for free.
 *
 * CALLED FROM THE DRAG'S EXISTING rAF LOOP, never from the pointermove
 * handler. The two drag hooks already paint the ghost on an animation frame
 * precisely so pointer movement does not drive React, and scrolling on every
 * raw move event would both overshoot on a fast pointer and fight that rule.
 */

/** How close to an edge the pointer has to be, in px, before it scrolls. */
const EDGE = 56;
/** The fastest it scrolls, in px per frame, at the very edge. */
const MAX_SPEED = 18;

function scrollableAncestor(el: Element | null): Element | null {
  let node: Element | null = el;
  while (node && node !== document.body) {
    const style = window.getComputedStyle(node);
    const scrolls = /(auto|scroll|overlay)/.test(`${style.overflowY}`);
    if (scrolls && node.scrollHeight - node.clientHeight > 2) return node;
    node = node.parentElement;
  }
  return null;
}

/**
 * Scrolls whatever is under (x, y) toward the edge the pointer is near.
 *
 * Returns true when it scrolled something, which the caller can use to keep
 * requesting frames. Falls through to the WINDOW when nothing under the
 * pointer scrolls internally — a board laid out in one long column scrolls the
 * document, and the requirement is about reaching the top either way.
 */
export function edgeScroll(x: number, y: number): boolean {
  // THE GHOST IS UNDER THE POINTER AND MUST NOT BE MEASURED. It is portalled
  // to document.body and `pointer-events: none`, so elementFromPoint skips it
  // — but a wrapper that forgot that would otherwise make the ghost its own
  // scroll container and nothing would ever move.
  const under = document.elementFromPoint(x, y);
  const box = scrollableAncestor(under);

  if (box) {
    const r = box.getBoundingClientRect();
    const up = y - r.top;
    const down = r.bottom - y;
    // Only when there is somewhere to go. At the top of a panel, pulling
    // further up must do nothing rather than appear to be ignored because the
    // speed happened to round to zero.
    if (up < EDGE && box.scrollTop > 0) {
      box.scrollTop -= speed(up);
      return true;
    }
    if (down < EDGE && box.scrollTop < box.scrollHeight - box.clientHeight - 1) {
      box.scrollTop += speed(down);
      return true;
    }
    // A panel under the pointer that cannot scroll further deliberately does
    // NOT fall through to the window: the person is reaching inside that
    // panel, and sliding the page under them instead would move the target.
    if (up < EDGE || down < EDGE) return false;
  }

  const h = window.innerHeight;
  if (y < EDGE && window.scrollY > 0) {
    window.scrollBy(0, -speed(y));
    return true;
  }
  if (y > h - EDGE) {
    window.scrollBy(0, speed(h - y));
    return true;
  }
  return false;
}

/**
 * Faster the closer to the edge, and never zero inside the band.
 *
 * Linear from 1px/frame at the band's inner limit to MAX_SPEED at the edge,
 * and clamped at the edge rather than growing without bound — a pointer
 * dragged past the viewport reports a negative distance, and an unclamped
 * ramp would then jump the scroll by hundreds of pixels in one frame.
 */
function speed(distance: number): number {
  const d = Math.max(0, Math.min(EDGE, distance));
  return Math.max(1, Math.round(((EDGE - d) / EDGE) * MAX_SPEED));
}
