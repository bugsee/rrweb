import workerSource from '../../workers/image-bitmap-data-url-worker?worker-source';
import { untaintedAddEventListener } from '@rrweb/utils';
import type { ImageBitmapDataURLRequestWorker } from '../../workers/image-bitmap-data-url-worker';

/**
 * A Trusted Types policy (anything with `createScriptURL`) or a factory function, supplied by the host application to turn
 * the recorder's own worker URL into the `TrustedScriptURL` its page accepts (`record({ workerScriptURLPolicy })`). Its
 * result is handed to `new Worker()` as is.
 */
export type WorkerScriptURLPolicy =
  | { createScriptURL(url: string): unknown }
  | ((url: string) => unknown);

/** The name of the one private policy the recorder creates, once per page, when no policy was supplied (P30). */
export const TRUSTED_TYPES_POLICY_NAME = 'bugsee-rrweb';

type PolicyLike = { createScriptURL(url: string): unknown };

type Host = {
  trustedTypes?: {
    createPolicy?(
      name: string,
      rules: { createScriptURL(url: string): string },
    ): PolicyLike;
  };
  URL?: typeof URL;
  webkitURL?: typeof URL;
};

/**
 * The state is PRIVATE to this module, on purpose: the policy's allowed URL is the only thing that keeps `bugsee-rrweb` from
 * blessing an arbitrary URL, so no other script on the page may reach it (a handle on a global would let any script mint a
 * `TrustedScriptURL`, which is what a `trusted-types` allowlist exists to prevent). The cost: a second copy of the recorder on
 * the same page cannot reuse the policy and is refused the name as a duplicate (unless the page's directive has
 * `'allow-duplicates'`); it falls through to the injected policy or the plain strings.
 */
/** The one URL the named policy may pass at this moment: the one the recorder is about to hand to `new Worker` (a plain string, compared with `===`: nothing a page can patch). */
let allowedURL: string | undefined;
/** `undefined` until the first attempt; `null` when the page refused the policy (an allowlist), which is not retried. */
let named: PolicyLike | null | undefined;

function getNamedPolicy(): PolicyLike | null {
  if (named !== undefined) return named;
  named = null;
  try {
    const tt = (self as unknown as Host).trustedTypes;
    if (tt && typeof tt.createPolicy === 'function') {
      named = tt.createPolicy(TRUSTED_TYPES_POLICY_NAME, {
        createScriptURL: (url) => {
          if (url !== allowedURL)
            throw new TypeError('bugsee-rrweb: only the recorder worker URL');
          return url;
        },
      });
    }
  } catch {
    // an allowlist (`trusted-types` CSP directive) that lacks the name, or a duplicate: as if there were no policy
    named = null;
  }
  return named;
}

/**
 * A worker blob's own first act: free the `blob:` URL it was started from (a worker that started has no more use for it, and
 * the page would otherwise hold the whole worker source in memory until it unloads). The `data:` fallback has no such URL.
 */
const REVOKE_SELF =
  'try{(self.URL||self.webkitURL).revokeObjectURL(self.location.href)}catch(e){}\n';

/**
 * `new Worker()` for the recorder's own `url`, trying in order: what the injected policy makes of it, what the named one makes
 * of it, the string itself. A candidate that the policy refuses (throws or answers nothing) or that the browser then refuses
 * at the constructor is skipped for the next one, so an app policy the page does not accept still leaves `bugsee-rrweb`; the
 * string comes last and throws the page's own error (a page without Trusted Types accepts it; one that refuses everything
 * fails exactly as before).
 */
function constructWorker(
  url: string,
  injected?: WorkerScriptURLPolicy,
): Worker {
  const attempt = (arg: unknown): Worker | undefined => {
    try {
      return new Worker(arg as string);
    } catch {
      return undefined;
    }
  };
  if (injected) {
    let arg: unknown;
    try {
      arg =
        typeof injected === 'function'
          ? injected(url)
          : injected.createScriptURL(url);
    } catch {
      // the app's policy refused it: try the named one
    }
    if (arg != null) {
      const worker = attempt(arg);
      if (worker) return worker;
    }
  }
  const policy = getNamedPolicy();
  if (policy) {
    let arg: unknown;
    allowedURL = url;
    try {
      arg = policy.createScriptURL(url);
    } catch {
      // refused
    } finally {
      allowedURL = undefined;
    }
    if (arg != null) {
      const worker = attempt(arg);
      if (worker) return worker;
    }
  }
  return new Worker(url);
}

