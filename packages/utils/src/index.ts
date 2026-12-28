/*
P32 (bugsee-javascript#970): the recorder never reads the page's current `Array.from`; it calls `arrayFrom`, taken at
load. Libraries replace it (Prototype.js 1.6 / 1.7 answers [] for a Set and drops the mapper), also after the recorder
loaded, and a sliced snapshot would then find no changed node to re-mask. One that was there first is told apart by
behaviour: our own loop is used instead, until the recorder takes a new frame's native one (`repairArrayFrom`).
Importing this changes nothing on the page.
*/
const arrayFromAnswers = (from: typeof Array.from): boolean => {
  try {
    return from(new Set([1]), (x) => x + 1)[0] === 2;
  } catch {
    return false;
  }
};

const reflectApply = Reflect.apply;
const setPrototype = Object.setPrototypeOf;
const arrayPrototype = Object.getPrototypeOf([]) as object;

// The list has no prototype while it is filled: no setter (or read-only index) the page put on one takes a value. The
// method of `@bugsee/util`'s `listFrom` in the SDK.
function listFrom(
  source: Iterable<unknown> | ArrayLike<unknown>,
  map?: (value: unknown, index: number) => unknown,
  thisArg?: unknown,
): unknown[] {
  const out: unknown[] = [];
  setPrototype(out, null);
  let index = 0;
  const add = (value: unknown) => {
    out[index] =
      map === undefined
        ? value
        : thisArg === undefined
        ? map(value, index)
        : reflectApply(map, thisArg, [value, index]);
    index++;
  };
  const iterate = (source as { [Symbol.iterator]?: unknown })[Symbol.iterator];
  if (iterate !== undefined && iterate !== null) {
    // the method as read, not read again (and a `TypeError` for one that is no function)
    const iterable = {
      [Symbol.iterator]: () =>
        reflectApply(iterate as () => Iterator<unknown>, source, []),
    };
    for (const value of iterable) add(value);
  } else {
    const list = source as ArrayLike<unknown>;
    const { length } = list;
    // not `i < length`: a fraction counts down, as natively
    for (let i = 0; i + 1 <= length; i++) add(list[i]);
  }
  setPrototype(out, arrayPrototype);
  return out;
}

/* eslint-disable @typescript-eslint/unbound-method -- Array.from is static and doesn't rely on binding */
export let arrayFrom: typeof Array.from = arrayFromAnswers(Array.from)
  ? Array.from
  : (listFrom as typeof Array.from);

/**
 * For the recorder, when it loads: where `Array.from` was already replaced, take a new frame's native one, and put it
 * back on the page too (tools on the page rely on it). Nothing changes where the page's own answers correctly, or no
 * frame gives one that does.
 */
export function repairArrayFrom(): void {
  if (arrayFrom !== listFrom) return;
  try {
    const cleanFrame = document.createElement('iframe');
    document.body.appendChild(cleanFrame);
    try {
      const win = cleanFrame.contentWindow as typeof globalThis | null;
      const clean = win?.Array.from;
      if (clean && arrayFromAnswers(clean)) {
        arrayFrom = clean;
        Array.from = clean;
      }
    } finally {
      cleanFrame.remove();
    }
  } catch (err) {
    console.debug('Unable to override Array.from', err);
  }
}
/* eslint-enable @typescript-eslint/unbound-method */

type PrototypeOwner = Node | ShadowRoot | MutationObserver | Element;
type TypeofPrototypeOwner =
  | typeof Node
  | typeof ShadowRoot
  | typeof MutationObserver
  | typeof Element;

type BasePrototypeCache = {
  Node: typeof Node.prototype;
  ShadowRoot: typeof ShadowRoot.prototype;
  MutationObserver: typeof MutationObserver.prototype;
  Element: typeof Element.prototype;
};

const testableAccessors = {
  Node: [
    'childNodes',
    'parentNode',
    'parentElement',
    'textContent',
    'ownerDocument',
    'firstChild',
    'lastChild',
    'nextSibling',
    'previousSibling',
  ] as const,
  ShadowRoot: ['host', 'styleSheets'] as const,
  Element: ['shadowRoot', 'querySelector', 'querySelectorAll'] as const,
  MutationObserver: [] as const,
} as const;

