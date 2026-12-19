/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from 'vitest';
import { EventType, IncrementalSource, type eventWithTime } from '@rrweb/types';
import { record } from '../../src';

// Anti-forgery / CSRF tokens ride in `<input type="hidden">`. `maskAllInputs: true` must mask them on every
// path (full snapshot and the mutation observer), and `maskAllInputs: false` must still leave them alone.

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

type SnapNode = {
  tagName?: string;
  attributes?: Record<string, unknown>;
  childNodes?: SnapNode[];
};
const findInputs = (n: SnapNode, out: SnapNode[] = []): SnapNode[] => {
  if (n.tagName === 'input') out.push(n);
  n.childNodes?.forEach((c) => findInputs(c, out));
  return out;
};

describe('record — hidden inputs under maskAllInputs', () => {
  let stop: (() => void) | undefined;
  afterEach(() => {
    stop?.();
    stop = undefined;
    document.body.innerHTML = '';
  });

  const start = (maskAllInputs: boolean) => {
    document.body.innerHTML =
      '<input id="t" type="hidden" value="csrf-token-123">';
    const events: eventWithTime[] = [];
    stop = record({ emit: (e) => events.push(e), maskAllInputs });
    return events;
  };

  const snapshotValue = (events: eventWithTime[]) => {
    const full = events.find((e) => e.type === EventType.FullSnapshot)!;
    const inputs = findInputs((full.data as { node: SnapNode }).node);
    return inputs[0].attributes!.value;
  };

  it('masks the token in the full snapshot', () => {
    expect(snapshotValue(start(true))).toBe('*'.repeat(14));
  });

  it('masks a token written later through the value attribute', async () => {
    const events = start(true);
    await tick();
    document.getElementById('t')!.setAttribute('value', 'rotated-token-999');
    await tick();
    const values = events
      .filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          e.data.source === IncrementalSource.Mutation,
      )
      .flatMap(
        (e) =>
          (
            e.data as {
              attributes: Array<{ attributes: Record<string, unknown> }>;
            }
          ).attributes,
      )
      .map((a) => a.attributes.value)
      .filter((v) => v !== undefined);
    expect(values.length).toBeGreaterThan(0);
    expect(values).not.toContain('rotated-token-999');
    expect(values).toContain('*'.repeat('rotated-token-999'.length));
  });

  it('leaves it alone under maskAllInputs: false', () => {
    expect(snapshotValue(start(false))).toBe('csrf-token-123');
  });
});
