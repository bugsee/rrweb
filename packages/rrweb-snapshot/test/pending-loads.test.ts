/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import snapshot, {
  cancelAllPendingLoads,
  cancelPendingLoad,
} from '../src/snapshot';
import { Mirror } from '../src/utils';

// Bugsee P21: what a snapshot waits on (a `load` listener, a timer) is one registration per element, and can be cancelled.

const take = (opts: Record<string, unknown> = {}) =>
  snapshot(document, { mirror: new Mirror(), ...opts });

describe('waiting for a stylesheet link', () => {
  afterEach(() => {
    document.head.innerHTML = '';
    vi.useRealTimers();
  });

  it('a preload link is not serialized again after the timeout, and its listener is not piled up', () => {
    vi.useFakeTimers();
    const link = document.createElement('link');
    link.rel = 'preload';
    link.setAttribute('as', 'style');
    link.href = 'http://localhost/a.css';
    document.head.appendChild(link);
    const add = vi.spyOn(link, 'addEventListener');
    const remove = vi.spyOn(link, 'removeEventListener');
    const onStylesheetLoad = vi.fn();
    for (let i = 0; i < 10; i++)
      take({ onStylesheetLoad, stylesheetLoadTimeout: 100 });
    // one registration: each snapshot took the previous one off
    expect(add.mock.calls.length - remove.mock.calls.length).toBe(1);
    vi.advanceTimersByTime(500);
    expect(onStylesheetLoad).not.toHaveBeenCalled();
    cancelPendingLoad(link);
    expect(add.mock.calls.length - remove.mock.calls.length).toBe(0);
  });

  it('a preload whose rel becomes stylesheet later is captured once, when that load comes', () => {
    const link = document.createElement('link');
    link.rel = 'preload';
    link.setAttribute('as', 'style');
    link.href = 'http://localhost/a.css';
    document.head.appendChild(link);
    let sheet: unknown = null;
    Object.defineProperty(link, 'sheet', { get: () => sheet });
    const onStylesheetLoad = vi.fn();
    take({ onStylesheetLoad });
    link.dispatchEvent(new Event('load')); // the preload's own load: no sheet
    expect(onStylesheetLoad).not.toHaveBeenCalled();
    link.rel = 'stylesheet';
    sheet = {}; // the sheet, later
    link.dispatchEvent(new Event('load'));
    expect(onStylesheetLoad).toHaveBeenCalledTimes(1);
    link.dispatchEvent(new Event('load'));
    expect(onStylesheetLoad).toHaveBeenCalledTimes(1);
  });

  it('every wait is cancelled at once', () => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'http://localhost/a.css';
    document.head.appendChild(link);
    const remove = vi.spyOn(link, 'removeEventListener');
    take({ onStylesheetLoad: vi.fn() });
    cancelAllPendingLoads();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('a stylesheet link whose sheet never comes is serialized once per snapshot after the timeout', () => {
    vi.useFakeTimers();
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'http://localhost/a.css';
    document.head.appendChild(link);
    const onStylesheetLoad = vi.fn();
    for (let i = 0; i < 5; i++)
      take({ onStylesheetLoad, stylesheetLoadTimeout: 100 });
    vi.advanceTimersByTime(500);
    expect(onStylesheetLoad).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000); // no timer of its own goes on, for ever
    expect(onStylesheetLoad).toHaveBeenCalledTimes(1);
    // a slow sheet is still captured when it arrives, once
    link.dispatchEvent(new Event('load'));
    link.dispatchEvent(new Event('load'));
    expect(onStylesheetLoad).toHaveBeenCalledTimes(2);
  });

  it('a cancelled wait fires nothing', () => {
    vi.useFakeTimers();
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'http://localhost/a.css';
    document.head.appendChild(link);
    const onStylesheetLoad = vi.fn();
    take({ onStylesheetLoad, stylesheetLoadTimeout: 100 });
    cancelPendingLoad(link);
    vi.advanceTimersByTime(500);
    link.dispatchEvent(new Event('load'));
    expect(onStylesheetLoad).not.toHaveBeenCalled();
  });
});

describe('waiting for an iframe', () => {
  it('a snapshot that cannot read the iframe leaves its wait as it was', () => {
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    const add = vi.spyOn(iframe, 'addEventListener');
    const remove = vi.spyOn(iframe, 'removeEventListener');
    take({ onIframeLoad: vi.fn() });
    expect(add.mock.calls.length - remove.mock.calls.length).toBe(1);
    // mid-navigation to another origin: the document cannot be read
    Object.defineProperty(iframe.contentWindow!.document, 'readyState', {
      get() {
        throw new Error('cross-origin');
      },
    });
    take({ onIframeLoad: vi.fn() });
    expect(add.mock.calls.length - remove.mock.calls.length).toBe(1);
    cancelPendingLoad(iframe);
    expect(add.mock.calls.length - remove.mock.calls.length).toBe(0);
    iframe.remove();
  });
});
