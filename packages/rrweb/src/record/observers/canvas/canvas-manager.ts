import {
  untaintedRequestAnimationFrame,
  untaintedCancelAnimationFrame,
  untaintedAddEventListener,
  untaintedRemoveEventListener,
} from '@rrweb/utils';
import type { Mirror } from 'rrweb-snapshot';
import type {
  blockClass,
  canvasManagerMutationCallback,
  canvasMutationCallback,
  canvasMutationCommand,
  canvasMutationWithType,
  IWindow,
  listenerHandler,
  CanvasArg,
  DataURLOptions,
} from '@rrweb/types';
import { isBlockedForRecord } from '../../../utils';
import { CanvasContext } from '@rrweb/types';
import initCanvas2DMutationObserver from './2d';
import initCanvasContextObserver from './canvas';
import initCanvasWebGLMutationObserver from './webgl';
import {
  createImageBitmapWorker,
  type WorkerScriptURLPolicy,
} from './image-bitmap-worker';
import type { ImageBitmapDataURLRequestWorker } from '../../workers/image-bitmap-data-url-worker';

export type RafStamps = { latestId: number; invokeId: number | null };

type pendingCanvasMutationsMap = Map<
  HTMLCanvasElement,
  canvasMutationWithType[]
>;

// P21: how long the commands of a canvas that is neither on the page nor known are kept
const OFF_PAGE_CANVAS_MS = 10_000;
// ... and how many of them at most (a page that draws on a new buffer canvas every frame would hold them all)
const OFF_PAGE_CANVAS_MAX = 16;

export class CanvasManager {
  private pendingCanvasMutations: pendingCanvasMutationsMap = new Map();
  private rafStamps: RafStamps = { latestId: 0, invokeId: null };
  private mirror: Mirror;
  private isBlocked: (canvas: HTMLCanvasElement) => boolean;

  private mutationCb: canvasMutationCallback;
  private resetObservers?: listenerHandler;
  private frozen = false;
  private locked = false;

  // P21: set by `reset()` (a recording is over, it never starts again): the loops below end, and what comes late is dropped
  private stopped = false;
  // the frame requests the loops of a canvas manager have pending
  private rafIds = new Set<number>();
  // when a canvas that is not on the page was first seen with commands waiting
  private offPageSince = new Map<HTMLCanvasElement, number>();

  public reset() {
    this.stopped = true;
    this.pendingCanvasMutations.clear();
    this.offPageSince.clear();
    this.rafIds.forEach((id) => untaintedCancelAnimationFrame(id));
    this.rafIds.clear();
    this.resetObservers && this.resetObservers();
  }

  private requestFrame(cb: FrameRequestCallback) {
    if (this.stopped) return;
    const id = untaintedRequestAnimationFrame((t) => {
      this.rafIds.delete(id);
      cb(t);
    });
    this.rafIds.add(id);
  }

  public freeze() {
    this.frozen = true;
  }

  public unfreeze() {
    this.frozen = false;
  }

  public lock() {
    this.locked = true;
  }

  public unlock() {
    this.locked = false;
  }

  constructor(options: {
    recordCanvas: boolean;
    mutationCb: canvasMutationCallback;
    win: IWindow;
    blockClass: blockClass;
    blockSelector: string | null;
    unblockSelector?: string | null;
    mirror: Mirror;
    sampling?: 'all' | number;
    dataURLOptions: DataURLOptions;
    workerScriptURLPolicy?: WorkerScriptURLPolicy;
  }) {
    const {
      sampling = 'all',
      win,
      blockClass,
      blockSelector,
      unblockSelector = null,
      recordCanvas,
      dataURLOptions,
      workerScriptURLPolicy,
    } = options;
    this.mutationCb = options.mutationCb;
    this.mirror = options.mirror;
    this.isBlocked = (canvas) =>
      isBlockedForRecord(
        canvas,
        blockClass,
        blockSelector,
        unblockSelector,
        true,
      );

    if (recordCanvas && sampling === 'all')
      this.initCanvasMutationObserver(
        win,
        blockClass,
        blockSelector,
        unblockSelector,
      );
    if (recordCanvas && typeof sampling === 'number')
      this.initCanvasFPSObserver(
        sampling,
        win,
        blockClass,
        blockSelector,
        unblockSelector,
        {
          dataURLOptions,
          workerScriptURLPolicy,
        },
      );
  }

  private processMutation: canvasManagerMutationCallback = (
    target,
    mutation,
  ) => {
    if (this.stopped) return;
    const newFrame =
      this.rafStamps.invokeId &&
      this.rafStamps.latestId !== this.rafStamps.invokeId;
    if (newFrame || !this.rafStamps.invokeId)
      this.rafStamps.invokeId = this.rafStamps.latestId;

    if (!this.pendingCanvasMutations.has(target)) {
      this.pendingCanvasMutations.set(target, []);
    }

    this.pendingCanvasMutations.get(target)!.push(mutation);
  };

