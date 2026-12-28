import {
  serializeNodeWithId,
  transformAttributePlain,
  maskTransformed,
  absolutifyURLs,
  IGNORED_NODE,
  ignoreAttribute,
  isShadowRoot,
  needMaskingText,
  needMaskingRegion,
  MASKED_CHOICE,
  shouldMaskOptionSelection,
  resolveInputValue,
  isNativeShadowDom,
  getInputType,
  canSeeIntoSrcdoc,
  toLowerCase,
  getValidTagName,
  createMaskCache,
  type ScrollPass,
  hasNonLocalSelectors,
  ruleReferences,
  ruleReadsChange,
  type RuleReferences,
  contentDocumentOf,
} from 'rrweb-snapshot';
import type { observerParam, MutationBufferParam } from '../types';
import { NodeType } from '@rrweb/types';
import type {
  mutationRecord,
  textCursor,
  attributeCursor,
  removedNodeMutation,
  addedNodeMutation,
  serializedNodeWithId,
} from '@rrweb/types';
import {
  isBlockedForRecord,
  isAncestorRemoved,
  isIgnored,
  isSerialized,
  hasShadowRoot,
  isSerializedIframe,
  isSerializedStylesheet,
  inDom,
  getShadowHost,
  closestElementOfNode,
} from '../utils';
import dom, {
  untaintedSetTimeout,
  untaintedClearTimeout,
  arrayFrom,
} from '@rrweb/utils';
import { AddRate, MutationStormManager } from './mutation-storm';
import { callbackWrapper } from './error-handler';
import { yieldToPage, afterFrame } from './yield';

/** P16: a removal that may be half of a move within the parent, and whether `removes` still holds its entry. */
/** P16: elements whose browser state a detach resets: a frame reloads its document, media pauses. */
const DETACH_RESETS = 'iframe,frame,object,embed,video,audio';

type InPlaceMove = {
  /** where it is added: the parent it left, or another one (no rule then relates an element to its ancestors) */
  parent: Node;
  /** the parent it left */
  from: Node;
  entry: removedNodeMutation;
  /** its removal was taken out of `removes` (a part decided to keep it) */
  dropped?: boolean;
};

// a buffer built without one (direct construction, as in tests) has the storm handling off
const NO_STORM = new MutationStormManager(undefined);
const clock = () =>
  typeof performance !== 'undefined' ? performance.now() : Date.now();

const moveKey = (id: number, parentId: number) => `${id}@${parentId}`;

/**
 * P11/P12: a held value under the masking rules as they are now. Only tightens, and never masks a masked value twice
 * when the raw value is known (`raw`; `plain` is what capture makes of it with no masking rule): a value no rule
 * redacts now keeps what was captured (a redaction made at capture stays); one not redacted at capture gets the
 * redaction of now, from the raw value; one redacted the same way both times stays. Redacted at capture and now
 * differently, or with no raw value kept, the rules of now apply to the captured value (both redactions hold).
 */
function tighten(
  captured: string,
  raw: string | null,
  plain: string | null,
  mask: (v: string) => string,
): string {
  if (raw === null || plain === null) return mask(captured);
  const now = mask(raw);
  if (now === raw) return captured;
  if (captured === plain) return now;
  if (now === captured) return captured;
  return mask(captured);
}

/**
 * controls behaviour of a MutationObserver
 */
const FIELD_TAGS = new Set(['input', 'textarea', 'select', 'option']);

export default class MutationBuffer {
  private frozen = false;
  private locked = false;

  private texts: textCursor[] = [];
  /** The text entry of a node in this batch: several records of one node make one entry (the last value). */
  private textMap = new WeakMap<Node, textCursor>();
  /** The style diff of an attribute entry: the old value it is taken from, and the callback that computed it. */
  private styleState = new WeakMap<
    attributeCursor,
    { base: string | null; call: number }
  >();
  private styleCall = 0;
  private resizesQueued = false;
  /** Entries whose style may have been serialized (a snapshot pass) between their old value and now: no compact diff. */
  private fullStyle = new WeakSet<attributeCursor>();
  /**
   * The raw values of the texts and attributes captured while they may be held (locked: P11; sliced: P12), so that
   * `remaskHeld` masks the raw value, never a masked one again (a custom mask function need not be idempotent).
   */
  private rawTexts = new WeakMap<textCursor, string | null>();
  private rawAttributes = new WeakMap<
    attributeCursor,
    Record<string, string | null>
  >();
  private attributes: attributeCursor[] = [];
  /**
   * P24: attribute records whose `value` is a textarea's content (`genTextAreaValueMutation`): form state, resolved by
   * the input rules alone as in the snapshot and the input events. `remaskHeld` does not apply `maskAttributeFn` to it
   * (an author `value` attribute is not in this set: it gets the attribute rule too).
   */
  private formStateValue = new WeakSet<attributeCursor>();
  /**
   * P19: attribute records whose `style` was redacted by `maskAttributeFn` (or rewritten by it): the compact style diff
   * is built from the live CSSOM values, which the function never saw, so such a record is emitted as the masked
   * string instead.
   */
  private styleMasked = new WeakSet<attributeCursor>();
  private attributeMap = new WeakMap<Node, attributeCursor>();
  private removes: removedNodeMutation[] = [];
  private mapRemoves: Node[] = [];

  private movedMap: Record<string, true> = {};

  /**
   * the browser MutationObserver emits multiple mutations after
   * a delay for performance reasons, making tracing added nodes hard
   * in our `processMutations` callback function.
   * For example, if we append an element el_1 into body, and then append
   * another element el_2 into el_1, these two mutations may be passed to the
   * callback function together when the two operations were done.
   * Generally we need to trace child nodes of newly added nodes, but in this
   * case if we count el_2 as el_1's child node in the first mutation record,
   * then we will count el_2 again in the second mutation record which was
   * duplicated.
   * To avoid of duplicate counting added nodes, we use a Set to store
   * added nodes and its child nodes during iterate mutation records. Then
   * collect added nodes from the Set which have no duplicate copy. But
   * this also causes newly added nodes will not be serialized with id ASAP,
   * which means all the id related calculation should be lazy too.
   */
  private addedSet = new Set<Node>();
  private movedSet = new Set<Node>();
  private droppedSet = new Set<Node>();
  private removesSubTreeCache = new Set<Node>();

  private mutationCb: observerParam['mutationCb'];
  private scrollCb: observerParam['scrollCb'] | undefined;
  private blockClass: observerParam['blockClass'];
  private blockSelector: observerParam['blockSelector'];
  private unblockSelector: observerParam['unblockSelector'];
  private unmaskInputSelector: observerParam['unmaskInputSelector'];
  private maskTextClass: observerParam['maskTextClass'];
  private maskTextSelector: observerParam['maskTextSelector'];
  private unmaskTextClass: observerParam['unmaskTextClass'];
  private unmaskTextSelector: observerParam['unmaskTextSelector'];
  private maskAllText: observerParam['maskAllText'];
  private inlineStylesheet: observerParam['inlineStylesheet'];
  private maskInputOptions: observerParam['maskInputOptions'];
  private maskTextFn: observerParam['maskTextFn'];
  private maskInputFn: observerParam['maskInputFn'];
  private maskAttributeFn: observerParam['maskAttributeFn'];
  private keepIframeSrcFn: observerParam['keepIframeSrcFn'];
  private recordCanvas: observerParam['recordCanvas'];
  private inlineImages: observerParam['inlineImages'];
  private slimDOMOptions: observerParam['slimDOMOptions'];
  private dataURLOptions: observerParam['dataURLOptions'];
  private doc: observerParam['doc'];
  private mirror: observerParam['mirror'];

  // managers: convenience references to per-recording singletons
  private iframeManager: observerParam['iframeManager'];
  private stylesheetManager: observerParam['stylesheetManager'];
  private shadowDomManager: observerParam['shadowDomManager'];
  private processedNodeManager: observerParam['processedNodeManager'];
  private mutationStormManager: observerParam['mutationStormManager'];
  private scrollTracker: observerParam['scrollTracker'];
  private blockedSizes: observerParam['blockedSizes'];
  /**
   * Every add is a newly added element, read only if it scrolled, whatever the pass: one pass serves them all. An
   * element that scrolled before a sliced emit reached it has no id for its scroll event, so the add carries it.
   */
  private scrollPass: ScrollPass | undefined;
  /**
   * P14: added elements this batch serialized with a scroll offset. The replayer does not apply `rr_scrollLeft/Top` to
   * an added node (only a full snapshot's rebuild does), so each gets a Scroll event once the batch is complete (its
   * content too: a part may send the element before its children).
   */
  private addedScrolled: Node[] = [];

  // Bugsee P9 (mutation storms, see mutation-storm.ts)
  /** This batch is replaced by a checkout: nothing more is collected and `emit` serializes nothing. */
  private stormed = false;
  /** Nodes recorded in the mirror when this batch was first checked (-1: not read yet; the mirror changes only on emit). */
  private stormRecorded = -1;
  /** Added + moved count at which `genAdds` next checks for a storm. */
  private nextStormCheck = 0;
  /** Nodes `genAdds` took in during the current observer callback. */
  private callbackAdds = 0;
  private addRate = new AddRate();
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null;

  // Bugsee P12 (sliced emit, see `emit`)
  /** A later task continues this batch's emit. */
  private continuationScheduled = false;
  /** Texts and attributes captured in an earlier task wait in the buffer: re-masked before they are emitted. */
  private heldAcrossTasks = false;
  /** The emit runs to completion whatever its budget (recording stops). */
  private unbudgeted = false;
  /** P28: nodes the walk found blocked (`walkChildren`), and placeholders a callback's records may have lifted. */
  private walkedBlocked = new Set<Node>();
  private liftCandidates = new Set<Element>();
  /** The observer is disconnected: nothing more is emitted. */
  private detached = false;
  /**
   * Moved nodes of this batch that an earlier part serialized already: not added again. They stay in `movedSet`, which
   * also says that what is below them is moved, not removed (their pending descendants are under a removed subtree).
   */
  private movedEmitted = new Set<Node>();
  /** The moves of `movedSet` not in `movedEmitted`: what `emit` adds (each part goes over these only). */
  private movesPending = new Set<Node>();
  // the pending moves recorded since the last part seeded `addedSet` (each is seeded once, not rescanned every part)
  private movesUnseeded = new Set<Node>();
  /**
   * Subtrees of added or moved nodes not walked yet (`genAdds`, sliced): [node, target]. They are walked against the live
   * DOM, under the same budget, before anything is serialized, so `addedSet` is complete whenever `emit` serializes.
   */
  private walkStack: Array<[Node, Node | undefined, boolean?]> = [];
  /**
   * A removal took pending nodes out of `addedSet` below a node sent already (only after a partial emit): a sent node
   * moved again then has its unserialized descendants added again (`readdUnserialized`).
   */
  private pendingTakenByRemoval = false;
  /** The deadline of the observer callback in progress, which its `emit` shares (it walked first). */
  private callbackDeadline: number | null = null;
  /** P15: this batch is emitted after the next frame; the batches of the callbacks before then join it. */
  private frameDeferred = false;

