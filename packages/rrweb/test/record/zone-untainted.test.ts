/**
 * @vitest-environment jsdom
 */
// Bugsee P22 (bugsee/rrweb#41): the recorder's timers, frames, microtasks and message tasks do not go through patched
// globals (Zone.js / Angular runs change detection after every task that passes through its wrappers), and a page that
// replaces `window.Proxy` does not break the stylesheet hooks.
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventType, IncrementalSource, type eventWithTime } from '@rrweb/types';

type G = Record<string, any>;
const g = globalThis as unknown as G;
// the test's own waiting must not depend on what it patches
const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const sleep = (ms: number) => new Promise((r) => realSetTimeout(r, ms));

// A minimal Zone: wraps the globals the way zone.js does, counts every callback scheduled through a wrapper, and keeps
// the originals under `__zone_symbol__<name>` (`withOriginals: false` leaves a page that is patched but exposes none).
const patched = { count: 0, names: [] as string[] };
let restore: Array<() => void> = [];
function installZone(withOriginals: boolean) {
  patched.count = 0;
  patched.names = [];
  const hit = (name: string) => {
    patched.count++;
    patched.names.push(name);
  };
  const wrapGlobal = (name: string) => {
    const orig = g[name];
    if (typeof orig !== 'function') return;
    if (withOriginals) g['__zone_symbol__' + name] = orig;
    g[name] = function (this: unknown, cb: unknown, ...rest: unknown[]) {
      hit(name);
      return orig.call(globalThis, cb, ...rest);
    };
    restore.push(() => {
      g[name] = orig;
      delete g['__zone_symbol__' + name];
    });
  };
  ['setTimeout', 'requestAnimationFrame', 'queueMicrotask'].forEach(wrapGlobal);
  g.Zone = { __symbol__: (n: string) => '__zone_symbol__' + n };
  restore.push(() => delete g.Zone);

  // event target listeners and the `onmessage` property of message ports
  const sample = new MessageChannel();
  let owner: any = sample.port1;
  while (
    owner &&
    !Object.prototype.hasOwnProperty.call(owner, 'addEventListener')
  )
    owner = Object.getPrototypeOf(owner);
  sample.port1.close();
  sample.port2.close();
  if (owner) {
    const orig = owner.addEventListener;
    if (withOriginals) owner['__zone_symbol__addEventListener'] = orig;
    owner.addEventListener = function (
      this: unknown,
      type: string,
      ...r: unknown[]
    ) {
      if (type === 'message') hit('port.addEventListener');
      return orig.call(this, type, ...r);
    };
    restore.push(() => {
      owner.addEventListener = orig;
      delete owner['__zone_symbol__addEventListener'];
    });
  }
  const RealMC = g.MessageChannel;
  g.MessageChannel = class {
    port1: MessagePort;
    port2: MessagePort;
    constructor() {
      const ch = new RealMC();
      this.port1 = ch.port1;
      this.port2 = ch.port2;
      let handler: unknown = null;
      Object.defineProperty(this.port1, 'onmessage', {
        configurable: true,
        get: () => handler,
        set: (h) => {
          hit('port.onmessage');
          handler = h;
          this.port1.addEventListener('message', h);
          this.port1.start();
        },
      });
      channels++;
    }
  };
  restore.push(() => (g.MessageChannel = RealMC));
}
let channels = 0;
const uninstallZone = () => {
  restore.reverse().forEach((r) => r());
  restore = [];
};

let events: eventWithTime[] = [];
let stop: (() => void) | undefined;
beforeEach(() => {
  delete g.scheduler; // the message channel path
  channels = 0;
  events = [];
});
afterEach(() => {
  stop?.();
  stop = undefined;
  uninstallZone();
  document.body.innerHTML = '';
  vi.resetModules();
});

const rows = (n: number, tag: string) =>
  Array.from({ length: n }, (_, i) => `<p><span>${tag}${i}</span></p>`).join(
    '',
  );
async function until(cond: () => boolean, ms = 3000) {
  for (let t = 0; t < ms && !cond(); t += 5) await sleep(5);
  expect(cond()).toBe(true);
}
const fullSnapshots = () =>
  events.filter((e) => e.type === EventType.FullSnapshot);
const mutations = () =>
  events.filter(
    (e) =>
      e.type === EventType.IncrementalSnapshot &&
      e.data.source === IncrementalSource.Mutation,
  );

async function sliced() {
  const { record } = await import('../../src');
  document.body.innerHTML = rows(400, 'snap');
  stop = record({
    emit: (e) => events.push(e),
    sliceSnapshot: { budgetMs: 0 },
    sliceMutations: { budgetMs: 0 },
  });
  await until(() => fullSnapshots().length === 1);
  const snapshotChannels = channels;
  const snapshotHits = patched.count;
  await sleep(20);
  document.body.insertAdjacentHTML('beforeend', rows(400, 'mut'));
  await until(() => JSON.stringify(mutations()).includes('mut399'));
  await sleep(20);
  return { snapshotChannels, snapshotHits };
}

describe('P22: untainted timers', () => {
  it('zero recorder tasks go through patched functions during a sliced snapshot and a sliced mutation batch', async () => {
    installZone(true);
    const { snapshotChannels, snapshotHits } = await sliced();
    // the slicing really ran through message tasks (so the absence of hits is not vacuous)
    expect(snapshotChannels).toBeGreaterThan(2);
    expect(channels).toBeGreaterThan(snapshotChannels + 2);
    expect(snapshotHits).toBe(0);
    expect(patched.names).toEqual([]);
  });

  it('control: without the originals the same harness sees the recorder tasks (falls back to the page, never throws)', async () => {
    installZone(false);
    await sliced();
    expect(patched.count).toBeGreaterThan(0);
    expect(patched.names).toContain('port.addEventListener');
  });
});

