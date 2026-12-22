import {
  snapshot,
  slimDOMDefaults,
  type MaskInputOptions,
  createMirror,
  createSerializeSlice,
  resumeSerializeSlice,
  revalidateSerialized,
  currentRuleRoots,
  isShadowRoot,
  hasNonLocalSelectors,
  hasStateSelectors,
  resolveInputValue,
  needMaskingRegion,
  MASK_ALL_INPUTS,
  getInputType,
  toLowerCase,
  type SerializeSlice,
  ScrollTracker,
  contentDocumentOf,
  cancelAllPendingLoads,
} from 'rrweb-snapshot';
import { BlockedSizeTracker } from './blocked-size';
import {
  initObservers,
  mutationBuffers,
  setNewBuffersLocked,
} from './observer';
import {
  on,
  getWindowWidth,
  getWindowHeight,
  getWindowScroll,
  polyfill,
  hasShadowRoot,
  isSerializedIframe,
  isSerializedStylesheet,
  isIframeBlocked,
  nowTimestamp,
  isBlockedForRecord,
} from '../utils';
import type { recordOptions } from '../types';
import {
  EventType,
  type annotationData,
  type eventWithoutTime,
  type eventWithTime,
  IncrementalSource,
  type listenerHandler,
  type mutationCallbackParam,
  type mutationData,
  type scrollCallback,
  type canvasMutationParam,
  type adoptedStyleSheetParam,
} from '@rrweb/types';
import type { CrossOriginIframeMessageEventContent } from '../types';
import { IframeManager } from './iframe-manager';
import { yieldToPage } from './yield';
import { ShadowDomManager } from './shadow-dom-manager';
import { CanvasManager } from './observers/canvas/canvas-manager';
import {
  canCreateImageBitmapWorker,
  type WorkerScriptURLPolicy,
} from './observers/canvas/image-bitmap-worker';
import { StylesheetManager } from './stylesheet-manager';
import ProcessedNodeManager from './processed-node-manager';
import { MutationStormManager } from './mutation-storm';
import {
  callbackWrapper,
  reportError,
  registerErrorHandler,
  unregisterErrorHandler,
} from './error-handler';
import dom, {
  untaintedSetTimeout,
  untaintedClearTimeout,
  inNonRootZone,
  runInRootZone,
} from '@rrweb/utils';

let wrappedEmit!: (e: eventWithoutTime, isCheckout?: boolean) => void;

let takeFullSnapshot!: (isCheckout?: boolean) => void;
// P26: ms the recorder spent in the last full snapshot (set right before its FullSnapshot reaches `emit`)
let lastSnapshotCost: number | undefined;
// P11: an event held while a sliced snapshot is in progress, with the iframe document whose observers emitted it
type HeldEvent = {
  r: eventWithoutTime;
  isCheckout?: boolean;
  /** The iframe document whose observers emitted it (re-gated at release). */
  doc: Document | null;
  /** The cross-origin iframe that forwarded it (re-checked at release; its ids are not local). */
  frame: HTMLIFrameElement | null;
  /** For a stylesheet edit: the sheet's owner, if the pass had not reached it yet. */
  owner: Node | null;
  /** For an iframe attach: the document it serialized (a navigation since makes it stale). */
  attachDoc: Document | null;
};
type SlicedPass = {
  slice: SerializeSlice;
  /** Events are held from the pass's Meta until its FullSnapshot is emitted. */
  holding: boolean;
  held: HeldEvent[];
  /** The pass's own Meta or FullSnapshot, being emitted: the one event that is not held (a sink's reentrant one is). */
  own: eventWithoutTime | null;
  complete: () => void;
};

// P11: completes a time-sliced snapshot in progress at once (recording stops)
let completeSlicedSnapshot: () => void = () => undefined;
// P17: emit the interactions waiting for held batches (`awaitIds`) at once, ids or not (`record.flush()`)
let releaseInteractions: () => void = () => undefined;

let canvasManager!: CanvasManager;
let recording = false;

// Multiple tools (i.e. MooTools, Prototype.js) override Array.from and drop support for the 2nd parameter
// Try to pull a clean implementation from a newly created iframe
try {
  if (Array.from([1], (x) => x * 2)[0] !== 2) {
    const cleanFrame = document.createElement('iframe');
    document.body.appendChild(cleanFrame);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Array.from is static and doesn't rely on binding
    Array.from = cleanFrame.contentWindow?.Array.from || Array.from;
    document.body.removeChild(cleanFrame);
  }
} catch (err) {
  console.debug('Unable to override Array.from', err);
}

