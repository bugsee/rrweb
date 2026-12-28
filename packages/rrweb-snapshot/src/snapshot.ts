import type {
  MaskInputOptions,
  SlimDOMOptions,
  MaskTextFn,
  MaskInputFn,
  MaskAttributeFn,
  KeepIframeSrcFn,
  ICanvas,
  DialogAttributes,
} from './types';
import { NodeType } from '@rrweb/types';
import type {
  serializedNode,
  serializedNodeWithId,
  serializedElementNodeWithId,
  elementNode,
  attributes,
  mediaAttributes,
  DataURLOptions,
} from '@rrweb/types';
import {
  Mirror,
  is2DCanvasBlank,
  isElement,
  isShadowRoot,
  resolveInputValue,
  shouldMaskOptionSelection,
  MASKED_CHOICE,
  isNativeShadowDom,
  stringifyStylesheet,
  getInputType,
  canSeeIntoSrcdoc,
  toLowerCase,
  extractFileExtension,
  absolutifyURLs,
  markCssSplits,
  contentDocumentOf,
  contentWindowOf,
} from './snapshot-utils';
import dom, {
  untaintedSetTimeout,
  untaintedClearTimeout,
  untaintedAddEventListener,
  untaintedRemoveEventListener,
  arrayFrom,
} from '@rrweb/utils';
import type { ScrollPass } from './scroll-tracker';

/** What `maskAllInputs: true` masks; the one list, shared with `record()`. */
export const MASK_ALL_INPUTS: MaskInputOptions = {
  color: true,
  date: true,
  'datetime-local': true,
  email: true,
  month: true,
  number: true,
  range: true,
  search: true,
  tel: true,
  text: true,
  time: true,
  url: true,
  week: true,
  textarea: true,
  select: true,
  password: true,
  file: true,
  hidden: true,
};

let _id = 1;
const tagNameRegex = new RegExp('[^a-z0-9-_:]');

export const IGNORED_NODE = -2;

export function genId(): number {
  return _id++;
}

let tagNameGetter: ((this: Element) => string) | undefined;
/**
 * The tag name as the prototype's getter says: `element.tagName` of a `<form>` is shadowed by a control named
 * `tagName` (named access), and `instanceof HTMLFormElement` is false for a form of another realm (an iframe).
 */
export function getValidTagName(element: HTMLElement): Lowercase<string> {
  // eslint-disable-next-line @typescript-eslint/unbound-method
  tagNameGetter ??= Object.getOwnPropertyDescriptor(
    Element.prototype,
    'tagName',
  )?.get;
  const processedTagName = toLowerCase(
    tagNameGetter ? tagNameGetter.call(element) : element.tagName,
  );

  if (tagNameRegex.test(processedTagName)) {
    // if the tag name is odd and we cannot extract
    // anything from the string, then we return a
    // generic div
    return 'div';
  }

  return processedTagName;
}

let canvasService: HTMLCanvasElement | null;
let canvasCtx: CanvasRenderingContext2D | null;

// eslint-disable-next-line no-control-regex
const SRCSET_NOT_SPACES = /^[^ \t\n\r\u000c]+/; // Don't use \s, to avoid matching non-breaking space
// eslint-disable-next-line no-control-regex
const SRCSET_COMMAS_OR_SPACES = /^[, \t\n\r\u000c]+/;
function getAbsoluteSrcsetString(doc: Document, attributeValue: string) {
  /*
    run absoluteToDoc over every url in the srcset

    this is adapted from https://github.com/albell/parse-srcset/
    without the parsing of the descriptors (we return these as-is)
    parce-srcset is in turn based on
    https://html.spec.whatwg.org/multipage/embedded-content.html#parse-a-srcset-attribute
  */
  if (attributeValue.trim() === '') {
    return attributeValue;
  }

  let pos = 0;

  function collectCharacters(regEx: RegExp) {
    let chars: string;
    const match = regEx.exec(attributeValue.substring(pos));
    if (match) {
      chars = match[0];
      pos += chars.length;
      return chars;
    }
    return '';
  }

  const output = [];
  // eslint-disable-next-line no-constant-condition
  while (true) {
    collectCharacters(SRCSET_COMMAS_OR_SPACES);
    if (pos >= attributeValue.length) {
      break;
    }
    // don't split on commas within urls
    let url = collectCharacters(SRCSET_NOT_SPACES);
    if (url.slice(-1) === ',') {
      // aside: according to spec more than one comma at the end is a parse error, but we ignore that
      url = absoluteToDoc(doc, url.substring(0, url.length - 1));
      // the trailing comma splits the srcset, so the interpretion is that
      // another url will follow, and the descriptor is empty
      output.push(url);
    } else {
      let descriptorsStr = '';
      url = absoluteToDoc(doc, url);
      let inParens = false;
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const c = attributeValue.charAt(pos);
        if (c === '') {
          output.push((url + descriptorsStr).trim());
          break;
        } else if (!inParens) {
          if (c === ',') {
            pos += 1;
            output.push((url + descriptorsStr).trim());
            break; // parse the next url
          } else if (c === '(') {
            inParens = true;
          }
        } else {
          // in parenthesis; ignore commas
          // (parenthesis may be supported by future additions to spec)
          if (c === ')') {
            inParens = false;
          }
        }
        descriptorsStr += c;
        pos += 1;
      }
    }
  }
  return output.join(', ');
}

const cachedDocument = new WeakMap<Document, HTMLAnchorElement>();

export function absoluteToDoc(doc: Document, attributeValue: string): string {
  if (!attributeValue || attributeValue.trim() === '') {
    return attributeValue;
  }

  return getHref(doc, attributeValue);
}

function isSVGElement(el: Element): boolean {
  return Boolean(el.tagName === 'svg' || (el as SVGElement).ownerSVGElement);
}

function getHref(doc: Document, customHref?: string) {
  let a = cachedDocument.get(doc);
  if (!a) {
    a = doc.createElement('a');
    cachedDocument.set(doc, a);
  }
  if (!customHref) {
    customHref = '';
  } else if (customHref.startsWith('blob:') || customHref.startsWith('data:')) {
    return customHref;
  }
  // note: using `new URL` is slower. See #1434 or https://jsbench.me/uqlud17rxo/1
  a.setAttribute('href', customHref);
  return a.href;
}

export function transformAttribute(
  doc: Document,
  tagName: Lowercase<string>,
  name: Lowercase<string>,
  value: string | null,
  element: HTMLElement,
  maskAttributeFn: MaskAttributeFn | undefined,
): string | null {
  const plain = transformAttributePlain(doc, tagName, name, value);
  return maskTransformed(maskAttributeFn, name, plain, element);
}

/**
 * Bugsee (P19): the attribute value as it is recorded with no masking rule: URLs made absolute, `style` with its
 * `url()`s absolutified. Callers that need both this and the masked value compute it once and pass it to
 * {@link maskTransformed}.
 */
export function transformAttributePlain(
  doc: Document,
  tagName: Lowercase<string>,
  name: Lowercase<string>,
  value: string | null,
): string | null {
  if (!value) {
    return value;
  }

  let result: string | null = value;
  // relative path in attribute
  if (
    name === 'src' ||
    (name === 'href' && !(tagName === 'use' && value[0] === '#'))
  ) {
    // href starts with a # is an id pointer for svg
    result = absoluteToDoc(doc, value);
  } else if (name === 'xlink:href' && value[0] !== '#') {
    // xlink:href starts with # is an id pointer
    result = absoluteToDoc(doc, value);
  } else if (name === 'background' && ['table', 'td', 'th'].includes(tagName)) {
    result = absoluteToDoc(doc, value);
  } else if (name === 'srcset') {
    result = getAbsoluteSrcsetString(doc, value);
  } else if (name === 'style') {
    result = absolutifyURLs(value, getHref(doc));
  } else if (tagName === 'object' && name === 'data') {
    result = absoluteToDoc(doc, value);
  }

  return result;
}

/**
 * Bugsee (P19): apply `maskAttributeFn` to a value already run through {@link transformAttributePlain}. It runs AFTER
 * the URL / style transform, so it sees what would be recorded: the ABSOLUTE URL (a relative one resolved against the
 * document, as the replayer needs it), never the raw attribute. Every path that applies a rule (snapshot, mutation,
 * P10/P11 revalidation, `remaskHeld`) uses this, so they agree. An empty value is never passed to the function.
 */
export function maskTransformed(
  maskAttributeFn: MaskAttributeFn | undefined,
  name: Lowercase<string>,
  plain: string | null,
  element: HTMLElement,
): string | null {
  if (plain && typeof maskAttributeFn === 'function') {
    return maskAttributeFn(name, plain, element);
  }
  return plain;
}

export function ignoreAttribute(
  tagName: Lowercase<string>,
  name: string,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _value: unknown,
): boolean {
  const lower = toLowerCase(name);
  return (
    (['video', 'audio'].includes(tagName) && lower === 'autoplay') ||
    // P27: `srcdoc` is a whole document, never recorded (the iframe's own is serialized and masked)
    (tagName === 'iframe' && lower === 'srcdoc')
  );
}

export function _isBlockedElement(
  element: HTMLElement,
  blockClass: string | RegExp,
  blockSelector: string | null,
  unblockSelector: string | null = null,
): boolean {
  // Unblock wins: an element explicitly opted back in is never blocked. It is tested only for an element that IS
  // blocked (one selector check per element instead of two); every answer, the exceptional ones included, is the
  // same as testing unblock first:
  //  - a block check that throws (invalid block selector): not blocked if unblock matches, blocked otherwise;
  //  - an unblock selector that throws: blocked (fail closed), for every element, blocked or not.
  let blocked: boolean;
  try {
    blocked = elementMatchesBlock(element, blockClass, blockSelector);
  } catch (e) {
    try {
      return !(unblockSelector && element.matches(unblockSelector));
    } catch (e2) {
      return true;
    }
  }
  if (!unblockSelector) return blocked;
  if (!blocked) return !unblockSelectorIsValid(element, unblockSelector);
  try {
    return !element.matches(unblockSelector);
  } catch (e) {
    return true;
  }
}

function elementMatchesBlock(
  element: HTMLElement,
  blockClass: string | RegExp,
  blockSelector: string | null,
): boolean {
  if (typeof blockClass === 'string') {
    if (element.classList.contains(blockClass)) {
      return true;
    }
  } else {
    for (let eIndex = element.classList.length; eIndex--; ) {
      const className = element.classList[eIndex];
      if (blockClass.test(className)) {
        return true;
      }
    }
  }
  return blockSelector ? element.matches(blockSelector) : false;
}

/** Whether `matches(selector)` throws is a property of the selector string alone, so it is checked once. */
const unblockSelectorValidity = new Map<string, boolean>();
function unblockSelectorIsValid(element: Element, selector: string): boolean {
  let valid = unblockSelectorValidity.get(selector);
  if (valid === undefined) {
    try {
      element.matches(selector);
      valid = true;
    } catch (e) {
      valid = false;
    }
    if (unblockSelectorValidity.size > 64) unblockSelectorValidity.clear();
    unblockSelectorValidity.set(selector, valid);
  }
  return valid;
}

/**
 * Whether an element is blocked, or sits inside a blocked ancestor (a block class/selector match on an ancestor,
 * the shadow-root hosts on the way up included). `unblockSelector` opts the ELEMENT ITSELF back in (as for
 * `_isBlockedElement`) but never lifts an ancestor's block: nothing inside a blocked ancestor is recorded. Fails
 * closed: anything that throws counts as blocked.
 */
export function _isBlockedInContext(
  element: HTMLElement,
  blockClass: string | RegExp,
  blockSelector: string | null,
  unblockSelector: string | null = null,
): boolean {
  try {
    if (
      _isBlockedElement(element, blockClass, blockSelector, unblockSelector)
    ) {
      return true;
    }
    let node: Node | null = dom.parentNode(element);
    while (node) {
      if (
        node.nodeType === Node.ELEMENT_NODE &&
        _isBlockedElement(node as HTMLElement, blockClass, blockSelector, null)
      ) {
        return true;
      }
      node =
        dom.parentNode(node) ?? (isShadowRoot(node) ? dom.host(node) : null);
    }
    return false;
  } catch (e) {
    return true;
  }
}

