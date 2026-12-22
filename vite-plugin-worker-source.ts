import { build } from 'esbuild';
import type { Plugin } from 'vite';

/**
 * Query that turns a worker entry into its bundled SOURCE TEXT (a string), instead of Vite's own `?worker&inline`
 * constructor. The recorder needs the text, not a constructor, so that it builds the Worker URL itself and can pass it
 * through a Trusted Types policy (P30). Vite's generated wrapper does `new Worker(<string>)`, which a page that enforces
 * `require-trusted-types-for 'script'` refuses, and there is no seam to change that.
 */
export const WORKER_SOURCE_QUERY = '?worker-source';

/**
 * `import src from './x-worker?worker-source'` is the bundled (IIFE, minified) text of `./x-worker`.
 *
 * With `inline: false` (the Chrome web store build, which forbids inlined workers) the default export is instead the
 * worker CONSTRUCTOR of Vite's plain `?worker` (a separate emitted file), so the caller can tell the two apart by type.
 */
export function workerSourcePlugin({
  inline = true,
}: { inline?: boolean } = {}): Plugin {
  return {
    name: 'rrweb-worker-source',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!source.endsWith(WORKER_SOURCE_QUERY)) return null;
      const resolved = await this.resolve(
        source.slice(0, -WORKER_SOURCE_QUERY.length),
        importer,
        { ...options, skipSelf: true },
      );
      return resolved ? resolved.id + WORKER_SOURCE_QUERY : null;
    },
    async load(id) {
      if (!id.endsWith(WORKER_SOURCE_QUERY)) return null;
      const file = id.slice(0, -WORKER_SOURCE_QUERY.length);
      if (!inline) {
        return `import Worker from ${JSON.stringify(
          file + '?worker',
        )};\nexport default Worker;`;
      }
      const result = await build({
        entryPoints: [file],
        bundle: true,
        write: false,
        format: 'iife',
        minify: true,
        target: 'es2019',
        legalComments: 'none',
      });
      this.addWatchFile(file);
      return `export default ${JSON.stringify(result.outputFiles[0].text)};`;
    },
  };
}