const mirror = createMirror();
function record<T = eventWithTime>(
  options: recordOptions<T> = {},
): listenerHandler | undefined {
  // P22: started inside a Zone (Angular's), everything the setup creates (about 22 capture listeners, observers,
  // the first slices) would belong to it and run change detection per event: start it in the root zone.
  // Consequence: `emit`, `hooks` and plugin callbacks also run in the root zone (not in the caller's): a consumer whose
  // `emit` must update Angular state wraps it in `ngZone.run` (running `emit` in the caller's zone would run change
  // detection per recorded event, which is what this avoids).
  if (inNonRootZone()) return runInRootZone(() => record(options));
  const {
    emit,
    checkoutEveryNms,
    checkoutEveryNth,
    blockClass = 'rr-block',
    blockSelector = null,
    unblockSelector = null,
    unmaskInputSelector = null,
    ignoreClass = 'rr-ignore',
    ignoreSelector = null,
    maskTextClass = 'rr-mask',
    maskTextSelector = null,
    unmaskTextClass = null,
    unmaskTextSelector = null,
    maskAllText = false,
    inlineStylesheet = true,
    maskAllInputs,
    maskInputOptions: _maskInputOptions,
    slimDOMOptions: _slimDOMOptions,
    maskInputFn,
    maskAttributeFn,
    maskTextFn,
    hooks,
    packFn,
    sampling = {},
    dataURLOptions = {},
    workerScriptURLPolicy,
    mousemoveWait,
    recordDOM = true,
    recordCanvas = false,
    recordCrossOriginIframes = false,
    recordAfter = options.recordAfter === 'DOMContentLoaded'
      ? options.recordAfter
      : 'load',
    userTriggeredOnInput = false,
    collectFonts = false,
    inlineImages = false,
    plugins,
    keepIframeSrcFn = () => false,
    ignoreCSSAttributes = new Set([]),
    errorHandler,
    mutationStorm,
    sliceSnapshot,
    sliceMutations,
    moveInPlace = false,
  } = options;

  registerErrorHandler(errorHandler);

  const inEmittingFrame = recordCrossOriginIframes
    ? window.parent === window
    : true;

  let passEmitsToParent = false;
  if (!inEmittingFrame) {
    try {
      // throws if parent is cross-origin
      if (window.parent.document) {
        passEmitsToParent = false; // if parent is same origin we collect iframe events from the parent
      }
    } catch (e) {
      passEmitsToParent = true;
    }
  }

  // runtime checks for user options
  if (inEmittingFrame && !emit) {
    throw new Error('emit function is required');
  }
  if (!inEmittingFrame && !passEmitsToParent) {
    return () => {
      /* no-op since in this case we don't need to record anything from this frame in particular */
    };
  }
  // move departed options to new options
  if (mousemoveWait !== undefined && sampling.mousemove === undefined) {
    sampling.mousemove = mousemoveWait;
  }

  // reset mirror in case `record` this was called earlier
  mirror.reset();

  const maskInputOptions: MaskInputOptions =
    maskAllInputs === true
      ? MASK_ALL_INPUTS
      : _maskInputOptions !== undefined
      ? _maskInputOptions
      : { password: true };

  const slimDOMOptions = slimDOMDefaults(_slimDOMOptions);

  polyfill();

  let lastFullSnapshotEvent: eventWithTime;
  let incrementalSnapshotCount = 0;

  const eventProcessor = (e: eventWithTime): T => {
    for (const plugin of plugins || []) {
      if (plugin.eventProcessor) {
        e = plugin.eventProcessor(e);
      }
    }
    if (
      packFn &&
      // Disable packing events which will be emitted to parent frames.
      !passEmitsToParent
    ) {
      e = packFn(e) as unknown as eventWithTime;
    }
    return e as unknown as T;
  };
  // P11: the time-sliced snapshot in progress. It refuses checkouts from its start until it has fully settled
  // (FullSnapshot emitted, buffers unlocked, held events delivered), so no other pass ever owns the buffers meanwhile.
  let pass: SlicedPass | null = null;
  let settingUp = false;
  let stopping = false;
  let stopped = false;
  // A pass failed before its FullSnapshot was emitted: the mirror holds ids the replay never got, so incrementals are
  // dropped until a FullSnapshot is emitted again. One checkout is retried at once; after that, the next one asked for.
  let awaitingBaseline = false;
  let failedPasses = 0;
  // a Meta was emitted by a non-sliced pass that has not emitted its FullSnapshot yet
  let metaOutstanding = false;
  let metaCheckout = false; // and whether it announced a checkout
  let metaSize = { width: 0, height: 0 }; // the viewport that Meta named
  // P20: the recovery after a failed pass. Incrementals are dropped while there is no baseline, so the checkout limits
  // (`checkoutEveryNms`/`Nth`, asked for by incrementals) can never fire: a timer takes the next attempt, with growing
  // delays (a deterministic failure does not cost a long task every second), cleared on stop and by any FullSnapshot.
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const clearRetry = () => {
    if (retryTimer !== null) untaintedClearTimeout(retryTimer);
    retryTimer = null;
  };
  // the iframe document whose observers are emitting right now (see `gate`), so a held event can be re-gated
  let emittingDoc: Document | null = null;

  wrappedEmit = (r: eventWithoutTime, isCheckout?: boolean) => {
    if (pass && pass.holding && r !== pass.own) {
      // nothing may come between the snapshot's Meta and its FullSnapshot; re-checked and re-stamped when released
      pass.held.push({
        r,
        isCheckout,
        doc: emittingDoc,
        frame: iframeManager.emittingFrom,
        owner: unreachedStylesheetOwner(r, pass.slice),
        attachDoc: attachedDocument(r),
      });
      return;
    }
    if (r.type === EventType.FullSnapshot) {
      awaitingBaseline = false;
      metaOutstanding = false;
      clearRetry();
    } else if (awaitingBaseline && r.type === EventType.IncrementalSnapshot)
      return; // it would name nodes of a baseline the replay never got
    const e = r as eventWithTime;
    e.timestamp = nowTimestamp();
    if (
      e.type !== EventType.FullSnapshot &&
      !(
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.Mutation
      )
    ) {
      // we've got a user initiated event so if we've been frozen we first need
      // to apply all DOM changes that have been buffering during paused state
      canvasManager.unfreeze();
      for (const buf of mutationBuffers) {
        if (buf.isFrozen()) {
          buf.unfreeze();
        } else {
          break; // just need to check one as they all get frozen together
        }
      }
    }

    if (inEmittingFrame) {
      emit?.(eventProcessor(e), isCheckout);
    } else if (passEmitsToParent) {
      const message: CrossOriginIframeMessageEventContent<T> = {
        type: 'rrweb',
        event: eventProcessor(e),
        origin: window.location.origin,
        isCheckout,
      };
      window.parent.postMessage(message, '*');
    }

    if (e.type === EventType.FullSnapshot) {
      lastFullSnapshotEvent = e;
      incrementalSnapshotCount = 0;
    } else if (e.type === EventType.IncrementalSnapshot) {
      // attach iframe should be considered as full snapshot
      if (
        e.data.source === IncrementalSource.Mutation &&
        e.data.isAttachIframe
      ) {
        return;
      }

      incrementalSnapshotCount++;
      const exceedCount =
        checkoutEveryNth && incrementalSnapshotCount >= checkoutEveryNth;
      const exceedTime =
        checkoutEveryNms &&
        !!lastFullSnapshotEvent &&
        e.timestamp - lastFullSnapshotEvent.timestamp > checkoutEveryNms;
      if (exceedCount || exceedTime) {
        takeFullSnapshot(true);
      }
    }
  };

  // Interactions on nodes a held mutation batch has not sent yet (`awaitIds`): emitted after the batch, with their
  // ids then, in their order. A held batch is emitted within about a frame (P15), a coalescing window (P9) or the
  // slices of a sliced emit (P12); one that still waits a second after it came is emitted as it is (a fixed deadline
  // per interaction: the parts of a long batch do not extend it, P17), and so is everything before it.
  const AWAIT_MS = 1000;
  const awaiting: Array<{ nodes: Node[]; emit: () => void; due: number }> = [];
  let awaitTimer: ReturnType<typeof setTimeout> | null = null;
  // P28: an interaction on a node a sliced snapshot has not reached waits for the pass
  let passReleasing = false;
  const batchHeld = () => {
    if (passReleasing || (pass && pass.holding)) return true;
    for (const buf of mutationBuffers) if (buf.holdsBatch()) return true;
    return false;
  };
  const armAwaitTimer = () => {
    if (awaitTimer !== null) untaintedClearTimeout(awaitTimer);
    awaitTimer = awaiting.length
      ? untaintedSetTimeout(
          () => flushAwaiting(false),
          // an open pass is waited for (re-checked every 100 ms), not given up on at the deadline
          Math.max(
            pass && pass.holding ? 100 : 0,
            awaiting[0].due - Date.now(),
          ),
        )
      : null;
  };
  const flushAwaiting = (force: boolean) => {
    if (passReleasing && !force) return; // after the held events: they come first (see `finish`)
    const held = !force && batchHeld();
    const now = Date.now();
    // the last one due: it and everything before it go now, in order
    let dueUpTo = -1;
    if (!force && !(pass && pass.holding))
      for (let i = awaiting.length - 1; i >= 0; i--)
        if (awaiting[i].due <= now) {
          dueUpTo = i;
          break;
        }
    for (let i = 0; awaiting.length; i++) {
      const next = awaiting[0];
      if (held && i > dueUpTo && next.nodes.some((n) => mirror.getId(n) === -1))
        break;
      awaiting.shift();
      next.emit();
    }
    armAwaitTimer();
  };
  // the leading interactions whose nodes all have ids (the rest wait for their node, or their deadline)
  const releaseReadyInteractions = () => {
    while (
      awaiting.length &&
      !awaiting[0].nodes.some((n) => mirror.getId(n) === -1)
    )
      awaiting.shift()?.emit();
    armAwaitTimer();
  };
  releaseInteractions = () => {
    if (awaiting.length) flushAwaiting(true);
  };
  const awaitIds = (nodes: Node[], emit: () => void): boolean => {
    if (
      !awaiting.length &&
      (!nodes.some((n) => mirror.getId(n) === -1) || !batchHeld())
    )
      return false;
    awaiting.push({ nodes, emit, due: Date.now() + AWAIT_MS });
    if (awaiting.length === 1) armAwaitTimer();
    return true;
  };

  const wrappedMutationEmit = (m: mutationCallbackParam) => {
    wrappedEmit({
      type: EventType.IncrementalSnapshot,
      data: {
        source: IncrementalSource.Mutation,
        ...m,
      },
    });
    if (awaiting.length) flushAwaiting(false);
  };
  const wrappedScrollEmit: scrollCallback = (p) =>
    wrappedEmit({
      type: EventType.IncrementalSnapshot,
      data: {
        source: IncrementalSource.Scroll,
        ...p,
      },
    });
  const wrappedCanvasMutationEmit = (p: canvasMutationParam) =>
    wrappedEmit({
      type: EventType.IncrementalSnapshot,
      data: {
        source: IncrementalSource.CanvasMutation,
        ...p,
      },
    });

  const wrappedAdoptedStyleSheetEmit = (a: adoptedStyleSheetParam) =>
    wrappedEmit({
      type: EventType.IncrementalSnapshot,
      data: {
        source: IncrementalSource.AdoptedStyleSheet,
        ...a,
      },
    });

  // Stylesheet events of a document that belongs to a blocked iframe are dropped: a `<link>` that finishes loading
  // is judged by its own document, adopted style sheets by the document of their host node (`iframeManager` is
  // created below; these only run once recording).
  const stylesheetManager: StylesheetManager = new StylesheetManager({
    mutationCb: wrappedMutationEmit,
    adoptedStyleSheetCb: (a) => {
      if (!iframeManager.isNodeDocBlocked(a.id))
        wrappedAdoptedStyleSheetEmit(a);
    },
    isDocBlocked: (doc) => iframeManager.isDocBlocked(doc),
  });

  const iframeManager: IframeManager = new IframeManager({
    mirror,
    mutationCb: wrappedMutationEmit,
    stylesheetManager: stylesheetManager,
    recordCrossOriginIframes,
    wrappedEmit,
    isIframeBlocked: (iframeEl) =>
      isIframeBlocked(iframeEl, blockClass, blockSelector, unblockSelector),
  });

  /**
   * Exposes mirror to the plugins
   */
  for (const plugin of plugins || []) {
    if (plugin.getMirror)
      plugin.getMirror({
        nodeMirror: mirror,
        crossOriginIframeMirror: iframeManager.crossOriginIframeMirror,
        crossOriginIframeStyleMirror:
          iframeManager.crossOriginIframeStyleMirror,
      });
  }

  const processedNodeManager = new ProcessedNodeManager();
  const scrollTracker = new ScrollTracker();
  // P23: blocked placeholders follow the size of the element they stand for
  const blockedSizes = new BlockedSizeTracker(
    mirror,
    (el, width, height) => {
      for (const buf of mutationBuffers)
        if (buf.blockedResized(el, width, height)) return;
    },
    // one callback may carry many entries: each buffer goes through its batch logic once
    () => mutationBuffers.forEach((buf) => buf.flushBlockedResizes()),
    // a checkout serialized the element at the size the cache now holds: a size queued before it is stale
    (el) => mutationBuffers.forEach((buf) => buf.dropBlockedSize(el)),
  );
  const mutationStormManager = new MutationStormManager(
    mutationStorm,
    sliceMutations ? sliceMutations.budgetMs ?? 30 : null,
    sliceMutations ? sliceMutations.afterFrameMinNodes ?? null : null,
    moveInPlace,
  );

  canvasManager = new CanvasManager({
    recordCanvas,
    mutationCb: wrappedCanvasMutationEmit,
    win: window,
    blockClass,
    blockSelector,
    unblockSelector,
    mirror,
    sampling: sampling.canvas,
    dataURLOptions,
    workerScriptURLPolicy,
  });

  const shadowDomManager = new ShadowDomManager({
    isDocBlocked: (doc) => iframeManager.isDocBlocked(doc),
    mutationCb: wrappedMutationEmit,
    scrollCb: wrappedScrollEmit,
    bypassOptions: {
      blockClass,
      blockSelector,
      unblockSelector,
      unmaskInputSelector,
      maskTextClass,
      maskTextSelector,
      unmaskTextClass,
      unmaskTextSelector,
      maskAllText,
      inlineStylesheet,
      maskInputOptions,
      dataURLOptions,
      maskTextFn,
      maskInputFn,
      maskAttributeFn,
      recordCanvas,
      inlineImages,
      sampling,
      slimDOMOptions,
      iframeManager,
      stylesheetManager,
      canvasManager,
      keepIframeSrcFn,
      processedNodeManager,
      mutationStormManager,
      scrollTracker,
      blockedSizes,
    },
    mirror,
  });

  const nonLocalSelectors = hasNonLocalSelectors([
    maskTextSelector,
    unmaskTextSelector,
    blockSelector,
    unblockSelector,
    unmaskInputSelector,
  ]);
  const stateSelectors = hasStateSelectors([
    maskTextSelector,
    unmaskTextSelector,
    blockSelector,
    unblockSelector,
    unmaskInputSelector,
  ]);
  const sliceBudgetMs = sliceSnapshot ? sliceSnapshot.budgetMs ?? 30 : 0;
  const sliceMaxMs = sliceSnapshot ? sliceSnapshot.maxDurationMs ?? 2000 : 0;
  const clock = () =>
    typeof performance !== 'undefined' ? performance.now() : Date.now();

  takeFullSnapshot = (isCheckout = false) => {
    if (!recordDOM) {
      return;
    }
    // one at a time: the snapshot in progress is at least as recent as what asked for another; none while stopping, nor
    // while one sets up (resetting the shadow observers flushes their buffers, whose emit can ask for a checkout)
    if (pass || stopping || settingUp) return;
    const entered = clock();
    lastSnapshotCost = undefined; // an abandoned pass leaves none behind
    const metaEvent = (): eventWithoutTime => ({
      type: EventType.Meta,
      data: {
        href: window.location.href,
        width: getWindowWidth(),
        height: getWindowHeight(),
      },
    });
    const emitMeta = () => wrappedEmit(metaEvent(), isCheckout);
    // P11: a sliced pass emits its Meta when it ends, right before its FullSnapshot, so the two are never apart: a
    // consumer that starts a segment on a checkout's Meta never holds a Meta without its FullSnapshot
    // (after a failed pass, whose Meta is still the last one out, none is emitted again: a segment never holds a Meta alone)
    // a retry's FullSnapshot goes with that Meta: the same `isCheckout`
    const reusesMeta = metaOutstanding;
    if (!sliceSnapshot && !metaOutstanding) {
      metaOutstanding = true;
      metaCheckout = isCheckout;
      metaSize = { width: getWindowWidth(), height: getWindowHeight() };
      emitMeta();
    }

    // P12: a synchronous checkout covers everything pending, so the buffers are locked and their sliced work dropped
    // before the shadow observers are reset: stopping one flushes its buffer, which must not emit (an emit could
    // even start a nested checkout, with `checkoutEveryNth`).
    settingUp = true;
    try {
      if (!sliceSnapshot) {
        // P29: the snapshot is of the live page, so it covers everything pending: what the buffers hold (a coalesced or
        // sliced batch) and the records the observers have not delivered yet (a change in the task of this checkout).
        // Sent after it, either would name the parent a node had before, and the replay would build the node twice.
        // Every buffer is locked before any drains (a drain can stop a shadow observer, whose flush must not emit), a
        // drain can hand an add to another buffer, which the discard then drops too. A drain runs the page's mask
        // functions: one that throws is reported, and the buffer is discarded all the same.
        setNewBuffersLocked(true);
        try {
          mutationBuffers.forEach((buf) => buf.lock());
          mutationBuffers.forEach((buf) => {
            try {
              buf.drainRecords();
            } catch (e) {
              reportError(e);
            }
          });
          mutationBuffers.forEach((buf) => buf.discardPending());
        } finally {
          setNewBuffersLocked(false);
        }
      }

      // When we take a full snapshot, old tracked StyleSheets need to be removed.
      stylesheetManager.reset();

      shadowDomManager.init();

      canvasManager.lock();
      mutationBuffers.forEach((buf) => buf.lock()); // don't allow any mirror modifications during snapshotting
      // a batch dropped for a storm (P9) is superseded by this snapshot of the live DOM, whichever checkout it is
      mutationBuffers.forEach((buf) => buf.dropStorm());
    } finally {
      // from here the buffers are locked (nothing they hold is emitted), until the pass owns them (`pass`) or the
      // synchronous snapshot is done
      settingUp = false;
    }

    const snapshotOptions = (
      slice?: SerializeSlice,
    ): NonNullable<Parameters<typeof snapshot>[1]> => ({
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
      inlineStylesheet,
      maskAllInputs: maskInputOptions,
      maskTextFn,
      maskInputFn,
      maskAttributeFn,
      slimDOM: slimDOMOptions,
      dataURLOptions,
      recordCanvas,
      inlineImages,
      onSerialize: (n) => {
        blockedSizes.trackSerialized(n);
        if (isSerializedIframe(n, mirror)) {
          iframeManager.addIframe(n as HTMLIFrameElement);
        }
        if (isSerializedStylesheet(n, mirror)) {
          stylesheetManager.trackLinkElement(n as HTMLLinkElement);
        }
        if (hasShadowRoot(n)) {
          // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
          shadowDomManager.addShadowRoot(dom.shadowRoot(n as Node)!, document);
        }
      },
      onIframeLoad: (iframe, childSn) => {
        // P21: loaded after the recording stopped: nothing goes out and nothing is observed
        if (stopping || stopped) return;
        // a refused (blocked) iframe is not observed in any way
        if (iframeManager.attachIframe(iframe, childSn))
          shadowDomManager.observeAttachShadow(iframe);
      },
      onStylesheetLoad: (linkEl, childSn) => {
        if (stopping || stopped) return;
        stylesheetManager.attachLinkElement(linkEl, childSn);
      },
      keepIframeSrcFn,
      slice,
      // one per pass: a pass that began after a document's scroll events were watched reads only what scrolled
      // a pass that recovers a baseline reads every offset: the failed one may have stopped before an element that
      // scrolled before recording, and no scroll event is coming for it
      scrollPass: awaitingBaseline
        ? { tracker: scrollTracker, tick: 0 }
        : scrollTracker.pass(),
    });

    if (!sliceSnapshot) {
      // P20: a snapshot that throws or returns nothing must not leave the recorder locked. Same as a failed sliced pass:
      // unlock, discard what the buffers held (it names nodes of a baseline the replay never got), drop incrementals
      // until a FullSnapshot is emitted, retry once at once. Nothing is thrown into the page.
      let node: ReturnType<typeof snapshot> = null;
      let failure: unknown = null;
      try {
        node = snapshot(document, snapshotOptions());
      } catch (e) {
        failure = e ?? new Error('Failed to snapshot the document');
      }
      if (!node || failure) {
        const attempt = (fn: () => void) => {
          try {
            fn();
          } catch (e) {
            reportError(e);
          }
        };
        mutationBuffers.forEach((buf) => attempt(() => buf.discardPending()));
        awaitingBaseline = true;
        attempt(() => canvasManager.unlock());
        mutationBuffers.forEach((buf) => attempt(() => buf.unlock()));
        reportError(failure ?? new Error('Failed to snapshot the document'));
        failedPasses++;
        scheduleRetry();
        return;
      }
      let publishFailure: unknown = null;
      if (!stopped) lastSnapshotCost = clock() - entered;
      try {
        wrappedEmit(
          {
            type: EventType.FullSnapshot,
            data: {
              node,
              initialOffset: getWindowScroll(window),
            },
          },
          reusesMeta ? metaCheckout : isCheckout,
        );
      } catch (e) {
        // the sink (or a plugin, or the packer) refused the FullSnapshot: no baseline, as for a failed capture
        // (`wrappedEmit` cleared the gate before the sink was called)
        publishFailure = e ?? new Error('Failed to emit the FullSnapshot');
        lastSnapshotCost = undefined;
        awaitingBaseline = true;
        mutationBuffers.forEach((buf) => {
          try {
            buf.discardPending();
          } catch (err) {
            reportError(err);
          }
        });
      } finally {
        // whatever the sink does, the recorder is not left locked
        canvasManager.unlock();
        mutationBuffers.forEach((buf) => buf.unlock()); // generate & emit any mutations that happened during snapshotting, as can now apply against the newly built mirror
      }
      if (publishFailure) {
        reportError(publishFailure);
        failedPasses++;
        scheduleRetry();
        return;
      }
      failedPasses = 0;
      // P15: interactions that waited for the ids of a batch the snapshot covered have them now
      releaseReadyInteractions();
      // a retry after a failed pass is paired with the Meta of the first attempt: the viewport may have changed since
      // (its resizes were dropped with the rest while there was no baseline)
      const width = getWindowWidth();
      const height = getWindowHeight();
      if (width !== metaSize.width || height !== metaSize.height)
        wrappedEmit({
          type: EventType.IncrementalSnapshot,
          data: { source: IncrementalSource.ViewportResize, width, height },
        });

      // Some old browsers don't support adoptedStyleSheets.
      if (document.adoptedStyleSheets && document.adoptedStyleSheets.length > 0)
        stylesheetManager.adoptStyleSheets(
          document.adoptedStyleSheets,
          mirror.getId(document),
        );
      return;
    }

    // P11: the pass stops when the slice's budget is spent (checked every 64 nodes; sticky, so every level of the
    // recursion stops), unless it must complete now
    let completeNow = false;
    let over = false;
    let calls = 0;
    let deadline = clock() + sliceBudgetMs;
    const slice = createSerializeSlice(
      () => {
        if (completeNow) return false;
        if (over) return true;
        if ((++calls & 63) === 0 && clock() >= deadline) over = true;
        return over;
      },
      (n) => {
        for (const buf of mutationBuffers) if (buf.holdsAdded(n)) return true;
        return false;
      },
    );
    let published = false;
    let finishing = false;
    // P26: time in finished tasks, start of the running one
    let spent = 0;
    let taskStart = 0;
    let node: ReturnType<typeof snapshot> = null;
    const state: SlicedPass = {
      slice,
      holding: true,
      held: [],
      own: null,
      complete: () => {
        // single entry: a stop called from the sink while the pass delivers does not deliver again
        if (pass !== state || finishing) return;
        completeNow = true;
        run(() => {
          // records not delivered yet first: a node added meanwhile is then left to its mutation (`holdsAdded`),
          // as when its record is delivered before a normal slice, instead of being serialized and added again
          mutationBuffers.forEach((buf) => buf.drainRecords());
          resumeSerializeSlice(slice);
          finish();
        });
      },
    };

    // Releases everything the pass holds, whatever happened. Each step on its own, so one failure stops no other.
    // (Ownership is kept until `settle`: checkouts stay refused while what was held is delivered.)
    let released = false;
    const cleanup = () => {
      if (released) return;
      released = true;
      state.holding = false;
      state.held = [];
      setNewBuffersLocked(false);
      const attempt = (fn: () => void) => {
        try {
          fn();
        } catch (e) {
          reportError(e);
        }
      };
      attempt(() => canvasManager.unlock());
      // a storm (P9) in what the pass held is not emitted: a checkout replaces it once the pass has settled (none is a
      // storm while the recording stops: no checkout comes then, see `MutationStormManager.stopping`)
      mutationBuffers.forEach((buf) => attempt(() => buf.unlock(true)));
    };
    const settle = () => {
      cleanup();
      if (pass === state) pass = null;
      // the first stormed buffer takes the checkout (P9), which drops every stormed batch
      if (!stopping)
        for (const buf of mutationBuffers)
          if (buf.isStormed()) {
            buf.emit();
            break;
          }
    };
    // A failure before the FullSnapshot is emitted leaves no baseline: whatever is held names nodes the replay never
    // got, so it goes. The next checkout makes a baseline again.
    // Returns whether a retry was scheduled.
    const run = (fn: () => void): boolean => {
      taskStart = clock();
      try {
        fn();
        spent += clock() - taskStart;
        return false;
      } catch (e) {
        if (!published) {
          lastSnapshotCost = undefined;
          state.held = [];
          mutationBuffers.forEach((buf) => buf.discardPending());
          awaitingBaseline = true;
          failedPasses++;
          scheduleRetry();
        }
        settle();
        // P20: reported (to the `errorHandler`, else the console), never thrown into the page: recording starts
        // (observers, stop handler) and a retry or the next checkout makes the baseline
        reportError(e);
        return true;
      }
    };

    const finish = () => {
      finishing = true;
      // changes made in the task that completes the pass (e.g. right before stop) are not delivered yet
      mutationBuffers.forEach((buf) => buf.drainRecords());
      const revalidate = () => {
        // Option (b) of #484: mask and block, as of emission, whatever may have changed while the pass ran
        const targets = new Set<Node>();
        const parents = new Set<Node>();
        let changed = false;
        for (const buf of mutationBuffers) {
          for (const t of buf.changedTargets()) targets.add(t);
          for (const t of buf.changedParents()) parents.add(t);
          changed = changed || buf.changedWhileLocked();
        }
        const roots: Node[] = Array.from(targets);
        // A rule that follows browser state, or DOM elsewhere than the changed nodes, is applied where it matches now
        // (not the whole page: see `currentRuleRoots`)
        if (stateSelectors || (nonLocalSelectors && changed))
          roots.push(
            ...currentRuleRoots(document, slice.shadowRoots, {
              blockClass,
              blockSelector,
              maskTextClass,
              maskTextSelector,
              maskAllText,
              unmaskInputSelector,
            }),
          );
        // A `maskAttributeFn` may read below its element (its children, its text): the ancestors of each change have
        // their attributes re-checked
        const attributeRoots = new Set<Node>();
        if (maskAttributeFn)
          for (const t of [...targets, ...parents])
            for (
              let a: Node | null = t;
              a && !attributeRoots.has(a);
              a = dom.parentNode(a) ?? (isShadowRoot(a) ? dom.host(a) : null)
            )
              attributeRoots.add(a);
        revalidateSerialized(
          roots,
          slice,
          revalidateOptions(document),
          attributeRoots,
        );
        mutationBuffers.forEach((buf) => buf.remaskHeld());
      };
      if (node) revalidate();
      // no baseline: what was held names nodes the replay never got (`run` discards it, as for a throw)
      if (!node) throw new Error('Failed to snapshot the document');
      // Still holding: an event the sink causes while it takes the Meta (e.g. `addCustomEvent`) waits for the FullSnapshot
      state.own = metaEvent(); // as of now, as the snapshot is
      wrappedEmit(state.own, isCheckout);
      // P17: what the sink changed while it took the Meta (a block mark, say) is masked and blocked in the FullSnapshot
      // too, as in a synchronous pass, which serializes after its Meta
      let changedByMeta = 0;
      mutationBuffers.forEach((buf) => (changedByMeta += buf.drainRecords()));
      if (changedByMeta) revalidate();
      if (!stopped) lastSnapshotCost = spent + clock() - taskStart;
      state.own = {
        type: EventType.FullSnapshot,
        data: {
          node,
          initialOffset: getWindowScroll(window),
        },
      };
      wrappedEmit(state.own, isCheckout);
      state.own = null;
      state.holding = false;
      const held = state.held;
      state.held = [];
      published = true; // only once the sink took it: until then, a failure discards what depends on it
      failedPasses = 0;
      if (stopped) return settle(); // the sink stopped the recording: nothing more goes out
      // an iframe attached during the pass is attached before its own buffer emits what changed in it since
      passReleasing = true;
      try {
        releaseHeld(held, true, slice);
        cleanup(); // unlocks: the mutations held while the pass ran are emitted now
        releaseHeld(held, false, slice);
      } finally {
        passReleasing = false;
      }
      if (awaiting.length) flushAwaiting(false);

      // Some old browsers don't support adoptedStyleSheets.
      if (document.adoptedStyleSheets && document.adoptedStyleSheets.length > 0)
        stylesheetManager.adoptStyleSheets(
          document.adoptedStyleSheets,
          mirror.getId(document),
        );
      settle();
    };

    pass = state;
    setNewBuffersLocked(true);
    const started = clock();
    run(() => {
      // P29: records not delivered yet (a change in the task that took the checkout) first, as in `complete`
      mutationBuffers.forEach((buf) => buf.drainRecords());
      node = snapshot(document, snapshotOptions(slice));
      if (!node || slice.pending.length === 0) finish();
    });
    if (pass !== state) return;

    const step = callbackWrapper(() => {
      if (pass !== state) return; // completed meanwhile (recording stopped)
      if (clock() - started >= sliceMaxMs) return state.complete();
      over = false;
      deadline = clock() + sliceBudgetMs;
      run(() => {
        if (resumeSerializeSlice(slice)) finish();
        else yieldToPage(step);
      });
    });
    yieldToPage(step);
  };
  completeSlicedSnapshot = () => pass?.complete();
  // bound to THIS recording: `takeFullSnapshot` is reassigned by the next `record()`
  const ownTakeFullSnapshot = takeFullSnapshot;
  const RETRY_DELAYS_MS = [1000, 5000, 30000];
  // a failure that lasts is left to an explicit `takeFullSnapshot` after this many attempts (about 3.5 minutes)
  const MAX_RETRIES = 8;
  const scheduleRetry = () => {
    if (
      retryTimer !== null ||
      stopping ||
      stopped ||
      failedPasses > MAX_RETRIES
    )
      return;
    let delay =
      RETRY_DELAYS_MS[Math.min(failedPasses, RETRY_DELAYS_MS.length) - 1] ??
      1000;
    // the cap only where it leaves the backoff its floor: below the first step it would retry every few ms
    if (checkoutEveryNms && checkoutEveryNms > RETRY_DELAYS_MS[0])
      delay = Math.min(delay, checkoutEveryNms);
    retryTimer = untaintedSetTimeout(
      callbackWrapper(() => {
        retryTimer = null;
        if (stopping || stopped || !awaitingBaseline) return;
        if (pass || settingUp) return scheduleRetry(); // a pass is in progress: after it
        ownTakeFullSnapshot(true);
      }),
      delay,
    );
  };

  /**
   * P11: the owner node of the stylesheet a held edit is about, if the pass had not reached it when the edit was made.
   * When the pass then serializes it with its rules (`_cssText`), the edit is in the snapshot, and replaying it too
   * would apply it twice (and shift the indexes of later edits). Whether it was is known only at release: a sheet that
   * is not inlined (`inlineStylesheet: false`, a cross-origin sheet) keeps its edits.
   */
  const unreachedStylesheetOwner = (
    r: eventWithoutTime,
    slice: SerializeSlice,
  ): Node | null => {
    if (r.type !== EventType.IncrementalSnapshot) return null;
    const d = r.data as { source: IncrementalSource; id?: number };
    if (
      d.source !== IncrementalSource.StyleSheetRule &&
      d.source !== IncrementalSource.StyleDeclaration
    )
      return null;
    if (d.id === undefined || d.id === -1) return null;
    const owner = mirror.getNode(d.id);
    return owner && !slice.seen.has(owner) ? owner : null;
  };
  /** P11: the document an iframe attach serialized: its iframe's document at the moment the attach is emitted. */
  const attachedDocument = (r: eventWithoutTime): Document | null => {
    if (r.type !== EventType.IncrementalSnapshot) return null;
    const d = r.data as {
      source: IncrementalSource;
      isAttachIframe?: boolean;
      adds?: Array<{ parentId: number }>;
    };
    if (d.source !== IncrementalSource.Mutation || !d.isAttachIframe)
      return null;
    const iframeEl = mirror.getNode(
      d.adds?.[0]?.parentId ?? -1,
    ) as HTMLIFrameElement | null;
    try {
      return iframeEl ? contentDocumentOf(iframeEl) : null;
    } catch {
      return null; // navigated cross-origin
    }
  };

  const capturedBySnapshot = (owner: Node | null, slice: SerializeSlice) => {
    if (!owner || !slice.seen.has(owner)) return false;
    // the object in the snapshot (a stylesheet load replaces the mirror's entry, not what was emitted)
    const meta = slice.seen.get(owner) as {
      attributes?: Record<string, unknown>;
    } | null;
    return typeof meta?.attributes?._cssText === 'string';
  };

  const revalidateOptions = (doc: Document) => ({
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
    inlineStylesheet,
    maskInputOptions,
    maskTextFn,
    maskInputFn,
    maskAttributeFn,
    slimDOMOptions,
  });

  const blockedNow = (id: number | undefined) => {
    if (id === undefined) return false;
    const n = mirror.getNode(id);
    return (
      !n ||
      isBlockedForRecord(n, blockClass, blockSelector, unblockSelector, true)
    );
  };

  /**
   * P11: deliver the events held during a pass (`attaches`: only the iframe attaches; else all the others), each
   * checked against the page as it is now, as it would have been had it been emitted now: an event of an iframe
   * document blocked since is dropped (the gate), an iframe attach whose iframe is blocked or gone is dropped and the
   * iframe released, an event about a node now blocked is dropped, and an input value is masked if its rule says so
   * now (only tightens).
   */
  const releaseHeld = (
    held: HeldEvent[],
    attaches: boolean,
    slice: SerializeSlice,
  ) => {
    for (const { r, isCheckout, doc, frame, owner, attachDoc } of held) {
      if (stopped) return;
      const d =
        r.type === EventType.IncrementalSnapshot
          ? (r.data as Record<string, unknown> & { source: IncrementalSource })
          : null;
      // An attach of a local iframe goes before the changes its buffer held. A cross-origin iframe's events (`frame`)
      // all go in arrival order: its attach is its FullSnapshot, and an event held before it belongs to the one before.
      const attach =
        !!d &&
        d.source === IncrementalSource.Mutation &&
        !!d.isAttachIframe &&
        !frame;
      if (attach !== attaches) continue;
      if (doc && iframeManager.isDocBlocked(doc)) continue;
      if (capturedBySnapshot(owner, slice)) continue;
      if (frame) {
        // forwarded from a cross-origin iframe: its ids are not local; the iframe is what is re-checked
        if (!frame.isConnected || iframeManager.isBlocked(frame)) continue;
        wrappedEmit(r, isCheckout);
        continue;
      }
      if (attach) {
        const adds = d.adds as Array<{ parentId: number }>;
        const iframeEl = mirror.getNode(
          adds[0]?.parentId ?? -1,
        ) as HTMLIFrameElement | null;
        if (!iframeEl) continue;
        // The iframe navigated since: the attach serialized a document that is gone. It is dropped, and nothing is
        // detached: the iframe's new document attaches (and is observed) on its own load.
        if (!attachDoc || contentDocumentOf(iframeEl) !== attachDoc) continue;
        if (
          !iframeEl.isConnected ||
          iframeManager.isBlocked(iframeEl) ||
          blockedNow(adds[0].parentId)
        ) {
          iframeManager.detachIframe(iframeEl);
          continue;
        }
        // its document was serialized at attach, before what changed in it since: re-check all of it as it is now
        revalidateSerialized(
          [attachDoc],
          {
            seen: {
              has: (n: Node) => mirror.hasNode(n),
              get: (n: Node) => mirror.getMeta(n),
            },
            blocked: new Set(),
          },
          revalidateOptions(attachDoc),
        );
      } else if (d) {
        if (d.source === IncrementalSource.Mutation) {
          // made by a manager while the pass held events (e.g. a stylesheet load: its link's attributes): each part
          // is about its own node, re-checked as for any other event
          const m = d as unknown as mutationData;
          m.attributes = m.attributes.filter((a) => !blockedNow(a.id));
          m.texts = m.texts.filter((t) => !blockedNow(t.id));
          m.adds = m.adds.filter((a) => !blockedNow(a.parentId));
          if (
            !m.attributes.length &&
            !m.texts.length &&
            !m.adds.length &&
            !m.removes.length
          )
            continue;
        }
        if (blockedNow(d.id as number | undefined)) continue;
        if (Array.isArray(d.positions)) {
          d.positions = (d.positions as Array<{ id: number }>).filter(
            (p) => !blockedNow(p.id),
          );
          if ((d.positions as unknown[]).length === 0) continue;
        }
        if (
          Array.isArray(d.ranges) &&
          (d.ranges as Array<{ start: number; end: number }>).some(
            (x) => blockedNow(x.start) || blockedNow(x.end),
          )
        )
          continue;
        if (
          d.source === IncrementalSource.Input &&
          typeof d.text === 'string'
        ) {
          const el = mirror.getNode(d.id as number) as HTMLElement | null;
          if (el) {
            const masked = resolveInputValue({
              element: el,
              type: getInputType(el),
              tagName: toLowerCase(el.tagName),
              value: d.text,
              maskInputOptions,
              maskInputFn,
              unmaskInputSelector,
              inMaskRegion: () =>
                needMaskingRegion(
                  el,
                  maskTextClass,
                  maskTextSelector,
                  unmaskTextClass,
                  unmaskTextSelector,
                ),
            });
            if (masked !== d.text) d.text = masked;
          }
        }
      }
      wrappedEmit(r, isCheckout);
    }
  };
  mutationStormManager.bind(
    takeFullSnapshot,
    (doc) => iframeManager.isDocBlocked(doc),
    (n) => {
      for (const buf of mutationBuffers) if (buf.holdsAdded(n)) return buf;
    },
  );

  try {
    const handlers: listenerHandler[] = [];

    const observe = (doc: Document) => {
      // Everything the observers of an iframe document report goes through this gate, which is evaluated at
      // emit time against the live DOM: an iframe that became blocked after it was attached stops being
      // recorded immediately (its observers are then released), not after the parent has processed the change.
      const gate =
        <A extends unknown[]>(fn: (...args: A) => void) =>
        (...args: A) => {
          if (iframeManager.isDocBlocked(doc)) return;
          const outer = emittingDoc;
          emittingDoc = doc; // P11: an event held during a pass passes this gate again when it is released
          try {
            fn(...args);
          } finally {
            emittingDoc = outer;
          }
        };
      const emit = gate(wrappedEmit);
      return callbackWrapper(initObservers)(
        {
          mutationCb: gate(wrappedMutationEmit),
          mousemoveCb: (positions, source) =>
            emit({
              type: EventType.IncrementalSnapshot,
              data: {
                source,
                positions,
              },
            }),
          awaitIds,
          mouseInteractionCb: (d) =>
            emit({
              type: EventType.IncrementalSnapshot,
              data: {
                source: IncrementalSource.MouseInteraction,
                ...d,
              },
            }),
          scrollCb: gate(wrappedScrollEmit),
          viewportResizeCb: (d) =>
            emit({
              type: EventType.IncrementalSnapshot,
              data: {
                source: IncrementalSource.ViewportResize,
                ...d,
              },
            }),
          inputCb: (v) =>
            emit({
              type: EventType.IncrementalSnapshot,
              data: {
                source: IncrementalSource.Input,
                ...v,
              },
            }),
          mediaInteractionCb: (p) =>
            emit({
              type: EventType.IncrementalSnapshot,
              data: {
                source: IncrementalSource.MediaInteraction,
                ...p,
              },
            }),
          styleSheetRuleCb: (r) =>
            emit({
              type: EventType.IncrementalSnapshot,
              data: {
                source: IncrementalSource.StyleSheetRule,
                ...r,
              },
            }),
          styleDeclarationCb: (r) =>
            emit({
              type: EventType.IncrementalSnapshot,
              data: {
                source: IncrementalSource.StyleDeclaration,
                ...r,
              },
            }),
          canvasMutationCb: wrappedCanvasMutationEmit,
          fontCb: (p) =>
            emit({
              type: EventType.IncrementalSnapshot,
              data: {
                source: IncrementalSource.Font,
                ...p,
              },
            }),
          selectionCb: (p) => {
            emit({
              type: EventType.IncrementalSnapshot,
              data: {
                source: IncrementalSource.Selection,
                ...p,
              },
            });
          },
          customElementCb: (c) => {
            emit({
              type: EventType.IncrementalSnapshot,
              data: {
                source: IncrementalSource.CustomElement,
                ...c,
              },
            });
          },
          blockClass,
          ignoreClass,
          ignoreSelector,
          maskTextClass,
          maskTextSelector,
          unmaskTextClass,
          unmaskTextSelector,
          maskAllText,
          maskInputOptions,
          inlineStylesheet,
          sampling,
          recordDOM,
          recordCanvas,
          inlineImages,
          userTriggeredOnInput,
          collectFonts,
          doc,
          maskInputFn,
          maskAttributeFn,
          maskTextFn,
          keepIframeSrcFn,
          blockSelector,
          unblockSelector,
          unmaskInputSelector,
          slimDOMOptions,
          dataURLOptions,
          mirror,
          iframeManager,
          stylesheetManager,
          shadowDomManager,
          processedNodeManager,
          mutationStormManager,
          scrollTracker,
          blockedSizes,
          canvasManager,
          ignoreCSSAttributes,
          plugins:
            plugins
              ?.filter((p) => p.observer)
              ?.map((p) => ({
                observer: p.observer!,
                options: p.options,
                callback: (payload: object) =>
                  emit({
                    type: EventType.Plugin,
                    data: {
                      plugin: p.name,
                      payload,
                    },
                  }),
              })) || [],
        },
        hooks,
      );
    };

    // Observers of same-origin iframe documents, stopped when the document unloads.
    const iframeObservers = new Map<Document, listenerHandler>();
    iframeManager.addLoadListener((iframeEl) => {
      // an iframe serialized by the last emit at stop can load after it: nothing would stop that observer
      if (stopping) return;
      try {
        const doc = contentDocumentOf(iframeEl);
        if (!doc) return;
        // Iframes are attached again on every full snapshot, but each document needs to be observed only once.
        if (iframeObservers.has(doc)) return;
        iframeObservers.set(doc, observe(doc));
      } catch (error) {
        // TODO: handle internal error
        console.warn(error);
      }
    });
    iframeManager.addUnloadListener((doc) => {
      shadowDomManager.releaseIframeDocument(doc);
      const stopObserving = iframeObservers.get(doc);
      if (!stopObserving) return;
      iframeObservers.delete(doc);
      stopObserving();
      shadowDomManager.removeShadowRootsIn(doc);
      mirror.removeNodeFromMap(doc);
    });

    const init = () => {
      takeFullSnapshot();
      handlers.push(observe(document));
      recording = true;
    };
    if (['interactive', 'complete'].includes(document.readyState)) {
      init();
    } else {
      handlers.push(
        on('DOMContentLoaded', () => {
          wrappedEmit({
            type: EventType.DomContentLoaded,
            data: {},
          });
          if (recordAfter === 'DOMContentLoaded') init();
        }),
      );
      handlers.push(
        on(
          'load',
          () => {
            wrappedEmit({
              type: EventType.Load,
              data: {},
            });
            if (recordAfter === 'load') init();
          },
          window,
        ),
      );
    }
    return () => {
      blockedSizes.disconnect();
      clearRetry();
      stopping = true; // no checkout from here on, not even one asked for while the pass below is delivered
      mutationStormManager.stopping = true; // so no batch is dropped for one (P17)
      try {
        completeSlicedSnapshot(); // a snapshot in progress is emitted whole before the observers go
      } catch (e) {
        reportError(e); // the observers go all the same
      }
      [...handlers, ...iframeObservers.values()].forEach((handler) => {
        try {
          handler();
        } catch (error) {
          const msg = String(error).toLowerCase();
          /**
           * https://github.com/rrweb-io/rrweb/pull/1695
           * This error can occur in a known scenario:
           * If an iframe is initially same-origin and observed, but later its 
           location is changed in an opaque way to a cross-origin URL (perhaps within the iframe via its `document.location` or a redirect) 
           * attempting to execute the handler in the stop record function will 
           throw a "cannot access cross-origin frame" error.
           * This error is expected and can be safely ignored.
           */
          if (!msg.includes('cross-origin')) {
            console.warn(error);
          }
        }
      });
      iframeObservers.clear();
      // the observers emitted what they held: interactions still waiting go now
      if (awaiting.length) flushAwaiting(true);
      // P21: nothing is waited for any more (the iframes and links serialized wait for a load: a listener, a timer)
      cancelAllPendingLoads();
      stopped = true;
      lastSnapshotCost = undefined;
      iframeManager.destroy();
      processedNodeManager.destroy();
      shadowDomManager.reset();
      canvasManager.reset();
      recording = false;
      unregisterErrorHandler();
    };
  } catch (error) {
    // TODO: handle internal error
    console.warn(error);
    // no stop handler is returned: nothing may keep retrying a baseline
    stopping = true;
    clearRetry();
  }
}

