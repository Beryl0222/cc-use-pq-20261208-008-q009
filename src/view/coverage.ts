import type { Edition, SampleEvidence } from '../state/ledger.js';

export type Status = 'empty' | 'unknown' | 'clear' | 'drift' | 'disputed';

export interface Span {
  from: number;
  to: number;
  state: Status;
  support: string[];
}

export interface Sector {
  sector: string;
  spans: Span[];
  lengths: Record<Status, number>;
}

type Marker = { at: number; start: boolean; item: SampleEvidence };

function same(a: Span, b: Span): boolean {
  return a.state === b.state && a.support.length === b.support.length &&
    a.support.every((key, i) => key === b.support[i]);
}

function state(open: Map<string, SampleEvidence>): Status {
  if (open.size === 0) return 'empty';
  let drift = false;
  let clear = false;
  for (const { sample } of open.values()) {
    drift ||= sample.state === 'drift';
    clear ||= sample.state === 'clear';
  }
  return drift && clear ? 'disputed' : drift ? 'drift' : clear ? 'clear' : 'unknown';
}

function markers(items: SampleEvidence[], queryFrom?: number, queryTo?: number): Marker[] {
  const all: Marker[] = [];
  for (const item of items) {
    const left = Math.max(queryFrom ?? item.sample.from, item.sample.from);
    const right = Math.min(queryTo ?? item.sample.to, item.sample.to);
    if (left < right) {
      all.push({ at: left, start: true, item }, { at: right, start: false, item });
    }
  }
  return all.sort((a, b) => a.at - b.at || Number(a.start) - Number(b.start));
}

function cover(items: SampleEvidence[], from?: number, to?: number): Span[] {
  const events = markers(items, from, to);
  const active = new Map<string, SampleEvidence>();
  const spans: Span[] = [];
  let last = from ?? events[0]?.at ?? 0;
  function emit(at: number) {
    if (last >= at) return;
    const next = { from: last, to: at, state: state(active), support: [...active.keys()].sort() };
    const before = spans.at(-1);
    if (before && same(before, next)) before.to = next.to;
    else spans.push(next);
    last = at;
  }
  for (const event of events) {
    emit(event.at);
    const id = event.item.sample.strip;
    if (event.start) active.set(id, event.item);
    else active.delete(id);
  }
  if (to !== undefined) emit(to);
  return spans;
}

export function summarize(edition: Edition, request?: { sector: string; from: number; to: number }) {
  const groups = new Map<string, SampleEvidence[]>();
  if (request) groups.set(request.sector, []);
  for (const item of edition.samples) {
    const name = item.sample.sector;
    if (request && request.sector !== name) continue;
    const entries = groups.get(name) ?? [];
    entries.push(item);
    groups.set(name, entries);
  }
  const sectors: Sector[] = [];
  for (const name of [...groups.keys()].sort()) {
    const spans = cover(groups.get(name)!, request?.from, request?.to);
    const lengths = { empty: 0, unknown: 0, clear: 0, drift: 0, disputed: 0 };
    for (const span of spans) lengths[span.state] += span.to - span.from;
    sectors.push({ sector: name, spans, lengths });
  }
  return { district: edition.begin.district, batch: edition.begin.batch, observed: edition.begin.observed,
    digest: edition.digest, byteRange: edition.byteRange, sectors };
}

export function explain(edition: Edition, strip: string): SampleEvidence | null {
  return edition.samples.find(item => item.sample.strip === strip) ?? null;
}

function statusAt(spans: Span[], index: number, from: number): { state: Status; next: number } {
  while (index < spans.length && spans[index].to <= from) index++;
  return { state: spans[index] && spans[index].from <= from ? spans[index].state : 'empty', next: index };
}

export function changes(previous: Edition, next: Edition) {
  if (previous.begin.district !== next.begin.district || previous.begin.observed >= next.begin.observed) {
    throw new RangeError('需要同一区域且时刻递增的两版观测');
  }
  const names = new Set([...previous.samples, ...next.samples].map(row => row.sample.sector));
  const differences = [];
  for (const name of [...names].sort()) {
    const left = cover(previous.samples.filter(row => row.sample.sector === name));
    const right = cover(next.samples.filter(row => row.sample.sector === name));
    const points = [...new Set([...left, ...right].flatMap(row => [row.from, row.to]))].sort((a,b) => a-b);
    let li = 0;
    let ri = 0;
    for (let i = 0; i + 1 < points.length; i++) {
      const from = points[i];
      const a = statusAt(left, li, from);
      const b = statusAt(right, ri, from);
      li = a.next;
      ri = b.next;
      if (a.state !== b.state) {
        differences.push({ sector: name, from, to: points[i+1], before: a.state, after: b.state });
      }
    }
  }
  return { district: previous.begin.district, before: previous.begin.batch, after: next.begin.batch, differences };
}
