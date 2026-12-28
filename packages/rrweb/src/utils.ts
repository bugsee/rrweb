import type {
  throttleOptions,
  listenerHandler,
  hookResetter,
  blockClass,
  addedNodeMutation,
  DocumentDimension,
  IWindow,
  DeprecatedMirror,
  textMutation,
  IMirror,
} from '@rrweb/types';
import type { Mirror, SlimDOMOptions } from 'rrweb-snapshot';
import {
  isShadowRoot,
  IGNORED_NODE,
  classMatchesRegex,
  _isBlockedInContext,
  _isBlockedElement,
  parentElementOrHost,
} from 'rrweb-snapshot';
import type { RRNode, RRIFrameElement } from 'rrdom';
import dom, {
  getNativeProxy,
  untaintedAddEventListener,
  untaintedRemoveEventListener,
  untaintedSetTimeout,
  untaintedClearTimeout,
} from '@rrweb/utils';
export { nowTimestamp } from '@rrweb/utils';

export function on(
  type: string,
  fn: EventListenerOrEventListenerObject,
  target: Document | IWindow = document,
): listenerHandler {
  const options = { capture: true, passive: true };
  // P22: untainted (Zone.js runs change detection after every event of a listener that went through its wrapper)
  untaintedAddEventListener(target, type, fn, options);
  return () => untaintedRemoveEventListener(target, type, fn, options);
}

// https://github.com/rrweb-io/rrweb/pull/407
const DEPARTED_MIRROR_ACCESS_WARNING =
  'Please stop import mirror directly. Instead of that,' +
  '\r\n' +
  'now you can use replayer.getMirror() to access the mirror instance of a replayer,' +
  '\r\n' +
  'or you can use record.mirror to access the mirror instance during recording.';
/** @deprecated */
export let _mirror: DeprecatedMirror = {
  map: {},
  getId() {
    console.error(DEPARTED_MIRROR_ACCESS_WARNING);
    return -1;
  },
  getNode() {
    console.error(DEPARTED_MIRROR_ACCESS_WARNING);
    return null;
  },
  removeNodeFromMap() {
    console.error(DEPARTED_MIRROR_ACCESS_WARNING);
  },
  has() {
    console.error(DEPARTED_MIRROR_ACCESS_WARNING);
    return false;
  },
  reset() {
    console.error(DEPARTED_MIRROR_ACCESS_WARNING);
  },
};
// (only with a native Proxy: no recovery at import time; without one the access warning on `map` is simply lost)
const NativeProxy =
  typeof window !== 'undefined' && window.Reflect
    ? getNativeProxy()
    : undefined;
if (NativeProxy) {
  _mirror = new NativeProxy(_mirror, {
    get(target, prop, receiver) {
      if (prop === 'map') {
        console.error(DEPARTED_MIRROR_ACCESS_WARNING);
      }
      // eslint-disable-next-line @typescript-eslint/no-unsafe-return
      return Reflect.get(target, prop, receiver);
    },
  });
}

// copy from underscore and modified
export function throttle<T>(
  func: (arg: T) => void,
  wait: number,
  options: throttleOptions = {},
) {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let previous = 0;
  return function (...args: T[]) {
    const now = Date.now();
    if (!previous && options.leading === false) {
      previous = now;
    }
    const remaining = wait - (now - previous);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-this-alias
    const context = this;
    if (remaining <= 0 || remaining > wait) {
      if (timeout) {
        untaintedClearTimeout(timeout);
        timeout = null;
      }
      previous = now;
      func.apply(context, args);
    } else if (!timeout && options.trailing !== false) {
      timeout = untaintedSetTimeout(() => {
        previous = options.leading === false ? 0 : Date.now();
        timeout = null;
        func.apply(context, args);
      }, remaining);
    }
  };
}