describe('P22: unit', () => {
  it('uses Zone.__symbol__ names, and falls back to the live global at call time', async () => {
    const utils = await import('@rrweb/utils');
    const calls: string[] = [];
    g.Zone = { __symbol__: (n: string) => '__renamed__' + n };
    g.__renamed__setTimeout = (fn: () => void) => {
      calls.push('orig');
      fn();
      return 1;
    };
    let ran = 0;
    utils.untaintedSetTimeout(() => ran++, 0);
    expect(calls).toEqual(['orig']);
    expect(ran).toBe(1);
    delete g.Zone;
    delete g.__renamed__setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout');
    utils.untaintedSetTimeout(() => ran++, 0);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    // a throwing Zone.__symbol__ is ignored
    g.Zone = {
      __symbol__: () => {
        throw new Error('x');
      },
    };
    expect(() => utils.untaintedSetTimeout(() => ran++, 0)).not.toThrow();
    delete g.Zone;
  });
});

describe('P22: a page that replaces window.Proxy (unit)', () => {
  const realProxy = g.Proxy;
  afterEach(() => {
    g.Proxy = realProxy;
    vi.restoreAllMocks();
  });
  const plus1 = (P: ProxyConstructor) => {
    const wrapped = new P((a: number) => a, {
      apply: (t: (a: number) => number, _this: unknown, args: [number]) =>
        t(...args) + 1,
    }) as unknown as (a: number) => number;
    return wrapped(1);
  };
  const load = async (before: () => void) => {
    vi.resetModules();
    before();
    try {
      return await import('@rrweb/utils');
    } finally {
      g.Proxy = realProxy;
    }
  };

  it('keeps the global when it is native', async () => {
    const utils = await load(() => undefined);
    expect(utils.getUntaintedProxy()).toBe(realProxy);
  });

  it('creates no iframe at import or call time when the global is broken (no realm recovery), and imports without a native Proxy', async () => {
    const createElement = vi.spyOn(document, 'createElement');
    await load(() => {
      g.Proxy = function BrokenProxy() {
        return {};
      };
    });
    // the whole recorder entry imported with the broken global: its deprecated `_mirror` proxy is skipped
    vi.resetModules();
    g.Proxy = function BrokenProxy() {
      return {};
    };
    try {
      await import('../../src');
    } finally {
      g.Proxy = realProxy;
    }
    expect(createElement.mock.calls.filter(([t]) => t === 'iframe')).toEqual(
      [],
    );
  });

  it('falls back to an apply-only wrapper when nothing can be recovered, and never throws', async () => {
    vi.spyOn(document, 'createElement').mockImplementation((() => {
      throw new Error('no iframes');
    }) as never);
    const utils = await load(() => {
      g.Proxy = undefined;
    });
    g.Proxy = undefined;
    let P: ProxyConstructor | undefined;
    expect(() => (P = utils.getUntaintedProxy())).not.toThrow();
    g.Proxy = realProxy;
    expect(plus1(P!)).toBe(2);
  });
});

describe('P22: the recorder source schedules nothing through the page globals', () => {
  // Every timer, frame, microtask, message task and page listener the recorder schedules goes through `@rrweb/utils`'s
  // untainted versions (the real-zone.js tests measure it; this catches a new bare call, also `window.`/`globalThis.`/
  // `win.` ones, `.then` on `scheduler.yield()` and bare `addEventListener`). Comments and strings are blanked first.
  const roots = [
    path.resolve(__dirname, '../../src/record'),
    path.resolve(__dirname, '../../src/utils.ts'),
    path.resolve(__dirname, '../../../rrweb-snapshot/src'),
  ];
  const files = (p: string): string[] =>
    fs.statSync(p).isDirectory()
      ? fs.readdirSync(p).flatMap((f) => files(path.join(p, f)))
      : p.endsWith('.ts')
      ? [p]
      : [];
  const blank = (src: string) =>
    src
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/(^|[^:\w'"`])\/\/[^\n]*/g, (_, p: string) => p)
      .replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, "''");
  const bare =
    /(?<![\w$])(?:(?:window|globalThis|self|win)\.)?(?:setTimeout|clearTimeout|setInterval|clearInterval|requestAnimationFrame|cancelAnimationFrame|queueMicrotask|requestIdleCallback)\s*\(|\.onmessage\s*=|new MessageChannel|scheduler\.yield\(\)\s*\.then|\.(?:add|remove)EventListener\s*\(/;
  it('has no bare timers, onmessage, scheduler.yield().then, or addEventListener', () => {
    const found: string[] = [];
    for (const f of roots.flatMap(files)) {
      if (f.endsWith('image-bitmap-data-url-worker.ts')) continue; // runs inside the worker
      blank(fs.readFileSync(f, 'utf8'))
        .split('\n')
        .forEach((line, i) => {
          // the fallback when the untainted listener could not be added
          if (line.includes('worker.onmessage = onWorkerMessage')) return;
          if (bare.test(line))
            found.push(`${path.basename(f)}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(found).toEqual([]);
  });
  it('the scan itself sees a window./win. call, a then on a yield, and a bare listener', () => {
    for (const line of [
      'window.setTimeout(fn, 0);',
      'return void globalThis.setTimeout(fn, 0);',
      'win.requestAnimationFrame(cb)',
      'scheduler.yield().then(fn)',
      'el.addEventListener("x", f)',
    ])
      expect(bare.test(blank(line))).toBe(true);
    for (const line of [
      '// setTimeout(x)',
      'const s = "setTimeout(";',
      'untaintedSetTimeout(fn, 0)',
    ])
      expect(bare.test(blank(line))).toBe(false);
  });
});
