/**
 * `?worker-source` (see `vite-plugin-worker-source.ts` at the repo root): the bundled text of a worker entry, or, in the
 * non-inline build, the worker constructor.
 */
declare module '*?worker-source' {
  const source: string | (new () => Worker);
  export default source;
}