export function hookSetter<T>(
  target: T,
  key: string | number | symbol,
  // P27 `skip`: asked when set, before the deferral
  d: PropertyDescriptor & { skip?: (self: T) => boolean },
  isRevoked?: boolean,
  win = window,
): hookResetter {
  if (isRevoked) {
    // kept for callers that restore a descriptor themselves
    win.Object.defineProperty(target, key, d);
    return () => undefined;
  }
  const original = win.Object.getOwnPropertyDescriptor(target, key);
  // P20: the accessor the hook sits in front of: the own one, else the one the property inherits, so the hooked
  // property still reads and writes as before (a hook that defines `set` alone leaves a property without a getter)
  let inherited: PropertyDescriptor | undefined = original;
  if (!original) {
    let proto = win.Object.getPrototypeOf(target) as object | null;
    while (proto && !inherited) {
      inherited = win.Object.getOwnPropertyDescriptor(proto, key);
      proto = win.Object.getPrototypeOf(proto) as object | null;
    }
  }
  let active = true;
  const hooked: PropertyDescriptor = {
    // eslint-disable-next-line @typescript-eslint/unbound-method
    get: inherited?.get,
    set(value) {
      // put hooked setter into event loop to avoid of set latency
      let skip = false;
      try {
        skip = !!d.skip?.(this as T);
      } catch {
        skip = true; // fail closed; the page's own write below always happens
      }
      if (active && !skip)
        untaintedSetTimeout(() => {
          d.set!.call(this, value);
        }, 0);
      if (inherited && inherited.set) {
        inherited.set.call(this, value);
      }
    },
  };
  if (!original) {
    hooked.configurable = true;
    hooked.enumerable = inherited?.enumerable ?? false;
  }
  win.Object.defineProperty(target, key, hooked);
  return () => {
    try {
      const current = win.Object.getOwnPropertyDescriptor(target, key);
      // P20: something else hooked the property after this did: that stays, and this one only passes through to what
      // it hooked (undoing the page's hook would break the page; a restore of ours over it would drop it)
      if (current && current.set !== hooked.set) {
        active = false;
        return;
      }
      if (original) win.Object.defineProperty(target, key, original);
      else delete (target as Record<PropertyKey, unknown>)[key];
    } catch {
      active = false; // not restorable (the page made it non-configurable): stop recording through it
    }
  };
}

export function getWindowScroll(win: Window) {
  const doc = win.document;
  return {
    left: doc.scrollingElement
      ? doc.scrollingElement.scrollLeft
      : win.pageXOffset !== undefined
      ? win.pageXOffset
      : doc.documentElement.scrollLeft ||
        (doc?.body && dom.parentElement(doc.body)?.scrollLeft) ||
        doc?.body?.scrollLeft ||
        0,
    top: doc.scrollingElement
      ? doc.scrollingElement.scrollTop
      : win.pageYOffset !== undefined
      ? win.pageYOffset
      : doc?.documentElement.scrollTop ||
        (doc?.body && dom.parentElement(doc.body)?.scrollTop) ||
        doc?.body?.scrollTop ||
        0,
  };
}

export function getWindowHeight(): number {
  return (
    window.innerHeight ||
    (document.documentElement && document.documentElement.clientHeight) ||
    (document.body && document.body.clientHeight)
  );
}

export function getWindowWidth(): number {
  return (
    window.innerWidth ||
    (document.documentElement && document.documentElement.clientWidth) ||
    (document.body && document.body.clientWidth)
  );
}

/**
 * Returns the given node as an HTMLElement if it is one, otherwise the parent node as an HTMLElement
 * @param node - node to check
 * @returns HTMLElement or null
 */

export function closestElementOfNode(node: Node | null): HTMLElement | null {
  // Bugsee (P19): a node directly under a shadow root (and the root itself) belongs to the shadow host
  return parentElementOrHost(node);
}

/**
 * Checks if the given element set to be blocked by rrweb
 * @param node - node to check
 * @param blockClass - class name to check
 * @param blockSelector - css selectors to check
 * @param checkAncestors - whether to search through parent nodes for the block class
 * @returns true/false if the node was blocked or not
 */
export function isBlocked(
  node: Node | null,
  blockClass: blockClass,
  blockSelector: string | null,
  checkAncestors: boolean,
): boolean {
  if (!node) {
    return false;
  }
  const el = closestElementOfNode(node);

  if (!el) {
    return false;
  }

  try {
    if (typeof blockClass === 'string') {
      if (el.classList.contains(blockClass)) return true;
      if (checkAncestors && closestAcrossShadow(el, '.' + blockClass))
        return true;
    } else {
      if (classMatchesRegex(el, blockClass, checkAncestors)) return true;
    }
  } catch (e) {
    // e
  }
  if (blockSelector) {
    // an invalid selector throws, as before (swallowing it would fail open)
    if (el.matches(blockSelector)) return true;
    if (checkAncestors && closestAcrossShadow(el, blockSelector)) return true;
  }
  return false;
}

