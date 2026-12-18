import {
  snapshot,
  slimDOMDefaults,
  type MaskInputOptions,
  createMirror,
  createSerializeSlice,
  resumeSerializeSlice,
  revalidateSerialized,
  hasNonLocalSelectors,
} from 'rrweb-snapshot';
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
  type scrollCallback,
  type canvasMutationParam,
  type adoptedStyleSheetParam,
} from '@rrweb/types';
import type { CrossOriginIframeMessageEventContent } from '../types';
import { IframeManager } from './iframe-manager';
import { ShadowDomManager } from './shadow-dom-manager';
import { CanvasManager } from './observers/canvas/canvas-manager';
import { StylesheetManager } from './stylesheet-manager';
import ProcessedNodeManager from './processed-node-manager';
import { MutationStormManager } from './mutation-storm';
import {
  callbackWrapper,
  registerErrorHandler,
  unregisterErrorHandler,
} from './error-handler';
import dom from '@rrweb/utils';

let wrappedEmit!: (e: eventWithoutTime, isCheckout?: boolean) => void;

let takeFullSnapshot!: (isCheckout?: boolean) => void;
// P11: completes a time-sliced snapshot in progress at once (recording stops)
let completeSlicedSnapshot: () => void = () => undefined;

/**
 * P11: run `fn` in a new task, after the page had its turn: `scheduler.yield()` where available (it lets input in
 * first), else a MessageChannel message (not `setTimeout(0)`, which is clamped, nor `requestIdleCallback`, which may not
 * run for long on a busy page).
 */
