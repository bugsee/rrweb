/**
 * @vitest-environment jsdom
 */
// Bugsee P30: the canvas snapshot worker's URL goes through a Trusted Types policy (an injected one, else the private
// `bugsee-rrweb`), so a page that enforces `require-trusted-types-for 'script'` keeps its canvas snapshots.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Mirror } from 'rrweb-snapshot';
import {
  canCreateImageBitmapWorker,
  createImageBitmapWorker,
  resetNamedPolicyForTests,
  TRUSTED_TYPES_POLICY_NAME,
} from '../../src/record/observers/canvas/image-bitmap-worker';
import { CanvasManager } from '../../src/record/observers/canvas/canvas-manager';

type G = Record<string, any>;
const g = globalThis as unknown as G;

/** A TrustedScriptURL stand-in, so a test can tell the wrapped value from the raw string. */
class Trusted {
  constructor(public readonly value: string) {}
}

let made: { arg: unknown; worker: FakeWorker }[];
let listeners: Map<string, () => void>;
let revoked: string[];
let workerThrows: (arg: unknown) => boolean;
const valueOf = (arg: unknown): string =>
  arg instanceof Trusted ? arg.value : String(arg);

class FakeWorker {
  onmessage: unknown = null;
  constructor(public arg: unknown) {
    if (workerThrows(arg)) throw new TypeError('requires a TrustedScriptURL');
    made.push({ arg, worker: this });
  }
  addEventListener(type: string, fn: () => void) {
    listeners.set(type, fn);
  }
  removeEventListener() {}
  postMessage() {}
  terminate() {}
}

/** A fake `window.trustedTypes` that records its policies; `enforce` makes the Worker refuse a plain string. */
function installTrustedTypes(
  createPolicy?: (name: string, rules: any) => any,
): { created: { name: string; rules: any }[] } {
  const created: { name: string; rules: any }[] = [];
  g.trustedTypes = {
    createPolicy:
      createPolicy ??
      ((name: string, rules: any) => {
        created.push({ name, rules });
        return {
          createScriptURL: (u: string) => new Trusted(rules.createScriptURL(u)),
        };
      }),
  };
  return { created };
}