/**
 * Builds the canvas snapshot worker (P30). It was Vite's `?worker&inline` wrapper, which gave `new Worker(<string>)` for a
 * `blob:` URL and then a `data:` one; that is a Trusted Types sink and a page that enforces
 * `require-trusted-types-for 'script'` throws on both, so the whole recorder failed to start. The same two attempts, in the
 * same order, now pass the URL through `injected` or the private `bugsee-rrweb` policy first. A page without Trusted Types
 * gets the strings, as before, and one that refuses the policy name keeps failing as before. In the non-inline (web store)
 * build the worker is Vite's own emitted file and `injected` has no effect.
 */
export function createImageBitmapWorker(
  injected?: WorkerScriptURLPolicy,
): ImageBitmapDataURLRequestWorker {
  return buildWorker(injected).worker;
}

type Built = {
  worker: ImageBitmapDataURLRequestWorker;
  /** The `blob:` URL the worker was started from, when it was (its own prefix frees it once it runs). */
  free?: () => void;
};

function buildWorker(injected?: WorkerScriptURLPolicy): Built {
  if (typeof workerSource !== 'string') {
    // the web-store build: Vite's own non-inline worker, no URL is built here
    return {
      worker:
        new (workerSource as unknown as new () => ImageBitmapDataURLRequestWorker)(),
    };
  }
  const urlApi = ((self as unknown as Host).URL ||
    (self as unknown as Host).webkitURL)!;
  const revoke = (url: string) => {
    try {
      urlApi.revokeObjectURL(url);
    } catch {
      // nothing to free
    }
  };
  let objURL: string | undefined;
  try {
    objURL = urlApi.createObjectURL(
      new Blob([REVOKE_SELF + workerSource], {
        type: 'text/javascript;charset=utf-8',
      }),
    );
    if (!objURL) throw new Error('no blob URL');
    const blobURL = objURL;
    const worker = constructWorker(
      blobURL,
      injected,
    ) as unknown as ImageBitmapDataURLRequestWorker;
    // a worker that never runs its script (a CSP refusing blob: reports asynchronously) cannot free the URL itself
    untaintedAddEventListener(worker as unknown as EventTarget, 'error', () =>
      revoke(blobURL),
    );
    return { worker, free: () => revoke(blobURL) };
  } catch {
    // nothing started from the blob URL, so nothing would free it
    if (objURL) revoke(objURL);
    return {
      worker: constructWorker(
        'data:text/javascript;charset=utf-8,' +
          encodeURIComponent(workerSource),
        injected,
      ) as unknown as ImageBitmapDataURLRequestWorker,
    };
  }
}

/**
 * Whether the canvas snapshot worker can be built on this page, by building the real one through the same path
 * (`injected`, then `bugsee-rrweb`, then the strings) and terminating it at once. A host reads this before it turns canvas
 * snapshots on, so a page that refuses every way (an allowlist) is known up front. The named policy this creates is the
 * cached one a later real worker reuses (private to this copy of the recorder). A worker terminated
 * before it ran cannot free its own `blob:` URL, so this does. It answers what a SYNCHRONOUS refusal shows (Trusted Types, an
 * unusable policy): a failure that only arrives later as the worker's `error` event (a `worker-src` CSP block under some engines,
 * a script that fails to load) is not seen here.
 */
export function canCreateImageBitmapWorker(
  injected?: WorkerScriptURLPolicy,
): boolean {
  try {
    const { worker, free } = buildWorker(injected);
    try {
      worker.terminate();
    } catch {
      // built, which is what is asked
    }
    free?.();
    return true;
  } catch {
    return false;
  }
}

/** Test seam: forget the cached named policy (a fresh page). */
export function resetNamedPolicyForTests(): void {
  named = undefined;
  allowedURL = undefined;
}