const testableMethods = {
  Node: ['contains', 'getRootNode'] as const,
  ShadowRoot: ['getSelection'],
  Element: [],
  MutationObserver: ['constructor'],
} as const;

const untaintedBasePrototype: Partial<BasePrototypeCache> = {};
const untaintedBaseIframeCleanup: Partial<
  Record<keyof BasePrototypeCache, () => void>
> = {};
let mutationObserverUsers = 0;

type WindowWithZone = typeof globalThis & {
  Zone?: {
    __symbol__?: (key: string) => string;
  };
};

type WindowWithUnpatchedSymbols = typeof globalThis &
  Record<string, TypeofPrototypeOwner>;

/*
Angular zone patches many things and can pass the untainted checks below, causing performance issues
Angular zone, puts the unpatched originals on the window, and the names for hose on the zone object.
So, we get the unpatched versions from the window object if they exist.
You can rename Zone, but this is a good enough proxy to avoid going to an iframe to get the untainted versions.
see: https://github.com/angular/angular/issues/26948
*/
function angularZoneUnpatchedAlternative(key: keyof BasePrototypeCache) {
  const angularUnpatchedVersionSymbol = (
    globalThis as WindowWithZone
  )?.Zone?.__symbol__?.(key);
  if (
    angularUnpatchedVersionSymbol &&
    (globalThis as WindowWithUnpatchedSymbols)[angularUnpatchedVersionSymbol]
  ) {
    return (globalThis as WindowWithUnpatchedSymbols)[
      angularUnpatchedVersionSymbol
    ];
  } else {
    return undefined;
  }
}

export function getUntaintedPrototype<T extends keyof BasePrototypeCache>(
  key: T,
): BasePrototypeCache[T] {
  if (untaintedBasePrototype[key])
    return untaintedBasePrototype[key] as BasePrototypeCache[T];

  const defaultObj =
    angularZoneUnpatchedAlternative(key) ||
    (globalThis[key] as TypeofPrototypeOwner);
  const defaultPrototype = defaultObj.prototype as BasePrototypeCache[T];

  // use list of testable accessors to check if the prototype is tainted
  const accessorNames =
    key in testableAccessors ? testableAccessors[key] : undefined;
  const isUntaintedAccessors = Boolean(
    accessorNames &&
      // @ts-expect-error 2345
      accessorNames.every((accessor: keyof typeof defaultPrototype) =>
        Boolean(
          Object.getOwnPropertyDescriptor(defaultPrototype, accessor)
            ?.get?.toString()
            .includes('[native code]'),
        ),
      ),
  );

  const methodNames = key in testableMethods ? testableMethods[key] : undefined;
  const isUntaintedMethods = Boolean(
    methodNames &&
      methodNames.every(
        // @ts-expect-error 2345
        (method: keyof typeof defaultPrototype) =>
          typeof defaultPrototype[method] === 'function' &&
          defaultPrototype[method]?.toString().includes('[native code]'),
      ),
  );

  if (isUntaintedAccessors && isUntaintedMethods) {
    untaintedBasePrototype[key] = defaultPrototype; // cache success
    return defaultPrototype;
  }

  let iframeEl: HTMLIFrameElement | undefined;
  try {
    iframeEl = document.createElement('iframe');
    iframeEl.style.display = 'none';
    document.body.appendChild(iframeEl);
    const win = iframeEl.contentWindow;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
    const untaintedObject = (win as any)[key]
      .prototype as BasePrototypeCache[T];
    if (!untaintedObject)
      throw new Error('no prototype on untainted constructor');
    // WebKit/Safari: WebKit tears down an iframe's ScriptExecutionContext when it is
    // detached from the DOM. MutationObserver.deliver() silently drops callbacks when
    // m_callback->scriptExecutionContext() returns null (webkit.org/b/179224).
    // Keep the iframe attached so its context stays live, and expose a cleanup fn.
    const ua = navigator.userAgent;
    if (ua.includes('Safari') && !ua.includes('Chrome')) {
      // rr-block prevents rrweb from serializing this iframe in subsequent snapshots
      iframeEl.classList.add('rr-block');
      iframeEl.setAttribute('__rrwebUntaintedMutationObserver', '');
      untaintedBaseIframeCleanup[key] = () => iframeEl?.remove();
    } else {
      iframeEl.remove();
    }
    untaintedBasePrototype[key] = untaintedObject; // cache success
    return untaintedObject;
  } catch {
    iframeEl?.remove();
    return defaultPrototype;
  }
}

