export default class {
  open = new Set(); events = new Map();
  onTestModuleCollected(m) { this.open.add(m.id); }
  onTestCaseResult(t) { const l = this.events.get(t.id) ?? []; l.push({ state: t.result()?.state, fileOpen: this.open.has(t.module.id) }); this.events.set(t.id, l); }
  onTestModuleEnd(m) { this.open.delete(m.id); }
  onTestRunEnd(modules) { const states = {}; let total = 0;
    for (const m of modules) for (const t of m.children.allTests()) { total++; const state = t.result()?.state; states[state] = (states[state] ?? 0) + 1; const events = this.events.get(t.id) ?? [];
      if (events.length !== 1 || !events[0].fileOpen || events[0].state !== state || !['passed', 'failed', 'skipped'].includes(state)) console.log('DIAG ' + JSON.stringify({ file: m.relativeModuleId, test: t.fullName, final: state, ms: t.diagnostic()?.duration, events })); }
    console.log('DIAG total ' + JSON.stringify({ total, states })); }
}