  private initCanvasFPSObserver(
    fps: number,
    win: IWindow,
    blockClass: blockClass,
    blockSelector: string | null,
    unblockSelector: string | null,
    options: {
      dataURLOptions: DataURLOptions;
      workerScriptURLPolicy?: WorkerScriptURLPolicy;
    },
  ) {
    const canvasContextReset = initCanvasContextObserver(
      win,
      blockClass,
      blockSelector,
      true,
      unblockSelector,
    );
    const snapshotInProgressMap: Map<number, boolean> = new Map();
    // canvases that could not be read, with their size then: resizing resets the bitmap, which clears the taint
    const unreadable = new WeakMap<HTMLCanvasElement, string>();
    const sizeOf = (c: HTMLCanvasElement) => `${c.width}x${c.height}`;
    const worker: ImageBitmapDataURLRequestWorker = createImageBitmapWorker(
      options.workerScriptURLPolicy,
    );
    // P22: untainted (Zone.js wraps `onmessage` of workers and runs change detection per message)
    const onWorkerMessage = (
      e: Parameters<ImageBitmapDataURLRequestWorker['onmessage']>[0],
    ) => {
      if (this.stopped) return;
      const { id } = e.data;
      snapshotInProgressMap.set(id, false);
      if ('failed' in e.data) {
        const canvas = this.mirror.getNode(id) as HTMLCanvasElement | null;
        // the size the sample was taken at, not the one now (a resize in between cleared the taint)
        if (canvas)
          unreadable.set(canvas, `${e.data.width ?? 0}x${e.data.height ?? 0}`);
        return;
      }

      if (!('base64' in e.data)) return;

      const { base64, type, width, height } = e.data;
      this.mutationCb({
        id,
        type: CanvasContext['2D'],
        commands: [
          {
            property: 'clearRect', // wipe canvas
            args: [0, 0, width, height],
          },
          {
            property: 'drawImage', // draws (semi-transparent) image
            args: [
              {
                rr_type: 'ImageBitmap',
                args: [
                  {
                    rr_type: 'Blob',
                    data: [{ rr_type: 'ArrayBuffer', base64 }],
                    type,
                  },
                ],
              } as CanvasArg,
              0,
              0,
            ],
          },
        ],
      });
    };
    const listening = untaintedAddEventListener(
      worker as unknown as EventTarget,
      'message',
      onWorkerMessage,
    );
    if (!listening) worker.onmessage = onWorkerMessage;

    const timeBetweenSnapshots = 1000 / fps;
    let lastSnapshotTime = 0;
    const getCanvas = (): HTMLCanvasElement[] => {
      const matchedCanvas: HTMLCanvasElement[] = [];
      win.document.querySelectorAll('canvas').forEach((canvas) => {
        if (
          !isBlockedForRecord(
            canvas,
            blockClass,
            blockSelector,
            unblockSelector,
            true,
          )
        ) {
          matchedCanvas.push(canvas);
        }
      });
      return matchedCanvas;
    };

    const takeCanvasSnapshots = (timestamp: DOMHighResTimeStamp) => {
      if (
        lastSnapshotTime &&
        timestamp - lastSnapshotTime < timeBetweenSnapshots
      ) {
        this.requestFrame(takeCanvasSnapshots);
        return;
      }
      lastSnapshotTime = timestamp;

      getCanvas()
        // eslint-disable-next-line @typescript-eslint/no-misused-promises
        .forEach(async (canvas: HTMLCanvasElement) => {
          const id = this.mirror.getId(canvas);
          if (snapshotInProgressMap.get(id)) return;

          // The browser throws if the canvas is 0 in size
          // Uncaught (in promise) DOMException: Failed to execute 'createImageBitmap' on 'Window': The source image width is 0.
          // Assuming the same happens with height
          if (canvas.width === 0 || canvas.height === 0) return;

          const failedAt = unreadable.get(canvas);
          if (failedAt !== undefined) {
            if (failedAt === sizeOf(canvas)) return;
            unreadable.delete(canvas); // resized since: the old entry must not catch a later return to that size
          }

          snapshotInProgressMap.set(id, true);
          const sizeAtRequest = sizeOf(canvas);
          try {
            // P20: the live page's canvas is read, never written: no `gl.clear()` here. (It brought an on-demand
            // WebGL canvas back into memory by wiping it, which made the page's canvas blink on every sample; a
            // canvas that keeps no drawing buffer and was created before recording is sampled blank instead, as when
            // `preserveDrawingBuffer` could not be forced.)
            const bitmap = await createImageBitmap(canvas);
            if (this.stopped) {
              bitmap.close?.();
              return;
            }
            worker.postMessage(
              {
                id,
                bitmap,
                width: canvas.width,
                height: canvas.height,
                dataURLOptions: options.dataURLOptions,
              },
              [bitmap],
            );
          } catch (e) {
            // a failed sample (tainted canvas, lost context, ...) is not an unhandled rejection, and does not stop the
            // canvas from being sampled again; a tainted one stays unreadable until it is resized, so it is not asked
            // again meanwhile (a tainted bitmap cannot be transferred to the worker: `DataCloneError`)
            snapshotInProgressMap.set(id, false);
            const name = (e as { name?: string } | null)?.name;
            if (name === 'SecurityError' || name === 'DataCloneError')
              unreadable.set(canvas, sizeAtRequest);
          }
        });
      this.requestFrame(takeCanvasSnapshots);
    };

    this.requestFrame(takeCanvasSnapshots);

    this.resetObservers = () => {
      canvasContextReset();
      // P21: the worker is not kept alive by a recording that is over
      if (listening)
        untaintedRemoveEventListener(
          worker as unknown as EventTarget,
          'message',
          onWorkerMessage,
        );
      worker.terminate();
    };
  }

