// The Svelte 5 compiler makes every DOM component import `svelte/internal/init-operations`, which sets up Svelte's DOM
// operations when the module is evaluated and so reads `window`. The player could be imported where there is no DOM
// (server-side rendering, Node tests, a CommonJS or AMD loader) under Svelte 4; this keeps that working: the set-up
// runs when a window exists, as it does wherever the player is mounted. (Aliased in vite.config.ts.)
// Both paths are Svelte internals: package.json keeps svelte on a tilde range while this shim exists, and umd.test.ts
// fails if the player no longer loads without a DOM.
// @ts-expect-error -- an alias of vite.config.ts for a module Svelte's exports do not expose
import { init_operations } from 'svelte-dom-operations';

if (typeof window !== 'undefined') init_operations();
