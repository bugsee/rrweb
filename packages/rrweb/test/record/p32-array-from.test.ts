/**
 * @vitest-environment jsdom
 */
// Bugsee P32 (bugsee-javascript#970): the recorder never reads the page's CURRENT `Array.from`. Prototype.js 1.6 / 1.7
// replaces it with `$A`, which answers [] for a Set and drops the mapper, and may load after the recorder: the Sets of
// changed nodes a sliced snapshot re-masks were then empty, and masked text was recorded in clear.
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { EventType, type eventWithTime } from '@rrweb/types';
import { record } from '../../src';

const nativeFrom = Array.from;

/** Prototype 1.6.0.3's `$A`, which it installs as `Array.from`. */
function prototypeFrom(iterable: any): unknown[] {
  if (!iterable) return [];
  if ('toArray' in Object(iterable)) return iterable.toArray();
  let length: number = iterable.length || 0;
  const results = new Array(length);
  while (length--) results[length] = iterable[length];
  return results;
}
const loadPrototype = () => {
  Array.from = prototypeFrom as unknown as typeof Array.from;
};

const g = globalThis as unknown as { scheduler?: unknown };
let resolvers: Array<() => void> = [];
let events: eventWithTime[] = [];
let stop: (() => void) | undefined;

// Vitest sends results with the `Array.from` that these tests replace: from a timer of 100 ms (at most two in a row) and
// around its hooks. A result sent meanwhile is lost, or the call throws. So each test first waits until nothing is left
// to send, and puts the native one back before it ends (`afterEach` does so too, for a test that timed out).
const restore = () => {
  Array.from = nativeFrom;
  stop?.();
  stop = undefined;
};
const RUNNER_IDLE_MS = 250;
const it = (name: string, run: () => void | Promise<void>) =>
  test(name, async () => {
    await new Promise((resolve) => setTimeout(resolve, RUNNER_IDLE_MS));
    try {
      await run();
    } finally {
      restore();
    }
  });

beforeEach(() => {
  resolvers = [];
  events = [];
  g.scheduler = {
    yield: () => new Promise<void>((resolve) => resolvers.push(resolve)),
  };
});
afterEach(() => {
  restore();
  delete g.scheduler;
  document.body.innerHTML = '';
});

const task = () => new Promise((resolve) => setTimeout(resolve, 0));
const tick = async () => {
  resolvers.shift()?.();
  await task();
};
const full = () => events.filter((e) => e.type === EventType.FullSnapshot);

function start(options: Record<string, unknown>) {
  stop = record({
    emit: (e) => events.push(e),
    sliceSnapshot: { budgetMs: 0 },
    ...options,
  });
}

async function untilSerialized(node: Node) {
  for (let i = 0; i < 2000 && !record.mirror.hasNode(node); i++) await tick();
  expect(record.mirror.hasNode(node)).toBe(true);
  expect(full()).toHaveLength(0);
}

async function untilSnapshot() {
  for (let i = 0; i < 2000 && full().length === 0; i++) await tick();
  expect(full()).toHaveLength(1);
  await task();
}

const rows = Array.from({ length: 200 }, (_, i) => `<p>row ${i}</p>`).join('');
const page = () => {
  document.body.innerHTML = `<div id="z" class="shown"><p id="t">SECRET_TEXT</p></div>${rows}`;
};
const zone = () => document.getElementById('z')!;

describe('a library replaces Array.from after the recorder loaded', () => {
  for (const [name, options, hide] of [
    [
      'maskTextClass',
      { maskTextClass: 'mk' },
      () => zone().classList.add('mk'),
    ],
    [
      'maskAllText',
      { maskAllText: true, unmaskTextClass: 'shown' },
      () => zone().classList.remove('shown'),
    ],
  ] as const) {
    it(`${name}: masks text whose mark changed during a sliced snapshot`, async () => {
      page();
      loadPrototype();
      start(options);
      await untilSerialized(document.getElementById('t')!.firstChild!);
      hide();
      await untilSnapshot();
      expect(JSON.stringify(events)).not.toContain('SECRET_TEXT');
    });
  }

  it('re-checks the attributes of the ancestors of a child-list change (maskAttributeFn)', async () => {
    document.body.innerHTML = `<div id="z" title="SECRET_TITLE"><ul id="u"><li id="only">x</li></ul></div>${rows}`;
    loadPrototype();
    start({
      maskAttributeFn: (n: string, v: string, el: Element) =>
        n === 'title' && !el.querySelector('li') ? '***' : v,
    });
    await untilSerialized(document.getElementById('u')!);
    // a removal alone: the changed list is the only way to the ancestors
    document.getElementById('only')!.remove();
    await untilSnapshot();
    expect(JSON.stringify(full()[0])).not.toContain('SECRET_TITLE');
  });

  it('keeps the mapped values: a textarea value and an inlined stylesheet', async () => {
    document.head.innerHTML = '<style>.a { color: red; }</style>';
    document.body.innerHTML = '<textarea id="ta">one</textarea>';
    loadPrototype();
    start({ sliceSnapshot: undefined });
    expect(JSON.stringify(full()[0])).toContain('color: red');
    document.getElementById('ta')!.textContent = 'two';
    await task();
    expect(JSON.stringify(events.slice(2))).toContain('"value":"two"');
    document.head.innerHTML = '';
  });
});

