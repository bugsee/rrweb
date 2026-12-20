import { untaintedQueueMicrotask } from '@rrweb/utils';
/**
 * What a recorder knows about the scroll offsets of elements, so that a snapshot reads `scrollLeft` / `scrollTop`
 * (a read forces layout when the DOM was just written) only where an offset can be non-zero.
 *
 * An element leaves offset 0 only by scrolling, and a scroll fires a `scroll` event at it. While a document's scroll
 * events are watched ({@link ScrollTracker.watch}), every element of it that scrolls is remembered
 * ({@link ScrollTracker.saw}), and so is every element a read found at a non-zero offset. A serialization pass that
 * started after the watch began ({@link ScrollTracker.pass}) reads only the remembered elements of that document: the
 * pass before it read every element, after the watch had begun or within the same task, so nothing scrolled before
 * the watch is missed. A pass that started earlier reads every element, as one without a tracker does.
 *
 * Remembered elements are read live: an offset that went back to 0 (a scroll back, a removal) is seen.
 *
 * Scroll events are dispatched with the next rendering of the page, not when the offset changes, and a hidden page
 * does not render. So while a document is hidden a pass reads all of its elements; and an element scrolled by script
 * in the frame a pass runs in is missed by that pass and corrected by its Scroll event right after it (a player that
 * starts at that snapshot shows it unscrolled until then).
 *
 * Not covered: elements inside a shadow root (their scroll events reach only that root's listener, which may start
 * after they scrolled); a pass reads them as one without a tracker does.
 */
export class ScrollTracker {
  private readonly scrolled = new WeakSet<Element>();
  /** per watched document (or shadow root): the tick its watch began */
  private readonly watched = new WeakMap<Node, number>();
  /** roots whose watch ended: their events have a gap, so no pass relies on them again */
  private readonly ended = new WeakSet<Node>();
  private ticks = 0;

  /** Remember the target of a `scroll` event. A document's own scroll is its scrolling element's. */
  public saw(target: EventTarget | null) {
    if (!target) return;
    const node = target as Node;
    const el =
      node.nodeType === 9 // DOCUMENT_NODE
        ? (node as Document).scrollingElement ||
          (node as Document).documentElement
        : node;
    if (el && el.nodeType === 1) this.scrolled.add(el as Element);
  }

  /** Begin watching the scroll events of `root`; the returned function ends it. */
  public watch(root: Node): () => void {
    if (!this.ended.has(root)) this.watched.set(root, ++this.ticks);
    return () => {
      this.watched.delete(root);
      this.ended.add(root);
    };
  }

  /** Begin a serialization pass. */
  public pass(): ScrollPass {
    return { tracker: this, tick: ++this.ticks };
  }

  /**
   * Whether `pass` must read the offset of `el`. `newlyAdded` elements are not read unless they scrolled (their offset
   * is 0 when they are added, and a later scroll fires an event).
   */
  public mustRead(el: Element, pass: ScrollPass, newlyAdded: boolean) {
    if (this.scrolled.has(el)) return true;
    if (newlyAdded) return false;
    const doc = el.ownerDocument;
    const since = this.watched.get(doc);
    if (since === undefined || since >= pass.tick) return true;
    // a hidden page dispatches no scroll events (they wait for its rendering): an offset may have changed unseen.
    // Read once per document and task: visibility changes only between tasks, and a sliced pass spans several, so
    // what a slice read is forgotten when its task ends (P17)
    if (pass.doc !== doc) {
      if (pass.doc === undefined)
        untaintedQueueMicrotask(() => {
          pass.doc = undefined;
          pass.hidden = undefined;
        });
      pass.doc = doc;
      pass.hidden = !!doc.hidden;
    }
    return pass.hidden === true;
  }

  /** Remember an element a read found at a non-zero offset. */
  public found(el: Element) {
    this.scrolled.add(el);
  }
}

/** One serialization pass's view of a {@link ScrollTracker} (see {@link ScrollTracker.pass}). */
export type ScrollPass = {
  tracker: ScrollTracker;
  tick: number;
  /** the document last asked about in this task, and whether it is hidden (read once per document and task) */
  doc?: Document;
  hidden?: boolean;
};