  private initCanvasMutationObserver(
    win: IWindow,
    blockClass: blockClass,
    blockSelector: string | null,
    unblockSelector: string | null,
  ): void {
    this.startRAFTimestamping();
    this.startPendingCanvasMutationFlusher();

    const canvasContextReset = initCanvasContextObserver(
      win,
      blockClass,
      blockSelector,
      false,
      unblockSelector,
    );
    const canvas2DReset = initCanvas2DMutationObserver(
      this.processMutation.bind(this),
      win,
      blockClass,
      blockSelector,
      unblockSelector,
    );

    const canvasWebGL1and2Reset = initCanvasWebGLMutationObserver(
      this.processMutation.bind(this),
      win,
      blockClass,
      blockSelector,
      unblockSelector,
    );

    this.resetObservers = () => {
      canvasContextReset();
      canvas2DReset();
      canvasWebGL1and2Reset();
    };
  }

  private startPendingCanvasMutationFlusher() {
    this.requestFrame(() => this.flushPendingCanvasMutations());
  }

  private startRAFTimestamping() {
    const setLatestRAFTimestamp = (timestamp: DOMHighResTimeStamp) => {
      this.rafStamps.latestId = timestamp;
      this.requestFrame(setLatestRAFTimestamp);
    };
    this.requestFrame(setLatestRAFTimestamp);
  }

  flushPendingCanvasMutations() {
    this.pendingCanvasMutations.forEach(
      (_values: canvasMutationCommand[], canvas: HTMLCanvasElement) => {
        const id = this.mirror.getId(canvas);
        this.flushPendingCanvasMutationFor(canvas, id);
      },
    );
    this.requestFrame(() => this.flushPendingCanvasMutations());
  }

  flushPendingCanvasMutationFor(canvas: HTMLCanvasElement, id: number) {
    if (this.frozen || this.locked) {
      return;
    }

    const valuesWithType = this.pendingCanvasMutations.get(canvas);
    if (!valuesWithType) return;
    if (id === -1) {
      // P21: a canvas the recording does not know and that is not on the page (removed, or an off-screen buffer) would
      // keep every command drawn on it, and the canvas itself, for good. One that is added soon still has them (they
      // are what a WebGL canvas drawn before it was added is made of); one that has been off the page for long does not.
      if (!canvas.isConnected) {
        const now = Date.now();
        const since = this.offPageSince.get(canvas);
        if (since === undefined) {
          this.offPageSince.set(canvas, now);
          // the oldest ones go first (a Map keeps the order they were first seen in)
          while (this.offPageSince.size > OFF_PAGE_CANVAS_MAX) {
            const oldest = this.offPageSince.keys().next();
            if (oldest.done) break;
            this.offPageSince.delete(oldest.value);
            this.pendingCanvasMutations.delete(oldest.value);
          }
        } else if (now - since > OFF_PAGE_CANVAS_MS) {
          this.pendingCanvasMutations.delete(canvas);
          this.offPageSince.delete(canvas);
        }
      }
      return;
    }
    this.offPageSince.delete(canvas);
    // P27: commands queued while the canvas was visible are dropped if it is blocked by now (once per canvas per frame)
    let blockedNow = true;
    try {
      blockedNow = this.isBlocked(canvas);
    } catch {
      // an invalid selector: fail closed
    }
    const { type } = valuesWithType[0];
    let queued = valuesWithType;
    if (blockedNow) {
      // WebGL commands that make objects (their indices are the recorder's, the replay numbers what it creates) carry
      // no drawing: kept, so the objects of the commands after keep their identity
      queued =
        type === CanvasContext['2D']
          ? []
          : valuesWithType.filter((v) => /^(create|get)/.test(v.property));
      if (!queued.length) {
        this.pendingCanvasMutations.delete(canvas);
        return;
      }
    }
    const values = queued.map((value) => {
      const { type, ...rest } = value;
      return rest;
    });

    this.mutationCb({ id, type, commands: values });

    this.pendingCanvasMutations.delete(canvas);
    this.offPageSince.delete(canvas);
  }
}