  // Bugsee P16 (moves within one parent, `record({ moveInPlace })`)
  /**
   * Removals of this callback that may be half of a move within the parent: their subtrees join `removesSubTreeCache`
   * at the end of the callback, unless they were added back under the same parent (then they are in `inPlaceMoves`).
   */
  private inPlaceRemoved = new Map<Node, InPlaceMove>();
  /** Moved within their parent: one add for the node, its subtree kept (decided when the batch is emitted). */
  private inPlaceMoves = new Map<Node, InPlaceMove>();
  /**
   * P17: the decisions of `decideInPlace`, kept for the later parts of a sliced emit until a record comes in. A decision
   * reads only the DOM, every change of which reaches this buffer as a record before the next part (a part runs in a
   * task of its own); and emitting a part only ever makes a decision more permissive (an ancestor that was a pending
   * add is sent), so a kept one stays right. Without it every part probed every move left: quadratic in the moves.
   */
  private inPlaceDecided: Map<Node, serializedNodeWithId> | null = null;
  /** A part of this batch was emitted (P12): no new move in place is taken. */
  private partEmitted = false;
  /** The block and mask selectors depend on position or on other elements (null: not computed yet). */
  private positionalSelectors: boolean | null = null;
  /** P16: what the block and mask rules read of an element (`ruleReferences`), once known */
  private ruleRefs: RuleReferences | null = null;

  public init(options: MutationBufferParam) {
    (
      [
        'mutationCb',
        'scrollCb',
        'blockClass',
        'blockSelector',
        'unblockSelector',
        'unmaskInputSelector',
        'maskTextClass',
        'maskTextSelector',
        'unmaskTextClass',
        'unmaskTextSelector',
        'maskAllText',
        'inlineStylesheet',
        'maskInputOptions',
        'maskTextFn',
        'maskInputFn',
        'maskAttributeFn',
        'keepIframeSrcFn',
        'recordCanvas',
        'inlineImages',
        'slimDOMOptions',
        'dataURLOptions',
        'doc',
        'mirror',
        'iframeManager',
        'stylesheetManager',
        'shadowDomManager',
        'processedNodeManager',
        'mutationStormManager',
        'scrollTracker',
        'blockedSizes',
      ] as const
    ).forEach((key) => {
      // just a type trick, the runtime result is correct
      this[key] = options[key] as never;
    });
    this.mutationStormManager ??= NO_STORM;
    this.scrollPass = this.scrollTracker?.pass();
    this.nextStormCheck = this.mutationStormManager.snapshotMinNodes;
  }

  /**
   * P23: the size of a blocked element changed. An attribute mutation like any other (so it waits behind a held batch,
   * and a locked buffer re-checks the element), by the buffer of the element's document (queued: `flushBlockedResizes` follows). False when this is not it.
   */
  public blockedResized(el: Element, width: string, height: string): boolean {
    if (this.doc !== el.ownerDocument) return false;
    if (this.detached) return true;
    if (this.locked) {
      this.lockedChanged = true;
      this.lockedTargets.add(el);
    }
    let item = this.attributeMap.get(el);
    if (!item) {
      item = {
        node: el,
        attributes: {},
        styleDiff: {},
        _unchangedStyles: {},
      };
      this.attributes.push(item);
      this.attributeMap.set(el, item);
    }
    item.attributes.rr_width = width;
    item.attributes.rr_height = height;
    this.resizesQueued = true;
    return true;
  }

  /**
   * P24: a checkout serialized a blocked element at a size other than the one the tracker knew: a size queued for it
   * before (held behind a batch) would be emitted after the FullSnapshot and replace the checkout's.
   */
  public dropBlockedSize(el: Element) {
    if (this.doc !== el.ownerDocument) return;
    const item = this.attributeMap.get(el);
    if (!item || !('rr_width' in item.attributes)) return;
    delete item.attributes.rr_width;
    delete item.attributes.rr_height;
    if (!Object.keys(item.attributes).length) {
      this.attributes = this.attributes.filter((a) => a !== item);
      this.attributeMap.delete(el);
    }
  }

  /** P23: the sizes queued by `blockedResized` go through the batch logic once (one callback may carry hundreds). */
  public flushBlockedResizes() {
    if (!this.resizesQueued) return;
    this.resizesQueued = false;
    if (!this.detached) this.processMutations([]);
  }

  public freeze() {
    try {
      // P12: work accepted before the freeze (a sliced batch in progress) is emitted now, not held with what follows
      if (this.hasSlicedWork()) this.emitUnbudgeted();
    } finally {
      this.frozen = true; // frozen even if that emit failed
    }
  }

  public unfreeze() {
    this.frozen = false;
    this.emit();
  }

  public isFrozen() {
    return this.frozen;
  }

  public lock() {
    this.locked = true;
    // a snapshot pass serializes the live style: a diff from the value the batch began with would not fit it
    for (const a of this.attributes) this.fullStyle.add(a);
    // P16: a snapshot pass serializes everything under the rules of now (changes during it are recorded after this)
    this.mutationStormManager.ruleTouched = new WeakSet();
    // P16: a snapshot pass (P11) leaves each held move with its subtree to this batch: it must carry the subtree
    for (const n of arrayFrom(this.inPlaceMoves.keys())) this.demoteInPlace(n);
  }

  /**
   * `stormCheck` (P11, the end of a sliced pass): the batch held while locked is checked for a storm (P9) first, as it
   * would have been as it came in, and a stormed one is left for the checkout that replaces it (`isStormed`).
   */
  public unlock(stormCheck = false) {
    this.locked = false;
    this.lockedTargets.clear();
    this.lockedParents.clear();
    this.lockedChanged = false;
    if (stormCheck) {
      if (!this.stormed) this.checkStorm();
      if (this.stormed) return;
    }
    this.emit();
  }

  /** P11: a stormed batch waits for its checkout (see `unlock`). */
  public isStormed(): boolean {
    return this.stormed;
  }

  public processMutations = (mutations: mutationRecord[]) => {
    if (mutations.length) this.inPlaceDecided = null; // the DOM changed: the moves in place are decided again
    this.styleCall++;
    this.callbackAdds = 0;
    const budgetMs = this.mutationStormManager.emitBudgetMs;
    if (budgetMs !== null && !this.unbudgeted)
      this.callbackDeadline = clock() + budgetMs;
    try {
      this.processMutationsWithin(mutations);
    } finally {
      this.callbackDeadline = null;
    }
  };

  private processMutationsWithin(mutations: mutationRecord[]) {
    mutations.forEach(this.processMutation); // adds mutations to the buffer
    if (this.liftCandidates.size) this.readdLifted();
    // P16: removals not added back under their parent in this callback are removals after all
    if (this.inPlaceRemoved.size) {
      for (const n of this.inPlaceRemoved.keys())
        processRemoves(n, this.removesSubTreeCache);
      this.inPlaceRemoved.clear();
    }
    // P12: the subtrees of what was added, as far as the budget goes (the rest is walked before anything is emitted)
    if (
      this.callbackDeadline !== null &&
      !this.walkPending(this.callbackDeadline)
    ) {
      // what this callback walked counts toward the coalescing rate (P9) now; the rest as it is walked (`walkPending`)
      if (this.mutationStormManager.coalesces)
        this.addRate.add(Date.now(), this.callbackAdds);
      // P15: a batch already large enough waits for the next frame before the rest of its walk and its serialization
      return this.scheduleContinuation(this.defersToFrame());
    }
    if (!this.stormed) this.checkStorm();
    const storm = this.mutationStormManager;
    if (storm.coalesces && !this.stormed) {
      // the rate BEFORE this callback decides, so the first callback of a burst is emitted with its exact timing
      const now = Date.now();
      const storming = this.addRate.rate(now) > storm.coalesceNodesPerSecond;
      this.addRate.add(now, this.callbackAdds);
      if (storming) {
        if (this.coalesceTimer === null) {
          this.coalesceTimer = untaintedSetTimeout(
            this.flushDeferred,
            storm.coalesceWindowMs,
          );
        }
        // emitted in a later task: what was captured is re-masked under the rules of then (`remaskHeld`)
        this.heldAcrossTasks = true;
        return;
      }
    }
    // P15: a large batch waits for the next frame (`defersToFrame`), and what later callbacks add before then joins it
    if (this.frameDeferred && !this.stormed && !this.locked && !this.frozen) {
      // emitted after the frame: what was captured is re-masked under the rules of then (`remaskHeld`)
      this.heldAcrossTasks = true;
      return;
    }
    if (this.defersToFrame()) return this.scheduleContinuation(true);
    this.emit(); // clears buffer if not locked/frozen
  }