/**
 * Bugsee (P19): `el.closest(selector)` that continues from each shadow host outwards (`closest` stops at the shadow
 * boundary, so a block mark on a host's ancestor did not reach a node inside its shadow tree). A selector that
 * throws throws, as `closest` does.
 */
function closestAcrossShadow(el: Element, selector: string): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (cur.closest(selector) !== null) return true;
    const root: Node = dom.getRootNode(cur);
    // a document root (the common case) ends the walk without the shadow-root checks
    cur =
      root.nodeType === root.DOCUMENT_FRAGMENT_NODE && isShadowRoot(root)
        ? dom.host(root)
        : null;
  }
  return false;
}

/**
 * Bugsee (P10): the block decision the recorder applies to what it observes (added subtrees, child-list, text and
 * attribute changes, input, scroll, media, mouse and selection events), matching the serializer's: an element that
 * matches `unblockSelector` is recorded with its content even if it also matches the block class/selector, an
 * ancestor's block is never lifted, and an invalid `unblockSelector` blocks everything (fail closed, as the snapshot
 * does). `isBlocked` alone ignored `unblockSelector`, so an unblocked element was snapshotted with its children but
 * added by a mutation without them, and nothing inside it was observed after the snapshot.
 *
 * Without `unblockSelector` this is exactly `isBlocked`. With it, the common case (nothing blocked) costs one cached
 * selector-validity check more; only a node that `isBlocked` reports is re-checked with the unblock rule.
 */
export function isBlockedForRecord(
  node: Node | null,
  blockClass: blockClass,
  blockSelector: string | null,
  unblockSelector: string | null | undefined,
  checkAncestors: boolean,
): boolean {
  const blocked = isBlocked(node, blockClass, blockSelector, checkAncestors);
  if (!unblockSelector) return blocked;
  const el = node && closestElementOfNode(node);
  if (!el) return blocked;
  if (!blocked) {
    // not blocked: still blocked if the unblock selector is invalid (fail closed); the validity is cached
    return _isBlockedElement(el, blockClass, blockSelector, unblockSelector);
  }
  if (!checkAncestors)
    return _isBlockedElement(el, blockClass, blockSelector, unblockSelector);
  // The snapshot's rule, not `_isBlockedInContext`'s (which, for iframes, also treats an unblocked ancestor as blocked):
  // the snapshot serializes an unblocked element WITH its children, so only an ancestor (shadow hosts included) that is
  // blocked under the unblock rule hides what is inside it.
  try {
    let node: Node | null = el;
    while (node) {
      if (
        node.nodeType === node.ELEMENT_NODE &&
        _isBlockedElement(
          node as HTMLElement,
          blockClass,
          blockSelector,
          unblockSelector,
        )
      )
        return true;
      const parent: Node | null = dom.parentNode(node);
      node = parent ?? (isShadowRoot(node) ? dom.host(node) : null);
    }
    return false;
  } catch {
    return true; // fail closed
  }
}

/**
 * Whether an iframe element is blocked: matched by `blockClass` / `blockSelector` (unless `unblockSelector`
 * opts it back in), or nested in a blocked ancestor. This is the same predicate the snapshot applies when it
 * decides to serialize the element as a placeholder, and it fails closed (a selector that throws is treated
 * as blocked). A blocked iframe is a placeholder only: its document is never serialized, observed or emitted.
 */
export function isIframeBlocked(
  iframeEl: HTMLIFrameElement,
  blockClass: blockClass,
  blockSelector: string | null,
  unblockSelector: string | null,
): boolean {
  return _isBlockedInContext(
    iframeEl,
    blockClass,
    blockSelector,
    unblockSelector,
  );
}

export function isSerialized(n: Node, mirror: Mirror): boolean {
  return mirror.getId(n) !== -1;
}