describe('Array.from already replaced when the recorder loads', () => {
  const loadModule = async () => {
    vi.resetModules();
    return await import('../../../utils/src/index');
  };
  // what the recorder does when it loads
  const load = async () => {
    const utils = await loadModule();
    utils.repairArrayFrom();
    return utils.arrayFrom;
  };
  const check = (from: typeof Array.from) => {
    expect(from(new Set([1, 2]))).toEqual([1, 2]);
    expect(from(new Set([1, 2]), (x, i) => `${x}@${i}`)).toEqual([
      '1@0',
      '2@1',
    ]);
    expect(from({ length: 2, 0: 'a', 1: 'b' })).toEqual(['a', 'b']);
    expect(from({ length: 1, 0: 'a' }, (x) => `${x}!`)).toEqual(['a!']);
  };

  // as the native one, with no frame to take it from
  const ownOne = async () => {
    const body = document.body;
    body.remove();
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      loadPrototype();
      return await load();
    } finally {
      debug.mockRestore();
      document.documentElement.appendChild(body);
    }
  };

  it('answers as the native one for array-likes and odd sources', async () => {
    const from = await ownOne();
    const same = (make: () => any) => {
      const got = from(make());
      const want = nativeFrom(make());
      expect(got).toStrictEqual(want);
      expect(Object.getPrototypeOf(got)).toBe(Array.prototype);
    };
    same(() => ({ length: 3, 1: 'b' }));
    same(() => ({ length: '2', 0: 'a', 1: 'b' }));
    same(() => ({ length: 1.5, 0: 'a', 1: 'b' }));
    same(() => ({ length: -1, 0: 'a' }));
    same(() => ({ [Symbol.iterator]: null, length: 1, 0: 'n' }));
    same(() => 'a\u{1F600}');
    expect(() =>
      from({ [Symbol.iterator]: 1, length: 1 } as unknown as Set<number>),
    ).toThrow(TypeError);
    // `length` is read once
    const growing = { length: 1, 0: 'a' };
    expect(
      from(growing, (x) => {
        growing.length = 3;
        return x;
      }),
    ).toEqual(['a']);
  });

  it('reads the iterator method once, and closes the iterator when the mapper throws', async () => {
    const from = await ownOne();
    let reads = 0;
    let closed = 0;
    const source = {
      get [Symbol.iterator]() {
        const read = ++reads;
        return function* () {
          try {
            yield read;
          } finally {
            closed++;
          }
        };
      },
    };
    expect(from(source as Iterable<number>)).toEqual([1]);
    expect(() =>
      from(source as Iterable<number>, () => {
        throw new Error('stop');
      }),
    ).toThrow('stop');
    expect(closed).toBe(2);
  });

  for (const [name, host] of [
    ['Array', Array.prototype],
    ['Object', Object.prototype],
  ] as const) {
    it(`writes past an index setter on ${name}.prototype, also one the mapper installs`, async () => {
      const from = await ownOne();
      const taken: unknown[] = [];
      let got: unknown[];
      try {
        got = from(new Set(['a', 'b']), (x, i) => {
          if (i === 0)
            Object.defineProperty(host, '1', {
              configurable: true,
              set: (v: unknown) => taken.push(v),
            });
          return x;
        });
      } finally {
        delete (host as unknown as Record<string, unknown>)['1'];
      }
      expect(taken).toEqual([]);
      expect(got).toEqual(['a', 'b']);
      expect(Object.getOwnPropertyDescriptor(got, 1)?.value).toBe('b');
    });
  }

  it('leaves the page alone when imported (a replay-only build), with its own loop', async () => {
    loadPrototype();
    const append = vi.spyOn(document.body, 'appendChild');
    const { arrayFrom } = await loadModule();
    expect(append).not.toHaveBeenCalled();
    append.mockRestore();
    expect(Array.from).toBe(prototypeFrom);
    expect(arrayFrom).not.toBe(prototypeFrom);
    check(arrayFrom);
  });

  it('removes its frame when the page refuses the write', async () => {
    Object.defineProperty(Array, 'from', {
      configurable: true,
      writable: false,
      value: prototypeFrom,
    });
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      const from = await load();
      expect(document.querySelector('iframe')).toBeNull();
      expect(debug).toHaveBeenCalled();
      check(from);
    } finally {
      debug.mockRestore();
      Object.defineProperty(Array, 'from', {
        configurable: true,
        writable: true,
        value: nativeFrom,
      });
    }
  });

  it('does nothing more on a page with a sound one', async () => {
    const append = vi.spyOn(document.body, 'appendChild');
    expect(await load()).toBe(nativeFrom);
    expect(append).not.toHaveBeenCalled();
    append.mockRestore();
  });

  it('is repaired by the recorder when it loads', async () => {
    vi.resetModules();
    const repair = vi.fn();
    vi.doMock('@rrweb/utils', async (original) => ({
      ...(await original<object>()),
      repairArrayFrom: repair,
    }));
    try {
      await import('../../src/record');
      expect(repair).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock('@rrweb/utils');
    }
  });

  it('takes a new frame’s native one and puts it back on the page', async () => {
    loadPrototype();
    const from = await load();
    expect(from).not.toBe(prototypeFrom);
    expect(Array.from).toBe(from);
    expect(document.querySelector('iframe')).toBeNull();
    check(from);
  });

  it('uses its own when no frame can be made (no body yet)', async () => {
    const body = document.body;
    body.remove();
    try {
      loadPrototype();
      const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
      const from = await load();
      expect(from).not.toBe(prototypeFrom);
      expect(Array.from).toBe(prototypeFrom);
      expect(debug).toHaveBeenCalled();
      debug.mockRestore();
      check(from);
      const self = { k: 2 };
      expect(
        from(
          [1],
          function (this: typeof self, x) {
            return x * this.k;
          },
          self,
        ),
      ).toEqual([2]);
    } finally {
      document.documentElement.appendChild(body);
    }
  });

  it('uses its own when the frame’s one answers wrongly too, or throws', async () => {
    const append = document.body.appendChild.bind(document.body);
    const spy = vi
      .spyOn(document.body, 'appendChild')
      .mockImplementation((node: any) => {
        const added = append(node);
        added.contentWindow.Array.from = () => [];
        return added;
      });
    Array.from = (() => {
      throw new Error('broken');
    }) as unknown as typeof Array.from;
    const broken = Array.from;
    const from = await load();
    spy.mockRestore();
    // a frame's one that fails the check is not put on the page
    expect(Array.from).toBe(broken);
    expect(document.querySelector('iframe')).toBeNull();
    check(from);
  });

  it('replaces one that is right for arrays and wrong for a Set', async () => {
    const arraysOnly = ((source: any, map?: any) =>
      Array.isArray(source)
        ? nativeFrom(source, map)
        : []) as unknown as typeof Array.from;
    Array.from = arraysOnly;
    const from = await load();
    expect(from).not.toBe(arraysOnly);
    check(from);
  });

  it('keeps the page’s own when it answers correctly', async () => {
    const replacement = ((...args: [any, any?, any?]) =>
      nativeFrom(...args)) as unknown as typeof Array.from;
    Array.from = replacement;
    expect(await load()).toBe(replacement);
  });
});

it('no record source reads the page’s Array.from', () => {
  const root = path.resolve(__dirname, '../../..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'replay') walk(p);
      } else if (/\.ts$/.test(p) && !/rebuild\.ts$/.test(p)) files.push(p);
    }
  };
  for (const pkg of ['rrweb', 'rrweb-snapshot', 'utils', 'types'])
    walk(path.join(root, pkg, 'src'));
  expect(files.length).toBeGreaterThan(20);
  const reads = files.flatMap((f) =>
    fs
      .readFileSync(f, 'utf8')
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .filter((line) => /\bArray\.from\b/.test(line))
      .map((line) => `${path.relative(root, f)}: ${line.trim()}`),
  );
  // the capture itself, and nothing else
  expect(reads.map((r) => r.split(':')[0])).toEqual(
    reads.map(() => 'utils/src/index.ts'),
  );
});
