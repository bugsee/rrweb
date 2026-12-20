/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventType } from '@rrweb/types';
import { Timer } from '../../src/replay/timer';

let frame: (() => void) | null;

beforeEach(() => {
  frame = null;
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
    frame = cb;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {
    frame = null;
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('RP1: a throwing action does not stop the actions after it or the next frame', () => {
  const ran: string[] = [];
  const event = { type: EventType.Custom, data: {}, timestamp: 0 } as never;
  const onExhausted = vi.fn();
  const onError = vi.fn();
  const timer = new Timer(
    [
      {
        doAction: () => {
          throw new Error('boom');
        },
        delay: 0,
        event,
      },
      { doAction: () => ran.push('same frame'), delay: 0, event },
      { doAction: () => ran.push('later frame'), delay: 1e9, event },
    ],
    { speed: 1, onExhausted, onError },
  );
  timer.start();
  // consume the pending frame so the next one must be newly scheduled
  const first = frame!;
  frame = null;
  expect(() => first()).not.toThrow();
  expect(ran).toEqual(['same frame']);
  // reported through the configured handler, not the console
  expect(onError).toHaveBeenCalledTimes(1);
  expect(console.warn).not.toHaveBeenCalled();
  // the next frame was still scheduled
  expect(frame).not.toBeNull();
  timer.timeOffset = 2e9;
  const second = frame!;
  frame = null;
  second();
  expect(ran).toEqual(['same frame', 'later frame']);
  expect(onExhausted).toHaveBeenCalledTimes(1);
});

it('RP1: a failing error reporter does not stop the frame loop', () => {
  const ran: string[] = [];
  const event = { type: EventType.Custom, data: {}, timestamp: 0 } as never;
  const timer = new Timer(
    [
      {
        doAction: () => {
          throw new Error('boom');
        },
        delay: 0,
        event,
      },
      { doAction: () => ran.push('same frame'), delay: 0, event },
      { doAction: () => ran.push('later frame'), delay: 1e9, event },
    ],
    {
      speed: 1,
      onError: () => {
        throw new Error('reporter');
      },
    },
  );
  timer.start();
  const first = frame!;
  frame = null;
  expect(() => first()).not.toThrow();
  expect(ran).toEqual(['same frame']);
  expect(frame).not.toBeNull();
});