export function isIgnored(
  n: Node,
  mirror: Mirror,
  slimDOMOptions: SlimDOMOptions,
): boolean {
  if ((n as Element).tagName === 'TITLE' && slimDOMOptions.headTitleMutations) {
    // we do this check here but not in rrweb-snapshot
    // to block mutations/animations on the title.
    // the headTitleMutations option isn't intended to block recording of the initial value
    return true;
  }
  // The main part of the slimDOM check happens in
  // rrweb-snapshot::serializeNodeWithId
  return mirror.getId(n) === IGNORED_NODE;
}

export function isAncestorRemoved(target: Node, mirror: Mirror): boolean {
  if (isShadowRoot(target)) {
    return false;
  }
  const id = mirror.getId(target);
  if (!mirror.has(id)) {
    return true;
  }
  const parent = dom.parentNode(target);
  if (parent && parent.nodeType === target.DOCUMENT_NODE) {
    return false;
  }
  // if the root is not document, it means the node is not in the DOM tree anymore
  if (!parent) {
    return true;
  }
  return isAncestorRemoved(parent, mirror);
}

export function legacy_isTouchEvent(
  event: MouseEvent | TouchEvent | PointerEvent,
): event is TouchEvent {
  return Boolean((event as TouchEvent).changedTouches);
}

export function polyfill(win = window) {
  if ('NodeList' in win && !win.NodeList.prototype.forEach) {
    // eslint-disable-next-line @typescript-eslint/unbound-method
    win.NodeList.prototype.forEach = Array.prototype
      .forEach as unknown as NodeList['forEach'];
  }

  if ('DOMTokenList' in win && !win.DOMTokenList.prototype.forEach) {
    // eslint-disable-next-line @typescript-eslint/unbound-method
    win.DOMTokenList.prototype.forEach = Array.prototype
      .forEach as unknown as DOMTokenList['forEach'];
  }
}

type ResolveTree = {
  value: addedNodeMutation;
  children: ResolveTree[];
  parent: ResolveTree | null;
};

export function queueToResolveTrees(queue: addedNodeMutation[]): ResolveTree[] {
  const queueNodeMap: Record<number, ResolveTree> = {};
  const putIntoMap = (
    m: addedNodeMutation,
    parent: ResolveTree | null,
  ): ResolveTree => {
    const nodeInTree: ResolveTree = {
      value: m,
      parent,
      children: [],
    };
    queueNodeMap[m.node.id] = nodeInTree;
    return nodeInTree;
  };

  const queueNodeTrees: ResolveTree[] = [];
  for (const mutation of queue) {
    const { nextId, parentId } = mutation;
    if (nextId && nextId in queueNodeMap) {
      const nextInTree = queueNodeMap[nextId];
      if (nextInTree.parent) {
        const idx = nextInTree.parent.children.indexOf(nextInTree);
        nextInTree.parent.children.splice(
          idx,
          0,
          putIntoMap(mutation, nextInTree.parent),
        );
      } else {
        const idx = queueNodeTrees.indexOf(nextInTree);
        queueNodeTrees.splice(idx, 0, putIntoMap(mutation, null));
      }
      continue;
    }
    if (parentId in queueNodeMap) {
      const parentInTree = queueNodeMap[parentId];
      parentInTree.children.push(putIntoMap(mutation, parentInTree));
      continue;
    }
    queueNodeTrees.push(putIntoMap(mutation, null));
  }

  return queueNodeTrees;
}

export function iterateResolveTree(
  tree: ResolveTree,
  cb: (mutation: addedNodeMutation) => unknown,
) {
  cb(tree.value);
  /**
   * The resolve tree was designed to reflect the DOM layout,
   * but we need append next sibling first, so we do a reverse
   * loop here.
   */
  for (let i = tree.children.length - 1; i >= 0; i--) {
    iterateResolveTree(tree.children[i], cb);
  }
}

export type AppendedIframe = {
  mutationInQueue: addedNodeMutation;
  builtNode: HTMLIFrameElement | RRIFrameElement;
};

export function isSerializedIframe<TNode extends Node | RRNode>(
  n: TNode,
  mirror: IMirror<TNode>,
): boolean {
  return Boolean(n.nodeName === 'IFRAME' && mirror.getMeta(n));
}

