/**
 * @vitest-environment jsdom
 */
// Bugsee P20: recording never breaks the host page. A failed snapshot does not lock the recorder, a page that makes a
// patched property non-configurable cannot make stop() throw, unreadable iframes are not observed, and a hook that
// another script put on top of ours is not undone by stop().
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventType, IncrementalSource, type eventWithTime } from '@rrweb/types';
import { Mirror } from 'rrweb-snapshot';
import { record } from '../../src';
import { hookSetter } from '../../src/utils';
import { initAdoptedStyleSheetObserver } from '../../src/record/observer';
import { ShadowDomManager } from '../../src/record/shadow-dom-manager';
import { IframeManager } from '../../src/record/iframe-manager';

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

let events: eventWithTime[] = [];
let stop: (() => void) | undefined;
let uncaught: unknown[] = [];
const onError = (e: ErrorEvent) => {
  uncaught.push(e.error ?? e.message);
  e.preventDefault();
};
beforeEach(() => {
  events = [];
  uncaught = [];
  window.addEventListener('error', onError);
  document.body.innerHTML =
    '<p id="a" class="mk">secret-a</p><div id="d">plain</div>';
});
afterEach(() => {
  stop?.();
  stop = undefined;
  window.removeEventListener('error', onError);
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

const full = () => events.filter((e) => e.type === EventType.FullSnapshot);
const incrementals = () =>
  events.filter((e) => e.type === EventType.IncrementalSnapshot);
const mutations = () =>
  incrementals().filter(
    (e) =>
      (e.data as { source: IncrementalSource }).source ===
      IncrementalSource.Mutation,
  );

describe('a failed full snapshot (not sliced)', () => {
  it('reports to the errorHandler, throws nothing, and does not lock the recorder', async () => {
    let fail = true;
    const errors: unknown[] = [];
    expect(() => {
      stop = record({
        emit: (e) => events.push(e),
        maskTextClass: 'mk',
        maskTextFn: (t: string) => {
          if (fail) throw new Error('mask failed');
          return t.replace(/\S/g, '*');
        },
        errorHandler: (e) => {
          errors.push(e);
          return true;
        },
      });
    }).not.toThrow();
    expect(errors.length).toBeGreaterThan(0);
    expect(full()).toHaveLength(0);

    // changes while there is no baseline are not emitted (they would name nodes the replay never got) ...
    document.getElementById('d')!.appendChild(document.createElement('i'));
    await tick();
    await tick();
    expect(incrementals()).toHaveLength(0);
    expect(uncaught).toEqual([]);

    // ... and the next snapshot makes the baseline, after which changes are recorded again
    fail = false;
    record.takeFullSnapshot(true);
    expect(full()).toHaveLength(1);
    document.getElementById('d')!.appendChild(document.createElement('b'));
    await tick();
    await tick();
    expect(mutations().length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain('secret-a');
  });

  it('retries on a timer, with no page interaction, and the retry takes no other FullSnapshot after it', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      stop = record({
        emit: (e) => events.push(e),
        maskTextClass: 'mk',
        maskTextFn: (t: string) => {
          if (++calls === 1) throw new Error('first only');
          return t.replace(/\S/g, '*');
        },
        errorHandler: () => true,
      });
      expect(full()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1500);
      expect(full()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60000);
      expect(full()).toHaveLength(1); // the timer is cleared by the baseline
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers after repeated failures once the page is healthy, with checkoutEveryNms and no interaction', async () => {
    vi.useFakeTimers();
    try {
      let failures = 3;
      stop = record({
        emit: (e) => events.push(e),
        maskTextClass: 'mk',
        maskTextFn: (t: string) => {
          if (failures > 0) {
            failures--;
            throw new Error('not yet');
          }
          return t.replace(/\S/g, '*');
        },
        checkoutEveryNms: 30,
        errorHandler: () => true,
      });
      for (let i = 0; i < 10; i++) {
        document.getElementById('d')!.appendChild(document.createElement('i'));
        await vi.advanceTimersByTimeAsync(20);
      }
      await vi.advanceTimersByTimeAsync(40000);
      expect(full().length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('backs off between attempts, and nothing is retried after stop', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      stop = record({
        emit: (e) => events.push(e),
        maskTextClass: 'mk',
        maskTextFn: () => {
          calls++;
          throw new Error('always');
        },
        errorHandler: () => true,
      });
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(4000); // the next delay is longer
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toBe(3);
      stop();
      stop = undefined;
      await vi.advanceTimersByTimeAsync(120000);
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a small checkoutEveryNms does not defeat the backoff, and the failed attempts leave one Meta, followed by the FullSnapshot', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      let fail = true;
      stop = record({
        emit: (e) => events.push(e),
        maskTextClass: 'mk',
        maskTextFn: (t: string) => {
          calls++;
          if (fail) throw new Error('always');
          return t;
        },
        checkoutEveryNms: 50,
        errorHandler: () => true,
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(calls).toBe(2); // 1 s, not every 50 ms
      await vi.advanceTimersByTimeAsync(4000);
      expect(calls).toBe(3);
      expect(events.filter((e) => e.type === EventType.Meta)).toHaveLength(1);
      fail = false;
      await vi.advanceTimersByTimeAsync(60000);
      expect(full()).toHaveLength(1);
      expect(events.filter((e) => e.type === EventType.Meta)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a retried FullSnapshot is followed by a Resize when the viewport changed since the Meta', async () => {
    vi.useFakeTimers();
    const width = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    try {
      let fail = true;
      stop = record({
        emit: (e) => events.push(e),
        maskTextClass: 'mk',
        maskTextFn: (t: string) => {
          if (fail) throw new Error('first');
          return t;
        },
        errorHandler: () => true,
      });
      const before = (
        events.find((e) => e.type === EventType.Meta)!.data as {
          width: number;
        }
      ).width;
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        value: before + 111,
      });
      fail = false;
      await vi.advanceTimersByTimeAsync(1500);
      const i = events.findIndex((e) => e.type === EventType.FullSnapshot);
      expect(i).toBeGreaterThan(-1);
      expect(events[i + 1]).toMatchObject({
        type: EventType.IncrementalSnapshot,
        data: { source: IncrementalSource.ViewportResize, width: before + 111 },
      });
    } finally {
      if (width) Object.defineProperty(window, 'innerWidth', width);
      vi.useRealTimers();
    }
  });

  it('a retried FullSnapshot carries the isCheckout of the Meta it goes with', async () => {
    vi.useFakeTimers();
    try {
      const seen: Array<[number, boolean | undefined]> = [];
      let fail = true;
      stop = record({
        emit: (e, isCheckout) => {
          if (e.type === EventType.Meta || e.type === EventType.FullSnapshot)
            seen.push([e.type, isCheckout]);
        },
        maskTextClass: 'mk',
        maskTextFn: (t: string) => {
          if (fail) throw new Error('first');
          return t;
        },
        errorHandler: () => true,
      });
      fail = false;
      await vi.advanceTimersByTimeAsync(1500);
      expect(seen).toEqual([
        [EventType.Meta, false],
        [EventType.FullSnapshot, false],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after a number of attempts (a failure that lasts costs no more long tasks), and an explicit snapshot still works', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      let fail = true;
      stop = record({
        emit: (e) => events.push(e),
        maskTextClass: 'mk',
        maskTextFn: (t: string) => {
          calls++;
          if (fail) throw new Error('always');
          return t;
        },
        errorHandler: () => true,
      });
      await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
      expect(calls).toBe(9); // the first attempt and 8 retries
      fail = false;
      record.takeFullSnapshot(true);
      expect(full()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a FullSnapshot the sink refuses is a failed pass: nothing follows it until one is accepted', async () => {
    vi.useFakeTimers();
    try {
      let refuse = true;
      stop = record({
        emit: (e) => {
          if (e.type === EventType.FullSnapshot && refuse) {
            refuse = false;
            throw new Error('sink refused');
          }
          events.push(e);
        },
        errorHandler: () => true,
      });
      document.getElementById('d')!.appendChild(document.createElement('i'));
      await vi.advanceTimersByTimeAsync(50);
      expect(incrementals()).toHaveLength(0);
      expect(uncaught).toEqual([]);
      await vi.advanceTimersByTimeAsync(1500); // the retry
      expect(full()).toHaveLength(1);
      document.getElementById('d')!.appendChild(document.createElement('b'));
      await vi.advanceTimersByTimeAsync(50);
      expect(mutations().length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the first baseline recovered after a failed capture records the offsets of elements scrolled before recording', async () => {
    vi.useFakeTimers();
    const hidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    try {
      document.body.insertAdjacentHTML(
        'beforeend',
        '<div id="sc" style="overflow:auto">x</div>',
      );
      Object.defineProperty(document.getElementById('sc')!, 'scrollTop', {
        configurable: true,
        value: 77,
      });
      let fail = true;
      stop = record({
        emit: (e) => events.push(e),
        maskTextClass: 'mk',
        maskTextFn: (t: string) => {
          if (fail) throw new Error('first');
          return t;
        },
        errorHandler: () => true,
      });
      fail = false;
      await vi.advanceTimersByTimeAsync(1500);
      expect(JSON.stringify(full())).toContain('"rr_scrollTop":77');
    } finally {
      if (hidden) Object.defineProperty(document, 'hidden', hidden);
      else delete (document as unknown as Record<string, unknown>).hidden;
      vi.useRealTimers();
    }
  });

  it('a retry of a stopped recording takes no checkout in the next one', async () => {
    vi.useFakeTimers();
    try {
      let failA = true;
      const stopA = record({
        emit: () => undefined,
        maskTextClass: 'mk',
        maskTextFn: (t: string) => {
          if (failA) throw new Error('A');
          return t;
        },
        errorHandler: () => true,
      });
      stopA!();
      failA = false;
      stop = record({
        emit: (e) => events.push(e),
        maskTextClass: 'mk',
        errorHandler: () => true,
      });
      await vi.advanceTimersByTimeAsync(60000);
      expect(full()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('without an errorHandler warns on the console and never throws into the page', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(() => {
      stop = record({
        emit: (e) => events.push(e),
        maskTextClass: 'mk',
        maskTextFn: () => {
          throw new Error('always');
        },
      });
    }).not.toThrow();
    await tick();
    await tick();
    expect(warn).toHaveBeenCalled();
    expect(uncaught).toEqual([]);
    expect(full()).toHaveLength(0);
  });

  it('a failing mid-recording checkout drops incrementals until a baseline, and unlocks', async () => {
    vi.useFakeTimers();
    try {
      let fail = false;
      stop = record({
        emit: (e) => events.push(e),
        maskTextClass: 'mk',
        maskTextFn: (t: string) => {
          if (fail) throw new Error('later');
          return t.replace(/\S/g, '*');
        },
        errorHandler: () => true,
      });
      expect(full()).toHaveLength(1);
      fail = true;
      record.takeFullSnapshot(true);
      fail = false;
      await vi.advanceTimersByTimeAsync(1500); // the retry makes the baseline
      expect(full()).toHaveLength(2);
      events = [];
      document.getElementById('d')!.appendChild(document.createElement('u'));
      await vi.advanceTimersByTimeAsync(50);
      expect(mutations().length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a first snapshot that never happened (recordDOM off) with checkoutEveryNms does not throw on every event', () => {
    stop = record({
      emit: (e) => events.push(e),
      recordDOM: false,
      checkoutEveryNms: 1,
    });
    document.dispatchEvent(
      new MouseEvent('click', { bubbles: true, clientX: 1, clientY: 1 }),
    );
    expect(uncaught).toEqual([]);
    expect(incrementals().length).toBeGreaterThan(0);
  });
});

describe('a failed sliced snapshot', () => {
  const g = globalThis as unknown as { scheduler?: unknown };
  beforeEach(() => {
    g.scheduler = { yield: () => new Promise<void>((r) => setTimeout(r, 0)) };
  });
  afterEach(() => {
    delete g.scheduler;
  });

  it('without an errorHandler throws nothing into the page, and recovers on the next checkout', async () => {
    let fail = false;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stop = record({
      emit: (e) => events.push(e),
      maskTextClass: 'mk',
      maskTextFn: (t: string) => {
        if (fail) throw new Error('sliced');
        return t.replace(/\S/g, '*');
      },
      sliceSnapshot: { budgetMs: 0 },
    });
    for (let i = 0; i < 20 && full().length === 0; i++) await tick();
    expect(full()).toHaveLength(1);
    fail = true;
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => rejections.push(e);
    process.on('unhandledRejection', onRejection);
    try {
      record.takeFullSnapshot(true);
      for (let i = 0; i < 20; i++) await tick();
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    expect(rejections).toEqual([]);
    expect(uncaught).toEqual([]);
    expect(warn).toHaveBeenCalled();
    expect(full()).toHaveLength(1);
    fail = false;
    record.takeFullSnapshot(true);
    for (let i = 0; i < 20 && full().length < 2; i++) await tick();
    expect(full()).toHaveLength(2);
  });

  it('recovers on its own after repeated failures', async () => {
    vi.useFakeTimers();
    try {
      let failures = 2;
      stop = record({
        emit: (e) => events.push(e),
        maskTextClass: 'mk',
        maskTextFn: (t: string) => {
          if (failures > 0) {
            failures--;
            throw new Error('not yet');
          }
          return t.replace(/\S/g, '*');
        },
        errorHandler: () => true,
        sliceSnapshot: { budgetMs: 0 },
      });
      await vi.advanceTimersByTimeAsync(20000);
      expect(full()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('stop() with adoptedStyleSheets left non-configurable', () => {
  it('does not throw, and the rest of the teardown runs', () => {
    const proto = Document.prototype as unknown as Record<string, unknown>;
    const had = Object.getOwnPropertyDescriptor(proto, 'adoptedStyleSheets');
    Object.defineProperty(proto, 'adoptedStyleSheets', {
      configurable: true,
      get: () => [],
      set: () => undefined,
    });
    try {
      const mirror = new Mirror();
      mirror.add(document, {
        id: 1,
        type: 0,
        childNodes: [],
      } as never);
      const stopObserver = initAdoptedStyleSheetObserver(
        { mirror, stylesheetManager: { adoptStyleSheets: vi.fn() } as never },
        document,
      );
      // the page freezes the property
      Object.defineProperty(document, 'adoptedStyleSheets', {
        configurable: false,
        get: () => [],
        set: () => undefined,
      });
      expect(() => stopObserver()).not.toThrow();
    } finally {
      if (had) Object.defineProperty(proto, 'adoptedStyleSheets', had);
      else delete proto.adoptedStyleSheets;
    }
  });

  it('observing a host whose property cannot be redefined throws nothing', () => {
    const proto = Document.prototype as unknown as Record<string, unknown>;
    const had = Object.getOwnPropertyDescriptor(proto, 'adoptedStyleSheets');
    Object.defineProperty(proto, 'adoptedStyleSheets', {
      configurable: true,
      get: () => [],
      set: () => undefined,
    });
    const doc = document.implementation.createHTMLDocument();
    Object.defineProperty(doc, 'adoptedStyleSheets', {
      configurable: false,
      get: () => [],
    });
    const mirror = new Mirror();
    mirror.add(doc, { id: 1, type: 0, childNodes: [] } as never);
    try {
      let stopObserver!: () => void;
      expect(() => {
        stopObserver = initAdoptedStyleSheetObserver(
          { mirror, stylesheetManager: { adoptStyleSheets: vi.fn() } as never },
          doc,
        );
      }).not.toThrow();
      expect(() => stopObserver()).not.toThrow();
    } finally {
      if (had) Object.defineProperty(proto, 'adoptedStyleSheets', had);
      else delete proto.adoptedStyleSheets;
    }
  });
});

describe('an iframe whose document cannot be read', () => {
  const throwing = () => {
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    for (const k of ['contentWindow', 'contentDocument'])
      Object.defineProperty(iframe, k, {
        get() {
          throw new DOMException('blocked a frame', 'SecurityError');
        },
      });
    return iframe;
  };

  it('observeAttachShadow does not throw', () => {
    const manager = new ShadowDomManager({
      mutationCb: vi.fn(),
      scrollCb: vi.fn(),
      bypassOptions: { sampling: {} } as never,
      mirror: new Mirror(),
    });
    expect(() => manager.observeAttachShadow(throwing())).not.toThrow();
    manager.reset();
  });

  it('IframeManager.addIframe, attachIframe and detachIframe do not throw', () => {
    const mirror = new Mirror();
    const manager = new IframeManager({
      mirror,
      mutationCb: vi.fn(),
      wrappedEmit: vi.fn(),
      stylesheetManager: {
        styleMirror: { generateId: () => 1 },
        adoptStyleSheets: vi.fn(),
      } as never,
      recordCrossOriginIframes: false,
      isIframeBlocked: () => false,
    });
    const iframe = throwing();
    expect(() => manager.addIframe(iframe)).not.toThrow();
    expect(() =>
      manager.attachIframe(iframe, {
        id: 5,
        type: 0,
        childNodes: [],
      } as never),
    ).not.toThrow();
    expect(() => manager.detachIframe(iframe)).not.toThrow();
    manager.destroy();
  });
});

describe('hookSetter', () => {
  class Base {
    private _v = 'init';
    get value() {
      return this._v;
    }
    set value(v: string) {
      this._v = v;
    }
  }
  class Child extends Base {}

  it('keeps reading and writing a property the target inherits, and restores it by removing the hook', async () => {
    const seen: string[] = [];
    const reset = hookSetter(Child.prototype, 'value', {
      set(v: string) {
        seen.push(v);
      },
    } as PropertyDescriptor);
    const c = new Child();
    expect(c.value).toBe('init'); // the getter is still there
    c.value = 'x';
    expect(c.value).toBe('x'); // and the setter still sets
    await tick();
    expect(seen).toEqual(['x']);
    reset();
    expect(Object.getOwnPropertyDescriptor(Child.prototype, 'value')).toBe(
      undefined,
    );
    c.value = 'y';
    expect(c.value).toBe('y');
    await tick();
    expect(seen).toEqual(['x']);
  });

  it('restores the own descriptor it replaced', () => {
    const before = Object.getOwnPropertyDescriptor(Base.prototype, 'value')!;
    const reset = hookSetter(Base.prototype, 'value', {
      set() {
        //
      },
    } as PropertyDescriptor);
    expect(
      Object.getOwnPropertyDescriptor(Base.prototype, 'value'),
    ).not.toEqual(before);
    reset();
    expect(Object.getOwnPropertyDescriptor(Base.prototype, 'value')).toEqual(
      before,
    );
  });

  it('does not undo a hook the page added after it, and stops recording through its own', async () => {
    const seen: string[] = [];
    const reset = hookSetter(Base.prototype, 'value', {
      set(v: string) {
        seen.push(v);
      },
    } as PropertyDescriptor);
    // the page hooks the same property afterwards, calling what it found
    const found = Object.getOwnPropertyDescriptor(Base.prototype, 'value')!;
    const pageSeen: string[] = [];
    Object.defineProperty(Base.prototype, 'value', {
      configurable: true,
      get: found.get,
      set(this: Base, v: string) {
        pageSeen.push(v);
        found.set!.call(this, v);
      },
    });
    const pageSet = Object.getOwnPropertyDescriptor(
      Base.prototype,
      'value',
    )!.set;
    reset(); // recording stops
    expect(Object.getOwnPropertyDescriptor(Base.prototype, 'value')!.set).toBe(
      pageSet,
    ); // the page's hook is still installed
    const b = new Base();
    b.value = 'after-stop';
    expect(b.value).toBe('after-stop');
    await tick();
    expect(pageSeen).toEqual(['after-stop']);
    expect(seen).toEqual([]); // nothing is recorded after stop
    // clean up the page's hook for the other tests
    Object.defineProperty(Base.prototype, 'value', {
      configurable: true,
      get: found.get,
      set: found.set,
    });
  });
});