record.addCustomEvent = <T>(tag: string, payload: T) => {
  if (!recording) {
    throw new Error('please add custom event after start recording');
  }
  wrappedEmit({
    type: EventType.Custom,
    data: {
      tag,
      payload,
    },
  });
};

record.addAnnotation = (annotation: annotationData) => {
  if (!recording) {
    throw new Error('please add annotation after recording started');
  }
  wrappedEmit({ type: EventType.Annotation, data: annotation });
};

record.freezePage = () => {
  canvasManager.freeze();
  // every buffer is frozen even if one fails (P12: a buffer emits a batch in progress first); the first error after
  const failures: unknown[] = [];
  mutationBuffers.forEach((buf) => {
    try {
      buf.freeze();
    } catch (error: unknown) {
      failures.push(error);
    }
  });
  if (failures.length) throw failures[0];
};

/**
 * Bugsee P17: emit now, in full, every mutation batch the recorder holds for a later task (sliced, waiting for the next
 * frame, coalesced), then the interactions that waited for it. Recording goes on. For a consumer about to cut the
 * stream (an error report) that wants the latest changes in it. What a sliced snapshot in progress holds is not emitted
 * (it goes out after its FullSnapshot, which completing here could make a long task); nor anything while frozen.
 */
record.flush = () => {
  if (!recording) return;
  const failures: unknown[] = [];
  let kept = false;
  mutationBuffers.forEach((buf) => {
    try {
      if (!buf.flushNow()) kept = true;
    } catch (error: unknown) {
      failures.push(error);
      kept = true;
    }
  });
  // nothing is held any more: an interaction still waiting is on a node that will get no id from a held batch (it was
  // removed before it was sent), and goes now. A buffer that kept its batch (a snapshot pass, frozen) keeps them waiting.
  if (!kept) releaseInteractions();
  if (failures.length) throw failures[0];
};

/**
 * P30: whether the canvas snapshot worker can be built on this page (see `canCreateImageBitmapWorker`); `policy` is the
 * `workerScriptURLPolicy` the recording would get.
 */
record.canBuildCanvasWorker = (policy?: WorkerScriptURLPolicy): boolean =>
  canCreateImageBitmapWorker(policy);

/**
 * Bugsee P26: ms the recorder spent in the last full snapshot (slices, Meta incl. the sink's handling of it, no yields),
 * set before its FullSnapshot reaches `emit`. Not counted: plugin/`packFn` time, the setup before the first slice.
 * `undefined` before the first one, after a failed pass, and after stop.
 */
record.lastSnapshotCost = (): number | undefined => lastSnapshotCost;

record.takeFullSnapshot = (isCheckout?: boolean) => {
  if (!recording) {
    throw new Error('please take full snapshot after start recording');
  }
  takeFullSnapshot(isCheckout);
};

record.mirror = mirror;

export default record;