export function isSerializedStylesheet<TNode extends Node | RRNode>(
  n: TNode,
  mirror: IMirror<TNode>,
): boolean {
  return Boolean(
    n.nodeName === 'LINK' &&
      n.nodeType === n.ELEMENT_NODE &&
      (n as HTMLElement).getAttribute &&
      (n as HTMLElement).getAttribute('rel') === 'stylesheet' &&
      mirror.getMeta(n),
  );
}

export function getBaseDimension(
  node: Node,
  rootIframe: Node,
): DocumentDimension {
  const frameElement = node.ownerDocument?.defaultView?.frameElement;
  if (!frameElement || frameElement === rootIframe) {
    return {
      x: 0,
      y: 0,
      relativeScale: 1,
      absoluteScale: 1,
    };
  }

  const frameDimension = frameElement.getBoundingClientRect();
  const frameBaseDimension = getBaseDimension(frameElement, rootIframe);
  // the iframe element may have a scale transform
  const relativeScale = frameDimension.height / frameElement.clientHeight;
  return {
    x:
      frameDimension.x * frameBaseDimension.relativeScale +
      frameBaseDimension.x,
    y:
      frameDimension.y * frameBaseDimension.relativeScale +
      frameBaseDimension.y,
    relativeScale,
    absoluteScale: frameBaseDimension.absoluteScale * relativeScale,
  };
}

// Currently used on both record and replay side; should we separate into two functions?
// e.g. `n instanceof BaseRRNode` is avoided so the recorder bundle doesn't pull in rrdom
export function hasShadowRoot<T extends Node | RRNode>(
  n: T,
): n is T & { shadowRoot: ShadowRoot } {
  if (!n) return false;
  if ('RRNodeType' in n && 'shadowRoot' in n) {
    return Boolean(n.shadowRoot);
  }
  return Boolean(dom.shadowRoot(n as unknown as Element));
}

/**
 * `nodeType` and `parentNode` of a replayed node. In a form, `form.nodeType` is
 * the field with that name if there is one, so they are not read from the node.
 */
export function nodeTypeOf(n: Node | RRNode): number {
  if ('RRNodeType' in n) return n.nodeType;
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const get = Object.getOwnPropertyDescriptor(Node.prototype, 'nodeType')?.get;
  return get ? (get.call(n) as number) : n.nodeType;
}

export function parentNodeOf(n: Node | RRNode): Node | RRNode | null {
  return 'RRNodeType' in n ? n.parentNode : dom.parentNode(n);
}

/** Scroll position of an element, or of the window of a document. */
export function scrollPosition(n: Node): [x: number, y: number] | null {
  if (nodeTypeOf(n) !== Node.DOCUMENT_NODE)
    return [(n as Element).scrollLeft, (n as Element).scrollTop];
  const win = (n as Document).defaultView;
  return win && [win.scrollX, win.scrollY];
}

/** Whether a node is at a position, or as near to it as its content allows. */
export function isScrolledTo(n: Node, to: { x: number; y: number }): boolean {
  const el =
    nodeTypeOf(n) === Node.DOCUMENT_NODE
      ? (n as Document).scrollingElement
      : (n as Element);
  if (!el) return false;
  const x = Math.min(to.x, el.scrollWidth - el.clientWidth);
  const y = Math.min(to.y, el.scrollHeight - el.clientHeight);
  return Math.abs(el.scrollLeft - x) < 1 && Math.abs(el.scrollTop - y) < 1;
}

export function scrollNode(n: Node, options: ScrollToOptions) {
  try {
    (nodeTypeOf(n) === Node.DOCUMENT_NODE
      ? (n as Document).defaultView
      : (n as Element)
    )?.scrollTo(options);
  } catch (error) {
    // Seldomly the target of a scroll was removed before its last scroll event.
  }
}

/**
 * Whether a node can contain children, i.e. is an Element, Document or
 * DocumentFragment which properly support appendChild or removeChild.
 * Duck typing against those methods won't work as they are in fact present
 * on leaf nodes, but throw a HierarchyRequestError/DOMException when used
 */
export function canContainChildren(node: Node | RRNode): boolean {
  const nodeType = nodeTypeOf(node);
  return (
    nodeType === Node.ELEMENT_NODE ||
    nodeType === Node.DOCUMENT_NODE ||
    nodeType === Node.DOCUMENT_FRAGMENT_NODE
  );
}