  /**
   * The observer stops: whatever is pending (records not delivered yet, a batch held back by coalescing, the rest of a
   * sliced emit) is emitted now, in full, and nothing after.
   */
  public flushAll() {
    if (this.coalesceTimer !== null) {
      untaintedClearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    this.unbudgeted = true;
    try {
      // records the observer has not delivered yet (a change in the same task as the stop) first
      this.drainRecords();
      this.emit();
    } finally {
      this.unbudgeted = false;
      this.detached = true;
    }
  }

  /**
   * P17, `record.flush()`: whatever is pending (records not delivered yet, a batch held back by coalescing or for the
   * next frame, the rest of a sliced emit) is emitted now, in full, and recording goes on. Not while a sliced snapshot
   * holds the buffer (what it holds goes out after its FullSnapshot), nor while frozen; no storm is declared. Returns
   * whether nothing is held any more (false when it skipped: locked or frozen).
   */
  public flushNow(): boolean {
    if (this.detached) return true; // stopped: it emitted everything then
    if (this.locked || this.frozen) return false;
    if (this.coalesceTimer !== null) {
      untaintedClearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    this.unbudgeted = true;
    try {
      this.drainRecords();
      this.emit();
    } finally {
      this.unbudgeted = false;
    }
    return true;
  }

  /** P12: a sliced batch is in progress (its walk or its emit continues in a later task). */
  /** Whether a batch is held for a later task (sliced, waiting for the frame, coalesced): its nodes have no ids yet. */
  public holdsBatch(): boolean {
    return (
      this.walkStack.length > 0 ||
      this.continuationScheduled ||
      this.coalesceTimer !== null
    );
  }

  public hasSlicedWork(): boolean {
    return this.walkStack.length > 0 || this.continuationScheduled;
  }

  /** P12: emit whatever is pending in full, whatever the budget; no storm is declared (no checkout may follow). */
  private emitUnbudgeted() {
    this.unbudgeted = true;
    try {
      this.emit();
    } finally {
      this.unbudgeted = false;
    }
  }

  /** Emit a batch held back by coalescing now (its window ended, or recording stops). */
  public flushDeferred = () => {
    if (this.coalesceTimer === null) return;
    untaintedClearTimeout(this.coalesceTimer);
    this.coalesceTimer = null;
    this.emit();
  };

  /**
   * The final storm decision for the batch, once a whole callback is in: removals are known now (a `replaceChildren`
   * record lists its additions before its removals). The page after the batch is estimated as the recorded nodes, less
   * the removed subtrees, plus the new nodes.
   */
  private checkStorm() {
    // P11: not while a sliced snapshot holds this buffer: the pass in progress reads the live DOM, and its own
    // checkout could not be replaced by another one (the batch is emitted after it instead). P12: nor in a final
    // emit (stop, freeze), where no checkout could replace the batch.
    if (this.locked || this.unbudgeted) return;
    const added = this.addedSet.size + this.movedSet.size;
    if (added < this.mutationStormManager.snapshotMinNodes) return;
    const pageAfter = Math.max(
      added,
      this.recordedNodes() - this.removesSubTreeCache.size + this.addedSet.size,
    );
    if (this.mutationStormManager.shouldSnapshot(added, pageAfter))
      this.stormed = true;
  }

  private recordedNodes(): number {
    if (this.stormRecorded < 0)
      this.stormRecorded = this.mirror.getIds().length;
    return this.stormRecorded;
  }

  /**
   * Drop a batch that a checkout replaces. Called by `takeFullSnapshot` (any checkout supersedes it, the storm one or
   * not) and by `emit` when no checkout could be taken. The removed nodes leave the mirror as in a normal emit.
   */
  public dropStorm() {
    if (!this.stormed) return;
    this.stormed = false;
    for (const n of this.mapRemoves) this.mirror.removeNodeFromMap(n);
    this.mapRemoves = [];
    this.resetBuffer();
  }

  /**
   * A node added to a shadow root whose host another buffer holds and has not sent yet: that buffer's batch waits (P9
   * coalescing, P12 slicing, P15 the next frame) while this one's is emitted. Dropped here it would be lost, as the
   * host's add does not carry its children: it is handed to that buffer, which adds it after the host.
   */
  private handOver(n: Node, root: ShadowRoot) {
    const host = dom.host(root);
    if (!host) return;
    const holder = this.mutationStormManager.holderOf(host);
    if (holder && holder !== this) holder.adoptAdded(n, host);
  }

  /** See `handOver`: `n`, under the shadow root of `host`, is added by this buffer with its subtree. */
  public adoptAdded(n: Node, host: Node) {
    this.genAdds(n, host);
  }

  /** P11: whether this buffer holds `n` as added or moved (a sliced snapshot leaves it to the mutation). */
  public holdsAdded(n: Node): boolean {
    // P12: not a move an earlier part of a sliced batch sent: the mutation will not send it again
    return (
      this.addedSet.has(n) ||
      (this.movedSet.has(n) && !this.movedEmitted.has(n))
    );
  }

  /**
   * P11: the elements whose attributes changed, and the nodes inserted anywhere, while this buffer was locked, whether
   * or not the change is recorded. A change that blocks its own element is not recorded, nor is a move into a blocked
   * element, and those are exactly the ones a sliced snapshot must re-apply to what it serialized before.
   */
  public changedTargets(): Node[] {
    return arrayFrom(this.lockedTargets);
  }
  private lockedTargets = new Set<Node>();

  /** P11: the nodes whose child list changed while this buffer was locked (for a re-check of their attributes alone). */
  public changedParents(): Node[] {
    return arrayFrom(this.lockedParents);
  }
  private lockedParents = new Set<Node>();

  /** P11: the records its observer has not delivered yet (set by `initMutationObserver`). */
  public takeRecords: () => mutationRecord[] = () => [];

  /**
   * P11: process now the records the observer has not delivered yet (a change made in the same task as a forced
   * completion, e.g. right before stop), so the snapshot's final re-check sees them.
   */
  /** Deliver the records the observer has not delivered yet; returns how many there were. */
  public drainRecords(): number {
    const records = this.takeRecords();
    if (records.length) this.processMutations(records);
    return records.length;
  }

  /**
   * P11: drop everything held: a sliced snapshot failed before it was emitted, so held changes would name nodes the
   * replay never got. The removed nodes leave the mirror as in a normal emit.
   */
  public discardPending() {
    if (this.coalesceTimer !== null) {
      untaintedClearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    this.stormed = false;
    for (const n of this.mapRemoves) this.mirror.removeNodeFromMap(n);
    this.mapRemoves = [];
    this.resetBuffer();
  }

  /**
   * P11: the text and attribute values this buffer captured while a sliced snapshot held it were masked as the page
   * was then. Before they are emitted, apply the page as it is now: drop those of a node now blocked (itself or by an
   * ancestor), mask text that needs masking now, and re-apply the attribute and input value rules. Only tightens.
   */
  public remaskHeld() {
    const blocked = (n: Node | null) =>
      !!n &&
      isBlockedForRecord(
        n,
        this.blockClass,
        this.blockSelector,
        this.unblockSelector,
        true,
      );
    this.texts = this.texts.filter((t) => {
      if (blocked(dom.parentNode(t.node))) {
        this.textMap.delete(t.node);
        return false;
      }
      if (
        t.value &&
        needMaskingText(
          t.node,
          this.maskTextClass,
          this.maskTextSelector,
          this.unmaskTextClass,
          this.unmaskTextSelector,
          this.maskAllText,
        )
      ) {
        const el = closestElementOfNode(t.node);
        const mask = (v: string) =>
          this.maskTextFn ? this.maskTextFn(v, el) : v.replace(/[\S]/g, '*');
        const raw = this.rawTexts.get(t);
        t.value = tighten(t.value, raw ?? null, raw ?? null, mask);
      }
      return true;
    });
    // a blocked element keeps only its reported size (`rr_width`/`rr_height`: the placeholder's), nothing else of it
    this.attributes = this.attributes.filter((a) => {
      if (!blocked(a.node)) return true;
      const keep: typeof a.attributes = {};
      for (const k of ['rr_width', 'rr_height'])
        if (k in a.attributes) keep[k] = a.attributes[k];
      if (!Object.keys(keep).length) return false;
      a.attributes = keep;
      a.styleDiff = {};
      a._unchangedStyles = {};
      return true;
    });
    // Attribute and input values under the rules as they are now (see `tighten`). An emptied field stays empty.
    for (const a of this.attributes) {
      const el = a.node as HTMLElement;
      const tagName = getValidTagName(el); // not `el.tagName`: a form's control named `tagName` shadows it
      const rawOf = this.rawAttributes.get(a);
      for (const [name, captured] of Object.entries(a.attributes)) {
        if (
          name === 'selected' &&
          tagName === 'option' &&
          this.masksSelection(el)
        ) {
          delete a.attributes[name]; // the choice of a select masked now
          continue;
        }
        if (
          typeof captured !== 'string' ||
          !captured ||
          (name === 'style' && !this.maskAttributeFn)
        )
          continue;
        // an iframe `src` kept as `rr_src` is checked as `src`, as when captured
        const attr =
          name === 'rr_src' && tagName === 'iframe' ? 'src' : toLowerCase(name);
        const raw = rawOf && name in rawOf ? rawOf[name] : null;
        // the value as captured with no masking rule at all
        const plain =
          raw === null
            ? null
            : transformAttributePlain(this.doc, tagName, attr, raw);
        if (
          name === 'value' &&
          ['input', 'textarea', 'select', 'option'].includes(tagName)
        ) {
          // as when captured: the input rules, then the attribute rule (`maskAttributeFn` sees the value too)
          const mask = (v: string) => {
            if (tagName === 'option')
              return this.masksSelection(el) ? MASKED_CHOICE : v;
            const resolved = resolveInputValue({
              element: el,
              type: getInputType(el),
              tagName,
              value: v,
              maskInputOptions: this.maskInputOptions,
              maskInputFn: this.maskInputFn,
              unmaskInputSelector: this.unmaskInputSelector,
              inMaskRegion: () => this.inMaskRegion(el),
            });
            if (!this.maskAttributeFn || this.formStateValue.has(a))
              return resolved;
            const plainResolved = transformAttributePlain(
              this.doc,
              tagName,
              'value',
              resolved,
            );
            const viaFn = maskTransformed(
              this.maskAttributeFn,
              'value',
              plainResolved,
              el,
            );
            return viaFn !== plainResolved
              ? viaFn ?? '' // redacted: an absent value is an empty one
              : resolved;
          };
          a.attributes[name] = tighten(captured, raw, plain, mask);
          continue;
        }
        if (!this.maskAttributeFn) continue;
        const fn = this.maskAttributeFn;
        const mask = (v: string) => {
          const vPlain = transformAttributePlain(this.doc, tagName, attr, v);
          const masked = maskTransformed(fn, attr, vPlain, el);
          return masked !== vPlain ? masked ?? '' : v;
        };
        a.attributes[name] = tighten(captured, raw, plain, mask);
        if (name === 'style' && a.attributes[name] !== captured)
          this.styleMasked.add(a);
      }
    }
  }

  /** P11: whether any mutation was observed while this buffer was locked, recorded or not. */
  public changedWhileLocked(): boolean {
    return this.lockedChanged;
  }
  private lockedChanged = false;

  /**
   * P15: whether this callback's batch waits for the next frame (see `sliceMutations.afterFrameMinNodes`); marks it.
   * Not a storm (its checkout is taken now, as before), nor while a snapshot pass holds the buffer or the page is
   * frozen (nothing is emitted then anyway).
   */
  private defersToFrame(): boolean {
    if (
      this.stormed ||
      this.locked ||
      this.frozen ||
      this.callbackDeadline === null ||
      this.addedSet.size + this.movedSet.size <
        this.mutationStormManager.afterFrameMinNodes
    )
      return false;
    this.frameDeferred = true;
    return true;
  }

  private resetBuffer() {
    this.texts = [];
    this.textMap = new WeakMap();
    this.attributes = [];
    this.attributeMap = new WeakMap<Node, attributeCursor>();
    this.removes = [];
    this.addedSet = new Set<Node>();
    this.movedSet = new Set<Node>();
    this.movedEmitted = new Set<Node>();
    this.movesPending = new Set<Node>();
    this.movesUnseeded = new Set<Node>();
    this.walkStack = [];
    this.walkedBlocked.clear();
    this.pendingTakenByRemoval = false;
    this.heldAcrossTasks = false;
    // P15: the batch it was set for is gone (emitted, or dropped for a checkout): a later small one is not held
    this.frameDeferred = false;
    this.droppedSet = new Set<Node>();
    this.removesSubTreeCache = new Set<Node>();
    this.movedMap = {};
    this.addedScrolled = [];
    this.inPlaceRemoved = new Map();
    this.inPlaceMoves = new Map();
    this.inPlaceDecided = null;
    this.partEmitted = false;
  }

  public emit = () => {
    if (this.frozen || this.locked || this.detached) {
      return;
    }
    if (this.coalesceTimer !== null) {
      untaintedClearTimeout(this.coalesceTimer); // emitted now: nothing is left for the window
      this.coalesceTimer = null;
    }
    // P12: the budget of this emit (shared with the observer callback that calls it, which walked first)
    const budgetMs = this.unbudgeted
      ? null
      : this.mutationStormManager.emitBudgetMs;
    const deadline =
      budgetMs === null
        ? Infinity
        : this.callbackDeadline ?? clock() + budgetMs;
    // P16: the moves in place, decided against the live DOM now (a demoted one is walked below, as any move)
    const inPlace = this.inPlaceMoves.size
      ? (this.inPlaceDecided ??= this.decideInPlace())
      : null;
    // subtrees not walked yet first: nothing is serialized until `addedSet` is complete
    const walkedLate = this.walkStack.length > 0;
    if (!this.walkPending(deadline)) return this.scheduleContinuation();
    // the callback that left them skipped its storm check: the batch is known only now
    if (walkedLate && !this.stormed) this.checkStorm();
    this.stormRecorded = -1;
    this.nextStormCheck = this.mutationStormManager.snapshotMinNodes;
    // P17: a batch declared a storm before the recording began to stop (at the unlock of a pass) has no checkout to
    // replace it now: it is emitted as it is
    if (this.stormed && this.mutationStormManager.stopping)
      this.stormed = false;
    if (this.stormed) {
      // the checkout reads the live DOM, so every change of the dropped batch is in it; it drops this batch itself
      this.mutationStormManager.snapshot(this.doc);
      this.dropStorm(); // no checkout was taken (a blocked iframe document): the batch is dropped all the same
      return;
    }

    // delay any modification of the mirror until this function
    // so that the mirror for takeFullSnapshot doesn't get mutated while it's event is being processed

    const adds: addedNodeMutation[] = [];
    const addedIds = new Set<number>();
    // mask decisions of THIS emit only: the DOM cannot change while it runs, but it can before the next one
    const maskCache = createMaskCache();

    while (this.mapRemoves.length) {
      this.mirror.removeNodeFromMap(this.mapRemoves.shift()!);
    }

    // The pending moves this part takes out of `addedSet` (serialized, dropped, or not seeded): done when it ends. Seeded
    // are the moves recorded since the last part; the others are still in `addedSet`, unless a removal took pending nodes
    // out of it (`pendingTakenByRemoval`), in which case every pending move is seeded again, and checked at the end.
    const movesTaken: Node[] = [];
    const rescan = this.pendingTakenByRemoval;
    for (const n of rescan ? this.movesPending : this.movesUnseeded) {
      const parentNode = dom.parentNode(n);
      if (
        this.removesSubTreeCache.has(parentNode as Node) &&
        !this.movedSet.has(parentNode as Node)
      ) {
        movesTaken.push(n);
        continue;
      }
      this.addedSet.add(n);
    }
    this.movesUnseeded.clear();

    // P12: a budget for this emit. When it runs out, what was serialized so far is emitted and the rest of `addedSet`
    // stays in the buffer for a later task. That rest is a valid batch of its own: the walk below serializes a node
    // only after its parent and its next sibling (`parentId`, `nextId`), so whatever is left depends only on nodes
    // emitted already or still left; and changes made meanwhile simply join it, as in any batch.
    let walked = 0;
    let partial = false;

    let n: Node | null = null;
    let parentNode: Node | null = null;
    let parentId = -1;
    let nextSibling: Node | null = null;
    let ancestorBad = false;
    const missingParents = new Set<Node>();
    const iter = this.addedSet.values();
    let curr = iter.next();
    while (this.addedSet.size) {
      if (
        partial ||
        (deadline !== Infinity && (++walked & 63) === 0 && clock() >= deadline)
      ) {
        partial = true;
        break;
      }
      if (n !== null && this.addedSet.has(dom.previousSibling(n) as Node)) {
        // reuse parentNode, parentId, ancestorBad
        nextSibling = n; // n is a good next sibling
        n = dom.previousSibling(n) as Node;
      } else {
        if (!this.addedSet.has(curr.value as Node)) {
          // having the `iter` here rather than picking directly from this.addedSet
          // ensures we don't get caught re-traversing 'tombstones' in the Set
          // (we reuse curr in multiple iterations until it's ancestors and nextSiblings are serialized)
          curr = iter.next();
        }
        n = curr.value as Node;

        // eslint-disable-next-line no-constant-condition
        while (true) {
          parentNode = dom.parentNode(n);
          if (this.addedSet.has(parentNode as Node)) {
            // start at top of added tree so as not to serialize children before their parents (parentId requirement)
            n = parentNode as Node;
            continue;
          }
          break;
        }

        if (missingParents.has(parentNode as Node)) {
          parentNode = null;
        } else if (parentNode) {
          // we have a new parentNode for a 'row' of DOM children
          // perf: we reuse these calculations across all child nodes

          if (!inDom(parentNode)) {
            ancestorBad = true;
          } else {
            ancestorBad =
              isSelfOrAncestorInSet(this.droppedSet, parentNode) ||
              this.removesSubTreeCache.has(parentNode);

            if (ancestorBad && isSelfOrAncestorInSet(this.movedSet, n)) {
              // not bad, just moved
              ancestorBad = false;
            }
            // P10: nothing is added under a blocked element, decided against the live DOM here. The check when the
            // record was processed is not enough: its target may have been detached by then (content built in a
            // container that was moved out and removed), where `closest()` no longer sees the blocked ancestor, and a
            // blocked placeholder has a valid id. A move does not lift it. Once per parent, reused by its siblings.
            if (
              !ancestorBad &&
              isBlockedForRecord(
                isShadowRoot(parentNode) ? getShadowHost(n) : parentNode,
                this.blockClass,
                this.blockSelector,
                this.unblockSelector,
                true,
              )
            ) {
              ancestorBad = true;
            }
          }

          if (this.addedSet.has(dom.lastChild(parentNode) as Node)) {
            // jump instead of crawling nextSibling to nextSibling
            n = dom.lastChild(parentNode) as Node;
            nextSibling = null;
          } else {
            // eslint-disable-next-line no-constant-condition
            while (true) {
              nextSibling = dom.nextSibling(n);
              if (this.addedSet.has(nextSibling as Node)) {
                // keep going as we can't serialize a node before it's next sibling (nextId requirement)
                n = nextSibling as Node;
                continue;
              }
              break;
            }
          }

          parentId = isShadowRoot(parentNode)
            ? this.mirror.getId(getShadowHost(n))
            : this.mirror.getId(parentNode);

          // If the node is the direct child of a shadow root, we treat the shadow host as its parent node.
          if (
            parentId === -1 &&
            parentNode.nodeType === Node.DOCUMENT_FRAGMENT_NODE
          ) {
            const shadowHost = dom.host(parentNode as ShadowRoot);
            parentId = this.mirror.getId(shadowHost);
          }
        }
      }

      this.addedSet.delete(n); // don't re-iterate
      if (this.movesPending.has(n)) movesTaken.push(n);

      if (!parentNode || parentId === -1) {
        if (parentNode && isShadowRoot(parentNode))
          this.handOver(n, parentNode);
        missingParents.add(n); // ensure any added child nodes can also early-out
        continue;
      } else if (ancestorBad) {
        // it's possible we could unify missingParents and this.droppedSet
        // but would need to check the subtleties
        this.droppedSet.add(n);
        continue;
      }

      let cssCaptured = false;
      if (n.nodeType === Node.TEXT_NODE) {
        const parentTag = (parentNode as Element).tagName;
        if (parentTag === 'TEXTAREA') {
          // genTextAreaValueMutation already called via parent
          continue;
        } else if (parentTag === 'STYLE' && addedIds.has(parentId)) {
          // css content will be recorded via parent's _cssText attribute when
          // mutation adds entire <style> element
          cssCaptured = true;
        }
      }

      let nextId = nextSibling ? this.mirror.getId(nextSibling) : null;
      while (nextId === IGNORED_NODE) {
        nextSibling = nextSibling && dom.nextSibling(nextSibling);
        nextId = nextSibling && this.mirror.getId(nextSibling);
      }
      if (nextId === -1) {
        // sibling not included in addedNodes, but
        // no id as not yet serialized?
        console.warn(
          "Couldn't record new node. Couldn't find mirror id for nextSibling:",
          nextSibling,
        );
        n = null; // don't iterate to previousSibling as we haven't successful serialized this node
        continue;
      }
      // P16: a move in place was serialized when it was decided (this emit): its subtree stays in the replay
      const inPlaceSn = inPlace?.get(n);
      if (inPlaceSn) {
        this.inPlaceMoves.delete(n);
        // not in `addedIds`: a text or attribute change of the node itself still applies
        adds.push({ parentId, nextId, node: inPlaceSn });
        continue;
      }
      const sn = this.serializeAdded(n, cssCaptured, maskCache);
      if (sn) {
        adds.push({
          parentId,
          nextId,
          node: sn,
        });
        addedIds.add(sn.id);
        if (
          sn.type === NodeType.Element &&
          (sn.attributes.rr_scrollLeft || sn.attributes.rr_scrollTop)
        )
          this.addedScrolled.push(n);
        // P28: walked as blocked, serialized unblocked
        if (
          this.walkedBlocked.delete(n) &&
          sn.type === NodeType.Element &&
          sn.attributes.rr_width === undefined &&
          this.walkLifted(n, deadline !== Infinity)
        )
          partial = true;
      }
    }

    // P12: values captured in an earlier task, under the rules as the page is now (only tightens)
    if (this.heldAcrossTasks) {
      this.heldAcrossTasks = false;
      this.remaskHeld();
    }
    const payload = {
      texts: this.texts
        .map((text) => {
          const n = text.node;
          const parent = dom.parentNode(n);
          if (parent && (parent as Element).tagName === 'TEXTAREA') {
            // the node is being ignored as it isn't in the mirror, so shift mutation to attributes on parent textarea
            this.genTextAreaValueMutation(parent as HTMLTextAreaElement);
          }
          return {
            id: this.mirror.getId(n),
            value: text.value,
          };
        })
        // no need to include them on added elements, as they have just been serialized with up to date attribubtes
        .filter((text) => !addedIds.has(text.id))
        // text mutation's id was not in the mirror map means the target node has been removed
        .filter((text) => this.mirror.has(text.id)),
      attributes: this.attributes
        .map((attribute) => {
          const { attributes } = attribute;
          if (typeof attributes.style === 'string') {
            const diffAsStr = JSON.stringify(attribute.styleDiff);
            const unchangedAsStr = JSON.stringify(attribute._unchangedStyles);
            // check if the style diff is actually shorter than the regular string based mutation
            // (which was the whole point of #464 'compact style mutation').
            if (
              !this.styleMasked.has(attribute) &&
              !this.fullStyle.has(attribute) &&
              diffAsStr.length < attributes.style.length
            ) {
              // also: CSSOM fails badly when var() is present on shorthand properties, so only proceed with
              // the compact style mutation if these have all been accounted for
              if (
                (diffAsStr + unchangedAsStr).split('var(').length ===
                attributes.style.split('var(').length
              ) {
                attributes.style = attribute.styleDiff;
              }
            }
          }
          return {
            id: this.mirror.getId(attribute.node),
            attributes: attributes,
          };
        })
        // no need to include them on added elements, as they have just been serialized with up to date attribubtes
        .filter((attribute) => !addedIds.has(attribute.id))
        // attribute mutation's id was not in the mirror map means the target node has been removed
        .filter((attribute) => this.mirror.has(attribute.id)),
      removes: this.removes,
      adds,
    };
    // payload may be empty if the mutations happened in some blocked elements
    const empty =
      !payload.texts.length &&
      !payload.attributes.length &&
      !payload.removes.length &&
      !payload.adds.length;

    if (partial) {
      this.partEmitted = true; // P16: no new move in place in this batch
      // P12: what is emitted now leaves the buffer; the nodes not serialized yet stay, with what decides about them
      // (`droppedSet`, `removesSubTreeCache`, moves not done yet). A text or attribute change of a node not serialized
      // yet is not needed: the node is serialized as it is then.
      this.texts = [];
      this.textMap = new WeakMap();
      this.attributes = [];
      this.attributeMap = new WeakMap<Node, attributeCursor>();
      this.removes = [];
      // the moves this part took (serialized or dropped) are done; it goes over the pending ones only
      for (const m of rescan ? arrayFrom(this.movesPending) : movesTaken)
        if (this.movesPending.has(m) && !this.addedSet.has(m)) {
          this.movesPending.delete(m);
          this.movedEmitted.add(m);
        }
      this.scheduleContinuation();
      if (!empty) this.mutationCb(payload);
      return;
    }

    // the batch is complete: its state goes, even when nothing in it is emitted (a move left in `movedSet` would hide a
    // later move of the same node from `genAdds`)
    const scrolled = this.addedScrolled;
    this.resetBuffer();

    if (!empty) this.mutationCb(payload);
    if (scrolled.length) this.emitAddedScrolls(scrolled);
  };

  /** P14: the offsets of scrolled elements this batch added, as Scroll events after the batch (see `addedScrolled`). */
  private emitAddedScrolls(scrolled: Node[]) {
    if (!this.scrollCb) return;
    for (const n of scrolled) {
      const id = this.mirror.getId(n);
      if (id === -1 || !inDom(n)) continue; // removed meanwhile
      const el = n as Element;
      this.scrollCb({ id, x: el.scrollLeft, y: el.scrollTop });
    }
  }

  /**
   * P12, one step of the walk (`walkPending`, budgeted): below a node sent already (in the mirror), each node not
   * serialized yet is added again (`genAdds`, which walks its subtree); nodes in the mirror are passed through, not
   * added (the replay has them). Not below a blocked element.
   */
  private readdUnserialized(n: Node) {
    if (
      isBlockedForRecord(
        n,
        this.blockClass,
        this.blockSelector,
        this.unblockSelector,
        false,
      )
    )
      return;
    const visit = (c: Node, target?: Node) => {
      if (this.mirror.hasNode(c)) this.walkStack.push([c, undefined, true]);
      else this.genAdds(c, target);
    };
    dom.childNodes(n).forEach((c) => visit(c));
    if (hasShadowRoot(n))
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      dom.childNodes(dom.shadowRoot(n)!).forEach((c) => visit(c, n));
  }

  /** P28: the children the walk skipped as blocked. True when the walk is left to the next part. */
  private walkLifted(n: Node, canYield: boolean): boolean {
    const check = this.nextStormCheck;
    this.nextStormCheck = Infinity; // a checkout in mid-emit would drop what it serialized
    try {
      this.walkChildren(n);
      if (canYield && this.walkStack.length) return true;
      this.walkPendingUntil(Infinity);
      return false;
    } finally {
      this.nextStormCheck = check;
    }
  }

  /** P28: the replay has `n` as a blocked placeholder (a size, no content). */
  private isPlaceholder(n: Node) {
    const meta = this.mirror.getMeta(n);
    return (
      !!meta &&
      meta.type === NodeType.Element &&
      meta.attributes.rr_width !== undefined
    );
  }

  /** P28: a placeholder that is not blocked any more, once the callback's records are in: removed and added again. */
  private readdLifted() {
    for (const el of this.liftCandidates) {
      const parent = dom.parentNode(el);
      if (
        !parent ||
        !inDom(el) ||
        this.addedSet.has(el) ||
        this.movedSet.has(el) ||
        !this.mirror.hasNode(el) ||
        isBlockedForRecord(
          el,
          this.blockClass,
          this.blockSelector,
          this.unblockSelector,
          false,
        )
      )
        continue;
      const shadow = isShadowRoot(parent);
      this.removes.push({
        parentId: this.mirror.getId(shadow ? dom.host(parent) : parent),
        id: this.mirror.getId(el),
        isShadow: shadow && isNativeShadowDom(parent) ? true : undefined,
      });
      this.mapRemoves.push(el);
      this.genAdds(el, parent);
    }
    this.liftCandidates.clear();
  }

  /** The children (and shadow children) of a node `genAdds` took, unless it is blocked. */
  private walkChildren(n: Node) {
    // if this node is blocked `serializeNode` will turn it into a placeholder element
    // but we have to remove it's children otherwise they will be added as placeholders too
    if (
      isBlockedForRecord(
        n,
        this.blockClass,
        this.blockSelector,
        this.unblockSelector,
        false,
      )
    ) {
      // P28: walked in `emit` if unblocked before it is serialized
      this.walkedBlocked.add(n);
    } else {
      if (this.mutationStormManager.emitBudgetMs !== null) {
        // P12: walked later, under the budget (`walkPending`); pushed so they come off in document order
        if (hasShadowRoot(n)) {
          // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
          const shadow = arrayFrom(dom.childNodes(dom.shadowRoot(n)!));
          for (let i = shadow.length - 1; i >= 0; i--) {
            this.processedNodeManager.add(shadow[i], this);
            this.walkStack.push([shadow[i], n]);
          }
        }
        const children = dom.childNodes(n);
        for (let i = children.length - 1; i >= 0; i--)
          this.walkStack.push([children[i], undefined]);
        return;
      }
      dom.childNodes(n).forEach((childN) => this.genAdds(childN));
      if (hasShadowRoot(n)) {
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        dom.childNodes(dom.shadowRoot(n)!).forEach((childN) => {
          this.processedNodeManager.add(childN, this);
          this.genAdds(childN, n);
        });
      }
    }
  }

  /**
   * P12: walk the subtrees `genAdds` left, until `deadline`. Returns whether none is left. A node that left its subtree
   * meanwhile is walked where it is now: the walk reads the live DOM, as `emit` does.
   */
  private walkPending(deadline: number): boolean {
    // P9: the nodes a walk outside an observer callback adds count toward the coalescing rate too
    const before = this.callbackAdds;
    try {
      return this.walkPendingUntil(deadline);
    } finally {
      if (
        this.callbackDeadline === null &&
        this.mutationStormManager.coalesces &&
        this.callbackAdds > before
      )
        this.addRate.add(Date.now(), this.callbackAdds - before);
    }
  }

  private walkPendingUntil(deadline: number): boolean {
    let walked = 0;
    while (this.walkStack.length) {
      // a checkout replaces this batch: it is handled in the emit that follows, in this task
      if (this.stormed) {
        this.walkStack = [];
        return true;
      }
      if (deadline !== Infinity && (++walked & 63) === 0 && clock() >= deadline)
        return false;
      const [n, target, readd] = this.walkStack.pop()!;
      if (readd) this.readdUnserialized(n);
      else this.genAdds(n, target);
    }
    return true;
  }

  /**
   * P12: continue a sliced emit in a later task, once the page had its turn. P15: or after the next frame, for a batch
   * deferred to it (a continuation already scheduled is sooner, and it emits the batch).
   */
  private scheduleContinuation(nextFrame = false) {
    this.heldAcrossTasks = true;
    if (this.continuationScheduled) return;
    this.continuationScheduled = true;
    (nextFrame ? afterFrame : yieldToPage)(
      callbackWrapper(() => {
        this.continuationScheduled = false;
        this.frameDeferred = false;
        this.emit(); // nothing if a change in between already emitted the rest, or the buffer is locked or frozen
      }),
    );
  }

  /** Serialize an added node (not its children: each is an add of its own). */
  private serializeAdded(
    n: Node,
    cssCaptured: boolean,
    maskCache: ReturnType<typeof createMaskCache>,
    probe = false,
  ) {
    return serializeNodeWithId(n, {
      doc: this.doc,
      mirror: this.mirror,
      blockClass: this.blockClass,
      blockSelector: this.blockSelector,
      unblockSelector: this.unblockSelector,
      maskTextClass: this.maskTextClass,
      maskTextSelector: this.maskTextSelector,
      unmaskTextClass: this.unmaskTextClass,
      unmaskTextSelector: this.unmaskTextSelector,
      maskAllText: this.maskAllText,
      unmaskInputSelector: this.unmaskInputSelector,
      skipChild: true,
      newlyAddedElement: true,
      scrollPass: this.scrollPass,
      inlineStylesheet: this.inlineStylesheet,
      maskInputOptions: this.maskInputOptions,
      maskTextFn: this.maskTextFn,
      maskInputFn: this.maskInputFn,
      maskAttributeFn: this.maskAttributeFn,
      slimDOMOptions: this.slimDOMOptions,
      dataURLOptions: this.dataURLOptions,
      recordCanvas: probe ? false : this.recordCanvas,
      inlineImages: probe ? false : this.inlineImages,
      onSerialize: (currentN) => {
        // a probe's output is discarded (a kept move sends no `rr_*`): the size it read is not what the replay has
        if (!probe) this.blockedSizes?.trackSerialized(currentN);
        if (isSerializedIframe(currentN, this.mirror)) {
          this.iframeManager.addIframe(currentN as HTMLIFrameElement);
        }
        if (isSerializedStylesheet(currentN, this.mirror)) {
          this.stylesheetManager.trackLinkElement(currentN as HTMLLinkElement);
        }
        if (hasShadowRoot(n)) {
          // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
          this.shadowDomManager.addShadowRoot(dom.shadowRoot(n)!, this.doc);
        }
      },
      onIframeLoad: (iframe, childSn) => {
        // loaded after recording stopped (an iframe serialized by the last emit, at stop): nothing goes out
        if (this.detached) return;
        // a refused (blocked) iframe is not observed in any way
        if (this.iframeManager.attachIframe(iframe, childSn))
          this.shadowDomManager.observeAttachShadow(iframe);
      },
      onStylesheetLoad: (link, childSn) => {
        if (this.detached) return;
        this.stylesheetManager.attachLinkElement(link, childSn);
      },
      cssCaptured,
      maskCache,
    });
  }

  /**
   * P16: whether the removal of `n` from `parent` may be half of a move within the parent (decided when the batch is
   * emitted, `decideInPlace`). Not in a batch a snapshot pass holds or one emitted in parts, nor where the replay of a
   * kept subtree could differ from a new one: shadow roots, `<style>` and `<link>` (the replay rewrites their
   * serialized form), `<iframe>` (its document is attached separately), positional or relational selectors.
   */
  private inPlaceEligible(n: Node, parent: Node): boolean {
    if (
      !this.mutationStormManager.movesInPlace ||
      this.locked ||
      this.partEmitted ||
      this.movedEmitted.size > 0 ||
      n.nodeType !== Node.ELEMENT_NODE ||
      isShadowRoot(parent) ||
      hasShadowRoot(n)
    )
      return false;
    const tag = (n as Element).tagName;
    if (tag === 'STYLE' || tag === 'LINK' || tag === 'IFRAME') return false;
    // a rule whose match depends on state (`:focus-within`, `:hover`, ...) or cannot be read changes what is masked
    // below an element without any attribute change
    if (this.rules().all) return false;
    if (this.positionalSelectors === null)
      this.positionalSelectors = hasNonLocalSelectors([
        this.blockSelector,
        this.unblockSelector,
        this.maskTextSelector,
        this.unmaskTextSelector,
        this.unmaskInputSelector,
      ]);
    if (this.positionalSelectors) return false;
    return this.inPlaceParent(parent);
  }

  /** P16: a parent a move in place may be under: in this document, not in a shadow tree or a detached one. */
  private inPlaceParent(parent: Node): boolean {
    return !isShadowRoot(parent) && parent.getRootNode() === this.doc;
  }

  private rules(): RuleReferences {
    return (this.ruleRefs ||= ruleReferences(
      [
        this.blockSelector,
        this.unblockSelector,
        this.maskTextSelector,
        this.unmaskTextSelector,
        this.unmaskInputSelector,
      ],
      [this.blockClass, this.maskTextClass, this.unmaskTextClass],
    ));
  }

  /**
   * P16: the attributes of `n` whose serialized value now differs from what was sent (not the `rr_` ones, taken at
   * serialization: scroll offsets, sizes, media state).
   */
  private attributesChanged(
    sent: serializedNodeWithId,
    now: serializedNodeWithId,
  ): string[] {
    if (sent.type !== NodeType.Element || now.type !== NodeType.Element)
      return [];
    const a = sent.attributes;
    const b = now.attributes;
    const out: string[] = [];
    for (const name of new Set(Object.keys(a).concat(Object.keys(b))))
      if (!name.startsWith('rr_') && a[name] !== b[name]) out.push(name);
    return out;
  }

  /**
   * P16: whether the replay can keep `n` and its subtree as it has them: the same kind of node, blocked or not as it
   * was, and no change since the last full snapshot to an attribute a block or mask rule reads, on `n` or on any
   * element of its parent chains (`ruleTouched`, raw values: a masked value can hide a change). With a text or input
   * masking function, which may read anything, `n` must serialize exactly as it was sent.
   */
  private keepsAsSent(
    n: Node,
    sent: serializedNodeWithId,
    now: serializedNodeWithId,
    chains: Node[],
  ) {
    if (sent.type !== NodeType.Element || now.type !== NodeType.Element)
      return false;
    if (
      sent.tagName !== now.tagName ||
      !!sent.isSVG !== !!now.isSVG ||
      !!sent.needBlock !== !!now.needBlock
    )
      return false;
    const touched = this.mutationStormManager.ruleTouched;
    if (touched.has(n)) return false;
    for (const start of chains)
      for (let a: Node | null = start; a; a = dom.parentNode(a))
        if (touched.has(a)) return false;
    if (
      (this.maskTextFn || this.maskInputFn) &&
      this.attributesChanged(sent, now).length
    )
      return false;
    return true;
  }

  /**
   * P16: a kept element's attributes as an ordinary move would send them: those whose serialized value differs from
   * what was sent, set again (a masking function may redact a value now, or an attribute changed since).
   */
  private syncAttributes(
    n: Node,
    sent: serializedNodeWithId,
    now: serializedNodeWithId,
  ) {
    if (now.type !== NodeType.Element) return;
    const names = this.attributesChanged(sent, now);
    if (!names.length) return;
    let item = this.attributeMap.get(n);
    if (!item) {
      item = {
        node: n,
        attributes: {},
        styleDiff: {},
        _unchangedStyles: {},
      };
      this.attributes.push(item);
      this.attributeMap.set(n, item);
    }
    for (const name of names) {
      const v = now.attributes[name];
      item.attributes[name] = v === undefined || v === null ? null : String(v);
      // P24: the `value` of a field the snapshot resolves from the live value (the input rules alone) is form state
      // (as the snapshot decides it: `isValueField`); a checkable's or button's `value` attribute keeps the attribute rule
      if (name === 'value') {
        const type = now.attributes.type;
        if (
          (now.tagName === 'textarea' ||
            now.tagName === 'select' ||
            (now.tagName === 'input' &&
              type !== 'radio' &&
              type !== 'checkbox' &&
              type !== 'submit' &&
              type !== 'button')) &&
          typeof v === 'string'
        )
          this.formStateValue.add(item);
        else this.formStateValue.delete(item);
      }
    }
  }

  /**
   * P16, a move to another parent: whether everything under `n` is masked and blocked the same under both parents. With
   * no selector relating an element to its ancestors, an element's state is its own rules' or, without one, its
   * parent chain's: the same for both chains when each parent is neither blocked nor under a blocked element, masks text
   * alike, and is alike under the input unmask rule.
   */
  private sameContext(from: Node, to: Node): boolean {
    // (never asked with a combinator or an unreadable rule: `genAdds` keeps such a move ordinary)
    for (const p of [from, to])
      if (
        isBlockedForRecord(
          p,
          this.blockClass,
          this.blockSelector,
          this.unblockSelector,
          true,
        )
      )
        return false;
    const masks = (p: Node) =>
      needMaskingText(
        p,
        this.maskTextClass,
        this.maskTextSelector,
        this.unmaskTextClass,
        this.unmaskTextSelector,
        this.maskAllText,
      );
    if (masks(from) !== masks(to)) return false;
    const unmaskInput = this.unmaskInputSelector;
    if (unmaskInput) {
      const under = (p: Node) =>
        p.nodeType === Node.ELEMENT_NODE &&
        !!(p as Element).closest(unmaskInput);
      if (under(from) !== under(to)) return false;
    }
    return (from as Element).namespaceURI === (to as Element).namespaceURI;
  }

  /**
   * P16: decide the moves in place of this batch against the live DOM, before the mirror forgets the removed subtrees.
   * A move stays one only if the node is still under the parent it was added to, that parent and its ancestors are
   * neither added, moved nor removed in the batch (a move in place of an ancestor is fine: its subtree is kept as well)
   * and the parent is not blocked; a move to another parent also needs the parent it left in the page and alike
   * (`sameContext`); and the replay can keep the node as it has it (`keepsAsSent`). The others are demoted to an
   * ordinary move. Returns, for each move kept, what was sent for it (the add then makes the replayer reuse the node),
   * kept for the later parts of the emit until a record comes in (`inPlaceDecided`).
   */
  private decideInPlace(): Map<Node, serializedNodeWithId> {
    const kept = new Map<Node, serializedNodeWithId>();
    const maskCache = createMaskCache();
    const dropped = new Set<removedNodeMutation>();
    const syncs: Array<[Node, serializedNodeWithId, serializedNodeWithId]> = [];
    for (const [n, move] of arrayFrom(this.inPlaceMoves)) {
      let ok =
        this.movedSet.has(n) &&
        dom.parentNode(n) === move.parent &&
        inDom(move.parent) &&
        this.mirror.hasNode(n) &&
        this.mirror.hasNode(move.parent);
      // another parent: the one it left still in the page (its context is read live), and alike
      if (ok && move.from !== move.parent)
        ok =
          inDom(move.from) &&
          !this.removesSubTreeCache.has(move.from) &&
          this.sameContext(move.from, move.parent);
      for (let a: Node | null = move.parent; ok && a; a = dom.parentNode(a))
        if (
          ((this.addedSet.has(a) || this.movedSet.has(a)) &&
            !this.inPlaceMoves.has(a)) ||
          this.droppedSet.has(a) ||
          this.removesSubTreeCache.has(a)
        )
          ok = false;
      if (
        ok &&
        isBlockedForRecord(
          move.parent,
          this.blockClass,
          this.blockSelector,
          this.unblockSelector,
          true,
        )
      )
        ok = false;
      // what a detach resets in the browser (a frame reloads, media pauses) is re-sent only by an ordinary move
      if (
        ok &&
        ((n as Element).matches(DETACH_RESETS) ||
          (n as Element).querySelector(DETACH_RESETS) !== null)
      )
        ok = false;
      if (ok) {
        const sent = this.mirror.getMeta(n);
        // a probe: no canvas or image encoding (`rr_` values are neither compared nor sent)
        const sn = this.serializeAdded(n, false, maskCache, true);
        if (
          sent &&
          sn &&
          !this.keepsAsSent(n, sent, sn, [move.parent, move.from])
        )
          ok = false;
        // the probe replaced what the mirror holds for it: what was sent stays (the replay has it), demoted or not
        if (sent) this.mirror.add(n, sent);
        ok = ok && !!sn && !!sent;
        if (ok && sent && sn) {
          syncs.push([n, sent, sn]);
          // the add carries what the replay has, so that it reuses the node (`isNodeMetaEqual` on what it stored);
          // its attributes are then set as they serialize now (`syncAttributes`)
          // the element alone: what a snapshot stored for it holds its serialized subtree (not compared, not sent)
          kept.set(
            n,
            sent.type === NodeType.Element && sent.childNodes.length
              ? { ...sent, childNodes: [] }
              : sent,
          );
        }
      }
      if (!ok) this.demoteInPlace(n);
    }
    // a move kept under an ancestor whose own move was demoted after it was decided: the replay removes that ancestor
    // with its subtree, so this one is an ordinary move too
    for (let changed = true; changed; ) {
      changed = false;
      for (const n of arrayFrom(kept.keys()))
        for (let a = dom.parentNode(n); a; a = dom.parentNode(a))
          if ((this.movedSet.has(a) || this.addedSet.has(a)) && !kept.has(a)) {
            kept.delete(n);
            this.demoteInPlace(n);
            changed = true;
            break;
          }
    }
    for (const [n, sent, sn] of syncs)
      if (kept.has(n)) this.syncAttributes(n, sent, sn);
    for (const n of arrayFrom(kept.keys())) {
      const move = this.inPlaceMoves.get(n);
      if (move && !move.dropped) {
        move.dropped = true;
        dropped.add(move.entry);
      }
    }
    if (dropped.size) {
      // the replay keeps the node where it is until its add moves it
      this.removes = this.removes.filter((r) => !dropped.has(r));
      this.mapRemoves = this.mapRemoves.filter(
        (m) => !this.inPlaceMoves.get(m)?.dropped,
      );
    }
    return kept;
  }

  /** P16: make a move in place an ordinary move again: its removal, and its subtree added again with new ids. */
  private demoteInPlace(n: Node) {
    const move = this.inPlaceMoves.get(n);
    if (!move) return;
    this.inPlaceMoves.delete(n);
    if (move.dropped) {
      this.removes.push(move.entry);
      this.mapRemoves.push(n);
    }
    processRemoves(n, this.removesSubTreeCache);
    this.walkChildren(n);
  }

  private genTextAreaValueMutation = (textarea: HTMLTextAreaElement) => {
    let item = this.attributeMap.get(textarea);
    if (!item) {
      item = {
        node: textarea,
        attributes: {},
        styleDiff: {},
        _unchangedStyles: {},
      };
      this.attributes.push(item);
      this.attributeMap.set(textarea, item);
    }
    const value = arrayFrom(
      dom.childNodes(textarea),
      (cn) => dom.textContent(cn) || '',
    ).join('');
    item.attributes.value = resolveInputValue({
      element: textarea,
      maskInputOptions: this.maskInputOptions,
      tagName: textarea.tagName,
      type: getInputType(textarea),
      value,
      maskInputFn: this.maskInputFn,
      unmaskInputSelector: this.unmaskInputSelector,
      inMaskRegion: () => this.inMaskRegion(textarea),
    });
    this.formStateValue.add(item);
    if (this.mayHold()) this.setRawAttribute(item, 'value', value);
  };

  private inMaskRegion(el: Node): boolean {
    return needMaskingRegion(
      el,
      this.maskTextClass,
      this.maskTextSelector,
      this.unmaskTextClass,
      this.unmaskTextSelector,
    );
  }

  private masksSelection(option: HTMLElement): boolean {
    return shouldMaskOptionSelection({
      option,
      maskInputOptions: this.maskInputOptions,
      unmaskInputSelector: this.unmaskInputSelector,
      inMaskRegion: () => this.inMaskRegion(option),
    });
  }

  /** Whether what is captured now may be emitted in a later task (and re-masked then: `remaskHeld`). */
  private mayHold(): boolean {
    return (
      this.locked ||
      this.mutationStormManager.emitBudgetMs !== null ||
      this.mutationStormManager.coalesces
    );
  }

  private setRawAttribute(
    item: attributeCursor,
    name: string,
    value: string | null,
  ) {
    let raw = this.rawAttributes.get(item);
    if (!raw) this.rawAttributes.set(item, (raw = {}));
    raw[name] = value;
  }

  private processMutation = (m: mutationRecord) => {
    if (this.locked) this.lockedChanged = true;
    if (isIgnored(m.target, this.mirror, this.slimDOMOptions)) {
      return;
    }
    switch (m.type) {
      case 'characterData': {
        if (this.locked) this.lockedTargets.add(m.target);
        const value = dom.textContent(m.target);

        if (
          !isBlockedForRecord(
            m.target,
            this.blockClass,
            this.blockSelector,
            this.unblockSelector,
            false,
          ) &&
          value !== m.oldValue
        ) {
          const item: textCursor = {
            value:
              needMaskingText(
                m.target,
                this.maskTextClass,
                this.maskTextSelector,
                this.unmaskTextClass,
                this.unmaskTextSelector,
                this.maskAllText,
              ) && value
                ? this.maskTextFn
                  ? this.maskTextFn(value, closestElementOfNode(m.target))
                  : value.replace(/[\S]/g, '*')
                : value,
            node: m.target,
          };
          // one entry per node: the value is the live one, so the records of a node all say the same
          const known = this.textMap.get(m.target);
          if (known) {
            known.value = item.value;
            if (this.mayHold()) this.rawTexts.set(known, value);
          } else {
            this.textMap.set(m.target, item);
            this.texts.push(item);
            if (this.mayHold()) this.rawTexts.set(item, value);
          }
        }
        break;
      }
      case 'attributes': {
        if (this.locked) this.lockedTargets.add(m.target);
        // P16: a change a block or mask rule reads (raw values; the first record of an attribute has its old value)
        const moves = this.mutationStormManager.movesInPlace;
        if (
          m.attributeName &&
          (moves || this.isPlaceholder(m.target)) &&
          ruleReadsChange(
            this.rules(),
            m.attributeName,
            m.oldValue,
            (m.target as Element).getAttribute(m.attributeName),
          )
        ) {
          if (moves) this.mutationStormManager.ruleTouched.add(m.target);
          // P28: it may have stopped being blocked (an iframe: P4/P7)
          if (
            this.isPlaceholder(m.target) &&
            getValidTagName(m.target as HTMLElement) !== 'iframe'
          )
            this.liftCandidates.add(m.target as Element);
        }
        const target = m.target as HTMLElement;
        const tagNameLower = getValidTagName(target);
        let attributeName = m.attributeName as string;
        let value = (m.target as HTMLElement).getAttribute(attributeName);
        let rawValue = value;

        if (attributeName === 'value' && tagNameLower === 'option') {
          // an option's value follows its select, as in the snapshot (one rule: `shouldMaskOptionSelection`)
          if (value && this.masksSelection(target)) value = MASKED_CHOICE;
        } else if (attributeName === 'value') {
          const type = getInputType(target);

          value = resolveInputValue({
            element: target,
            maskInputOptions: this.maskInputOptions,
            tagName: tagNameLower,
            type,
            value,
            maskInputFn: this.maskInputFn,
            unmaskInputSelector: this.unmaskInputSelector,
            // only a field has a region (a `<progress value>` in a mask region is not a secret)
            inMaskRegion: FIELD_TAGS.has(tagNameLower)
              ? () => this.inMaskRegion(target)
              : undefined,
          });
        }
        if (
          attributeName === 'selected' &&
          tagNameLower === 'option' &&
          this.masksSelection(target)
        ) {
          // the choice of a masked select is its value
          return;
        }
        if (
          isBlockedForRecord(
            m.target,
            this.blockClass,
            this.blockSelector,
            this.unblockSelector,
            false,
          ) ||
          value === m.oldValue
        ) {
          // The change itself is not recorded, but it may be the one that blocks an iframe (or its container).
          this.iframeManager.releaseBlockedIframes(m.target);
          return;
        }

        if (
          tagNameLower === 'iframe' &&
          (attributeName === 'srcdoc' || attributeName === 'src') &&
          canSeeIntoSrcdoc(target as HTMLIFrameElement)
        ) {
          // we record its document instead, with blocking and masking applied
          // the browser ignores src next to srcdoc, but replay would load it
          return;
        }
        if (
          tagNameLower === 'iframe' &&
          attributeName === 'srcdoc' &&
          value === null &&
          target.hasAttribute('src') &&
          contentDocumentOf(target as HTMLIFrameElement)
        ) {
          // the browser loads src now, which we left out until here (as the attribute, like any other `src`: the
          // absolute URL, `keepIframeSrcFn` and `maskAttributeFn` (P19) all follow from it below)
          attributeName = 'src';
          value = rawValue = target.getAttribute('src');
        }

        let item = this.attributeMap.get(m.target);
        // P19: the name the attribute is transformed and masked under: an iframe `src` kept as `rr_src` is still
        // `src` to `maskAttributeFn`, with the absolute URL, as in the snapshot
        const transformName = toLowerCase(attributeName);
        if (
          tagNameLower === 'iframe' &&
          attributeName === 'src' &&
          // `keepIframeSrcFn` sees the absolute, unmasked URL, as in the snapshot
          !this.keepIframeSrcFn(
            transformAttributePlain(
              this.doc,
              tagNameLower,
              'src',
              value,
            ) as string,
          )
        ) {
          if (!contentDocumentOf(target as HTMLIFrameElement)) {
            // we can't record it directly as we can't see into it
            // preserve the src attribute so a decision can be taken at replay time
            attributeName = 'rr_src';
          } else {
            return;
          }
        }
        // not for an attribute that is never recorded (P27 `srcdoc`): no empty entry
        const ignored = ignoreAttribute(tagNameLower, attributeName, value);
        if (!item && !ignored) {
          item = {
            node: m.target,
            attributes: {},
            styleDiff: {},
            _unchangedStyles: {},
          };
          this.attributes.push(item);
          this.attributeMap.set(m.target, item);
        }

        // Keep this property on inputs that used to be password inputs
        // This is used to ensure we do not unmask value when using e.g. a "Show password" type button
        if (
          attributeName === 'type' &&
          tagNameLower === 'input' &&
          (m.oldValue || '').toLowerCase() === 'password'
        ) {
          target.setAttribute('data-rr-is-password', 'true');
        }

        if (item && !ignored) {
          // The records of one element's `style` in one callback all read the live attribute and `style`, so they have
          // one answer: it is computed for the first (a theme change sets hundreds of properties one by one, and a
          // string transform and a diff per record is quadratic).
          if (attributeName === 'style' && this.locked)
            this.fullStyle.add(item);
          const style =
            attributeName === 'style' ? this.styleState.get(item) : undefined;
          if (style && style.call === this.styleCall) break;
          // overwrite attribute if the mutations was triggered in same time
          const plainValue = transformAttributePlain(
            this.doc,
            tagNameLower,
            transformName,
            value,
          );
          const maskedValue = maskTransformed(
            this.maskAttributeFn,
            transformName,
            plainValue,
            target,
          );
          item.attributes[attributeName] = maskedValue;
          if (attributeName === 'value') this.formStateValue.delete(item); // an author attribute now
          if (this.mayHold())
            this.setRawAttribute(item, attributeName, rawValue);
          // P19: `maskAttributeFn` saw the style string (URLs absolutified); the compact diff below is built from the
          // live CSSOM values it never saw, so a style the function changed is sent as that string
          if (attributeName === 'style' && maskedValue !== plainValue)
            this.styleMasked.add(item);
          if (attributeName === 'style') {
            // the diff is from the value the batch started with (the first old value), to the one it ends with
            const state = style || { base: m.oldValue, call: 0 };
            state.call = this.styleCall;
            this.styleState.set(item, state);
            item.styleDiff = {};
            item._unchangedStyles = {};
            const old = this.doc.createElement('span');
            if (state.base) {
              old.style.cssText = state.base;
            }
            for (const pname of arrayFrom(target.style)) {
              const newValue = target.style.getPropertyValue(pname);
              const newPriority = target.style.getPropertyPriority(pname);
              if (
                newValue !== old.style.getPropertyValue(pname) ||
                newPriority !== old.style.getPropertyPriority(pname)
              ) {
                // the value as the author wrote it (a relative `url()` too, as in the `style` attribute string)
                const recorded = newValue.includes('url(')
                  ? absolutifyURLs(newValue, this.doc.baseURI)
                  : newValue;
                if (newPriority === '') {
                  item.styleDiff[pname] = recorded;
                } else {
                  item.styleDiff[pname] = [recorded, newPriority];
                }
              } else {
                // for checking
                item._unchangedStyles[pname] = [newValue, newPriority];
              }
            }
            for (const pname of arrayFrom(old.style)) {
              if (target.style.getPropertyValue(pname) === '') {
                // "if not set, returns the empty string"
                item.styleDiff[pname] = false; // delete
              }
            }
          } else if (attributeName === 'open' && tagNameLower === 'dialog') {
            if (target.matches('dialog:modal')) {
              item.attributes['rr_open_mode'] = 'modal';
            } else {
              item.attributes['rr_open_mode'] = 'non-modal';
            }
          }
        }
        break;
      }
      case 'childList': {
        if (this.locked) {
          m.addedNodes.forEach((n) => this.lockedTargets.add(n));
          this.lockedParents.add(m.target);
        }
        /**
         * Parent is blocked, ignore all child mutations
         */
        if (
          isBlockedForRecord(
            m.target,
            this.blockClass,
            this.blockSelector,
            this.unblockSelector,
            true,
          )
        )
          return;

        if ((m.target as Element).tagName === 'TEXTAREA') {
          // children would be ignored in genAdds as they aren't in the mirror
          this.genTextAreaValueMutation(m.target as HTMLTextAreaElement);
          return; // any removedNodes won't have been in mirror either
        }

        m.addedNodes.forEach((n) => this.genAdds(n, m.target));
        m.removedNodes.forEach((n) => {
          if (!inDom(n)) {
            this.shadowDomManager.removeShadowRootsIn(n);
          }
          const nodeId = this.mirror.getId(n);
          const parentId = isShadowRoot(m.target)
            ? this.mirror.getId(dom.host(m.target))
            : this.mirror.getId(m.target);
          if (
            isBlockedForRecord(
              m.target,
              this.blockClass,
              this.blockSelector,
              this.unblockSelector,
              false,
            ) ||
            isIgnored(n, this.mirror, this.slimDOMOptions) ||
            !isSerialized(n, this.mirror)
          ) {
            return;
          }
          // removed node has not been serialized yet, just remove it from the Set
          if (this.addedSet.has(n)) {
            // P12: serialized and pending (a move left by a partial emit): its pending descendants go with it
            if (this.mutationStormManager.emitBudgetMs !== null)
              this.pendingTakenByRemoval = true;
            deepDelete(this.addedSet, n);
            this.droppedSet.add(n);
          } else if (this.addedSet.has(m.target) && nodeId === -1) {
            /**
             * If target was newly added and removed child node was
             * not serialized, it means the child node has been removed
             * before callback fired, so we can ignore it because
             * newly added node will be serialized without child nodes.
             * TODO: verify this
             */
          } else if (isAncestorRemoved(m.target, this.mirror)) {
            /**
             * If parent id was not in the mirror map any more, it
             * means the parent node has already been removed. So
             * the node is also removed which we do not need to track
             * and replay.
             */
          } else if (
            this.movedSet.has(n) &&
            this.movedMap[moveKey(nodeId, parentId)] &&
            // P12: not when an earlier part emitted that move: the replay has it there, so it must be removed
            !this.movedEmitted.has(n)
          ) {
            deepDelete(this.movedSet, n);
            deepDelete(this.movesPending, n);
            deepDelete(this.movesUnseeded, n);
            // P16: a move in place removed again: its first removal stands (it is still in `removes`)
            const move = this.inPlaceMoves.get(n);
            if (move) {
              this.inPlaceMoves.delete(n);
              if (move.dropped) this.removes.push(move.entry);
              processRemoves(n, this.removesSubTreeCache);
            }
          } else {
            const entry: removedNodeMutation = {
              parentId,
              id: nodeId,
              isShadow:
                isShadowRoot(m.target) && isNativeShadowDom(m.target)
                  ? true
                  : undefined,
            };
            this.removes.push(entry);
            // P16: maybe half of a move within the parent: its subtree is cached at the end of the callback, unless
            // it is added back under the same parent before then
            if (this.inPlaceEligible(n, m.target))
              this.inPlaceRemoved.set(n, {
                parent: m.target,
                from: m.target,
                entry,
              });
            else processRemoves(n, this.removesSubTreeCache);
          }
          this.mapRemoves.push(n);
        });
        break;
      }
      default:
        break;
    }
  };

  /**
   * Make sure you check if `n`'s parent is blocked before calling this function
   * */
  private genAdds = (n: Node, target?: Node) => {
    // a checkout replaces this batch: walking further is wasted work
    if (this.stormed) return;
    // this node was already recorded in other buffer, ignore it
    if (this.processedNodeManager.inOtherBuffer(n, this)) return;

    // P12: moved again after an earlier part emitted its move: a new move, added again in its new place
    if (this.movedEmitted.delete(n)) this.movedSet.delete(n); // (not pending)
    // P12: a pending node (not serialized yet) added again, live, out of a subtree whose removal cached it (an earlier
    // part sent that subtree's root, then the page moved it): what is under it is not removed. Unsliced, a removed
    // subtree is either all serialized or dropped whole, so this never happens.
    if (
      this.mutationStormManager.emitBudgetMs !== null &&
      this.removesSubTreeCache.has(n) &&
      !this.mirror.hasNode(n)
    )
      deepDelete(this.removesSubTreeCache, n);
    // if n is added to set, there is no need to travel it and its' children again
    if (this.addedSet.has(n)) return;
    if (this.movedSet.has(n)) {
      // P12: a node sent by an earlier part can have descendants not serialized yet, which a removal meanwhile took
      // out of `addedSet` (moved under a pending node that was then removed): walked again, they are added again
      if (this.pendingTakenByRemoval) this.walkStack.push([n, undefined, true]);
      return;
    }

    if (this.mirror.hasNode(n)) {
      if (isIgnored(n, this.mirror, this.slimDOMOptions)) {
        return;
      }
      this.movedSet.add(n);
      this.movesPending.add(n);
      this.movesUnseeded.add(n);
      let targetId: number | null = null;
      if (target && this.mirror.hasNode(target)) {
        targetId = this.mirror.getId(target);
      }
      if (targetId && targetId !== -1) {
        this.movedMap[moveKey(this.mirror.getId(n), targetId)] = true;
      }
      // P16: back under the parent it left in this callback: one add for it, its subtree is not walked
      const removed = this.inPlaceRemoved.get(n);
      if (
        removed &&
        target &&
        (removed.from === target ||
          (this.inPlaceParent(target) &&
            !this.rules().combinators &&
            !this.rules().all &&
            // a text or input masking function may read the ancestors
            !this.maskTextFn &&
            !this.maskInputFn))
      ) {
        this.inPlaceRemoved.delete(n);
        removed.parent = target;
        this.inPlaceMoves.set(n, removed);
        this.callbackAdds++;
        return;
      }
    } else {
      this.addedSet.add(n);
      this.droppedSet.delete(n);
    }
    this.callbackAdds++;
    const added = this.addedSet.size + this.movedSet.size;
    if (!this.locked && !this.unbudgeted && added >= this.nextStormCheck) {
      // Early storm check, before the removals of this callback are known: the page estimate ignores them, so it is
      // larger than the final one and this never fires where `checkStorm` would not. Re-checked every 1000 nodes.
      this.nextStormCheck = added + 1000;
      if (
        this.mutationStormManager.shouldSnapshot(
          added,
          this.recordedNodes() + this.addedSet.size,
        )
      ) {
        this.stormed = true;
        return;
      }
    }

    this.walkChildren(n);
  };
}

/**
 * Some utils to handle the mutation observer DOM records.
 * It should be more clear to extend the native data structure
 * like Set and Map, but currently Typescript does not support
 * that.
 */
function deepDelete(addsSet: Set<Node>, n: Node) {
  addsSet.delete(n);
  dom.childNodes(n).forEach((childN) => deepDelete(addsSet, childN));
}

function processRemoves(n: Node, cache: Set<Node>) {
  const queue = [n];

  while (queue.length) {
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const next = queue.pop()!;
    if (cache.has(next)) continue;
    cache.add(next);
    dom.childNodes(next).forEach((n) => queue.push(n));
  }

  return;
}

function isSelfOrAncestorInSet(set: Set<Node>, n: Node): boolean {
  if (set.size === 0) return false;
  return _isSelfOrAncestorInSet(set, n);
}

function _isSelfOrAncestorInSet(set: Set<Node>, n: Node): boolean {
  if (set.has(n)) {
    return true;
  }
  const parent = dom.parentNode(n);
  if (!parent) {
    return false;
  }
  return _isSelfOrAncestorInSet(set, parent);
}
