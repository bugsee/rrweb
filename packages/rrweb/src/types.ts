import type {
  Mirror,
  MaskInputOptions,
  SlimDOMOptions,
  MaskInputFn,
  MaskTextFn,
  MaskAttributeFn,
  ScrollTracker,
} from 'rrweb-snapshot';
import type { WorkerScriptURLPolicy } from './record/observers/canvas/image-bitmap-worker';
import type { IframeManager } from './record/iframe-manager';
import type { BlockedSizeTracker } from './record/blocked-size';
import type { ShadowDomManager } from './record/shadow-dom-manager';
import type { Replayer } from './replay';
import type { RRNode } from 'rrdom';
import type { CanvasManager } from './record/observers/canvas/canvas-manager';
import type { StylesheetManager } from './record/stylesheet-manager';
import type {
  DataURLOptions,
  addedNodeMutation,
  blockClass,
  canvasMutationCallback,
  customElementCallback,
  eventWithTime,
  fontCallback,
  hooksParam,
  inputCallback,
  IWindow,
  KeepIframeSrcFn,
  listenerHandler,
  maskTextClass,
  mediaInteractionCallback,
  mouseInteractionCallBack,
  mousemoveCallBack,
  mutationCallBack,
  RecordPlugin,
  SamplingStrategy,
  scrollCallback,
  selectionCallback,
  styleDeclarationCallback,
  styleSheetRuleCallback,
  viewportResizeCallback,
  PackFn,
  UnpackFn,
} from '@rrweb/types';
import type ProcessedNodeManager from './record/processed-node-manager';
import type { MutationStormManager } from './record/mutation-storm';

/**
 * Bugsee (P9). `false` turns a part off; an object (possibly empty) turns it on, unset fields taking the defaults.
 */
export type MutationStormOptions = {
  /**
   * Replace a mutation batch by a fresh checkout (`takeFullSnapshot(true)`) when it adds or moves at least `minNodes`
   * nodes (default 5000) and at least `ratio` (default 0.75) of the nodes the page holds once it is applied: the
   * snapshot is then cheaper in time and bytes. At most one per `minIntervalMs` (default 5000); in between, the batch
   * is emitted as usual.
   */
  snapshot?:
    | false
    | { ratio?: number; minNodes?: number; minIntervalMs?: number };
  /**
   * While more than `nodesPerSecond` nodes (default 10000) are being added, emit mutations once per `windowMs`
   * (default 150) instead of once per observer callback.
   */
  coalesce?: false | { nodesPerSecond?: number; windowMs?: number };
};