beforeEach(() => {
  made = [];
  listeners = new Map();
  revoked = [];
  workerThrows = (arg) => typeof arg === 'string';
  resetNamedPolicyForTests();
  vi.stubGlobal('Worker', FakeWorker);
  let n = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(
    () => `blob:https://page.test/${++n}`,
  );
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u) => {
    revoked.push(u);
  });
});
afterEach(() => {
  delete g.trustedTypes;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('P30: the canvas snapshot worker and Trusted Types', () => {
  it('a page without Trusted Types gets the blob string, as before', () => {
    workerThrows = () => false;
    const w = createImageBitmapWorker();
    expect(made).toHaveLength(1);
    expect(made[0].arg).toBe('blob:https://page.test/1');
    expect(made[0].worker).toBe(w);
  });

  it('wraps the blob URL in ONE private policy named bugsee-rrweb', () => {
    const { created } = installTrustedTypes();
    createImageBitmapWorker();
    expect(created).toHaveLength(1);
    expect(created[0].name).toBe('bugsee-rrweb');
    expect(TRUSTED_TYPES_POLICY_NAME).toBe('bugsee-rrweb');
    expect(made[0].arg).toBeInstanceOf(Trusted);
    expect((made[0].arg as Trusted).value).toBe('blob:https://page.test/1');
  });

  it('caches the policy: a second worker creates no second policy', () => {
    const { created } = installTrustedTypes();
    createImageBitmapWorker();
    createImageBitmapWorker();
    expect(created).toHaveLength(1);
    expect(made.map((m) => (m.arg as Trusted).value)).toEqual([
      'blob:https://page.test/1',
      'blob:https://page.test/2',
    ]);
  });

  it('the policy refuses every URL but the one being handed to the Worker', () => {
    const { created } = installTrustedTypes();
    createImageBitmapWorker();
    const rules = created[0].rules;
    // outside a worker build nothing is allowed
    expect(() => rules.createScriptURL('blob:https://page.test/1')).toThrow(
      TypeError,
    );
    expect(() => rules.createScriptURL('https://evil.test/x.js')).toThrow(
      TypeError,
    );
  });

  it('the policy is closed again even when the Worker constructor throws', () => {
    const { created } = installTrustedTypes();
    workerThrows = () => true;
    expect(() => createImageBitmapWorker()).toThrow(TypeError);
    expect(() => created[0].rules.createScriptURL('data:x')).toThrow(TypeError);
    expect(() =>
      created[0].rules.createScriptURL('blob:https://page.test/1'),
    ).toThrow(TypeError);
  });

  it('falls back to the data: URL, also through the policy, when the blob Worker throws', () => {
    const { created } = installTrustedTypes();
    workerThrows = (arg) => valueOf(arg).startsWith('blob:');
    createImageBitmapWorker();
    expect(created).toHaveLength(1);
    expect(made).toHaveLength(1);
    const arg = made[0].arg as Trusted;
    expect(arg).toBeInstanceOf(Trusted);
    expect(arg.value.startsWith('data:text/javascript;charset=utf-8,')).toBe(
      true,
    );
  });

  it('a named-policy URL the page then REFUSES at the Worker constructor falls through to the plain string (a page that accepts strings but not this policy)', () => {
    installTrustedTypes();
    // the page refuses a TrustedScriptURL here but accepts the plain string
    workerThrows = (arg) => arg instanceof Trusted;
    createImageBitmapWorker();
    expect(made).toHaveLength(1);
    expect(made[0].arg).toBe('blob:https://page.test/1');
  });

  it('uses the data: URL when no blob URL can be made', () => {
    installTrustedTypes();
    (URL.createObjectURL as any).mockImplementation(() => '');
    createImageBitmapWorker();
    expect((made[0].arg as Trusted).value).toMatch(/^data:text\/javascript/);
  });

  it('behaves as today when the page refuses the policy name (allowlist): strings, which the page rejects', () => {
    const createPolicy = vi.fn(() => {
      throw new TypeError('Policy "bugsee-rrweb" disallowed');
    });
    installTrustedTypes(createPolicy);
    expect(() => createImageBitmapWorker()).toThrow(TypeError);
    // blob string, then data string: both refused by the page, as before
    expect(made).toHaveLength(0);
    // the refusal is remembered: no further createPolicy (each one is a CSP violation report)
    expect(() => createImageBitmapWorker()).toThrow(TypeError);
    expect(createPolicy).toHaveBeenCalledTimes(1);
  });

  it('a refused policy name on a page that still accepts strings: the blob string worker starts, no blob wasted', () => {
    installTrustedTypes(() => {
      throw new TypeError('Policy "bugsee-rrweb" disallowed');
    });
    workerThrows = () => false;
    createImageBitmapWorker();
    expect(made).toHaveLength(1);
    expect(made[0].arg).toBe('blob:https://page.test/1');
    expect(revoked).toEqual([]);
  });

  it('a named policy whose createScriptURL throws still leaves the string path (a page that accepts strings)', () => {
    installTrustedTypes(() => ({
      createScriptURL: () => {
        throw new TypeError('policy refuses');
      },
    }));
    workerThrows = () => false;
    createImageBitmapWorker();
    expect(made).toHaveLength(1);
    expect(made[0].arg).toBe('blob:https://page.test/1');
  });

  it('createPolicy returning nothing usable is a refusal too', () => {
    installTrustedTypes(() => ({ createScriptURL: () => null }));
    expect(() => createImageBitmapWorker()).toThrow(TypeError);
  });

  it('a page without createPolicy is checked once, not on every worker build', () => {
    let reads = 0;
    Object.defineProperty(g, 'trustedTypes', {
      configurable: true,
      get() {
        reads++;
        return {};
      },
    });
    workerThrows = () => false;
    createImageBitmapWorker();
    createImageBitmapWorker();
    expect(reads).toBe(1);
  });

  it('what the policy accepts does not depend on anything a page can patch (Set.prototype)', () => {
    const { created } = installTrustedTypes();
    createImageBitmapWorker();
    const has = Set.prototype.has;
    Set.prototype.has = () => true; // a hostile page script
    try {
      expect(() =>
        created[0].rules.createScriptURL('https://evil.test/x.js'),
      ).toThrow(TypeError);
    } finally {
      Set.prototype.has = has;
    }
  });

  it('a trustedTypes object without createPolicy is no policy', () => {
    g.trustedTypes = {};
    expect(() => createImageBitmapWorker()).toThrow(TypeError);
  });

  describe('an injected policy', () => {
    it('as an object with createScriptURL: used, and the named policy is never created', () => {
      const { created } = installTrustedTypes();
      const seen: string[] = [];
      createImageBitmapWorker({
        createScriptURL: (u) => {
          seen.push(u);
          return new Trusted('app:' + u);
        },
      });
      expect(created).toHaveLength(0);
      expect(seen).toEqual(['blob:https://page.test/1']);
      expect((made[0].arg as Trusted).value).toBe(
        'app:blob:https://page.test/1',
      );
    });

    it('as a function: used', () => {
      installTrustedTypes();
      createImageBitmapWorker((u) => new Trusted('fn:' + u));
      expect((made[0].arg as Trusted).value).toBe(
        'fn:blob:https://page.test/1',
      );
    });

    it('works on a page that refuses the named policy (the strict allowlist case)', () => {
      installTrustedTypes(() => {
        throw new TypeError('disallowed');
      });
      createImageBitmapWorker((u) => new Trusted('app:' + u));
      expect(made).toHaveLength(1);
      expect((made[0].arg as Trusted).value).toBe(
        'app:blob:https://page.test/1',
      );
    });

    it('also wraps the data: fallback', () => {
      workerThrows = (arg) => valueOf(arg).includes('blob:');
      createImageBitmapWorker((u) => new Trusted('app:' + u));
      expect((made[0].arg as Trusted).value).toMatch(
        /^app:data:text\/javascript/,
      );
    });

    it('one whose answer the page then REFUSES at the Worker constructor falls through to the named policy', () => {
      const { created } = installTrustedTypes();
      // `(u) => u` answers the plain string, which an enforcing page refuses
      createImageBitmapWorker((u) => u);
      expect(created).toHaveLength(1);
      expect(made).toHaveLength(1);
      expect(made[0].arg).toBeInstanceOf(Trusted);
    });

    it('one that throws or answers null falls through to the named policy', () => {
      const { created } = installTrustedTypes();
      createImageBitmapWorker(() => {
        throw new Error('no');
      });
      createImageBitmapWorker(() => null);
      expect(created).toHaveLength(1);
      expect(made).toHaveLength(2);
      for (const m of made) expect(m.arg).toBeInstanceOf(Trusted);
    });

    it('one that fails on a page that also refuses the named policy passes the string through, as before', () => {
      installTrustedTypes(() => {
        throw new TypeError('disallowed');
      });
      expect(() =>
        createImageBitmapWorker(() => {
          throw new Error('no');
        }),
      ).toThrow(TypeError);
    });
  });

  it('the blob carries its own release: the worker frees its URL as its first act, so the page holds no blob after it starts', () => {
    let blobText = '';
    const Blob0 = globalThis.Blob;
    vi.stubGlobal(
      'Blob',
      class extends Blob0 {
        constructor(parts: BlobPart[], opts?: BlobPropertyBag) {
          super(parts, opts);
          blobText = String(parts[0]);
        }
      },
    );
    workerThrows = () => false;
    createImageBitmapWorker();
    // the prefix runs in the worker, before the worker code, and is no sink
    expect(
      blobText.startsWith(
        'try{(self.URL||self.webkitURL).revokeObjectURL(self.location.href)}catch(e){}\n',
      ),
    ).toBe(true);
    // the page side frees nothing while the worker is alive
    expect(revoked).toEqual([]);
  });

  it('frees the blob URL when the worker reports an error (a CSP refusing blob: reports asynchronously, the prefix never runs)', () => {
    installTrustedTypes();
    createImageBitmapWorker();
    expect(revoked).toEqual([]);
    listeners.get('error')!();
    expect(revoked).toEqual(['blob:https://page.test/1']);
  });

  it('the probe frees the blob URL of the worker it terminated before it ran', () => {
    installTrustedTypes();
    expect(canCreateImageBitmapWorker()).toBe(true);
    expect(revoked).toEqual(['blob:https://page.test/1']);
  });

  it('frees the blob URL when no worker could start from it (the fallback goes on with the data: URL)', () => {
    installTrustedTypes();
    workerThrows = (arg) => valueOf(arg).startsWith('blob:');
    createImageBitmapWorker();
    expect(revoked).toEqual(['blob:https://page.test/1']);
  });

  it('a refusing revokeObjectURL never breaks the fallback', () => {
    installTrustedTypes();
    workerThrows = (arg) => valueOf(arg).startsWith('blob:');
    (URL.revokeObjectURL as any).mockImplementation(() => {
      throw new Error('x');
    });
    createImageBitmapWorker();
    expect(made).toHaveLength(1);
    expect(valueOf(made[0].arg)).toMatch(/^data:/);
  });

  it('the worker source is the bundled worker (a self-contained script, not a module import)', () => {
    let blobText = '';
    let blobType: string | undefined;
    const Blob0 = globalThis.Blob;
    vi.stubGlobal(
      'Blob',
      class extends Blob0 {
        constructor(parts: BlobPart[], opts?: BlobPropertyBag) {
          super(parts, opts);
          blobText = String(parts[0]);
          blobType = opts?.type;
        }
      },
    );
    workerThrows = () => false;
    createImageBitmapWorker();
    expect(blobType).toBe('text/javascript;charset=utf-8');
    expect(blobText).toContain('onmessage');
    expect(blobText).not.toMatch(/^\s*import[\s{]/m);
  });

  it('the CanvasManager builds its snapshot worker through the injected policy (record option plumbing)', () => {
    installTrustedTypes();
    const win = window as any;
    const manager = new CanvasManager({
      recordCanvas: true,
      mutationCb: () => {},
      win,
      blockClass: 'rr-block',
      blockSelector: null,
      mirror: new Mirror(),
      sampling: 1,
      dataURLOptions: {},
      workerScriptURLPolicy: (u) => new Trusted('app:' + u),
    });
    expect(made).toHaveLength(1);
    expect((made[0].arg as Trusted).value).toBe('app:blob:https://page.test/1');
    manager.reset();
  });

  it('no canvas recording builds no worker', () => {
    installTrustedTypes();
    new CanvasManager({
      recordCanvas: false,
      mutationCb: () => {},
      win: window as any,
      blockClass: 'rr-block',
      blockSelector: null,
      mirror: new Mirror(),
      sampling: 1,
      dataURLOptions: {},
    }).reset();
    expect(made).toHaveLength(0);
  });
});

describe('P30: the policy is private to its copy of the recorder', () => {
  const MODULE = '../../src/record/observers/canvas/image-bitmap-worker';

  it('nothing on the page global can reach the policy or its allow set', () => {
    installTrustedTypes();
    createImageBitmapWorker();
    const symbols = Object.getOwnPropertySymbols(self).filter((s) =>
      String(s.description).includes('bugsee'),
    );
    expect(symbols).toEqual([]);
    expect(
      Object.getOwnPropertyNames(self).filter((n) => /bugsee/i.test(n)),
    ).toEqual([]);
  });

  it('a second copy of the recorder creates its own policy (a duplicate-name refusal then falls through to the strings)', async () => {
    const createPolicy = vi
      .fn()
      .mockImplementationOnce((_n: string, rules: any) => ({
        createScriptURL: (u: string) => new Trusted(rules.createScriptURL(u)),
      }))
      .mockImplementation(() => {
        throw new TypeError('duplicate policy name');
      });
    installTrustedTypes(createPolicy);
    const first = await import(MODULE);
    first.resetNamedPolicyForTests();
    first.createImageBitmapWorker();
    expect(made[0].arg).toBeInstanceOf(Trusted);
    vi.resetModules();
    const second = await import(MODULE);
    expect(second).not.toBe(first); // really another copy
    // the page refuses strings: the second copy has nothing to use, exactly as before P30
    expect(() => second.createImageBitmapWorker()).toThrow(TypeError);
    expect(createPolicy).toHaveBeenCalledTimes(2);
  });
});

describe('P30: the non-inline (web store) build', () => {
  it('constructs the plain worker class, without building any URL', async () => {
    vi.resetModules();
    const ctor = vi.fn();
    class Plain {
      constructor() {
        ctor();
      }
    }
    vi.doMock(
      '../../src/record/workers/image-bitmap-data-url-worker?worker-source',
      () => ({ default: Plain }),
    );
    const mod = await import(
      '../../src/record/observers/canvas/image-bitmap-worker'
    );
    const w = mod.createImageBitmapWorker();
    expect(w).toBeInstanceOf(Plain);
    expect(ctor).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    vi.doUnmock(
      '../../src/record/workers/image-bitmap-data-url-worker?worker-source',
    );
  });
});

describe('P30: canCreateImageBitmapWorker (the host probe)', () => {
  it('a probe that ends on the data: fallback (no blob URL to free) is still true', () => {
    installTrustedTypes();
    workerThrows = (arg) => valueOf(arg).startsWith('blob:');
    expect(canCreateImageBitmapWorker()).toBe(true);
    expect(valueOf(made[0].arg)).toMatch(/^data:/);
  });

  it('uses webkitURL where URL is absent', () => {
    workerThrows = () => false;
    const create = vi.fn(() => 'blob:https://page.test/webkit');
    const URL0 = globalThis.URL;
    vi.stubGlobal('URL', undefined);
    vi.stubGlobal('webkitURL', {
      createObjectURL: create,
      revokeObjectURL: () => {},
    });
    try {
      createImageBitmapWorker();
    } finally {
      vi.stubGlobal('URL', URL0);
    }
    expect(create).toHaveBeenCalledTimes(1);
    expect(made[0].arg).toBe('blob:https://page.test/webkit');
  });

  it('is true and terminates the probe worker when the worker can be built', () => {
    installTrustedTypes();
    const term = vi.spyOn(FakeWorker.prototype, 'terminate');
    expect(canCreateImageBitmapWorker()).toBe(true);
    expect(made).toHaveLength(1);
    expect(term).toHaveBeenCalledTimes(1);
  });

  it('is false when every way is refused (an allowlist without bugsee-rrweb)', () => {
    installTrustedTypes(() => {
      throw new TypeError('disallowed');
    });
    expect(canCreateImageBitmapWorker()).toBe(false);
  });

  it('is true with an injected policy on such a page', () => {
    installTrustedTypes(() => {
      throw new TypeError('disallowed');
    });
    expect(canCreateImageBitmapWorker((u) => new Trusted(u))).toBe(true);
  });

  it('a Worker whose terminate throws still counts as built', () => {
    workerThrows = () => false;
    vi.spyOn(FakeWorker.prototype, 'terminate').mockImplementation(() => {
      throw new Error('x');
    });
    expect(canCreateImageBitmapWorker()).toBe(true);
  });

  it('is exposed as record.canBuildCanvasWorker', async () => {
    const { record } = await import('../../src/index');
    installTrustedTypes();
    expect(record.canBuildCanvasWorker()).toBe(true);
  });
});

describe('P30: through record()', () => {
  it('record() hands workerScriptURLPolicy to the snapshot worker, and canBuildCanvasWorker(policy) uses it', async () => {
    vi.resetModules(); // a fresh recorder: no cached named policy
    const { record } = await import('../../src/index');
    installTrustedTypes(() => {
      throw new TypeError('disallowed');
    });
    // refused everywhere but through the app's policy
    expect(record.canBuildCanvasWorker()).toBe(false);
    const seen: string[] = [];
    const policy = (u: string) => {
      seen.push(u);
      return new Trusted('app:' + u);
    };
    expect(record.canBuildCanvasWorker(policy)).toBe(true);
    expect(seen).toHaveLength(1);
    made.length = 0;
    document.body.innerHTML = '<canvas></canvas>';
    const stop = record({
      emit: () => {},
      recordCanvas: true,
      sampling: { canvas: 1 },
      workerScriptURLPolicy: policy,
    });
    expect(made).toHaveLength(1);
    expect(valueOf(made[0].arg)).toMatch(/^app:blob:/);
    stop?.();
  });
});
