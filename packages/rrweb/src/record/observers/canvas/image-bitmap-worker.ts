import { untaintedAddEventListener } from '@rrweb/utils';
import workerSource from '../../workers/image-bitmap-data-url-worker?worker-source';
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

/** The URLs the named policy may pass at this moment: only the one the recorder is about to hand to `new Worker`. */
const allowed = new Set<string>();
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
          if (!allowed.has(url))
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
 * The value to give `new Worker()` for the recorder's own `url`: from the injected policy, else from the named one, else
 * the string itself (a page without Trusted Types, or one that refuses both, where it fails exactly as before).
 */
function toWorkerURL(url: string, injected?: WorkerScriptURLPolicy): unknown {
  if (injected) {
    try {
      const out =
        typeof injected === 'function'
          ? injected(url)
          : injected.createScriptURL(url);
      if (out != null) return out;
    } catch {
      // the app's policy refused it: try the named one
    }
  }
  const policy = getNamedPolicy();
  if (policy) {
    allowed.add(url);
    try {
      const out = policy.createScriptURL(url);
      if (out != null) return out;
    } catch {
      // refused
    } finally {
      allowed.delete(url);
    }
  }
  return url;
}

/**
 * Builds the canvas snapshot worker (P30). It was Vite's `?worker&inline` wrapper, which gave `new Worker(<string>)` for a
 * `blob:` URL and then a `data:` one; that is a Trusted Types sink and a page that enforces
 * `require-trusted-types-for 'script'` throws on both, so the whole recorder failed to start. The same two attempts, in the
 * same order, now pass the URL through `injected` or the private `bugsee-rrweb` policy first. A page without Trusted Types
 * gets the strings, as before, and one that refuses the policy name keeps failing as before.
 */
export function createImageBitmapWorker(
  injected?: WorkerScriptURLPolicy,
): ImageBitmapDataURLRequestWorker {
  if (typeof workerSource !== 'string') {
    // the web-store build: Vite's own non-inline worker, no URL is built here
    return new (workerSource as unknown as new () => ImageBitmapDataURLRequestWorker)();
  }
  const make = (url: unknown) =>
    new Worker(url as string) as unknown as ImageBitmapDataURLRequestWorker;
  let objURL: string | undefined;
  try {
    const host = self as unknown as Host;
    const urlApi = host.URL || host.webkitURL;
    objURL = urlApi!.createObjectURL(
      new Blob([workerSource], { type: 'text/javascript;charset=utf-8' }),
    );
    if (!objURL) throw new Error('no blob URL');
    const blobURL = objURL;
    const worker = make(toWorkerURL(blobURL, injected));
    untaintedAddEventListener(worker as unknown as EventTarget, 'error', () => {
      urlApi!.revokeObjectURL(blobURL);
    });
    return worker;
  } catch {
    return make(
      toWorkerURL(
        'data:text/javascript;charset=utf-8,' +
          encodeURIComponent(workerSource),
        injected,
      ),
    );
  }
}

/**
 * Whether the canvas snapshot worker can be built on this page, by building the real one through the same path
 * (`injected`, then `bugsee-rrweb`, then the strings) and terminating it at once. A host reads this before it turns canvas
 * snapshots on, so a page that refuses every way (an allowlist) is known up front. The named policy this creates is the
 * cached one a later real worker reuses: nothing else ever calls `createPolicy` with the name.
 */
export function canCreateImageBitmapWorker(
  injected?: WorkerScriptURLPolicy,
): boolean {
  try {
    const worker = createImageBitmapWorker(injected);
    try {
      worker.terminate();
    } catch {
      // built, which is what is asked
    }
    return true;
  } catch {
    return false;
  }
}

/** Test seam: forget the cached named policy (a fresh page). */
export function resetNamedPolicyForTests(): void {
  named = undefined;
  allowed.clear();
}