export type recordOptions<T> = {
  emit?: (e: T, isCheckout?: boolean) => void;
  checkoutEveryNth?: number;
  checkoutEveryNms?: number;
  /**
   * Bugsee (P9): bound what a mutation storm costs the page. Off when absent; `{}` turns both parts on with defaults.
   * See `MutationStormOptions`.
   */
  mutationStorm?: MutationStormOptions;
  /**
   * Bugsee (P11): serialize full snapshots in slices of about `budgetMs` (default 30) of main-thread time, yielding to
   * the page in between, so no snapshot is one long task. Events of other kinds are held back until the snapshot is
   * emitted. A snapshot still running after `maxDurationMs` (default 2000), or when recording stops, completes at once.
   * Masking and blocking are re-applied before emission to whatever changed during it, and, with a selector that
   * follows browser state or other elements, under every element a block or mask rule matches then; that last step
   * is one task, sized by what the rules cover. With `maskAllText`, a RegExp `blockClass`/`maskTextClass` or a selector
   * that cannot be queried, it covers the whole page (one long task again on a large page). Off when absent.
   */
  sliceSnapshot?: { budgetMs?: number; maxDurationMs?: number };
  /**
   * Bugsee (P12): process large mutation batches in slices of about `budgetMs` (default 30) of main-thread time,
   * yielding to the page in between. Walking the subtrees of added nodes is sliced first; a batch whose serialization
   * then runs past the budget is emitted as the nodes serialized so far, and the rest follows in later tasks as further
   * mutation events, each complete (a node's parent and next sibling always come in the same or an earlier event) and
   * masked and blocked as the page is at its own emission. Changes made in between join the pending part. When
   * recording stops, what is pending is emitted at once. `budgetMs: 0` yields every 64 nodes. Off when absent.
   *
   * Bugsee (P15) `afterFrameMinNodes`: a batch that adds or moves at least this many nodes is serialized after the
   * next frame (or 100 ms, when no frame comes), not in the task that made it: the page wrote the DOM there, so the
   * first layout read of the serializer (a blocked element's size) forces the layout the browser would do anyway in
   * its next frame. Batches of later observer callbacks before then join it, so several batches in one frame cost one
   * layout instead of one each. Events are emitted up to a frame later, re-masked like any batch held across tasks.
   * Off when absent.
   */
  sliceMutations?: { budgetMs?: number; afterFrameMinNodes?: number };
  /**
   * Bugsee (P16): an element moved (removed and added back in one batch, as a sort, a reorder or a drag does) is
   * recorded as one add of the element itself, with the id it has: its subtree is not serialized again, the replay
   * keeps it. The add carries the element as it was sent, which makes the replayer reuse the node it has
   * (`buildNodeWithSN` with `isNodeMetaEqual`, in rrweb since 2.0; checked against 2.2.2), and attribute mutations then
   * set the attributes whose serialized value differs now. Every transformation of events between recorder and
   * replayer must be a function of the node alone, and a `maskAttributeFn` must decide an element's attributes from
   * them and from the block and mask rules (as Bugsee's does). Recorded as before (a removal and an add of the whole
   * subtree with new ids): an element whose block state changed, or which, or any of whose ancestors under either
   * parent, had an attribute or class a block or mask rule reads changed since the last full snapshot; with a
   * `maskTextFn` or `maskInputFn`, an element whose attributes changed at all or that moved to another parent; a move
   * to another parent when a selector relates elements to their ancestors (a combinator), or the two parents differ in
   * what they mask, block or unmask; a move whose parent moved, was added or is blocked; inside a shadow root;
   * `<style>`, `<link>`; an element that is or holds a frame, `<object>`, `<embed>` or media (a detach reloads or
   * pauses them); under selectors that depend on position, on other elements or on state; while a
   * snapshot pass holds the buffer or a batch is emitted in parts. Off when absent.
   */
  moveInPlace?: boolean;
  blockClass?: blockClass;
  blockSelector?: string;
  unblockSelector?: string | null;
  unmaskInputSelector?: string | null;
  ignoreClass?: string;
  ignoreSelector?: string;
  maskTextClass?: maskTextClass;
  maskTextSelector?: string;
  unmaskTextClass?: maskTextClass | null;
  unmaskTextSelector?: string | null;
  maskAllText?: boolean;
  maskAllInputs?: boolean;
  maskInputOptions?: MaskInputOptions;
  maskInputFn?: MaskInputFn;
  maskTextFn?: MaskTextFn;
  /** Redacts attribute values, URL attributes included; receives the absolute (transformed) value: see {@link MaskAttributeFn}. */
  maskAttributeFn?: MaskAttributeFn;
  slimDOMOptions?: SlimDOMOptions | 'all' | true;
  ignoreCSSAttributes?: Set<string>;
  /**
   * @deprecated Since 2.0.0. This option is still supported, but is planned to
   * be superseded by future captureAssets asset recording APIs.
   */
  inlineStylesheet?: boolean;
  hooks?: hooksParam;
  packFn?: PackFn;
  sampling?: SamplingStrategy;
  dataURLOptions?: DataURLOptions;
  /**
   * A Trusted Types policy (an object with `createScriptURL`) or a function `(url) => TrustedScriptURL` that the canvas
   * snapshot worker's URL is passed through, for a page whose `trusted-types` CSP allowlist does not include the recorder's own
   * policy, `bugsee-rrweb`. Without it the recorder creates that one private policy per page (it only ever passes its own
   * worker URL). A page that refuses both keeps the old behaviour: building the worker throws. Used only by the canvas
   * snapshot mode (`recordCanvas` with a numeric `sampling.canvas`), and has no effect in the non-inline (web store) build.
   */
  workerScriptURLPolicy?: WorkerScriptURLPolicy;
  recordDOM?: boolean;
  recordCanvas?: boolean;
  recordCrossOriginIframes?: boolean;
  recordAfter?: 'DOMContentLoaded' | 'load';
  userTriggeredOnInput?: boolean;
  collectFonts?: boolean;
  /**
   * @deprecated Since 2.0.0. This option is still supported, but is planned to
   * be superseded by future captureAssets asset recording APIs.
   */
  inlineImages?: boolean;
  plugins?: RecordPlugin[];
  // departed, please use sampling options
  mousemoveWait?: number;
  keepIframeSrcFn?: KeepIframeSrcFn;
  errorHandler?: ErrorHandler;
};

