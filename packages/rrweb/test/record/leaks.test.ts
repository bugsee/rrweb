/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';
import { createMirror, type serializedNodeWithId } from 'rrweb-snapshot';
import { CanvasContext } from '@rrweb/types';
import { CanvasManager } from '../../src/record/observers/canvas/canvas-manager';
import { IframeManager } from '../../src/record/iframe-manager';

// Bugsee P21, unit level: what a recording keeps for things that are gone.

describe('canvas manager: commands of canvases that are gone', () => {
  const setup = () => {
    const mutationCb = vi.fn();
    const mirror = createMirror();
    const manager = new CanvasManager({
      recordCanvas: false,
      mutationCb,
      win: window as never,
      blockClass: 'rr-block',
      blockSelector: null,
      mirror,
      dataURLOptions: {},
    });
    const pending = () =>
      (manager as unknown as { pendingCanvasMutations: Map<unknown, unknown> })
        .pendingCanvasMutations;
    const draw = (canvas: HTMLCanvasElement) =>
      (
        manager as unknown as {
          processMutation: (c: HTMLCanvasElement, m: unknown) => void;
        }
      ).processMutation(canvas, {
        type: CanvasContext['2D'],
        property: 'fillRect',
        args: [0, 0, 1, 1],
      });
    return { manager, mirror, mutationCb, pending, draw };
  };

  it('drops the commands of a canvas that has been off the page, and not known, for long', () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000_000);
    const { manager, pending, draw, mutationCb } = setup();
    const offscreen = document.createElement('canvas');
    for (let i = 0; i < 100; i++) draw(offscreen);
    manager.flushPendingCanvasMutations();
    // a canvas added a moment later still has what was drawn on it
    expect(pending().size).toBe(1);
    now.mockReturnValue(1_000_000 + 9_000);
    manager.flushPendingCanvasMutations();
    expect(pending().size).toBe(1);
    now.mockReturnValue(1_000_000 + 11_000);
    manager.flushPendingCanvasMutations();
    expect(pending().size).toBe(0);
    expect(mutationCb).not.toHaveBeenCalled();
    now.mockRestore();
    manager.reset();
  });

  it('holds at most a few canvases that are off the page, the oldest go first', () => {
    const { manager, pending, draw } = setup();
    const canvases = Array.from({ length: 200 }, () =>
      document.createElement('canvas'),
    );
    canvases.forEach((c) => {
      draw(c);
      manager.flushPendingCanvasMutations();
    });
    expect(pending().size).toBeLessThanOrEqual(16);
    expect(pending().has(canvases[199])).toBe(true);
    expect(pending().has(canvases[0])).toBe(false);
    manager.reset();
  });

  it('keeps the commands of a canvas on the page that is not known yet', () => {
    const { manager, pending, draw, mutationCb, mirror } = setup();
    const canvas = document.createElement('canvas');
    document.body.appendChild(canvas);
    draw(canvas);
    manager.flushPendingCanvasMutations();
    expect(pending().size).toBe(1);
    // once it is serialized, what was drawn goes out
    mirror.add(canvas, {
      id: 7,
      type: 2,
      tagName: 'canvas',
      attributes: {},
      childNodes: [],
    } as unknown as serializedNodeWithId);
    manager.flushPendingCanvasMutations();
    expect(mutationCb).toHaveBeenCalledTimes(1);
    expect(pending().size).toBe(0);
    canvas.remove();
    manager.reset();
  });

  it('draws nothing and requests no frame after reset', () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame');
    const { manager, pending, draw } = setup();
    manager.reset();
    raf.mockClear();
    const canvas = document.createElement('canvas');
    draw(canvas);
    expect(pending().size).toBe(0);
    manager.flushPendingCanvasMutations();
    expect(raf).not.toHaveBeenCalled();
    raf.mockRestore();
  });
});

describe('iframe manager: an iframe that is gone', () => {
  it('is not kept as an attached iframe once it is removed and its window unloaded', async () => {
    const mirror = createMirror();
    const manager = new IframeManager({
      mirror,
      mutationCb: vi.fn(),
      wrappedEmit: vi.fn(),
      stylesheetManager: {
        styleMirror: { generateId: () => 1 },
        adoptStyleSheets: vi.fn(),
      } as never,
      recordCrossOriginIframes: false,
    });
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    const win = iframe.contentWindow!;
    expect(
      manager.attachIframe(iframe, {
        id: 5,
        type: 0,
        childNodes: [],
      } as unknown as serializedNodeWithId),
    ).toBe(true);
    const attached = () =>
      (manager as unknown as { attachedIframes: Set<unknown> }).attachedIframes;
    expect(attached().size).toBe(1);
    // a navigation (the iframe is still on the page): it stays
    win.dispatchEvent(new Event('pagehide'));
    await new Promise((r) => setTimeout(r, 5));
    expect(attached().size).toBe(1);
    // its new document loads and attaches again; then the iframe is removed
    manager.attachIframe(iframe, {
      id: 5,
      type: 0,
      childNodes: [],
    } as unknown as serializedNodeWithId);
    // (as Chrome does: `pagehide` while the iframe still seems connected)
    win.dispatchEvent(new Event('pagehide'));
    iframe.remove();
    await new Promise((r) => setTimeout(r, 5));
    expect(attached().size).toBe(0);
    manager.destroy();
    document.body.innerHTML = '';
  });
});