export function classMatchesRegex(
  node: Node | null,
  regex: RegExp,
  checkAncestors: boolean,
): boolean {
  if (!node) return false;
  if (node.nodeType !== node.ELEMENT_NODE) {
    if (!checkAncestors) return false;
    return classMatchesRegex(
      dom.parentNode(node) ?? (isShadowRoot(node) ? dom.host(node) : null),
      regex,
      checkAncestors,
    );
  }

  for (let eIndex = (node as HTMLElement).classList.length; eIndex--; ) {
    const className = (node as HTMLElement).classList[eIndex];
    if (regex.test(className)) {
      return true;
    }
  }
  if (!checkAncestors) return false;
  return classMatchesRegex(
    dom.parentNode(node) ?? (isShadowRoot(node) ? dom.host(node) : null),
    regex,
    checkAncestors,
  );
}

/**
 * Bugsee (P19): the element a node belongs to for a privacy decision: the node itself if it is an element, else its
 * parent element; for a node directly under a shadow root (and for a shadow root) the shadow host, which is what a
 * block / mask rule on the light tree reaches (`dom.parentElement` is null there).
 */
export function parentElementOrHost(node: Node | null): HTMLElement | null {
  if (!node) return null;
  if (node.nodeType === node.ELEMENT_NODE) return node as HTMLElement;
  const el = dom.parentElement(node);
  if (el) return el;
  if (isShadowRoot(node)) return dom.host(node) as HTMLElement | null;
  const parent = dom.parentNode(node);
  return parent && isShadowRoot(parent)
    ? (dom.host(parent) as HTMLElement | null)
    : null;
}

/** Does an element's own class list match a regex? (leaf check, no ancestor walk) */
export function elementClassMatchesRegex(
  el: HTMLElement,
  regex: RegExp,
): boolean {
  for (let eIndex = el.classList.length; eIndex--; ) {
    if (regex.test(el.classList[eIndex])) return true;
  }
  return false;
}

/**
 * Distance (in ancestor hops, 0 = the node itself) from `node` up to the nearest element matching
 * `matchPredicate`, or -1 if none within `limit`. Used to resolve mask-vs-unmask by proximity.
 */
export function distanceToMatch(
  node: Node | null,
  matchPredicate: (node: Node) => boolean,
  limit = Infinity,
  distance = 0,
  crossShadow = true,
): number {
  if (!node) return -1;
  // A ShadowRoot is a fragment, not an element: a MASK walk steps through it to its host so a mask mark on
  // the host governs the shadow content too (otherwise the walk dies at the boundary and masked text
  // leaks). An UNMASK walk must NOT cross (`crossShadow=false`): a mark on a layout wrapper above a web
  // component would otherwise expose that component's internals, and masking fails closed.
  if (isShadowRoot(node)) {
    const host = crossShadow ? dom.host(node) : null;
    return host
      ? distanceToMatch(host, matchPredicate, limit, distance + 1, crossShadow)
      : -1;
  }
  if (node.nodeType !== node.ELEMENT_NODE) return -1;
  if (distance > limit) return -1;
  if (matchPredicate(node)) return distance;
  return distanceToMatch(
    dom.parentNode(node),
    matchPredicate,
    limit,
    distance + 1,
    crossShadow,
  );
}

/** Build a predicate that matches an element by class (string or regex) and/or a CSS selector. */
export function createMatchPredicate(
  className: string | RegExp | null,
  selector: string | null,
): (node: Node) => boolean {
  return (node: Node) => {
    const el = node as HTMLElement;
    if (el === null) return false;
    try {
      if (className) {
        if (typeof className === 'string') {
          if (el.matches(`.${className}`)) return true;
        } else if (elementClassMatchesRegex(el, className)) {
          return true;
        }
      }
      if (selector && el.matches(selector)) return true;
      return false;
    } catch {
      return false;
    }
  };
}

/**
 * Mask decisions of ONE serialization pass (one full snapshot, or one mutation emit). Within a pass the DOM cannot
 * change (it is synchronous), so an element's mask state is computed once and reused by every text node under it.
 * A cache must never outlive its pass: create a new one per pass with {@link createMaskCache}.
 */
export type MaskCache = {
  /** per element: whether text directly inside it is masked */
  states: WeakMap<Node, boolean>;
  /** the cache of region queries ({@link needMaskingRegion}) */
  region?: MaskCache;
  /** whether the selectors parse (checked once per pass, by {@link needMaskingRegion}) */
  selectorsValid?: boolean;
  isMask?: (node: Node) => boolean;
  isUnmask?: (node: Node) => boolean;
};

export function createMaskCache(): MaskCache {
  return { states: new WeakMap() };
}

/** A shadow root on the way up: the mask and unmask walks treat the boundary differently, so the full walk decides. */
const MASK_STATE_FALLBACK = 2;

/**
 * The mask state of an ELEMENT by inheritance, equal to {@link needMaskingText}'s nearest-ancestor-wins answer for a
 * text node directly inside it: the element's own mark wins (a mask mark beats an unmask mark at the same element,
 * as `maskDistance <= unmaskDistance` does at distance 0), otherwise its parent element's state, and at the top of
 * the tree `maskAllText`. Iterative (no recursion depth limit on deep DOMs); every element on the walked path is
 * cached.
 */
function elementMaskState(
  start: Node,
  isMask: (node: Node) => boolean,
  isUnmask: (node: Node) => boolean,
  maskAllText: boolean,
  states: WeakMap<Node, boolean>,
): boolean | typeof MASK_STATE_FALLBACK {
  const path: Node[] = [];
  let state: boolean | undefined;
  let el: Node | null = start;
  while (el) {
    const hit = states.get(el);
    if (hit !== undefined) {
      state = hit;
      break;
    }
    if (isMask(el)) {
      state = true;
    } else if (isUnmask(el)) {
      state = false;
    }
    path.push(el);
    if (state !== undefined) break;
    const parent: Node | null = dom.parentNode(el);
    if (parent && isShadowRoot(parent)) return MASK_STATE_FALLBACK;
    if (!parent || parent.nodeType !== parent.ELEMENT_NODE) {
      state = maskAllText;
      break;
    }
    el = parent;
  }
  const result = state === undefined ? maskAllText : state;
  for (const node of path) states.set(node, result);
  return result;
}

/**
 * {@link needMaskingText} for a TEXT node (or an element: its own state, as text directly inside it), answered from the pass cache: O(1) amortized instead of one ancestor walk
 * (with a selector check per ancestor) per node. Anything the cache cannot answer exactly (a node that is not a text
 * node with an element parent, or a shadow root on the way up) goes to the full walk. Fails like the full walk: a
 * throw answers `maskAllText`.
 */
export function needMaskingTextCached(
  node: Node,
  maskTextClass: string | RegExp,
  maskTextSelector: string | null,
  unmaskTextClass: string | RegExp | null,
  unmaskTextSelector: string | null,
  maskAllText: boolean,
  cache: MaskCache | undefined,
  failure?: boolean,
): boolean {
  if (cache && node.nodeType !== node.COMMENT_NODE) {
    // a text node: the state of its parent; an element (a region query): its own
    const parent =
      node.nodeType === node.TEXT_NODE ? dom.parentNode(node) : node;
    if (parent && parent.nodeType === parent.ELEMENT_NODE) {
      try {
        const isMask = (cache.isMask ||= createMatchPredicate(
          maskTextClass,
          maskTextSelector,
        ));
        const isUnmask = (cache.isUnmask ||= createMatchPredicate(
          unmaskTextClass,
          unmaskTextSelector,
        ));
        const state = elementMaskState(
          parent,
          isMask,
          isUnmask,
          maskAllText,
          cache.states,
        );
        if (state !== MASK_STATE_FALLBACK) return state;
      } catch (e) {
        return failure ?? !!maskAllText;
      }
    }
  }
  return needMaskingText(
    node,
    maskTextClass,
    maskTextSelector,
    unmaskTextClass,
    unmaskTextSelector,
    maskAllText,
    failure,
  );
}

/**
 * Is the field inside a text-mask region: do its ANCESTORS (not the field itself) carry a mask mark, the nearest mark
 * beating an unmask mark as for text? The field's own match is left out on purpose: a `maskTextSelector` such as
 * `textarea` exists to hide a field's default child text, not its value. Not `maskAllText`, which is the default for
 * text, not a region. Fails closed if a selector throws. Cached apart from the text states.
 */
export function needMaskingRegion(
  el: Node,
  maskTextClass: string | RegExp,
  maskTextSelector: string | null,
  unmaskTextClass: string | RegExp | null,
  unmaskTextSelector: string | null,
  cache?: MaskCache,
): boolean {
  // an option's region is its select's (the select's own match is left out too)
  const select = el.nodeName === 'OPTION' && (el as Element).closest('select');
  let parent = dom.parentNode(select || el);
  if (parent && isShadowRoot(parent)) parent = dom.host(parent);
  if (!parent || parent.nodeType !== parent.ELEMENT_NODE) return false;
  // A selector that throws makes the match predicates answer "no mark" (right for text, whose fallback is the
  // default): for a value that would be open, so it is checked here and counts as masked.
  const region = cache && (cache.region ||= createMaskCache());
  try {
    if (!region?.selectorsValid) {
      for (const sel of [maskTextSelector, unmaskTextSelector])
        if (sel) (parent as Element).matches(sel);
      if (region) region.selectorsValid = true;
    }
  } catch (e) {
    return true;
  }
  return needMaskingTextCached(
    parent,
    maskTextClass,
    maskTextSelector,
    unmaskTextClass,
    unmaskTextSelector,
    false,
    region,
    true,
  );
}

/**
 * Decide whether a node's text must be masked, resolving mask vs unmask by NEAREST ancestor (so a closer
 * `unmask` ancestor overrides a farther `mask`, and vice-versa). With `maskAllText`, text is masked by
 * default unless a nearer-or-equal unmask ancestor is found.
 */
export function needMaskingText(
  node: Node,
  maskTextClass: string | RegExp,
  maskTextSelector: string | null,
  unmaskTextClass: string | RegExp | null,
  unmaskTextSelector: string | null,
  maskAllText: boolean,
  failure?: boolean,
): boolean {
  try {
    let el: Node | null =
      node.nodeType === node.ELEMENT_NODE ? node : dom.parentElement(node);
    if (el === null) {
      // A text node placed directly in a shadow root has no parent ELEMENT: walk from the ShadowRoot
      // itself, which the mask walk steps through to the host and the unmask walk stops at.
      const parent = dom.parentNode(node);
      el = parent && isShadowRoot(parent) ? parent : null;
    }
    if (el === null) return false;

    let maskDistance = -1;
    let unmaskDistance = -1;

    if (maskAllText) {
      unmaskDistance = distanceToMatch(
        el,
        createMatchPredicate(unmaskTextClass, unmaskTextSelector),
        Infinity,
        0,
        false,
      );
      if (unmaskDistance < 0) {
        return true;
      }
      maskDistance = distanceToMatch(
        el,
        createMatchPredicate(maskTextClass, maskTextSelector),
        unmaskDistance,
      );
    } else {
      maskDistance = distanceToMatch(
        el,
        createMatchPredicate(maskTextClass, maskTextSelector),
      );
      if (maskDistance < 0) {
        return false;
      }
      unmaskDistance = distanceToMatch(
        el,
        createMatchPredicate(unmaskTextClass, unmaskTextSelector),
        maskDistance,
        0,
        false,
      );
    }

    return maskDistance >= 0
      ? unmaskDistance >= 0
        ? maskDistance <= unmaskDistance
        : true
      : unmaskDistance >= 0
      ? false
      : !!maskAllText;
  } catch (e) {
    //
  }
  return failure ?? !!maskAllText;
}

// P21: what waits for an element to load (a `load` listener, a timer), at most one registration per element. A
// serialization replaces the previous registration of the same element instead of adding to it: after K checkouts one
// navigation of an iframe is one attach, not K, and nothing piles up on the element.
const pendingLoads = new WeakMap<Element, () => void>();
const resolvingLinks = new WeakSet<Element>();

