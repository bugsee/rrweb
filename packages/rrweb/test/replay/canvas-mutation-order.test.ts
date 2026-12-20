/**
 * @vitest-environment jsdom
 */
// RP2: the mutations of one canvas draw in replay order, however long each
// takes to decode its arguments; other canvases do not wait for it.
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { CanvasContext } from '@rrweb/types';

const drawn: string[] = [];
let started: string[] = [];
vi.mock('../../src/replay/canvas/2d', () => ({
  default: async ({
    mutations,
    isStale,
  }: {
    mutations: { args: [string, number] }[];
    isStale?: () => boolean;
  }) => {
    const [name, delay] = mutations[0].args;
    started.push(name);
    if (name === 'bad') throw new Error('bad frame');
    await new Promise((r) => setTimeout(r, delay));
    if (isStale?.()) return;
    drawn.push(name);
  },
}));
let webglCalls = 0;
vi.mock('../../src/replay/canvas/webgl', () => ({
  default: async () => {
    webglCalls++;
  },
}));

import canvasMutation, { resetCanvasQueue } from '../../src/replay/canvas';

const run = (target: HTMLCanvasElement, name: string, delay: number) =>
  canvasMutation({
    event: {} as never,
    mutation: {
      source: 9,
      id: 1,
      type: CanvasContext['2D'],
      property: 'x',
      args: [name, delay],
    } as never,
    target,
    imageMap: new Map(),
    canvasEventMap: new Map(),
    errorHandler: () => {},
  });

describe('canvas mutation order (RP2)', () => {
  beforeEach(() => {
    drawn.length = 0;
    webglCalls = 0;
    started = [];
  });

  it('draws the mutations of one canvas in the order they were applied', async () => {
    const canvas = document.createElement('canvas');
    // the first frame decodes slowly, the second quickly
    await Promise.all([run(canvas, 'first', 40), run(canvas, 'second', 0)]);
    expect(drawn).toEqual(['first', 'second']);
  });

  it('does not make another canvas wait', async () => {
    const a = document.createElement('canvas');
    const b = document.createElement('canvas');
    await Promise.all([run(a, 'slow', 40), run(b, 'quick', 0)]);
    expect(drawn).toEqual(['quick', 'slow']);
  });

  it('starts a mutation with nothing pending right away', async () => {
    const canvas = document.createElement('canvas');
    const done = run(canvas, 'now', 0);
    expect(started).toEqual(['now']);
    await done;
  });

  it('goes on after a mutation that fails', async () => {
    const canvas = document.createElement('canvas');
    const failing = run(canvas, 'bad', 0);
    const after = run(canvas, 'after', 0);
    await Promise.all([failing, after]);
    expect(drawn).toEqual(['after']);
  });

  it('drops queued drawing when the canvas is resized meanwhile', async () => {
    const canvas = document.createElement('canvas');
    const slow = run(canvas, 'slow', 30);
    const queued = run(canvas, 'queued', 0);
    // setting the size clears the canvas: what was queued before must not draw
    resetCanvasQueue(canvas);
    const after = run(canvas, 'after', 0);
    await Promise.all([slow, queued, after]);
    // the one already running is dropped as well: it would draw after the clear
    expect(drawn).toEqual(['after']);
  });

  it('never drops a WebGL command on a resize: GL state is not reset by it', async () => {
    const canvas = document.createElement('canvas');
    const gl = (name: string, delay: number) =>
      canvasMutation({
        event: {} as never,
        mutation: {
          source: 9,
          id: 1,
          type: CanvasContext.WebGL,
          property: 'createProgram',
          args: [],
        } as never,
        target: canvas,
        imageMap: new Map(),
        canvasEventMap: new Map(),
        errorHandler: () => {},
      }).then(() => name);
    const first = gl('first', 0);
    const second = gl('second', 0);
    resetCanvasQueue(canvas);
    expect(await Promise.all([first, second])).toEqual(['first', 'second']);
    expect(webglCalls).toBe(2);
  });
});