export type observerParam = {
  mutationCb: mutationCallBack;
  mousemoveCb: mousemoveCallBack;
  mouseInteractionCb: mouseInteractionCallBack;
  scrollCb: scrollCallback;
  viewportResizeCb: viewportResizeCallback;
  inputCb: inputCallback;
  mediaInteractionCb: mediaInteractionCallback;
  selectionCb: selectionCallback;
  blockClass: blockClass;
  blockSelector: string | null;
  unblockSelector: string | null;
  unmaskInputSelector: string | null;
  ignoreClass: string;
  ignoreSelector: string | null;
  maskTextClass: maskTextClass;
  maskTextSelector: string | null;
  unmaskTextClass: maskTextClass | null;
  unmaskTextSelector: string | null;
  maskAllText: boolean;
  maskInputOptions: MaskInputOptions;
  maskInputFn?: MaskInputFn;
  maskTextFn?: MaskTextFn;
  /** Redacts attribute values, URL attributes included; receives the absolute (transformed) value: see {@link MaskAttributeFn}. */
  maskAttributeFn?: MaskAttributeFn;
  keepIframeSrcFn: KeepIframeSrcFn;
  inlineStylesheet: boolean;
  styleSheetRuleCb: styleSheetRuleCallback;
  styleDeclarationCb: styleDeclarationCallback;
  canvasMutationCb: canvasMutationCallback;
  customElementCb: customElementCallback;
  fontCb: fontCallback;
  sampling: SamplingStrategy;
  recordDOM: boolean;
  recordCanvas: boolean;
  inlineImages: boolean;
  userTriggeredOnInput: boolean;
  collectFonts: boolean;
  slimDOMOptions: SlimDOMOptions;
  dataURLOptions: DataURLOptions;
  doc: Document;
  mirror: Mirror;
  iframeManager: IframeManager;
  stylesheetManager: StylesheetManager;
  shadowDomManager: ShadowDomManager;
  canvasManager: CanvasManager;
  processedNodeManager: ProcessedNodeManager;
  mutationStormManager: MutationStormManager;
  /** Scroll targets of this recording, so snapshots read offsets only where they can be non-zero (see ScrollTracker). */
  scrollTracker?: ScrollTracker;
  /** Follows the size of blocked placeholders (P23). */
  blockedSizes?: BlockedSizeTracker;
  /**
   * Bugsee: an interaction on nodes a pending mutation batch has not sent yet (no id) is held until it is, and every
   * interaction after it too, in order. Returns false when `emit` is not held (call it now).
   */
  awaitIds?: (nodes: Node[], emit: () => void) => boolean;
  ignoreCSSAttributes: Set<string>;
  plugins: Array<{
    observer: (
      cb: (...arg: Array<unknown>) => void,
      win: IWindow,
      options: unknown,
    ) => listenerHandler;
    callback: (...arg: Array<unknown>) => void;
    options: unknown;
  }>;
};

export type MutationBufferParam = Pick<
  observerParam,
  | 'mutationCb'
  | 'scrollCb'
  | 'blockClass'
  | 'blockSelector'
  | 'unblockSelector'
  | 'unmaskInputSelector'
  | 'maskTextClass'
  | 'maskTextSelector'
  | 'unmaskTextClass'
  | 'unmaskTextSelector'
  | 'maskAllText'
  | 'inlineStylesheet'
  | 'maskInputOptions'
  | 'maskTextFn'
  | 'maskInputFn'
  | 'maskAttributeFn'
  | 'keepIframeSrcFn'
  | 'recordCanvas'
  | 'inlineImages'
  | 'slimDOMOptions'
  | 'dataURLOptions'
  | 'doc'
  | 'mirror'
  | 'iframeManager'
  | 'stylesheetManager'
  | 'shadowDomManager'
  | 'canvasManager'
  | 'processedNodeManager'
  | 'mutationStormManager'
  | 'scrollTracker'
  | 'blockedSizes'
>;

export type ReplayPlugin = {
  handler?: (
    event: eventWithTime,
    isSync: boolean,
    context: { replayer: Replayer },
  ) => void;
  onBuild?: (
    node: Node | RRNode,
    context: { id: number; replayer: Replayer },
  ) => void;
  getMirror?: (mirrors: { nodeMirror: Mirror }) => void;
};
export type { Replayer } from './replay';
export type playerConfig = {
  speed: number;
  maxSpeed: number;
  root: Element;
  loadTimeout: number;
  skipInactive: boolean;
  inactivePeriodThreshold: number;
  showWarning: boolean;
  showDebug: boolean;
  blockClass: string;
  liveMode: boolean;
  insertStyleRules: string[];
  triggerFocus: boolean;
  UNSAFE_replayCanvas: boolean;
  pauseAnimation?: boolean;
  mouseTail:
    | boolean
    | {
        duration?: number;
        lineCap?: string;
        lineWidth?: number;
        strokeStyle?: string;
      };
  unpackFn?: UnpackFn;
  useVirtualDom: boolean;
  logger: {
    log: (...args: Parameters<typeof console.log>) => void;
    warn: (...args: Parameters<typeof console.warn>) => void;
  };
  plugins?: ReplayPlugin[];
};

export type missingNode = {
  node: Node | RRNode;
  mutation: addedNodeMutation;
};
export type missingNodeMap = {
  [id: number]: missingNode;
};

declare global {
  interface Window {
    FontFace: typeof FontFace;
    Array: typeof Array;
  }
}

export type CrossOriginIframeMessageEventContent<T = eventWithTime> = {
  type: 'rrweb';
  event: T;
  // The origin of the iframe which originally emits this message. It is used to check the integrity of message and to filter out the rrweb messages which are forwarded by some sites.
  origin: string;
  isCheckout?: boolean;
};
export type CrossOriginIframeMessageEvent =
  MessageEvent<CrossOriginIframeMessageEventContent>;

export type ErrorHandler = (error: unknown) => void | boolean;