// The elements with a wait, to cancel them all at stop. Elements that left the page are forgotten from time to time (a
// wait on a removed element holds nothing but the element itself), so a long session does not collect them.
const waitingElements = new Set<Element>();
let pruneAt = 64;

function registerPendingLoad(el: Element, cleanup: () => void) {
  const registered = () => {
    if (pendingLoads.get(el) === registered) {
      pendingLoads.delete(el);
      waitingElements.delete(el);
    }
    cleanup();
  };
  pendingLoads.set(el, registered);
  waitingElements.add(el);
  if (waitingElements.size > pruneAt) {
    waitingElements.forEach((e) => {
      if (!e.isConnected) waitingElements.delete(e);
    });
    pruneAt = Math.max(64, waitingElements.size * 2);
  }
}

/** Stops waiting for an element to load (its listener and timer). */
export function cancelPendingLoad(el: Element) {
  try {
    pendingLoads.get(el)?.();
  } catch {
    // nothing left to cancel
  }
}

/** Stops every wait of this snapshot module: the recorder does it at stop. */
export function cancelAllPendingLoads() {
  [...waitingElements].forEach(cancelPendingLoad);
}

// https://stackoverflow.com/a/36155560
function onceIframeLoaded(
  iframeEl: HTMLIFrameElement,
  listener: () => unknown,
  iframeLoadTimeout: number,
) {
  const win = contentWindowOf(iframeEl);
  if (!win) {
    return;
  }
  // document is loading
  let fired = false;

  let readyState: DocumentReadyState;
  try {
    readyState = win.document.readyState;
  } catch (error) {
    return; // (mid-navigation to another origin): the wait that is there stays, for the page it comes back to
  }
  // from here a new wait takes the place of the one that is there
  cancelPendingLoad(iframeEl);
  if (readyState !== 'complete') {
    const timer = untaintedSetTimeout(() => {
      if (!fired) {
        listener();
        fired = true;
      }
    }, iframeLoadTimeout);
    const onLoad = () => {
      untaintedClearTimeout(timer);
      fired = true;
      listener();
    };
    untaintedAddEventListener(iframeEl, 'load', onLoad);
    registerPendingLoad(iframeEl, () => {
      untaintedClearTimeout(timer);
      untaintedRemoveEventListener(iframeEl, 'load', onLoad);
    });
    return;
  }
  // check blank frame for Chrome
  const blankUrl = 'about:blank';
  if (
    win.location.href !== blankUrl ||
    iframeEl.src === blankUrl ||
    iframeEl.src === ''
  ) {
    // iframe was already loaded, make sure we wait to trigger the listener
    // till _after_ the mutation that found this iframe has had time to process
    const timer = untaintedSetTimeout(listener, 0);
    untaintedAddEventListener(iframeEl, 'load', listener); // keep listing for future loads
    registerPendingLoad(iframeEl, () => {
      untaintedClearTimeout(timer);
      untaintedRemoveEventListener(iframeEl, 'load', listener);
    });
    return;
  }
  // use default listener
  untaintedAddEventListener(iframeEl, 'load', listener);
  registerPendingLoad(iframeEl, () =>
    untaintedRemoveEventListener(iframeEl, 'load', listener),
  );
}

function onceStylesheetLoaded(
  link: HTMLLinkElement,
  listener: () => unknown,
  styleSheetLoadTimeout: number,
  isPreload: boolean,
) {
  // The serialization that follows a timeout reaches this link again: it must not wait again (once per timeout, for
  // ever, for a sheet that never comes), the wait that is there is what stays.
  if (resolvingLinks.has(link)) return;
  cancelPendingLoad(link);
  let styleSheetLoaded: StyleSheet | null;
  try {
    styleSheetLoaded = link.sheet;
  } catch (error) {
    return;
  }

  if (styleSheetLoaded) return;

  // A preload has no sheet to wait for (and no timeout): it is waited on for a `load` after its `rel` became
  // `stylesheet` (`onload="this.rel='stylesheet'"`, now or later), and the listener is its only cost.
  const timer = isPreload
    ? undefined
    : untaintedSetTimeout(listener, styleSheetLoadTimeout);
  // a load is waited for once, even after the timeout: a slow sheet is still captured when it arrives
  const onLoad = () => {
    if (isPreload && !link.sheet) return;
    cancelPendingLoad(link);
    listener();
  };
  untaintedAddEventListener(link, 'load', onLoad);
  registerPendingLoad(link, () => {
    untaintedClearTimeout(timer);
    untaintedRemoveEventListener(link, 'load', onLoad);
  });
}

function serializeNode(
  n: Node,
  options: {
    doc: Document;
    mirror: Mirror;
    blockClass: string | RegExp;
    blockSelector: string | null;
    unblockSelector?: string | null;
    needsMask: boolean;
    inlineStylesheet: boolean;
    maskInputOptions: MaskInputOptions;
    maskTextFn: MaskTextFn | undefined;
    maskInputFn: MaskInputFn | undefined;
    maskAttributeFn: MaskAttributeFn | undefined;
    unmaskInputSelector?: string | null;
    /** A field or option inside a text-mask region ({@link needMaskingRegion}) */
    inMaskRegion?: boolean;
    dataURLOptions?: DataURLOptions;
    inlineImages: boolean;
    recordCanvas: boolean;
    keepIframeSrcFn: KeepIframeSrcFn;
    /**
     * `newlyAddedElement: true` skips scrollTop and scrollLeft check
     */
    newlyAddedElement?: boolean;
    /** Read scroll offsets only where they can be non-zero (see {@link ScrollTracker}). */
    scrollPass?: ScrollPass;
    cssCaptured?: boolean;
  },
): serializedNode | false {
  const {
    doc,
    mirror,
    blockClass,
    blockSelector,
    unblockSelector = null,
    needsMask,
    inlineStylesheet,
    maskInputOptions = {},
    maskTextFn,
    maskInputFn,
    maskAttributeFn,
    unmaskInputSelector = null,
    inMaskRegion,
    dataURLOptions = {},
    inlineImages,
    recordCanvas,
    keepIframeSrcFn,
    newlyAddedElement = false,
    cssCaptured = false,
    scrollPass,
  } = options;
  // Only record root id when document object is not the base document
  const rootId = getRootId(doc, mirror);
  switch (n.nodeType) {
    case n.DOCUMENT_NODE:
      if ((n as Document).compatMode !== 'CSS1Compat') {
        return {
          type: NodeType.Document,
          childNodes: [],
          compatMode: (n as Document).compatMode, // probably "BackCompat"
        };
      } else {
        return {
          type: NodeType.Document,
          childNodes: [],
        };
      }
    case n.DOCUMENT_TYPE_NODE:
      return {
        type: NodeType.DocumentType,
        name: (n as DocumentType).name,
        publicId: (n as DocumentType).publicId,
        systemId: (n as DocumentType).systemId,
        rootId,
      };
    case n.ELEMENT_NODE:
      return serializeElementNode(n as HTMLElement, {
        doc,
        blockClass,
        blockSelector,
        unblockSelector,
        inlineStylesheet,
        maskInputOptions,
        maskInputFn,
        maskAttributeFn,
        unmaskInputSelector,
        inMaskRegion,
        dataURLOptions,
        inlineImages,
        recordCanvas,
        keepIframeSrcFn,
        newlyAddedElement,
        scrollPass,
        rootId,
      });
    case n.TEXT_NODE:
      return serializeTextNode(n as Text, {
        doc,
        needsMask,
        maskTextFn,
        rootId,
        cssCaptured,
      });
    case n.CDATA_SECTION_NODE:
      return {
        type: NodeType.CDATA,
        textContent: '',
        rootId,
      };
    case n.COMMENT_NODE:
      return {
        type: NodeType.Comment,
        textContent: dom.textContent(n as Comment) || '',
        rootId,
      };
    default:
      return false;
  }
}

function getRootId(doc: Document, mirror: Mirror): number | undefined {
  if (!mirror.hasNode(doc)) return undefined;
  const docId = mirror.getId(doc);
  return docId === 1 ? undefined : docId;
}

const isCheckable = (el: HTMLElement) => {
  const type = getInputType(el);
  return type === 'radio' || type === 'checkbox';
};

/** The elements whose value or selection the input rules decide. */
function isFieldTag(nodeName: string): boolean {
  return (
    nodeName === 'INPUT' ||
    nodeName === 'TEXTAREA' ||
    nodeName === 'SELECT' ||
    nodeName === 'OPTION'
  );
}

function serializeTextNode(
  n: Text,
  options: {
    doc: Document;
    needsMask: boolean;
    maskTextFn: MaskTextFn | undefined;
    rootId: number | undefined;
    cssCaptured?: boolean;
  },
): serializedNode {
  const { needsMask, maskTextFn, rootId, cssCaptured } = options;
  // The parent node may not be a html element which has a tagName attribute.
  // So just let it be undefined which is ok in this use case.
  const parent = dom.parentNode(n);
  const parentTagName = parent && (parent as HTMLElement).tagName;
  let textContent: string | null = '';
  const isStyle = parentTagName === 'STYLE' ? true : undefined;
  const isScript = parentTagName === 'SCRIPT' ? true : undefined;
  if (isScript) {
    textContent = 'SCRIPT_PLACEHOLDER';
  } else if (!cssCaptured) {
    textContent = dom.textContent(n);
    if (isStyle && textContent) {
      // mutation only: we don't need to use stringifyStylesheet
      // as a <style> text node mutation obliterates any previous
      // programmatic rule manipulation (.insertRule etc.)
      // so the current textContent represents the most up to date state
      textContent = absolutifyURLs(textContent, getHref(options.doc));
    }
  }
  if (!isStyle && !isScript && textContent && needsMask) {
    textContent = maskTextFn
      ? maskTextFn(textContent, parentElementOrHost(n))
      : textContent.replace(/[\S]/g, '*');
  }

  return {
    type: NodeType.Text,
    textContent: textContent || '',
    rootId,
  };
}

