import type { Mirror } from 'rrweb-snapshot';
import { NodeType } from '@rrweb/types';
import { callbackWrapper } from './error-handler';

/**
 * A blocked element is recorded as a placeholder of the size it had when it was serialized (`rr_width`/`rr_height`).
 * Media is blocked by default, and an image added before it loads is 0x0 then, so the placeholder would stay that size
 * until the next checkout. A ResizeObserver on the blocked elements only (a few, never the whole page) reports the
 * size changes as attribute mutations. It fires once when it starts observing, so a size that changed between the
 * serialization and the first frame is reported too. Only media elements are watched (iframes, objects and embeds can size themselves to their content, as a text container does): the size of a
 * blocked text container (a contenteditable growing a line per Enter) would be a channel into what it holds.
 */
const WATCHED = new Set(['IMG', 'VIDEO', 'AUDIO', 'CANVAS', 'SVG', 'PICTURE']);

export class BlockedSizeTracker {
  /** one observer per window; null: that window's ResizeObserver is not ours to use */
  private observers = new Map<Window, ResizeObserver | null>();
  private stopped = false;
  /** the size last recorded (serialized or reported) of each tracked element */
  private sizes = new WeakMap<Element, string>();

  constructor(
    private mirror: Mirror,
    private report: (el: Element, width: string, height: string) => void,
    private done: () => void = () => undefined,
    /** a known element serialized again at another size (a checkout): what was queued for it is stale */
    private refreshed: (el: Element) => void = () => undefined,
  ) {}

  /** Called for each node the serializer produced: starts watching it when it was serialized as a blocked placeholder. */
  public trackSerialized(n: Node) {
    try {
      const meta = this.mirror.getMeta(n);
      if (
        !meta ||
        meta.type !== NodeType.Element ||
        meta.attributes.rr_width === undefined ||
        !WATCHED.has((n as Element).nodeName.toUpperCase())
      )
        return;
      this.track(n as Element, meta.attributes);
    } catch {
      // a recorder must never break the page
    }
  }

  private track(el: Element, attributes: Record<string, unknown>) {
    if (this.stopped) return;
    const win = el.ownerDocument?.defaultView;
    if (!win) return;
    // a checkout serializes it again, at the size it has now: that is what replay holds
    const known = this.sizes.has(el);
    const size = `${String(attributes.rr_width)} ${String(
      attributes.rr_height,
    )}`;
    if (known && this.sizes.get(el) !== size) this.refreshed(el);
    let observer = this.observers.get(win);
    if (observer === undefined) {
      this.sweep();
      observer = this.create(win);
      this.observers.set(win, observer);
    }
    if (!observer) return;
    this.sizes.set(el, size);
    if (!known) observer.observe(el);
  }

  private create(win: Window): ResizeObserver | null {
    // Zone.js keeps the original under a symbol: its patched class runs change detection on every notification
    const w = win as unknown as Record<string, unknown>;
    const zoned = w.__zone_symbol__ResizeObserver;
    const Ctor = zoned || w.ResizeObserver;
    // a polyfill (or a page's own wrapper) is not ours to rely on
    if (
      typeof Ctor !== 'function' ||
      (!zoned &&
        !Function.prototype.toString.call(Ctor).includes('[native code]'))
    )
      return null;
    const observer: ResizeObserver = new (Ctor as typeof ResizeObserver)(
      callbackWrapper((entries: ResizeObserverEntry[]) =>
        this.onResize(entries, observer),
      ),
    );
    return observer;
  }

  /** Releases the observers of windows that are gone (a removed iframe): they would keep its page alive until stop. */
  private sweep() {
    for (const [win, observer] of this.observers) {
      let gone = false;
      try {
        gone = win.closed || !win.document || !win.document.defaultView;
      } catch {
        gone = true;
      }
      if (gone) {
        observer?.disconnect();
        this.observers.delete(win);
      }
    }
  }

  private onResize(entries: ResizeObserverEntry[], observer: ResizeObserver) {
    for (const entry of entries) {
      const el = entry.target;
      // removed (or not recorded any more): nothing to say, and nothing to keep watching
      const meta = this.mirror.getMeta(el);
      if (
        !el.isConnected ||
        this.mirror.getId(el) === -1 ||
        // no longer a placeholder (its block was lifted)
        !meta ||
        meta.type !== NodeType.Element ||
        meta.attributes.rr_width === undefined ||
        meta.attributes.rr_width === null
      ) {
        observer.unobserve(el);
        this.sizes.delete(el);
        continue;
      }
      const { width, height } = el.getBoundingClientRect();
      const w = `${width}px`;
      const h = `${height}px`;
      const size = `${w} ${h}`;
      if (this.sizes.get(el) === size) continue;
      this.sizes.set(el, size);
      this.report(el, w, h);
    }
    this.done();
  }

  public disconnect() {
    this.stopped = true; // the final flush of a stop serializes (and would watch) once more
    this.observers.forEach((o) => o?.disconnect());
    this.observers.clear();
    this.sizes = new WeakMap();
  }
}