function yieldToPage(fn: () => void) {
  const scheduler = (
    globalThis as unknown as { scheduler?: { yield?: () => Promise<void> } }
  ).scheduler;
  if (scheduler && typeof scheduler.yield === 'function') {
    void scheduler.yield().then(fn);
    return;
  }
  if (typeof MessageChannel !== 'undefined') {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      fn();
    };
    channel.port2.postMessage(null);
    return;
  }
  setTimeout(fn, 0);
}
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
      ? {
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
          hidden: true,
        }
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
  // P11: the time-sliced snapshot in progress, and the events held back until it is emitted
  let sliced: { complete: () => void } | null = null;
  const heldBack: Array<[eventWithoutTime, boolean | undefined]> = [];

  wrappedEmit = (r: eventWithoutTime, isCheckout?: boolean) => {
    if (sliced) {
      // nothing may come between the snapshot's Meta and its FullSnapshot; re-stamped when released
      heldBack.push([r, isCheckout]);
      return;
    }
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
        e.timestamp - lastFullSnapshotEvent.timestamp > checkoutEveryNms;
      if (exceedCount || exceedTime) {
        takeFullSnapshot(true);
      }
    }
  };

  const wrappedMutationEmit = (m: mutationCallbackParam) => {
    wrappedEmit({
      type: EventType.IncrementalSnapshot,
      data: {
        source: IncrementalSource.Mutation,
        ...m,
      },
    });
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
  const mutationStormManager = new MutationStormManager(mutationStorm);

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
  const sliceBudgetMs = sliceSnapshot ? sliceSnapshot.budgetMs ?? 30 : 0;
  const sliceMaxMs = sliceSnapshot ? sliceSnapshot.maxDurationMs ?? 2000 : 0;
  const clock = () =>
    typeof performance !== 'undefined' ? performance.now() : Date.now();

  takeFullSnapshot = (isCheckout = false) => {
    if (!recordDOM) {
      return;
    }
    // one at a time: the snapshot in progress is at least as recent as what asked for another
    if (sliced) return;
    wrappedEmit(
      {
        type: EventType.Meta,
        data: {
          href: window.location.href,
          width: getWindowWidth(),
          height: getWindowHeight(),
        },
      },
      isCheckout,
    );

    // When we take a full snapshot, old tracked StyleSheets need to be removed.
    stylesheetManager.reset();

    shadowDomManager.init();

    canvasManager.lock();
    mutationBuffers.forEach((buf) => buf.lock()); // don't allow any mirror modifications during snapshotting
    // a batch dropped for a storm (P9) is superseded by this snapshot of the live DOM, whichever checkout it is
    mutationBuffers.forEach((buf) => buf.dropStorm());

    // P11: the pass stops when the slice's budget is spent (checked every 64 nodes; sticky, so every level of the
    // recursion stops), unless it must complete now
    let completeNow = false;
    let over = false;
    let calls = 0;
    let deadline = 0;
    const slice = sliceSnapshot
      ? createSerializeSlice(
          () => {
            if (completeNow) return false;
            if (over) return true;
            if ((++calls & 63) === 0 && clock() >= deadline) over = true;
            return over;
          },
          (n) => {
            for (const buf of mutationBuffers)
              if (buf.holdsAdded(n)) return true;
            return false;
          },
        )
      : undefined;
    if (slice) {
      setNewBuffersLocked(true);
      deadline = clock() + sliceBudgetMs;
    }
    const started = clock();
    let node: ReturnType<typeof snapshot>;
    try {
      node = snapshot(document, {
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
          if (isSerializedIframe(n, mirror)) {
            iframeManager.addIframe(n as HTMLIFrameElement);
          }
          if (isSerializedStylesheet(n, mirror)) {
            stylesheetManager.trackLinkElement(n as HTMLLinkElement);
          }
          if (hasShadowRoot(n)) {
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
            shadowDomManager.addShadowRoot(
              dom.shadowRoot(n as Node)!,
              document,
            );
          }
        },
        onIframeLoad: (iframe, childSn) => {
          // a refused (blocked) iframe is not observed in any way
          if (iframeManager.attachIframe(iframe, childSn))
            shadowDomManager.observeAttachShadow(iframe);
        },
        onStylesheetLoad: (linkEl, childSn) => {
          stylesheetManager.attachLinkElement(linkEl, childSn);
        },
        keepIframeSrcFn,
        slice,
      });
    } catch (e) {
      if (slice) setNewBuffersLocked(false);
      throw e;
    }

    const release = () => {
      sliced = null;
      if (slice) setNewBuffersLocked(false);
    };
    const releaseHeldBack = () => {
      for (const [r, checkout] of heldBack.splice(0)) wrappedEmit(r, checkout);
    };

    const finish = () => {
      release();
      if (slice && node) {
        // Option (b) of #484: mask and block as of emission whatever changed while the pass ran
        let roots: Iterable<Node> = [];
        const targets = new Set<Node>();
        let changed = false;
        for (const buf of mutationBuffers) {
          for (const t of buf.changedTargets()) targets.add(t);
          changed = changed || buf.changedWhileLocked();
        }
        if (nonLocalSelectors && changed) roots = [document];
        else roots = targets;
        revalidateSerialized(roots, slice, {
          doc: document,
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
      }
      if (!node) {
        canvasManager.unlock();
        mutationBuffers.forEach((buf) => buf.unlock());
        releaseHeldBack();
        return console.warn('Failed to snapshot the document');
      }

      wrappedEmit(
        {
          type: EventType.FullSnapshot,
          data: {
            node,
            initialOffset: getWindowScroll(window),
          },
        },
        isCheckout,
      );
      canvasManager.unlock();
      mutationBuffers.forEach((buf) => buf.unlock()); // generate & emit any mutations that happened during snapshotting, as can now apply against the newly built mirror
      releaseHeldBack();

      // Some old browsers don't support adoptedStyleSheets.
      if (document.adoptedStyleSheets && document.adoptedStyleSheets.length > 0)
        stylesheetManager.adoptStyleSheets(
          document.adoptedStyleSheets,
          mirror.getId(document),
        );
    };

    if (!slice || !node || slice.pending.length === 0) {
      finish();
      return;
    }

    // An error mid-way must not leave the recorder holding everything back: unlock and let go.
    const abort = () => {
      release();
      canvasManager.unlock();
      mutationBuffers.forEach((buf) => buf.unlock());
      releaseHeldBack();
    };
    const state = {
      complete: () => {
        if (sliced !== state) return;
        completeNow = true;
        try {
          resumeSerializeSlice(slice);
        } catch (e) {
          abort();
          throw e;
        }
        finish();
      },
    };
    sliced = state;
    const step = callbackWrapper(() => {
      if (sliced !== state) return; // completed meanwhile (recording stopped)
      if (clock() - started >= sliceMaxMs) return state.complete();
      over = false;
      deadline = clock() + sliceBudgetMs;
      let done: boolean;
      try {
        done = resumeSerializeSlice(slice);
      } catch (e) {
        abort();
        throw e;
      }
      if (done) finish();
      else yieldToPage(step);
    });
    yieldToPage(step);
  };
  completeSlicedSnapshot = () => sliced?.complete();
  mutationStormManager.bind(takeFullSnapshot, (doc) =>
    iframeManager.isDocBlocked(doc),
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
          fn(...args);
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
      try {
        const doc = iframeEl.contentDocument!;
        // Iframes are attached again on every full snapshot, but each document needs to be observed only once.
        if (iframeObservers.has(doc)) return;
        iframeObservers.set(doc, observe(doc));
      } catch (error) {
        // TODO: handle internal error
        console.warn(error);
      }
    });
    iframeManager.addUnloadListener((doc) => {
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
      completeSlicedSnapshot(); // a snapshot in progress is emitted whole before the observers go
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
  mutationBuffers.forEach((buf) => buf.freeze());
};

record.takeFullSnapshot = (isCheckout?: boolean) => {
  if (!recording) {
    throw new Error('please take full snapshot after start recording');
  }
  takeFullSnapshot(isCheckout);
};

record.mirror = mirror;

export default record;