// Maps, not plain objects: no key can reach Object.prototype
const untaintedAccessorCache = new Map<
  string,
  Map<string, (this: PrototypeOwner, ...args: unknown[]) => unknown>
>();

export function getUntaintedAccessor<
  K extends keyof BasePrototypeCache,
  T extends keyof BasePrototypeCache[K],
>(
  key: K,
  instance: BasePrototypeCache[K],
  accessor: T,
): BasePrototypeCache[K][T] {
  const cached = untaintedAccessorCache.get(key)?.get(accessor as string);
  if (cached) return cached.call(instance) as BasePrototypeCache[K][T];

  const untaintedPrototype = getUntaintedPrototype(key);
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const untaintedAccessor = Object.getOwnPropertyDescriptor(
    untaintedPrototype,
    accessor,
  )?.get;

  if (!untaintedAccessor) return instance[accessor];

  let accessors = untaintedAccessorCache.get(key);
  if (!accessors) {
    accessors = new Map();
    untaintedAccessorCache.set(key, accessors);
  }
  accessors.set(accessor as string, untaintedAccessor);

  return untaintedAccessor.call(instance) as BasePrototypeCache[K][T];
}

type BaseMethod<K extends keyof BasePrototypeCache> = (
  this: BasePrototypeCache[K],
  ...args: unknown[]
) => unknown;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const untaintedMethodCache = new Map<string, BaseMethod<any>>();
export function getUntaintedMethod<
  K extends keyof BasePrototypeCache,
  T extends keyof BasePrototypeCache[K],
>(
  key: K,
  instance: BasePrototypeCache[K],
  method: T,
): BasePrototypeCache[K][T] {
  const cacheKey = `${key}.${String(method)}`;
  const cached = untaintedMethodCache.get(cacheKey);
  if (cached) return cached.bind(instance) as BasePrototypeCache[K][T];

  const untaintedPrototype = getUntaintedPrototype(key);
  const untaintedMethod = untaintedPrototype[method];

  if (typeof untaintedMethod !== 'function') return instance[method];

  untaintedMethodCache.set(cacheKey, untaintedMethod as BaseMethod<K>);

  return untaintedMethod.bind(instance) as BasePrototypeCache[K][T];
}

export function ownerDocument(n: Node): Document | null {
  return getUntaintedAccessor('Node', n, 'ownerDocument');
}

export function childNodes(n: Node): NodeListOf<Node> {
  return getUntaintedAccessor('Node', n, 'childNodes');
}

export function parentNode(n: Node): ParentNode | null {
  return getUntaintedAccessor('Node', n, 'parentNode');
}

export function parentElement(n: Node): HTMLElement | null {
  return getUntaintedAccessor('Node', n, 'parentElement');
}

export function textContent(n: Node): string | null {
  return getUntaintedAccessor('Node', n, 'textContent');
}

export function firstChild(n: Node): ChildNode | null {
  return getUntaintedAccessor('Node', n, 'firstChild');
}

export function lastChild(n: Node): ChildNode | null {
  return getUntaintedAccessor('Node', n, 'lastChild');
}

export function nextSibling(n: Node): ChildNode | null {
  return getUntaintedAccessor('Node', n, 'nextSibling');
}

export function previousSibling(n: Node): ChildNode | null {
  return getUntaintedAccessor('Node', n, 'previousSibling');
}

export function contains(n: Node, other: Node): boolean {
  return getUntaintedMethod('Node', n, 'contains')(other);
}

// Hot path (`isBlocked` walks shadow hosts): the untainted method is looked up once, with no per-call cache key or bind.
let untaintedGetRootNode: ((this: Node) => Node) | undefined;
export function getRootNode(n: Node): Node {
  if (!untaintedGetRootNode) {
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const m = getUntaintedPrototype('Node').getRootNode;
    if (typeof m !== 'function') return n.getRootNode();
    untaintedGetRootNode = m as (this: Node) => Node;
  }
  return untaintedGetRootNode.call(n);
}

export function host(n: ShadowRoot): Element | null {
  if (!n || !('host' in n)) return null;
  return getUntaintedAccessor('ShadowRoot', n, 'host');
}

export function styleSheets(n: ShadowRoot): StyleSheetList {
  return n.styleSheets;
}

