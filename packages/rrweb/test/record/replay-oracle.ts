// Shared test oracle (Bugsee P9/P10): rebuild recorded events into a fresh document, the way the replayer applies them
// (full snapshot, then each mutation's removes, adds, texts and attributes), and compare with a rebuild of an
// independent snapshot of the live page taken with the same options.
import {
  EventType,
  IncrementalSource,
  type eventWithTime,
  type mutationData,
} from '@rrweb/types';
import {
  Mirror,
  buildNodeWithSN,
  createCache,
  rebuild,
  snapshot,
} from 'rrweb-snapshot';

/** Apply one mutation event the way the replayer does: removes, then adds (each waits for its parent and next sibling), texts, attributes. */
function applyMutation(
  doc: Document,
  mirror: Mirror,
  m: mutationData,
  strict: boolean,
) {
  for (const r of m.removes) {
    const n = mirror.getNode(r.id);
    if (!n) continue;
    // strict, as the replayer: a removal naming another parent than the node's only unmaps it
    if (strict && n.parentNode !== mirror.getNode(r.parentId)) {
      mirror.removeNodeFromMap(n);
      continue;
    }
    n.parentNode?.removeChild(n);
    mirror.removeNodeFromMap(n);
  }
  let pending = [...m.adds];
  while (pending.length) {
    const left: typeof pending = [];
    for (const add of pending) {
      const parent = mirror.getNode(add.parentId);
      const next = add.nextId === null ? null : mirror.getNode(add.nextId);
      if (!parent || (add.nextId !== null && !next)) {
        left.push(add);
        continue;
      }
      const built = buildNodeWithSN(add.node, {
        doc,
        mirror,
        skipChild: true,
        hackCss: false,
        cache: createCache(),
      });
      if (built) parent.insertBefore(built, next);
    }
    if (left.length === pending.length)
      throw new Error(`${left.length} adds never found their parent`);
    pending = left;
  }
  for (const t of m.texts) {
    const n = mirror.getNode(t.id);
    if (n) n.textContent = t.value;
  }
  for (const a of m.attributes) {
    const el = mirror.getNode(a.id) as Element | null;
    if (!el) continue;
    for (const [name, value] of Object.entries(a.attributes)) {
      if (value === null) el.removeAttribute(name);
      else if (typeof value === 'string') el.setAttribute(name, value);
      else {
        const style = (el as HTMLElement).style;
        for (const [prop, v] of Object.entries(value)) {
          if (v === false) style.removeProperty(prop);
          else if (typeof v === 'string') style.setProperty(prop, v);
          else style.setProperty(prop, v[0], v[1]);
        }
      }
    }
  }
}

export function replay(events: eventWithTime[], strict = false): string {
  let doc: Document | null = null;
  let mirror = new Mirror();
  for (const e of events) {
    if (e.type === EventType.FullSnapshot) {
      mirror = new Mirror();
      doc = document.implementation.createHTMLDocument('');
      rebuild(e.data.node, {
        doc,
        mirror,
        cache: createCache(),
        hackCss: false,
      });
    } else if (
      doc &&
      e.type === EventType.IncrementalSnapshot &&
      e.data.source === IncrementalSource.Mutation
    ) {
      applyMutation(doc, mirror, e.data, strict);
    }
  }
  if (!doc) throw new Error('no full snapshot recorded');
  return doc.body.outerHTML;
}

/** The live page as a fresh, independent snapshot with `options` would show it. */
export function expected(options: Parameters<typeof snapshot>[1] = {}): string {
  const node = snapshot(document, { ...options, mirror: new Mirror() });
  const doc = document.implementation.createHTMLDocument('');
  rebuild(node!, {
    doc,
    mirror: new Mirror(),
    cache: createCache(),
    hackCss: false,
  });
  return doc.body.outerHTML;
}
