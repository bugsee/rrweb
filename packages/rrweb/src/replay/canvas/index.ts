import type { Replayer } from '..';
import {
  CanvasContext,
  type canvasMutationCommand,
  type canvasMutationData,
  type canvasMutationParam,
} from '@rrweb/types';
import webglMutation from './webgl';
import canvas2DMutation from './2d';

type CanvasMutationOptions = {
  event: Parameters<Replayer['applyIncremental']>[0];
  mutation: canvasMutationData;
  target: HTMLCanvasElement;
  imageMap: Replayer['imageMap'];
  canvasEventMap: Replayer['canvasEventMap'];
  errorHandler: Replayer['warnCanvasMutationFailed'];
};

// Mutations decode their arguments (ImageBitmap, Blob) asynchronously. A seek
// applies many frames of one canvas at once, so they are chained per canvas to
// draw in replay order. A mutation with nothing pending still starts
// synchronously, as before.
const pendingMutations = new WeakMap<HTMLCanvasElement, Promise<void>>();
// Bumped when the canvas is resized (which clears it): drawing queued before
// that must not run after it.
const generations = new WeakMap<HTMLCanvasElement, number>();

export function resetCanvasQueue(target: HTMLCanvasElement): void {
  generations.set(target, (generations.get(target) ?? 0) + 1);
}

export default function canvasMutation(
  options: CanvasMutationOptions,
): Promise<void> {
  const { target } = options;
  const previous = pendingMutations.get(target);
  const generation = generations.get(target) ?? 0;
  // WebGL commands build GL state that a resize does not reset (objects are
  // looked up by index): none is ever dropped, only 2D drawing is
  const isWebGL = [CanvasContext.WebGL, CanvasContext.WebGL2].includes(
    options.mutation.type,
  );
  const isStale = () =>
    !isWebGL && (generations.get(target) ?? 0) !== generation;
  const run = () =>
    isStale()
      ? Promise.resolve()
      : applyCanvasMutation({ ...options, isStale });
  const current: Promise<void> = (
    previous ? previous.then(run, run) : run()
  ).finally(() => {
    if (pendingMutations.get(target) === current)
      pendingMutations.delete(target);
  });
  pendingMutations.set(target, current);
  return current;
}

async function applyCanvasMutation({
  event,
  mutation,
  target,
  imageMap,
  canvasEventMap,
  errorHandler,
  isStale,
}: CanvasMutationOptions & { isStale?: () => boolean }): Promise<void> {
  try {
    const precomputedMutation: canvasMutationParam =
      canvasEventMap.get(event) || mutation;

    const commands: canvasMutationCommand[] =
      'commands' in precomputedMutation
        ? precomputedMutation.commands
        : [precomputedMutation];

    if ([CanvasContext.WebGL, CanvasContext.WebGL2].includes(mutation.type)) {
      for (let i = 0; i < commands.length; i++) {
        const command = commands[i];
        await webglMutation({
          mutation: command,
          type: mutation.type,
          target,
          imageMap,
          errorHandler,
        });
      }
      return;
    }
    // default is '2d' for backwards compatibility (rrweb below 1.1.x)
    await canvas2DMutation({
      event,
      mutations: commands,
      target,
      imageMap,
      errorHandler,
      isStale,
    });
  } catch (error) {
    errorHandler(mutation, error);
  }
}