function serializeElementNode(
  n: HTMLElement,
  options: {
    doc: Document;
    blockClass: string | RegExp;
    blockSelector: string | null;
    unblockSelector?: string | null;
    inlineStylesheet: boolean;
    maskInputOptions: MaskInputOptions;
    maskInputFn: MaskInputFn | undefined;
    maskAttributeFn: MaskAttributeFn | undefined;
    unmaskInputSelector?: string | null;
    /** A field or option inside a text-mask region ({@link needMaskingRegion}) */
    inMaskRegion?: boolean;
    dataURLOptions?: DataURLOptions;
    inlineImages: boolean;
    recordCanvas: boolean;
    keepIframeSrcFn: KeepIframeSrcFn;
    /**
     * `newlyAddedElement: true` skips scrollTop and scrollLeft check
     */
    newlyAddedElement?: boolean;
    /** Read scroll offsets only where they can be non-zero (see {@link ScrollTracker}). */
    scrollPass?: ScrollPass;
    rootId: number | undefined;
  },
): serializedNode | false {
  const {
    doc,
    blockClass,
    blockSelector,
    unblockSelector = null,
    inlineStylesheet,
    maskInputOptions = {},
    maskInputFn,
    maskAttributeFn,
    unmaskInputSelector = null,
    inMaskRegion = false,
    dataURLOptions = {},
    inlineImages,
    recordCanvas,
    keepIframeSrcFn,
    newlyAddedElement = false,
    scrollPass,
    rootId,
  } = options;
  const needBlock = _isBlockedElement(
    n,
    blockClass,
    blockSelector,
    unblockSelector,
  );
  const tagName = getValidTagName(n);
  let attributes: attributes = {};
  const len = n.attributes.length;
  for (let i = 0; i < len; i++) {
    const attr = n.attributes[i];
    if (!ignoreAttribute(tagName, attr.name, attr.value)) {
      attributes[attr.name] = transformAttribute(
        doc,
        tagName,
        toLowerCase(attr.name),
        attr.value,
        n,
        maskAttributeFn,
      );
    }
  }
  // remote css
  if (tagName === 'link' && inlineStylesheet) {
    //TODO: maybe replace this `.styleSheets` with original one
    const stylesheet = arrayFrom(doc.styleSheets).find((s) => {
      return s.href === (n as HTMLLinkElement).href;
    });
    let cssText: string | null = null;
    if (stylesheet) {
      cssText = stringifyStylesheet(stylesheet);
    }
    if (cssText) {
      delete attributes.rel;
      delete attributes.href;
      attributes._cssText = cssText;
    }
  }
  if (tagName === 'style' && (n as HTMLStyleElement).sheet) {
    let cssText = stringifyStylesheet(
      (n as HTMLStyleElement).sheet as CSSStyleSheet,
    );
    if (cssText) {
      if (n.childNodes.length > 1) {
        cssText = markCssSplits(cssText, n as HTMLStyleElement);
      }
      attributes._cssText = cssText;
    }
  }
  // form fields
  if (['input', 'textarea', 'select'].includes(tagName)) {
    const value = (n as HTMLInputElement | HTMLTextAreaElement).value;
    const checked = (n as HTMLInputElement).checked;
    const isValueField =
      attributes.type !== 'radio' &&
      attributes.type !== 'checkbox' &&
      attributes.type !== 'submit' &&
      attributes.type !== 'button';
    if (isValueField && value) {
      // `unmaskInputSelector` opts an input out of value masking — never a sensitive one (resolveInputValue).
      attributes.value = resolveInputValue({
        element: n,
        type: getInputType(n),
        tagName,
        value,
        maskInputOptions,
        maskInputFn,
        unmaskInputSelector,
        inMaskRegion: () => inMaskRegion,
      });
    } else if (isValueField) {
      // The live value is empty (the user cleared the field), so the copied `value` ATTRIBUTE is the
      // server-rendered default: it is neither what the page shows nor masked. Drop it, or a cleared
      // field (a password included) replays its default in the clear.
      delete attributes.value;
    } else {
      // A radio or checkbox keeps its `value` ATTRIBUTE (author data, not typed): masked like any value, and by the
      // attribute rule. The attribute rule is NOT applied to what the user types (see `resolveInputValue`).
      if (typeof attributes.value === 'string' && attributes.value) {
        attributes.value = resolveInputValue({
          element: n,
          type: getInputType(n),
          tagName,
          value: n.getAttribute('value'),
          maskInputOptions,
          maskInputFn,
          unmaskInputSelector,
          inMaskRegion: () => inMaskRegion,
          maskAttributeFn,
        });
      }
      if (checked) attributes.checked = checked;
    }
  }
  if (tagName === 'option') {
    // The options of a masked select do not say which one is chosen (a value's length would): a fixed token
    if (
      typeof attributes.value === 'string' &&
      attributes.value &&
      shouldMaskOptionSelection({
        option: n,
        maskInputOptions,
        unmaskInputSelector,
        inMaskRegion: () => inMaskRegion,
      })
    )
      attributes.value = MASKED_CHOICE;
    if (
      (n as HTMLOptionElement).selected &&
      !shouldMaskOptionSelection({
        option: n,
        maskInputOptions,
        unmaskInputSelector,
        inMaskRegion: () => inMaskRegion,
      })
    ) {
      attributes.selected = true;
    } else {
      // ignore the html attribute (which corresponds to DOM (n as HTMLOptionElement).defaultSelected)
      // if it's already been changed
      delete attributes.selected;
    }
  }

  if (tagName === 'dialog' && (n as HTMLDialogElement).open) {
    // register what type of dialog is this
    // `modal` or `non-modal`
    // this is used to trigger `showModal()` or `show()` on replay (outside of rrweb-snapshot, in rrweb)
    (attributes as DialogAttributes).rr_open_mode = n.matches('dialog:modal')
      ? 'modal'
      : 'non-modal';
  }

  // canvas image data
  if (tagName === 'canvas' && recordCanvas && !needBlock) {
    // P20: a canvas holding cross-origin pixels throws a SecurityError when read; it is recorded without its image,
    // and so is a blocked one (its attributes are replaced below: nothing to read)
    try {
      if ((n as ICanvas).__context === '2d') {
        // only record this on 2d canvas
        if (!is2DCanvasBlank(n as HTMLCanvasElement)) {
          attributes.rr_dataURL = (n as HTMLCanvasElement).toDataURL(
            dataURLOptions.type,
            dataURLOptions.quality,
          );
        }
      } else if (!('__context' in n)) {
        // context is unknown, better not call getContext to trigger it
        const canvasDataURL = (n as HTMLCanvasElement).toDataURL(
          dataURLOptions.type,
          dataURLOptions.quality,
        );

        // create blank canvas of same dimensions
        const blankCanvas = doc.createElement('canvas');
        blankCanvas.width = (n as HTMLCanvasElement).width;
        blankCanvas.height = (n as HTMLCanvasElement).height;
        const blankCanvasDataURL = blankCanvas.toDataURL(
          dataURLOptions.type,
          dataURLOptions.quality,
        );

        // no need to save dataURL if it's the same as blank canvas
        if (canvasDataURL !== blankCanvasDataURL) {
          attributes.rr_dataURL = canvasDataURL;
        }
      }
    } catch (err) {
      // tainted canvas: no rr_dataURL
    }
  }
  // save image offline
  if (tagName === 'img' && inlineImages && !needBlock) {
    if (!canvasService) {
      canvasService = doc.createElement('canvas');
      canvasCtx = canvasService.getContext('2d');
    }
    const image = n as HTMLImageElement;
    const imageSrc: string =
      image.currentSrc || image.getAttribute('src') || '<unknown-src>';
    const priorCrossOrigin = image.crossOrigin;
    const recordInlineImage = () => {
      untaintedRemoveEventListener(image, 'load', recordInlineImage);
      try {
        canvasService!.width = image.naturalWidth;
        canvasService!.height = image.naturalHeight;
        canvasCtx!.drawImage(image, 0, 0);
        attributes.rr_dataURL = canvasService!.toDataURL(
          dataURLOptions.type,
          dataURLOptions.quality,
        );
      } catch (err) {
        if (image.crossOrigin !== 'anonymous') {
          image.crossOrigin = 'anonymous';
          if (image.complete && image.naturalWidth !== 0)
            recordInlineImage(); // too early due to image reload
          else untaintedAddEventListener(image, 'load', recordInlineImage);
          return;
        } else {
          console.warn(
            `Cannot inline img src=${imageSrc}! Error: ${err as string}`,
          );
        }
      }
      if (image.crossOrigin === 'anonymous') {
        priorCrossOrigin
          ? (attributes.crossOrigin = priorCrossOrigin)
          : image.removeAttribute('crossorigin');
      }
    };
    // The image content may not have finished loading yet.
    if (image.complete && image.naturalWidth !== 0) recordInlineImage();
    else untaintedAddEventListener(image, 'load', recordInlineImage);
  }
  // media elements
  if (['audio', 'video'].includes(tagName)) {
    const mediaAttributes = attributes as mediaAttributes;
    mediaAttributes.rr_mediaState = (n as HTMLMediaElement).paused
      ? 'paused'
      : 'played';
    mediaAttributes.rr_mediaCurrentTime = (n as HTMLMediaElement).currentTime;
    mediaAttributes.rr_mediaPlaybackRate = (n as HTMLMediaElement).playbackRate;
    mediaAttributes.rr_mediaMuted = (n as HTMLMediaElement).muted;
    mediaAttributes.rr_mediaLoop = (n as HTMLMediaElement).loop;
    mediaAttributes.rr_mediaVolume = (n as HTMLMediaElement).volume;
  }
  // Scroll
  // `scrollTop` and `scrollLeft` are expensive calls because they trigger reflow.
  // Since `scrollTop` & `scrollLeft` are always 0 when an element is added to the DOM.
  // And scrolls also get picked up by rrweb's ScrollObserver
  // So we can safely skip the `scrollTop/Left` calls for newly added elements.
  // With a tracker, only elements that can be scrolled are read, newly added ones included: one that scrolled
  // before it was serialized (a sliced emit) has no id for its scroll event, so its offset is read here.
  if (
    scrollPass
      ? scrollPass.tracker.mustRead(n, scrollPass, newlyAddedElement)
      : !newlyAddedElement
  ) {
    const { scrollLeft, scrollTop } = n;
    if (scrollLeft) {
      attributes.rr_scrollLeft = scrollLeft;
    }
    if (scrollTop) {
      attributes.rr_scrollTop = scrollTop;
    }
    if (scrollPass && (scrollLeft || scrollTop)) scrollPass.tracker.found(n);
  }
  // block element
  if (needBlock) {
    const { width, height } = n.getBoundingClientRect();
    attributes = {
      class: attributes.class,
      rr_width: `${width}px`,
      rr_height: `${height}px`,
    };
  }
  // iframe
  // `keepIframeSrcFn` sees the absolute URL, unmasked, here and in the mutation path (P19)
  if (
    tagName === 'iframe' &&
    !keepIframeSrcFn(
      (maskAttributeFn
        ? transformAttributePlain(doc, tagName, 'src', n.getAttribute('src'))
        : attributes.src) as string,
    )
  ) {
    if (!contentDocumentOf(n as HTMLIFrameElement)) {
      // we can't record it directly as we can't see into it
      // preserve the src attribute so a decision can be taken at replay time
      attributes.rr_src = attributes.src;
    }
    delete attributes.src; // prevent auto loading
  }

  let isCustomElement: true | undefined;
  try {
    // a valid custom element name always contains a hyphen; the registry lookup is skipped for the rest
    if (tagName.indexOf('-') !== -1 && customElements.get(tagName))
      isCustomElement = true;
  } catch (e) {
    // In case old browsers don't support customElements
  }

  return {
    type: NodeType.Element,
    tagName,
    attributes,
    childNodes: [],
    isSVG: isSVGElement(n as Element) || undefined,
    needBlock,
    rootId,
    isCustom: isCustomElement,
  };
}

function lowerIfExists(
  maybeAttr: string | number | boolean | undefined | null,
): string {
  if (maybeAttr === undefined || maybeAttr === null) {
    return '';
  } else {
    return (maybeAttr as string).toLowerCase();
  }
}

export function slimDOMDefaults(
  _slimDOMOptions: SlimDOMOptions | 'all' | true | false | undefined,
) {
  if (_slimDOMOptions === true || _slimDOMOptions === 'all') {
    // if true: set of sensible options that should not throw away any information
    return {
      script: true,
      comment: true,
      headFavicon: true,
      headWhitespace: true,
      headMetaSocial: true,
      headMetaRobots: true,
      headMetaHttpEquiv: true,
      headMetaVerification: true,
      // the following are off for slimDOMOptions === true,
      // as they destroy some (hidden) info:
      headMetaAuthorship: _slimDOMOptions === 'all',
      headMetaDescKeywords: _slimDOMOptions === 'all',
      headTitleMutations: _slimDOMOptions === 'all',
    };
  } else if (_slimDOMOptions) {
    return _slimDOMOptions;
  }
  return {};
}