/**
 * Traverses a CSSRuleList to find a nested rule at the given position.
 *
 * Returns null instead of throwing if the rule doesn't exist. This is important
 * because during replay:
 * - StyleDeclaration events may reference rules added dynamically that don't
 *   exist yet due to timing/ordering issues
 * - StyleSheetRule events that create rules may not have been processed yet
 * - Constructed/adopted stylesheets may not be fully synchronized
 *
 * @param rules - The CSSRuleList to traverse
 * @param position - Array of indices, e.g., [0, 1, 0] for rules[0].cssRules[1].cssRules[0]
 * @returns The nested rule, or null if not found
 */
export function getNestedRule(
  rules: CSSRuleList,
  position: number[],
): CSSGroupingRule | null {
  const rule = rules?.[position[0]] as CSSGroupingRule | null;
  if (!rule) {
    return null;
  }
  if (position.length === 1) {
    return rule;
  } else {
    return getNestedRule(rule.cssRules, position.slice(1));
  }
}

export function getPositionsAndIndex(nestedIndex: number[]) {
  const positions = [...nestedIndex];
  const index = positions.pop();
  return { positions, index };
}

/**
 * Returns the latest mutation in the queue for each node.
 * @param mutations - mutations The text mutations to filter.
 * @returns The filtered text mutations.
 */
export function uniqueTextMutations(mutations: textMutation[]): textMutation[] {
  const idSet = new Set<number>();
  const uniqueMutations: textMutation[] = [];

  for (let i = mutations.length; i--; ) {
    const mutation = mutations[i];
    if (!idSet.has(mutation.id)) {
      uniqueMutations.push(mutation);
      idSet.add(mutation.id);
    }
  }

  return uniqueMutations;
}

export class StyleSheetMirror {
  private id = 1;
  private styleIDMap = new WeakMap<CSSStyleSheet, number>();

  getId(stylesheet: CSSStyleSheet): number {
    return this.styleIDMap.get(stylesheet) ?? -1;
  }

  has(stylesheet: CSSStyleSheet): boolean {
    return this.styleIDMap.has(stylesheet);
  }

  /**
   * @returns If the stylesheet is in the mirror, returns the id of the stylesheet. If not, return the new assigned id.
   */
  add(stylesheet: CSSStyleSheet, id?: number): number {
    if (this.has(stylesheet)) return this.getId(stylesheet);
    let newId: number;
    if (id === undefined) {
      newId = this.id++;
    } else newId = id;
    this.styleIDMap.set(stylesheet, newId);
    return newId;
  }

  reset(): void {
    this.styleIDMap = new WeakMap();
    this.id = 1;
  }

  generateId(): number {
    return this.id++;
  }
}

/**
 * Get the direct shadow host of a node in shadow dom. Returns null if it is not in a shadow dom.
 */
export function getShadowHost(n: Node): Element | null {
  let shadowHost: Element | null = null;
  if (
    'getRootNode' in n &&
    dom.getRootNode(n)?.nodeType === Node.DOCUMENT_FRAGMENT_NODE &&
    dom.host(dom.getRootNode(n) as ShadowRoot)
  )
    shadowHost = dom.host(dom.getRootNode(n) as ShadowRoot);
  return shadowHost;
}

/**
 * Get the root shadow host of a node in nested shadow doms. Returns the node itself if it is not in a shadow dom.
 */
export function getRootShadowHost(n: Node): Node {
  let rootShadowHost: Node = n;

  let shadowHost: Element | null;
  // If n is in a nested shadow dom.
  while ((shadowHost = getShadowHost(rootShadowHost)))
    rootShadowHost = shadowHost;

  return rootShadowHost;
}

export function shadowHostInDom(n: Node): boolean {
  const doc = dom.ownerDocument(n);
  if (!doc) return false;
  const shadowHost = getRootShadowHost(n);
  return dom.contains(doc, shadowHost);
}

export function inDom(n: Node): boolean {
  const doc = dom.ownerDocument(n);
  if (!doc) return false;
  return dom.contains(doc, n) || shadowHostInDom(n);
}