export function shadowRoot(n: Node): ShadowRoot | null {
  if (!n || !('shadowRoot' in n)) return null;
  return getUntaintedAccessor('Element', n as Element, 'shadowRoot');
}

export function querySelector(n: Element, selectors: string): Element | null {
  return getUntaintedAccessor('Element', n, 'querySelector')(selectors);
}

export function querySelectorAll(
  n: Element,
  selectors: string,
): NodeListOf<Element> {
  return getUntaintedAccessor('Element', n, 'querySelectorAll')(selectors);
}

export function mutationObserverCtor(): [
  (typeof MutationObserver)['prototype']['constructor'],
  () => void,
] {
  const prototype = getUntaintedPrototype('MutationObserver');
  mutationObserverUsers++;
  let stopCalled = false;
  return [
    prototype.constructor,
    () => {
      if (stopCalled) return; // don't double decrement if *this* observer's stop() is called more than once
      stopCalled = true;
      if (--mutationObserverUsers !== 0) return;
      const cleanup = untaintedBaseIframeCleanup['MutationObserver'];
      if (!cleanup) return;
      try {
        cleanup();
      } finally {
        delete untaintedBasePrototype['MutationObserver'];
        delete untaintedBaseIframeCleanup['MutationObserver'];
      }
    },
  ];
}

/*
P22: the recorder's own timers, frames, microtasks and message tasks must not go through patched globals. Zone.js
(Angular) wraps `setTimeout`, `requestAnimationFrame`, `queueMicrotask` and the event target methods, and every
callback that passes through it ends a "turn" and triggers change detection, so a sliced snapshot or a mutation batch
(one task per slice) made an Angular page run change detection per slice. Zone keeps the originals on the window
(`__zone_symbol__setTimeout`, and `Zone.__symbol__` names the prefix). Use them where they exist; otherwise call the
page's global at call time (never cached, so a later patch or a test's fake timers still apply). Nothing here throws.
Callbacks that run the PAGE's code (the user's `emit`) are the consumer's concern.
*/
type AnyFn = (...args: any[]) => any;

function zoneSymbol(name: string): string {
  try {
    const s = (globalThis as WindowWithZone).Zone?.__symbol__?.(name);
    if (typeof s === 'string' && s) return s;
  } catch {
    // fall through to the default prefix
  }
  return '__zone_symbol__' + name;
}

function unpatchedGlobal(name: string): AnyFn | undefined {
  try {
    const f = (globalThis as unknown as Record<string, unknown>)[
      zoneSymbol(name)
    ];
    if (typeof f === 'function') return f as AnyFn;
  } catch {
    // ignore
  }
  return undefined;
}

export function untaintedSetTimeout(
  fn: () => void,
  ms?: number,
): ReturnType<typeof setTimeout> {
  const f = unpatchedGlobal('setTimeout');
  return f
    ? (f.call(globalThis, fn, ms) as ReturnType<typeof setTimeout>)
    : setTimeout(fn, ms);
}

export function untaintedClearTimeout(
  id: ReturnType<typeof setTimeout> | undefined | null,
): void {
  const f = unpatchedGlobal('clearTimeout');
  if (f) f.call(globalThis, id);
  else clearTimeout(id as ReturnType<typeof setTimeout>);
}

export function untaintedRequestAnimationFrame(
  cb: FrameRequestCallback,
): number {
  const f = unpatchedGlobal('requestAnimationFrame');
  return f ? (f.call(globalThis, cb) as number) : requestAnimationFrame(cb);
}

export function untaintedCancelAnimationFrame(id: number): void {
  const f = unpatchedGlobal('cancelAnimationFrame');
  if (f) f.call(globalThis, id);
  else cancelAnimationFrame(id);
}

export function untaintedQueueMicrotask(fn: () => void): void {
  const f = unpatchedGlobal('queueMicrotask');
  if (f) f.call(globalThis, fn);
  else if (typeof queueMicrotask === 'function') queueMicrotask(fn);
  else void Promise.resolve().then(fn);
}

/**
 * The original of an event target method Zone keeps on the prototype chain (`__zone_symbol__addEventListener`), else
 * undefined (the caller uses the page's).
 */