function slimDOMExcluded(
  sn: serializedNode,
  slimDOMOptions: SlimDOMOptions,
): boolean {
  if (slimDOMOptions.comment && sn.type === NodeType.Comment) {
    // TODO: convert IE conditional comments to real nodes
    return true;
  } else if (sn.type === NodeType.Element) {
    if (
      slimDOMOptions.script &&
      // script tag
      (sn.tagName === 'script' ||
        // (module)preload link
        (sn.tagName === 'link' &&
          ((sn.attributes.rel === 'preload' && sn.attributes.as === 'script') ||
            sn.attributes.rel === 'modulepreload')) ||
        // prefetch link
        (sn.tagName === 'link' &&
          sn.attributes.rel === 'prefetch' &&
          typeof sn.attributes.href === 'string' &&
          extractFileExtension(sn.attributes.href) === 'js'))
    ) {
      return true;
    } else if (
      slimDOMOptions.headFavicon &&
      ((sn.tagName === 'link' && sn.attributes.rel === 'shortcut icon') ||
        (sn.tagName === 'meta' &&
          (lowerIfExists(sn.attributes.name).match(
            /^msapplication-tile(image|color)$/,
          ) ||
            lowerIfExists(sn.attributes.name) === 'application-name' ||
            lowerIfExists(sn.attributes.rel) === 'icon' ||
            lowerIfExists(sn.attributes.rel) === 'apple-touch-icon' ||
            lowerIfExists(sn.attributes.rel) === 'shortcut icon')))
    ) {
      return true;
    } else if (sn.tagName === 'meta') {
      if (
        slimDOMOptions.headMetaDescKeywords &&
        lowerIfExists(sn.attributes.name).match(/^description|keywords$/)
      ) {
        return true;
      } else if (
        slimDOMOptions.headMetaSocial &&
        (lowerIfExists(sn.attributes.property).match(/^(og|twitter|fb):/) || // og = opengraph (facebook)
          lowerIfExists(sn.attributes.name).match(/^(og|twitter):/) ||
          lowerIfExists(sn.attributes.name) === 'pinterest')
      ) {
        return true;
      } else if (
        slimDOMOptions.headMetaRobots &&
        (lowerIfExists(sn.attributes.name) === 'robots' ||
          lowerIfExists(sn.attributes.name) === 'googlebot' ||
          lowerIfExists(sn.attributes.name) === 'bingbot')
      ) {
        return true;
      } else if (
        slimDOMOptions.headMetaHttpEquiv &&
        sn.attributes['http-equiv'] !== undefined
      ) {
        // e.g. X-UA-Compatible, Content-Type, Content-Language,
        // cache-control, X-Translated-By
        return true;
      } else if (
        slimDOMOptions.headMetaAuthorship &&
        (lowerIfExists(sn.attributes.name) === 'author' ||
          lowerIfExists(sn.attributes.name) === 'generator' ||
          lowerIfExists(sn.attributes.name) === 'framework' ||
          lowerIfExists(sn.attributes.name) === 'publisher' ||
          lowerIfExists(sn.attributes.name) === 'progid' ||
          lowerIfExists(sn.attributes.property).match(/^article:/) ||
          lowerIfExists(sn.attributes.property).match(/^product:/))
      ) {
        return true;
      } else if (
        slimDOMOptions.headMetaVerification &&
        (lowerIfExists(sn.attributes.name) === 'google-site-verification' ||
          lowerIfExists(sn.attributes.name) === 'yandex-verification' ||
          lowerIfExists(sn.attributes.name) === 'csrf-token' ||
          lowerIfExists(sn.attributes.name) === 'p:domain_verify' ||
          lowerIfExists(sn.attributes.name) === 'verify-v1' ||
          lowerIfExists(sn.attributes.name) === 'verification' ||
          lowerIfExists(sn.attributes.name) === 'shopify-checkout-api-token')
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Bugsee (P11, bugsee-javascript#484): a time-sliced serialization pass. The recursion stops when `expired()` says the
 * slice's budget is spent, and the children of each element it did not reach become a continuation, resumed in a later
 * task by {@link resumeSerializeSlice}. The DOM can change between slices; the rules that keep the snapshot exact:
 * - a continuation re-reads its parent's children from the live DOM, so a child removed meanwhile is not serialized
 *   (and a continuation of a detached parent is dropped: its removal is a mutation the replay applies);
 * - a child the recorder holds as added or moved since the pass began (`skip`) is not serialized: the mutation emitted
 *   after the snapshot places it. Without this a node moved from a serialized region into an unserialized one would be
 *   serialized twice with one id;
 * - a node is serialized at most once per pass (`seen`).
 * Masking and blocking are decided when each node is serialized; {@link revalidateSerialized} re-applies them to what
 * was serialized before a change, so the emitted snapshot is masked as of its emission.
 */
export type SerializeSlice = {
  expired: () => boolean;
  skip: (n: Node) => boolean;
  /**
   * Nodes serialized in this pass, each with the object the snapshot holds for it: the mirror's entry can be replaced
   * later (a stylesheet load serializes its link again), and a re-check must rewrite what is in the snapshot.
   */
  seen: Map<Node, serializedNodeWithId>;
  /** Elements serialized as blocked placeholders in this pass. */
  blocked: Set<Node>;
  /** Text nodes serialized masked in this pass: a re-check keeps their redaction (it only tightens). */
  maskedText: Set<Node>;
  /**
   * With a `maskAttributeFn`: per element, the attributes serialized with a value other than the raw one (redacted, or
   * rewritten by the serializer). A re-check never replaces those with what the rule says now (it only tightens).
   */
  maskedAttributes: Map<Node, Set<string>>;
  /** Shadow roots whose content this pass serialized: a rule is queried in each (see {@link currentRuleRoots}). */
  shadowRoots: Set<ShadowRoot>;
  pending: SliceContinuation[];
};

type SerializeOptions = Parameters<typeof serializeNodeWithId>[1];

type SliceContinuation = {
  node: Node;
  serialized: serializedNodeWithId & { childNodes: serializedNodeWithId[] };
  shadow: boolean;
  options: SerializeOptions;
  /** The first child not processed yet: where the walk resumes, while it is still a child that is not left to a mutation. */
  next: Node;
};

export function createSerializeSlice(
  expired: () => boolean,
  skip: (n: Node) => boolean,
): SerializeSlice {
  return {
    expired,
    skip,
    seen: new Map(),
    blocked: new Set(),
    maskedText: new Set(),
    maskedAttributes: new Map(),
    shadowRoots: new Set(),
    pending: [],
  };
}

function serializeChildList(
  n: Node,
  serializedNode: serializedNodeWithId,
  shadow: boolean,
  options: SerializeOptions,
  from?: Node,
) {
  const parent = shadow ? dom.shadowRoot(n as Element) : n;
  if (!parent) return;
  const { slice } = options;
  const out = (serializedNode as { childNodes: serializedNodeWithId[] })
    .childNodes;
  // Walk the live siblings (nothing changes them while this call runs), from the cursor when it is still a child of
  // this parent that is not left to a mutation: everything before it was processed, or arrived since and is left to a
  // mutation (`skip`). Otherwise from the first child: the `seen` check makes that cheap, and it comes before the
  // budget check, so every walk progresses. Nothing copies or searches the child list.
  if (!slice) {
    // Not sliced: the child list as it is now, as before slicing existed (a callback that removes a sibling while
    // the walk runs must not end it early)
    for (const childN of arrayFrom(dom.childNodes(parent))) {
      const serializedChildNode = serializeNodeWithId(childN, options);
      if (serializedChildNode) {
        if (shadow && isNativeShadowDom(parent as ShadowRoot))
          serializedChildNode.isShadow = true;
        out.push(serializedChildNode);
      }
    }
    return;
  }
  let childN: Node | null =
    from && dom.parentNode(from) === parent && !slice.skip(from)
      ? from
      : dom.firstChild(parent);
  for (; childN; childN = dom.nextSibling(childN)) {
    {
      if (slice.seen.has(childN) || slice.skip(childN)) continue;
      if (slice.expired()) {
        slice.pending.push({
          node: n,
          serialized: serializedNode as SliceContinuation['serialized'],
          shadow,
          options,
          next: childN,
        });
        return;
      }
    }
    const serializedChildNode = serializeNodeWithId(childN, options);
    if (serializedChildNode) {
      if (shadow && isNativeShadowDom(parent as ShadowRoot))
        serializedChildNode.isShadow = true;
      out.push(serializedChildNode);
    }
  }
}

/**
 * Continue a sliced pass until its budget is spent again. Returns true when nothing is left. Continuations run in the
 * order they were left, so each parent's children are appended in document order.
 */
export function resumeSerializeSlice(slice: SerializeSlice): boolean {
  let c: SliceContinuation | undefined;
  while ((c = slice.pending[0])) {
    if (slice.expired()) return false;
    slice.pending.shift();
    if (!c.node.isConnected) continue; // removed meanwhile: the replay removes it
    serializeChildList(c.node, c.serialized, c.shadow, c.options, c.next);
  }
  return true;
}

// Pseudo-classes whose match follows the DOM alone (attributes, tree), each change of which is a mutation record on the
// element or an ancestor. Any other one (`:hover`, `:focus-within`, `:checked`, `:target`, ...) follows browser state,
// which changes without one; so does `:dir()`, which `dir="auto"` decides from text that may be anywhere below.
const DOM_PSEUDO =
  /^:(?:not|is|where|has|nth-child|nth-last-child|nth-of-type|nth-last-of-type|first-child|last-child|only-child|first-of-type|last-of-type|only-of-type|empty|root|scope|lang)\b/i;

/**
 * A selector without the contents of its quoted strings and attribute selectors, which are not pseudo-classes
 * (`[data-k="a:b"]`). One pass: a string or `[...]` left open runs to the end.
 */
function selectorSyntax(s: string): string {
  let out = '';
  let quote = '';
  let bracket = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (bracket) {
      if (c === ']') {
        bracket = false;
        out += ']';
      }
    } else if (c === '[') {
      bracket = true;
      out += '[';
    } else out += c;
  }
  return out;
}

/**
 * Whether a selector may start or stop matching without any DOM mutation, so that what a sliced pass serialized can
 * be stale with nothing to say so. Fails closed: any pseudo-class not known to follow the DOM alone counts.
 */
export function hasStateSelectors(
  selectors: Array<string | null | undefined>,
): boolean {
  return selectors.some(
    (s) =>
      !!s &&
      // a CSS escape can spell any pseudo-class (`:\68 over` is `:hover`): fail closed
      (s.includes('\\') ||
        (selectorSyntax(s).match(/::?[a-z-]+/gi) ?? []).some(
          (p) => !p.startsWith('::') && !DOM_PSEUDO.test(p),
        )),
  );
}

const NON_LOCAL_SELECTOR =
  /[+~]|:has\(|:(?:nth|first|last|only)-|:empty|:root|:scope/i;

/** Whether a change anywhere may change a mask or block decision outside the changed element's own subtree. */
export function hasNonLocalSelectors(
  selectors: Array<string | null | undefined>,
): boolean {
  return selectors.some(
    (s) => !!s && NON_LOCAL_SELECTOR.test(selectorSyntax(s)),
  );
}

/**
 * Bugsee (P16): what the block and mask rules can read of an element. A change to anything else of it (an attribute
 * no rule names, a class token no rule names) cannot change any block or mask decision, for it or for anything below
 * it, whatever the combinators. `all` when that cannot be told: a CSS escape, an attribute with a namespace, or a
 * pseudo-class other than `:not`, `:is` and `:where`. `combinators`: a selector relates an element to its ancestors.
 */
export type RuleReferences = {
  all: boolean;
  combinators: boolean;
  attributes: Set<string>;
  classes: Set<string>;
  classPatterns: RegExp[];
  ids: boolean;
};

const IDENT = /^[-\w\u00a0-\uffff]+/;

export function ruleReferences(
  selectors: Array<string | null | undefined>,
  classRules: Array<string | RegExp | null | undefined>,
): RuleReferences {
  const refs: RuleReferences = {
    all: false,
    combinators: false,
    attributes: new Set(),
    classes: new Set(),
    classPatterns: [],
    ids: false,
  };
  for (const rule of classRules) {
    if (typeof rule === 'string') {
      if (rule) refs.classes.add(rule);
    } else if (rule) refs.classPatterns.push(rule);
  }
  for (const s of selectors) {
    if (!s) continue;
    if (s.includes('\\')) {
      refs.all = true;
      continue;
    }
    // attribute names, read from the raw selector (outside quotes)
    let quote = '';
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '[') {
        const rest = s.slice(i + 1).replace(/^\s+/, '');
        const name = IDENT.exec(rest)?.[0];
        if (!name || /^\s*\|(?!=)/.test(rest.slice(name.length)))
          refs.all = true; // `[*|a]`, `[ns|a]`, or unreadable
        else refs.attributes.add(name.toLowerCase());
      }
    }
    const syntax = selectorSyntax(s);
    for (const m of syntax.matchAll(/\.([-\w\u00a0-\uffff]+)/g))
      refs.classes.add(m[1]);
    if (syntax.includes('#')) refs.ids = true;
    for (const p of syntax.match(/::?[-a-z]+/gi) ?? [])
      if (!p.startsWith('::') && !/^:(?:not|is|where)$/i.test(p))
        refs.all = true;
    const compact = syntax
      .replace(/\s*([(),])\s*/g, '$1')
      .trim()
      .replace(/\s*,\s*/g, ',');
    if (/[\s>+~]/.test(compact)) refs.combinators = true;
  }
  return refs;
}

/** Bugsee (P16): whether the rules `refs` describes can read a change of attribute `name` from `from` to `to`. */
export function ruleReadsChange(
  refs: RuleReferences,
  name: string,
  from: unknown,
  to: unknown,
): boolean {
  if (from === to) return false;
  if (refs.all) return true;
  const n = name.toLowerCase();
  if (refs.attributes.has(n)) return true;
  if (n === 'id') return refs.ids;
  // the input masking rules read the type
  if (n === 'type') return true;
  if (n !== 'class') return false;
  const tokens = (v: unknown) =>
    // class tokens split at ASCII whitespace only (U+00A0 is part of a token)
    new Set(
      typeof v === 'string' ? v.split(/[\t\n\f\r ]+/).filter(Boolean) : [],
    );
  const a = tokens(from);
  const b = tokens(to);
  for (const t of arrayFrom(a).concat(arrayFrom(b))) {
    if (a.has(t) && b.has(t)) continue;
    if (refs.classes.has(t)) return true;
    for (const re of refs.classPatterns) {
      re.lastIndex = 0;
      if (re.test(t)) return true;
    }
  }
  return false;
}

/**
 * What a re-check may rewrite: the nodes serialized by the pass in question, with the object the snapshot holds for
 * each (`seen`); the elements already serialized as blocked placeholders (added to as it goes); and, if known, the
 * text nodes serialized masked (their redaction is kept; without it, a text whose serialized form differs from the
 * live text is taken as masked).
 */
/**
 * Bugsee (P11): the elements a block or mask rule matches now, in `doc` and in `scopes` (shadow roots): re-checking
 * their subtrees applies every rule as of now, whatever changed it (a selector following browser state, or one that
 * depends on DOM elsewhere), without walking the rest of the page. The native queries are cheap; the walk is
 * proportional to what the rules cover. The document itself when a rule cannot be queried (a RegExp class, an
 * invalid selector, `maskAllText`).
 */
export function currentRuleRoots(
  doc: Document,
  scopes: Iterable<ParentNode>,
  rules: {
    blockClass: string | RegExp;
    blockSelector: string | null;
    maskTextClass: string | RegExp;
    maskTextSelector: string | null;
    maskAllText?: boolean;
    unmaskInputSelector?: string | null;
  },
): Node[] {
  const {
    blockClass,
    blockSelector,
    maskTextClass,
    maskTextSelector,
    maskAllText,
    unmaskInputSelector,
  } = rules;
  if (
    maskAllText ||
    typeof blockClass !== 'string' ||
    typeof maskTextClass !== 'string'
  )
    return [doc];
  const selectors = [blockSelector, maskTextSelector];
  // an opt-out that stops matching masks an input value again: any field may be affected
  if (unmaskInputSelector) selectors.push('input, textarea, select');
  const classes = [blockClass, maskTextClass].filter((c) => c);
  const out: Node[] = [];
  try {
    for (const scope of [doc, ...scopes]) {
      for (const sel of selectors)
        if (sel) out.push(...arrayFrom(scope.querySelectorAll(sel)));
      for (const c of classes)
        out.push(
          // `[class~=...]` is `.class` without needing `CSS.escape`
          ...arrayFrom(
            scope.querySelectorAll(`[class~="${c.replace(/["\\]/g, '\\$&')}"]`),
          ),
        );
    }
  } catch {
    return [doc]; // a rule that cannot be queried: all of it
  }
  return out;
}

export type RevalidateScope = {
  seen: {
    has(n: Node): boolean;
    get(n: Node): serializedNodeWithId | null | undefined;
  };
  blocked: Set<Node>;
  maskedText?: Set<Node>;
  maskedAttributes?: Map<Node, Set<string>>;
};

/**
 * Bugsee (P11): re-apply masking and blocking, as the live DOM says now, to what a sliced pass serialized under each of
 * `roots` (what changed during the pass, and the elements a block or mask rule matches now: see
 * {@link currentRuleRoots}), and to the attributes alone of each of `attributeRoots` (the ancestors of what changed,
 * for a `maskAttributeFn` that reads below its element). Only tightens what decides privacy:
 * - an element blocked now becomes the serializer's placeholder; one hidden now by a blocked ancestor (serialized or
 *   not, e.g. inserted during the pass) keeps no attributes; either way its serialized descendants leave the tree and
 *   the mirror;
 * - text that needs masking now (or is under a blocked element) is masked, unless it was serialized masked;
 * - an attribute or input value is replaced only when its masking rule redacts it now; a value redacted earlier stays
 *   redacted if a rule now allows more. With a `maskAttributeFn`, an attribute removed since it was serialized is
 *   dropped (its value was never checked as of now; the removal is replayed after the snapshot anyway).
 * Nothing is unmasked or unblocked.
 */
export function revalidateSerialized(
  roots: Iterable<Node>,
  slice: RevalidateScope,
  options: Omit<SerializeOptions, 'slice' | 'maskCache' | 'skipChild'>,
  attributeRoots: Iterable<Node> = [],
) {
  const {
    doc,
    mirror,
    blockClass,
    blockSelector,
    unblockSelector = null,
    unmaskInputSelector = null,
    maskTextClass,
    maskTextSelector,
    unmaskTextClass = null,
    unmaskTextSelector = null,
    maskAllText = false,
    maskInputOptions = {},
    maskTextFn,
    maskInputFn,
    maskAttributeFn,
  } = options;
  const maskCache = createMaskCache(); // the decisions of the pass are stale: that is the point
  const rechecked = new Set<Node>(); // an element that is an attribute root and in a walked subtree is checked once
  const maskText = (n: Node, serialized: serializedNodeWithId) => {
    const text = dom.textContent(n) || '';
    (serialized as { textContent: string }).textContent = maskTextFn
      ? maskTextFn(text, parentElementOrHost(n))
      : text.replace(/[\S]/g, '*');
  };
  const toPlaceholder = (
    el: HTMLElement,
    meta: serializedElementNodeWithId,
  ) => {
    const placeholder = serializeElementNode(el, {
      doc,
      blockClass,
      blockSelector,
      unblockSelector,
      inlineStylesheet: false,
      maskInputOptions,
      maskInputFn,
      maskAttributeFn,
      unmaskInputSelector,
      inlineImages: false,
      recordCanvas: false,
      keepIframeSrcFn: () => false,
      rootId: meta.rootId,
    }) as (serializedElementNodeWithId & { needBlock?: boolean }) | false;
    // Blocked itself: the serializer's placeholder (class and size only). Hidden only by a blocked ancestor: the
    // serializer would return its ordinary attributes, so it keeps none (fail closed).
    meta.attributes =
      placeholder && placeholder.needBlock ? placeholder.attributes : {};
    for (const child of meta.childNodes) {
      const node = mirror.getNode(child.id);
      if (node) mirror.removeNodeFromMap(node);
    }
    meta.childNodes = [];
    slice.blocked.add(el);
  };
  // A root may have MOVED under a blocked ancestor: what was serialized of it goes, as its new place hides it.
  const underBlockedAncestor = (n: Node): boolean => {
    for (
      let p: Node | null =
        dom.parentNode(n) ?? (isShadowRoot(n) ? dom.host(n) : null);
      p;
      p = dom.parentNode(p) ?? (isShadowRoot(p) ? dom.host(p) : null)
    ) {
      if (
        p.nodeType === p.ELEMENT_NODE &&
        _isBlockedElement(
          p as HTMLElement,
          blockClass,
          blockSelector,
          unblockSelector,
        )
      )
        return true;
    }
    return false;
  };
  const isBlockedEl = (n: Node) =>
    n.nodeType === n.ELEMENT_NODE &&
    _isBlockedElement(
      n as HTMLElement,
      blockClass,
      blockSelector,
      unblockSelector,
    );
  const recheckAttributes = (
    el: HTMLElement,
    meta: serializedElementNodeWithId,
  ) => {
    // (the rule is composed with what is held: applied twice to its own output, a transforming mask would undo itself)
    if (rechecked.has(el)) return;
    rechecked.add(el);
    const tagName = getValidTagName(el);
    const isField = ['input', 'textarea', 'select'].includes(tagName);
    if (maskAttributeFn) {
      for (const key of Object.keys(meta.attributes)) {
        // DOM-backed attributes only: not the serializer's own (`_cssText`, `rr_*`) nor those read from properties
        // (an iframe `src` serialized as `rr_src` is checked as `src`: the attribute it came from)
        const iframeSrc =
          key === 'rr_src' &&
          tagName === 'iframe' &&
          typeof meta.attributes.src !== 'string';
        if (
          key[0] === '_' ||
          (key.startsWith('rr_') && !iframeSrc) ||
          key === 'value' ||
          key === 'checked' ||
          key === 'selected' ||
          typeof meta.attributes[key] !== 'string'
        )
          continue;
        if (!el.hasAttribute(iframeSrc ? 'src' : key))
          delete meta.attributes[key];
      }
    }
    for (let i = 0; i < el.attributes.length; i++) {
      const attr = el.attributes[i];
      const name = toLowerCase(attr.name);
      // an iframe `src` is serialized as `rr_src` (its `src` is dropped): re-checked as `src`, stored under `rr_src`
      const key =
        name === 'src' &&
        tagName === 'iframe' &&
        typeof meta.attributes.src !== 'string' &&
        typeof meta.attributes.rr_src === 'string'
          ? 'rr_src'
          : attr.name;
      if (typeof meta.attributes[key] !== 'string') continue;
      if (name === 'value' && isField) continue; // the live value, below
      // Only tightens: the live value replaces the serialized one only when redaction is required now (the
      // masking function changes it). Otherwise the serialized value stays, even if a policy now allows more.
      if (!maskAttributeFn) continue;
      const plain = transformAttributePlain(doc, tagName, name, attr.value);
      const masked = maskTransformed(maskAttributeFn, name, plain, el);
      if (masked !== plain) {
        // Never weaker than a redaction made before. What the rule makes of the raw value now is emitted when that is
        // what is held (an unchanged rule and value: asked again, a non-idempotent mask would change it). If a redaction
        // is held that the rule of now does not make of it, which of the two shows less cannot be told for a callback
        // that is not known, so neither is trusted: every character is starred (as for text), which shows no more than
        // either. A scope that does not record redactions treats any value that is not the live one as one.
        const prior = meta.attributes[key];
        const next =
          typeof prior === 'string' &&
          prior !== plain &&
          prior !== masked &&
          (slice.maskedAttributes?.get(el)?.has(key) ?? !slice.maskedAttributes)
            ? (plain ?? '').replace(/[\S]/g, '*')
            : masked;
        meta.attributes[key] = next;
        // P17: kept as a redaction made when serializing is (see the `else` branch): a later revalidation must not
        // apply an element-aware rule to it again
        if (slice.maskedAttributes) {
          let names = slice.maskedAttributes.get(el);
          if (!names) slice.maskedAttributes.set(el, (names = new Set()));
          names.add(key);
        }
      } else {
        // The value changed since it was serialized: that the live value needs no redaction says nothing about the
        // serialized one (an emptied attribute masks to itself). The rule of now is applied to what will be emitted, fail
        // closed: a value already redacted when serialized may be redacted again (only tightens; a mask function that
        // is not idempotent then changes a redaction, never reveals).
        // Only for a value serialized in the clear: one redacted (or rewritten) then keeps its redaction, whatever an
        // element-aware rule (which may read the live attribute, not its argument) says now.
        const stored = meta.attributes[key];
        if (stored !== plain && !slice.maskedAttributes?.get(el)?.has(key)) {
          const storedPlain = transformAttributePlain(
            doc,
            tagName,
            name,
            stored,
          );
          const restricted = maskTransformed(
            maskAttributeFn,
            name,
            storedPlain,
            el,
          );
          if (restricted !== storedPlain) meta.attributes[key] = restricted;
        }
      }
    }
    const inRegion = () =>
      needMaskingRegion(
        el,
        maskTextClass,
        maskTextSelector,
        unmaskTextClass,
        unmaskTextSelector,
        maskCache,
      );
    if (tagName === 'option' && meta.attributes.selected) {
      if (
        shouldMaskOptionSelection({
          option: el,
          maskInputOptions,
          unmaskInputSelector,
          inMaskRegion: inRegion,
        })
      )
        delete meta.attributes.selected;
    }
    if (
      tagName === 'option' &&
      typeof meta.attributes.value === 'string' &&
      meta.attributes.value &&
      shouldMaskOptionSelection({
        option: el,
        maskInputOptions,
        unmaskInputSelector,
        inMaskRegion: inRegion,
      })
    )
      meta.attributes.value = MASKED_CHOICE;
    if (isField && typeof meta.attributes.value === 'string') {
      // As for attributes: what the rule makes of the live value is emitted, or what is held when it is that. If the
      // rule leaves the live value as it is, what is held stays unless the rule would redact it (a clear value
      // captured before the rule changed, or a live value that masks to itself). Anything else held (a redaction of an
      // earlier rule, a value typed since) is not trusted, as which shows less cannot be told for an unknown rule:
      // every character of the live value is starred. An emptied field has no value, as the serializer gives it.
      const stored = meta.attributes.value;
      const live = (el as HTMLInputElement).value;
      const ask = (value: string) =>
        resolveInputValue({
          element: el,
          type: getInputType(el),
          tagName,
          value,
          maskInputOptions,
          maskInputFn,
          unmaskInputSelector,
          inMaskRegion: inRegion,
          // the attribute rule reads a radio's or checkbox's `value` attribute, never what the user typed
          maskAttributeFn: isCheckable(el) ? maskAttributeFn : undefined,
        });
      if (!live) delete meta.attributes.value;
      else {
        const ofLive = ask(live);
        const next =
          stored === live || stored === ofLive
            ? ofLive
            : ofLive === live && ask(stored) === stored
            ? stored
            : tagName === 'select'
            ? MASKED_CHOICE
            : live.replace(/[\S]/g, '*');
        if (next !== stored) meta.attributes.value = next;
      }
    }
  };
  const serializedOf = (n: Node) =>
    slice.seen.has(n) ? slice.seen.get(n) ?? null : null;
  // the attributes of these elements alone (their subtrees are not walked for them)
  for (const n of attributeRoots) {
    if (!n.isConnected || n.nodeType !== n.ELEMENT_NODE) continue;
    const meta = serializedOf(n) as serializedElementNodeWithId | null;
    if (!meta || slice.blocked.has(n)) continue;
    if (isBlockedEl(n) || underBlockedAncestor(n)) continue; // the walk below makes it a placeholder if it is a root
    recheckAttributes(n as HTMLElement, meta);
  }
  const done = new Set<Node>();
  // [node, whether it is inside a blocked element]. Under one, whatever was serialized is stripped (elements) or masked
  // (text), whether or not the blocked element was serialized itself: it may have been inserted, or a serialized node
  // moved into it, during the pass.
  const stack: Array<[Node, boolean]> = [];
  for (const root of roots)
    if (root.isConnected) stack.push([root, underBlockedAncestor(root)]);
  let item: [Node, boolean] | undefined;
  while ((item = stack.pop())) {
    const [n, underBlock] = item;
    if (done.has(n)) continue;
    done.add(n);
    const serialized = serializedOf(n);
    let blocksBelow = underBlock;
    if (serialized && n.nodeType === n.TEXT_NODE) {
      const parentTag = (dom.parentNode(n) as Element | null)?.tagName;
      // its redaction stays: a mask function asked again could reveal more
      if (slice.maskedText?.has(n)) continue;
      if (
        underBlock ||
        (parentTag !== 'STYLE' &&
          parentTag !== 'SCRIPT' &&
          needMaskingTextCached(
            n,
            maskTextClass,
            maskTextSelector,
            unmaskTextClass,
            unmaskTextSelector,
            maskAllText,
            maskCache,
          ))
      ) {
        const text = (serialized as { textContent: string }).textContent;
        if (!slice.maskedText && text !== (dom.textContent(n) || ''))
          // Not known how it was serialized, and it is not the live text (masked then, or changed since): every
          // character of it is masked, which reveals nothing whichever it was
          (serialized as { textContent: string }).textContent = text.replace(
            /[\S]/g,
            '*',
          );
        else {
          maskText(n, serialized);
          // P17: kept as a redaction made when serializing is: a later revalidation (after the Meta) must not ask the
          // mask function again, which could reveal more
          slice.maskedText?.add(n);
        }
      }
      continue;
    }
    if (n.nodeType !== n.ELEMENT_NODE && n.nodeType !== n.DOCUMENT_NODE) {
      continue;
    }
    if (serialized && n.nodeType === n.ELEMENT_NODE) {
      const el = n as HTMLElement;
      const meta = serialized as serializedElementNodeWithId;
      if (underBlock || isBlockedEl(el)) {
        if (!slice.blocked.has(el)) toPlaceholder(el, meta);
        blocksBelow = true;
      } else {
        recheckAttributes(el, meta);
      }
    } else if (!serialized && isBlockedEl(n)) {
      blocksBelow = true;
    }
    for (const child of arrayFrom(dom.childNodes(n)))
      stack.push([child, blocksBelow]);
    const shadowRootEl = isElement(n) ? dom.shadowRoot(n) : null;
    if (shadowRootEl)
      for (const child of arrayFrom(dom.childNodes(shadowRootEl)))
        stack.push([child, blocksBelow]);
  }
}

export function serializeNodeWithId(
  n: Node,
  options: {
    doc: Document;
    mirror: Mirror;
    blockClass: string | RegExp;
    blockSelector: string | null;
    unblockSelector?: string | null;
    unmaskInputSelector?: string | null;
    maskTextClass: string | RegExp;
    maskTextSelector: string | null;
    unmaskTextClass?: string | RegExp | null;
    unmaskTextSelector?: string | null;
    maskAllText?: boolean;
    skipChild: boolean;
    inlineStylesheet: boolean;
    newlyAddedElement?: boolean;
    maskInputOptions?: MaskInputOptions;
    maskTextFn: MaskTextFn | undefined;
    maskInputFn: MaskInputFn | undefined;
    maskAttributeFn: MaskAttributeFn | undefined;
    slimDOMOptions: SlimDOMOptions;
    dataURLOptions?: DataURLOptions;
    keepIframeSrcFn?: KeepIframeSrcFn;
    inlineImages?: boolean;
    recordCanvas?: boolean;
    preserveWhiteSpace?: boolean;
    onSerialize?: (n: Node) => unknown;
    onIframeLoad?: (
      iframeNode: HTMLIFrameElement,
      node: serializedElementNodeWithId,
    ) => unknown;
    iframeLoadTimeout?: number;
    onStylesheetLoad?: (
      linkNode: HTMLLinkElement,
      node: serializedElementNodeWithId,
    ) => unknown;
    stylesheetLoadTimeout?: number;
    cssCaptured?: boolean;
    /** The mask decisions of the current pass (see {@link MaskCache}); without one every text node walks its ancestors. */
    maskCache?: MaskCache;
    /** A time-sliced pass (see {@link SerializeSlice}): children left when its budget runs out become continuations. */
    slice?: SerializeSlice;
    /** Read scroll offsets only where they can be non-zero (see {@link ScrollTracker}). */
    scrollPass?: ScrollPass;
  },
): serializedNodeWithId | null {
  const {
    doc,
    mirror,
    blockClass,
    blockSelector,
    unblockSelector,
    unmaskInputSelector,
    maskTextClass,
    maskTextSelector,
    unmaskTextClass = null,
    unmaskTextSelector = null,
    maskAllText = false,
    skipChild = false,
    inlineStylesheet = true,
    maskInputOptions = {},
    maskTextFn,
    maskInputFn,
    maskAttributeFn,
    slimDOMOptions,
    dataURLOptions = {},
    inlineImages = false,
    recordCanvas = false,
    onSerialize,
    onIframeLoad,
    iframeLoadTimeout = 5000,
    onStylesheetLoad,
    stylesheetLoadTimeout = 5000,
    keepIframeSrcFn = () => false,
    newlyAddedElement = false,
    cssCaptured = false,
    maskCache,
    slice,
    scrollPass,
  } = options;
  let { preserveWhiteSpace = true } = options;

  // Mask decision (nearest mask-vs-unmask ancestor wins), so a `.unmask` subtree can opt out even under
  // `maskAllText`. Only a TEXT node consumes it (serializeTextNode); for anything else it is not computed. Answered
  // from the pass cache when there is one.
  const needsMask =
    n.nodeType === n.TEXT_NODE &&
    needMaskingTextCached(
      n,
      maskTextClass,
      maskTextSelector,
      unmaskTextClass,
      unmaskTextSelector,
      maskAllText,
      maskCache,
    );

  const inMaskRegion =
    n.nodeType === n.ELEMENT_NODE &&
    isFieldTag((n as Element).nodeName) &&
    needMaskingRegion(
      n,
      maskTextClass,
      maskTextSelector,
      unmaskTextClass,
      unmaskTextSelector,
      maskCache,
    );

  const _serializedNode = serializeNode(n, {
    doc,
    mirror,
    blockClass,
    blockSelector,
    unblockSelector,
    unmaskInputSelector,
    inMaskRegion,
    needsMask,
    inlineStylesheet,
    maskInputOptions,
    maskTextFn,
    maskInputFn,
    maskAttributeFn,
    dataURLOptions,
    inlineImages,
    recordCanvas,
    keepIframeSrcFn,
    newlyAddedElement,
    cssCaptured,
    scrollPass,
  });
  if (!_serializedNode) {
    // TODO: dev only
    console.warn(n, 'not serialized');
    return null;
  }

  let id: number | undefined;
  if (mirror.hasNode(n)) {
    // Reuse the previous id
    id = mirror.getId(n);
  } else if (
    slimDOMExcluded(_serializedNode, slimDOMOptions) ||
    (!preserveWhiteSpace &&
      _serializedNode.type === NodeType.Text &&
      // whitespace only (was `.replace(/^\s+|\s+$/gm, '')` then empty: quadratic on long whitespace runs)
      !/\S/.test(_serializedNode.textContent))
  ) {
    id = IGNORED_NODE;
  } else {
    id = genId();
  }

  const serializedNode = Object.assign(_serializedNode, { id });
  // add IGNORED_NODE to mirror to track nextSiblings
  mirror.add(n, serializedNode);

  if (id === IGNORED_NODE) {
    return null; // slimDOM
  }
  if (slice) {
    slice.seen.set(n, serializedNode);
    if (
      serializedNode.type === NodeType.Text &&
      serializedNode.textContent !== (dom.textContent(n) || '') &&
      !serializedNode.isStyle
    )
      slice.maskedText.add(n); // masked (style text is rewritten, not masked)
    else if (serializedNode.type === NodeType.Element && maskAttributeFn) {
      let changed: Set<string> | undefined;
      const tag = serializedNode.tagName as Lowercase<string>; // validated (a form's `tagName` can be an input)
      for (const name of Object.keys(serializedNode.attributes)) {
        const value = serializedNode.attributes[name];
        if (typeof value !== 'string') continue;
        // Compared with what the serializer makes of the live attribute without a callback (an absolute URL, rewritten
        // style), so only a redaction counts: a normalized value is in the clear and is re-checked. An iframe `src` kept
        // as `rr_src` is compared as `src`; what the serializer adds itself (`rr_*`, `_cssText`, form state) has no
        // attribute to compare and counts as changed, as before.
        const attrName = name === 'rr_src' && tag === 'iframe' ? 'src' : name;
        const raw = (n as Element).getAttribute(attrName);
        // (the serializer transforms under the lowercased name: an SVG `HREF` is `href` to it)
        if (
          raw === null ||
          (raw !== value &&
            transformAttributePlain(doc, tag, toLowerCase(attrName), raw) !==
              value)
        )
          (changed ??= new Set()).add(name);
      }
      if (changed) slice.maskedAttributes.set(n, changed);
    }
  }

  if (onSerialize) {
    onSerialize(n);
  }
  let recordChild = !skipChild;
  // A blocked element is only a placeholder: for an iframe that includes its document, which is a child in
  // every way that matters (it must never be serialized, attached or observed).
  let isBlockedNode = false;
  if (serializedNode.type === NodeType.Element) {
    isBlockedNode = Boolean(serializedNode.needBlock);
    recordChild = recordChild && !isBlockedNode;
    if (isBlockedNode && slice) slice.blocked.add(n);
    // this property was not needed in replay side. Set to undefined, not deleted: JSON drops an undefined value
    // (same output), while `delete` turned every element object into a slow dictionary, which also made every later
    // JSON.stringify of the event ~30 % slower.
    serializedNode.needBlock = undefined;
    const shadowRootEl = dom.shadowRoot(n);
    if (shadowRootEl && isNativeShadowDom(shadowRootEl))
      serializedNode.isShadowHost = true;
  }
  if (
    (serializedNode.type === NodeType.Document ||
      serializedNode.type === NodeType.Element) &&
    recordChild
  ) {
    if (
      slimDOMOptions.headWhitespace &&
      serializedNode.type === NodeType.Element &&
      serializedNode.tagName === 'head'
      // would impede performance: || getComputedStyle(n)['white-space'] === 'normal'
    ) {
      preserveWhiteSpace = false;
    }
    const bypassOptions = {
      doc,
      mirror,
      blockClass,
      blockSelector,
      unblockSelector,
      unmaskInputSelector,
      maskTextClass,
      maskTextSelector,
      unmaskTextClass,
      unmaskTextSelector,
      maskAllText,
      skipChild,
      inlineStylesheet,
      maskInputOptions,
      maskTextFn,
      maskInputFn,
      maskAttributeFn,
      slimDOMOptions,
      dataURLOptions,
      inlineImages,
      recordCanvas,
      preserveWhiteSpace,
      onSerialize,
      onIframeLoad,
      iframeLoadTimeout,
      onStylesheetLoad,
      stylesheetLoadTimeout,
      keepIframeSrcFn,
      cssCaptured: false,
      maskCache,
      slice,
      scrollPass,
    };

    if (
      serializedNode.type === NodeType.Element &&
      serializedNode.tagName === 'textarea' &&
      (serializedNode as elementNode).attributes.value !== undefined
    ) {
      // value parameter in DOM reflects the correct value, so ignore childNode
    } else {
      if (
        serializedNode.type === NodeType.Element &&
        (serializedNode as elementNode).attributes._cssText !== undefined &&
        typeof serializedNode.attributes._cssText === 'string'
      ) {
        bypassOptions.cssCaptured = true;
      }
      serializeChildList(n, serializedNode, false, bypassOptions);
    }

    if (isElement(n) && dom.shadowRoot(n)) {
      if (slice) slice.shadowRoots.add(dom.shadowRoot(n) as ShadowRoot);
      // the tracker does not cover shadow roots (see ScrollTracker): read their elements as without one
      serializeChildList(n, serializedNode, true, {
        ...bypassOptions,
        scrollPass: undefined,
      });
    }
  }

  const parent = dom.parentNode(n);
  if (parent && isShadowRoot(parent) && isNativeShadowDom(parent)) {
    serializedNode.isShadow = true;
  }

  if (
    serializedNode.type === NodeType.Element &&
    serializedNode.tagName === 'iframe' &&
    !isBlockedNode
  ) {
    if (onIframeLoad && canSeeIntoSrcdoc(n as HTMLIFrameElement)) {
      // we record its document instead, with blocking and masking applied (its `srcdoc` itself is never recorded:
      // P27, `ignoreAttribute`)
      // the browser ignores src next to srcdoc, but replay would load it
      delete serializedNode.attributes.src;
    }
    onceIframeLoaded(
      n as HTMLIFrameElement,
      () => {
        // The iframe may have become blocked since it was serialized (class/attribute change): re-check at the
        // time the document is read, fail closed if the check itself throws.
        if (
          _isBlockedInContext(
            n as HTMLIFrameElement,
            blockClass,
            blockSelector,
            unblockSelector,
          )
        ) {
          return;
        }
        const iframeDoc = contentDocumentOf(n as HTMLIFrameElement);
        if (iframeDoc && onIframeLoad) {
          const serializedIframeNode = serializeNodeWithId(iframeDoc, {
            doc: iframeDoc,
            mirror,
            blockClass,
            blockSelector,
            unblockSelector,
            unmaskInputSelector,
            maskTextClass,
            maskTextSelector,
            unmaskTextClass,
            unmaskTextSelector,
            maskAllText,
            skipChild: false,
            inlineStylesheet,
            maskInputOptions,
            maskTextFn,
            maskInputFn,
            maskAttributeFn,
            slimDOMOptions,
            dataURLOptions,
            inlineImages,
            recordCanvas,
            preserveWhiteSpace,
            onSerialize,
            onIframeLoad,
            iframeLoadTimeout,
            onStylesheetLoad,
            stylesheetLoadTimeout,
            keepIframeSrcFn,
            // a later task than the pass that scheduled it: its own cache and scroll pass
            maskCache: createMaskCache(),
            scrollPass: scrollPass?.tracker.pass(),
          });

          if (serializedIframeNode) {
            onIframeLoad(
              n as HTMLIFrameElement,
              serializedIframeNode as serializedElementNodeWithId,
            );
          }
        }
      },
      iframeLoadTimeout,
    );
  }

  // <link rel=stylesheet href=...>
  if (
    serializedNode.type === NodeType.Element &&
    serializedNode.tagName === 'link' &&
    typeof serializedNode.attributes.rel === 'string' &&
    (serializedNode.attributes.rel === 'stylesheet' ||
      (serializedNode.attributes.rel === 'preload' &&
        typeof serializedNode.attributes.href === 'string' &&
        extractFileExtension(serializedNode.attributes.href) === 'css'))
  ) {
    const isPreload = serializedNode.attributes.rel === 'preload';
    onceStylesheetLoaded(
      n as HTMLLinkElement,
      () => {
        if (onStylesheetLoad) {
          resolvingLinks.add(n as Element);
          let serializedLinkNode: ReturnType<typeof serializeNodeWithId>;
          try {
            serializedLinkNode = serializeNodeWithId(n, {
              doc,
              mirror,
              blockClass,
              blockSelector,
              unblockSelector,
              unmaskInputSelector,
              maskTextClass,
              maskTextSelector,
              unmaskTextClass,
              unmaskTextSelector,
              maskAllText,
              skipChild: false,
              inlineStylesheet,
              maskInputOptions,
              maskTextFn,
              maskInputFn,
              maskAttributeFn,
              slimDOMOptions,
              dataURLOptions,
              inlineImages,
              recordCanvas,
              preserveWhiteSpace,
              onSerialize,
              onIframeLoad,
              iframeLoadTimeout,
              onStylesheetLoad,
              stylesheetLoadTimeout,
              keepIframeSrcFn,
              // a later task than the pass that scheduled it: its own cache and scroll pass
              maskCache: createMaskCache(),
              scrollPass: scrollPass?.tracker.pass(),
            });
          } finally {
            resolvingLinks.delete(n as Element);
          }

          if (serializedLinkNode) {
            onStylesheetLoad(
              n as HTMLLinkElement,
              serializedLinkNode as serializedElementNodeWithId,
            );
          }
        }
      },
      stylesheetLoadTimeout,
      isPreload,
    );
  }

  return serializedNode;
}

function snapshot(
  n: Document,
  options?: {
    mirror?: Mirror;
    blockClass?: string | RegExp;
    blockSelector?: string | null;
    unblockSelector?: string | null;
    unmaskInputSelector?: string | null;
    maskTextClass?: string | RegExp;
    maskTextSelector?: string | null;
    unmaskTextClass?: string | RegExp | null;
    unmaskTextSelector?: string | null;
    maskAllText?: boolean;
    inlineStylesheet?: boolean;
    maskAllInputs?: boolean | MaskInputOptions;
    maskTextFn?: MaskTextFn;
    maskInputFn?: MaskInputFn;
    maskAttributeFn?: MaskAttributeFn;
    slimDOM?: 'all' | boolean | SlimDOMOptions;
    dataURLOptions?: DataURLOptions;
    inlineImages?: boolean;
    recordCanvas?: boolean;
    preserveWhiteSpace?: boolean;
    onSerialize?: (n: Node) => unknown;
    onIframeLoad?: (
      iframeNode: HTMLIFrameElement,
      node: serializedElementNodeWithId,
    ) => unknown;
    iframeLoadTimeout?: number;
    onStylesheetLoad?: (
      linkNode: HTMLLinkElement,
      node: serializedElementNodeWithId,
    ) => unknown;
    stylesheetLoadTimeout?: number;
    keepIframeSrcFn?: KeepIframeSrcFn;
    /** Time-slice the pass (see {@link SerializeSlice}): the result is complete once `resumeSerializeSlice` says so. */
    slice?: SerializeSlice;
    /** Read scroll offsets only where they can be non-zero (see {@link ScrollTracker}). */
    scrollPass?: ScrollPass;
  },
): serializedNodeWithId | null {
  const {
    mirror = new Mirror(),
    blockClass = 'rr-block',
    blockSelector = null,
    unblockSelector = null,
    unmaskInputSelector = null,
    maskTextClass = 'rr-mask',
    maskTextSelector = null,
    unmaskTextClass = null,
    unmaskTextSelector = null,
    maskAllText = false,
    inlineStylesheet = true,
    inlineImages = false,
    recordCanvas = false,
    maskAllInputs = false,
    maskTextFn,
    maskInputFn,
    maskAttributeFn,
    slimDOM = false,
    dataURLOptions,
    preserveWhiteSpace,
    onSerialize,
    onIframeLoad,
    iframeLoadTimeout,
    onStylesheetLoad,
    stylesheetLoadTimeout,
    keepIframeSrcFn = () => false,
    slice,
    scrollPass,
  } = options || {};
  const maskInputOptions: MaskInputOptions =
    maskAllInputs === true
      ? MASK_ALL_INPUTS
      : maskAllInputs === false
      ? {
          password: true,
        }
      : maskAllInputs;
  const slimDOMOptions = slimDOMDefaults(slimDOM);

  return serializeNodeWithId(n, {
    doc: n,
    mirror,
    blockClass,
    blockSelector,
    unblockSelector,
    unmaskInputSelector,
    maskTextClass,
    maskTextSelector,
    unmaskTextClass,
    unmaskTextSelector,
    maskAllText,
    skipChild: false,
    inlineStylesheet,
    maskInputOptions,
    maskTextFn,
    maskInputFn,
    maskAttributeFn,
    slimDOMOptions,
    dataURLOptions,
    inlineImages,
    recordCanvas,
    preserveWhiteSpace,
    onSerialize,
    onIframeLoad,
    iframeLoadTimeout,
    onStylesheetLoad,
    stylesheetLoadTimeout,
    keepIframeSrcFn,
    newlyAddedElement: false,
    maskCache: createMaskCache(),
    slice,
    scrollPass,
  });
}

export function visitSnapshot(
  node: serializedNodeWithId,
  onVisit: (node: serializedNodeWithId) => unknown,
) {
  function walk(current: serializedNodeWithId) {
    onVisit(current);
    if (
      current.type === NodeType.Document ||
      current.type === NodeType.Element
    ) {
      current.childNodes.forEach(walk);
    }
  }

  walk(node);
}

export function cleanupSnapshot() {
  // allow a new recording to start numbering nodes from scratch
  _id = 1;
}

export default snapshot;
