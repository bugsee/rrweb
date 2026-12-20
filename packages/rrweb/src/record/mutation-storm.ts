import type { MutationStormOptions } from '../types';
import type MutationBuffer from './mutation';

/**
 * Bugsee (P9): bounds what a mutation storm costs the page. One per recording, shared by every mutation buffer
 * (document, shadow roots, same-origin iframes). Off unless `record({ mutationStorm })` is given.
 *
 * Storm snapshot: a batch that adds about as many nodes as the page will hold afterwards is cheaper to record as a fresh
 * full snapshot (a checkout) than as a mutation: a snapshot node costs ~0.73x the time and ~0.67x the bytes of an added
 * node (#477, #481). The buffer drops the batch before serializing anything and asks for one checkout, which reads the
 * live DOM through the same serializer and masking as every snapshot, so the replay is exact by construction.
 *
 * Coalescing: while nodes are being added faster than `nodesPerSecond`, a buffer emits once per `windowMs` instead of
 * once per observer callback. Nodes added and removed within one window are never serialized. The first callback of a
 * burst is emitted at once (the rate is measured BEFORE it), so a single large change keeps its exact timing.
 */
export class MutationStormManager {
  public readonly snapshotRatio: number;
  public readonly snapshotMinNodes: number;
  public readonly coalesceNodesPerSecond: number;
  public readonly coalesceWindowMs: number;
  private readonly snapshotMinIntervalMs: number;
  private readonly snapshotEnabled: boolean;
  private readonly coalesceEnabled: boolean;
  private lastStormSnapshotAt = -Infinity;
  private takeFullSnapshot: ((isCheckout?: boolean) => void) | null = null;
  private isDocBlocked: (doc: Document) => boolean = () => false;
  /** The buffer that holds `n` as added or moved and has not sent it yet, if any (wired by `bind`). */
  public holderOf: (n: Node) => MutationBuffer | undefined = () => undefined;
  /** P12: the main-thread time one mutation emit may take before it emits what it has and yields (null: no limit). */
  public readonly emitBudgetMs: number | null;
  /** P15: a sliced batch adding or moving at least this many nodes is serialized after the next frame (Infinity: off). */
  public readonly afterFrameMinNodes: number;
  /** P16: moves within one parent are recorded as one add of the moved element (`record({ moveInPlace })`). */
  public readonly movesInPlace: boolean;
  /**
   * P16: elements with a change to an attribute a block or mask rule reads since the last full snapshot: what was sent
   * for them and their subtrees may differ from what they serialize to now, so none of them is kept in place. Shared by
   * every buffer; a full snapshot serializes everything again (`lock` clears it).
   */
  public ruleTouched = new WeakSet<Node>();

  constructor(
    options: MutationStormOptions | undefined,
    emitBudgetMs: number | null = null,
    afterFrameMinNodes: number | null = null,
    movesInPlace = false,
  ) {
    this.emitBudgetMs = emitBudgetMs;
    this.movesInPlace = movesInPlace;
    this.afterFrameMinNodes =
      emitBudgetMs !== null && afterFrameMinNodes !== null
        ? Math.max(1, afterFrameMinNodes)
        : Infinity;
    const snapshot = options ? options.snapshot ?? {} : false;
    const coalesce = options ? options.coalesce ?? {} : false;
    this.snapshotEnabled = snapshot !== false;
    this.coalesceEnabled = coalesce !== false;
    const s = snapshot || {};
    const c = coalesce || {};
    this.snapshotRatio = s.ratio ?? 0.75;
    // Infinity when off: a buffer then never even reads the mirror size
    this.snapshotMinNodes = this.snapshotEnabled
      ? s.minNodes ?? 5000
      : Infinity;
    this.snapshotMinIntervalMs = s.minIntervalMs ?? 5000;
    this.coalesceNodesPerSecond = c.nodesPerSecond ?? 10000;
    this.coalesceWindowMs = c.windowMs ?? 150;
  }

  /** Wired by `record()` once its `takeFullSnapshot` and iframe manager exist. */
  public bind(
    takeFullSnapshot: (isCheckout?: boolean) => void,
    isDocBlocked: (doc: Document) => boolean,
    holderOf?: (n: Node) => MutationBuffer | undefined,
  ) {
    this.takeFullSnapshot = takeFullSnapshot;
    this.isDocBlocked = isDocBlocked;
    if (holderOf) this.holderOf = holderOf;
  }

  /**
   * Set when the recording stops (P17): no checkout is taken from then on, so no batch is replaced by one. A batch held
   * by a sliced snapshot that stop completes, or walked late in the final emits, is emitted as mutations.
   */
  public stopping = false;

  public get coalesces(): boolean {
    return this.coalesceEnabled;
  }

  /**
   * Whether a batch of `added` nodes (added or moved), on a page estimated to hold `pageAfter` nodes once it is applied,
   * is replaced by a checkout. Rate-limited: within `minIntervalMs` of the last storm snapshot the batch is emitted.
   */
  public shouldSnapshot(added: number, pageAfter: number): boolean {
    return (
      this.snapshotEnabled &&
      !this.stopping &&
      this.takeFullSnapshot !== null &&
      added >= this.snapshotMinNodes &&
      added >= this.snapshotRatio * pageAfter &&
      Date.now() - this.lastStormSnapshotAt >= this.snapshotMinIntervalMs
    );
  }

  /**
   * Take the checkout that replaces a dropped batch of `doc`. A blocked iframe document records nothing, so its storm
   * does not cost the page a snapshot either.
   */
  public snapshot(doc: Document) {
    if (!this.takeFullSnapshot || this.isDocBlocked(doc)) return;
    this.lastStormSnapshotAt = Date.now();
    this.takeFullSnapshot(true);
  }
}

/**
 * Nodes added per second, estimated over a sliding second (two fixed one-second buckets, the previous one weighted by
 * how much of it is still inside the window).
 */
export class AddRate {
  private bucketStart = 0;
  private current = 0;
  private previous = 0;

  public rate(now: number): number {
    this.roll(now);
    const elapsed = (now - this.bucketStart) / 1000;
    return this.current + this.previous * (1 - elapsed);
  }

  public add(now: number, count: number) {
    this.roll(now);
    this.current += count;
  }

  private roll(now: number) {
    const elapsed = now - this.bucketStart;
    if (elapsed < 1000) return;
    this.previous = elapsed < 2000 ? this.current : 0;
    this.current = 0;
    this.bucketStart = elapsed < 2000 ? this.bucketStart + 1000 : now;
  }
}