function unpatchedTargetMethod(
  target: object,
  name: 'addEventListener' | 'removeEventListener',
): AnyFn | undefined {
  try {
    const key = zoneSymbol(name);
    for (
      let o: object | null = target;
      o;
      o = Object.getPrototypeOf(o) as object | null
    ) {
      const f = (o as Record<string, unknown>)[key];
      if (typeof f === 'function') return f as AnyFn;
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * `target.addEventListener(type, fn, options)` through the original Zone keeps on the prototype chain (zone wraps the
 * listener, and the `on<event>` properties, of every event target, so each event would run change detection), else
 * the page's. Returns false if the listener was not added.
 */
export function untaintedAddEventListener(
  target: EventTarget,
  type: string,
  fn: EventListenerOrEventListenerObject | ((e: any) => void),
  options?: boolean | AddEventListenerOptions,
): boolean {
  try {
    const f = unpatchedTargetMethod(target, 'addEventListener');
    // the arguments as given: no trailing `undefined` (a page's wrapper or a spy may compare them)
    const args: unknown[] =
      options === undefined ? [type, fn] : [type, fn, options];
    if (f) f.apply(target, args);
    else (target.addEventListener as AnyFn).apply(target, args);
    return true;
  } catch {
    return false;
  }
}

/** The counterpart of `untaintedAddEventListener` (the listener was added by it; same `type`, `fn` and capture). */
export function untaintedRemoveEventListener(
  target: EventTarget,
  type: string,
  fn: EventListenerOrEventListenerObject | ((e: any) => void),
  options?: boolean | EventListenerOptions,
): void {
  try {
    const f = unpatchedTargetMethod(target, 'removeEventListener');
    const args: unknown[] =
      options === undefined ? [type, fn] : [type, fn, options];
    if (f) f.apply(target, args);
    else (target.removeEventListener as AnyFn).apply(target, args);
  } catch {
    // ignore
  }
}

/**
 * `promise.then(onOk, onErr)` through the native `then` Zone keeps (`Promise.prototype.__zone_symbol__then`): zone
 * patches `then` of native promises too (a `scheduler.yield()` promise), and runs the callback in the zone that called
 * it, so a chain of slices started inside Angular stayed in it.
 */
export function untaintedThen<T>(
  promise: Promise<T>,
  onOk: (v: T) => void,
  onErr?: (e: unknown) => void,
): void {
  let then: AnyFn | undefined;
  try {
    const f = (promise as unknown as Record<string, unknown>)[
      zoneSymbol('then')
    ];
    if (typeof f === 'function') then = f as AnyFn;
  } catch {
    // ignore
  }
  if (then) then.call(promise, onOk, onErr);
  else void promise.then(onOk, onErr);
}

/**
 * Run `fn` outside the current Zone (the root zone) when Zone.js is present: whatever the recorder starts in `fn`
 * (listeners, observers, promise chains) then belongs to no Angular zone.
 */
export function runInRootZone<T>(fn: () => T): T {
  const root = rootZoneToEnter();
  // only the feature checks are guarded: an error of `fn` itself propagates, and `fn` runs once
  return root ? (root.run(fn) as T) : fn();
}

function zoneGlobal() {
  return (
    globalThis as unknown as {
      Zone?: { root?: { run?: AnyFn }; current?: unknown };
    }
  ).Zone;
}

/** The root zone when the code runs in another one and it can be entered (one predicate for both functions). */
function rootZoneToEnter(): { run: AnyFn } | undefined {
  try {
    const Z = zoneGlobal();
    if (
      Z &&
      Z.current &&
      Z.root &&
      typeof Z.root.run === 'function' &&
      Z.current !== Z.root
    )
      return Z.root as { run: AnyFn };
  } catch {
    // no usable Zone
  }
  return undefined;
}

/** Whether the code runs in a Zone other than the root one, and `runInRootZone` can leave it (e.g. Angular's zone). */
export function inNonRootZone(): boolean {
  return rootZoneToEnter() !== undefined;
}

/**
 * Run `fn` in a new task through a `MessageChannel` (the listener is added untainted). Returns false when there is
 * no `MessageChannel` (the caller falls back to a timer).
 */
export function untaintedMessageTask(fn: () => void): boolean {
  if (typeof MessageChannel === 'undefined') return false;
  const channel = new MessageChannel();
  const port = channel.port1;
  const onMessage = () => {
    port.close();
    fn();
  };
  if (untaintedAddEventListener(port, 'message', onMessage)) port.start();
  else port.onmessage = onMessage;
  channel.port2.postMessage(null);
  return true;
}

/*
P22: pages that replace `window.Proxy` (old jsPDF) broke the stylesheet hooks, which used the global. `getUntaintedProxy`
returns a native `Proxy` (the global, or the one present when this module loaded) if there is one that works, else an
apply-only wrapper function: `apply` is all the hooks use, so no clean iframe realm is needed (it would add and remove
an element in the page, fire a load event, and keep a detached window alive; the cost of the wrapper is that the
wrapped method is no longer native code to `toString`). Nothing is created at import or call time but a closure.
*/
type ProxyCtor = ProxyConstructor;
const loadTimeProxy: unknown = typeof Proxy !== 'undefined' ? Proxy : undefined;
let nativeProxy: ProxyCtor | undefined;

function isNativeFunction(f: unknown): boolean {
  try {
    return (
      typeof f === 'function' &&
      Function.prototype.toString.call(f).includes('[native code]')
    );
  } catch {
    return false;
  }
}

function worksAsProxy(P: unknown): boolean {
  try {
    const wrapped = new (P as ProxyCtor)(
      function (this: unknown) {
        return 1;
      },
      { apply: () => 2 },
    ) as () => number;
    return wrapped() === 2;
  } catch {
    return false;
  }
}

/** A native `Proxy` that works, or undefined (the page replaced it and this module loaded after that). */
export function getNativeProxy(): ProxyCtor | undefined {
  if (nativeProxy) return nativeProxy;
  const current: unknown = typeof Proxy !== 'undefined' ? Proxy : undefined;
  for (const candidate of [current, loadTimeProxy]) {
    if (isNativeFunction(candidate) && worksAsProxy(candidate)) {
      return (nativeProxy = candidate as ProxyCtor);
    }
  }
  return undefined;
}

function applyOnlyProxy(target: AnyFn, handler: ProxyHandler<AnyFn>): AnyFn {
  return function (this: unknown, ...args: unknown[]): unknown {
    return handler.apply
      ? handler.apply(target, this, args)
      : target.apply(this, args);
  };
}

export function getUntaintedProxy(): ProxyCtor {
  return (
    getNativeProxy() ||
    (function (target: AnyFn, handler: ProxyHandler<AnyFn>) {
      return typeof target === 'function'
        ? applyOnlyProxy(target, handler)
        : target;
    } as unknown as ProxyCtor)
  );
}

// guard against old third party libraries which redefine Date.now
let nowTimestamp = Date.now;

if (!(/*@__PURE__*/ /[1-9][0-9]{12}/.test(Date.now().toString()))) {
  // they have already redefined it! use a fallback
  nowTimestamp = () => new Date().getTime();
}
export { nowTimestamp };

// copy from https://github.com/getsentry/sentry-javascript/blob/b2109071975af8bf0316d3b5b38f519bdaf5dc15/packages/utils/src/object.ts
export function patch(
  source: { [key: string]: any },
  name: string,
  replacement: (...args: unknown[]) => unknown,
): () => void {
  try {
    if (!(name in source)) {
      return () => {
        //
      };
    }

    const original = source[name] as () => unknown;
    const wrapped = replacement(original);

    // Make sure it's a function first, as we need to attach an empty prototype for `defineProperties` to work
    // otherwise it'll throw "TypeError: Object.defineProperties called on non-object"
    if (typeof wrapped === 'function') {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      wrapped.prototype = wrapped.prototype || {};
      Object.defineProperties(wrapped, {
        __rrweb_original__: {
          enumerable: false,
          value: original,
        },
      });
    }

    source[name] = wrapped;

    return () => {
      source[name] = original;
    };
  } catch {
    return () => {
      //
    };
    // This can throw if multiple fill happens on a global object like XMLHttpRequest
    // Fixes https://github.com/getsentry/sentry-javascript/issues/2043
  }
}

export default {
  ownerDocument,
  childNodes,
  parentNode,
  parentElement,
  textContent,
  firstChild,
  lastChild,
  nextSibling,
  previousSibling,
  contains,
  getRootNode,
  host,
  styleSheets,
  shadowRoot,
  querySelector,
  querySelectorAll,
  nowTimestamp,
  mutationObserverCtor,
  patch,
};
