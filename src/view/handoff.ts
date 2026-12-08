import { demand, exact, integer, key, object } from '../protocol/events.js';
import type { Ledger, SampleEvidence } from '../state/ledger.js';
import type { Bytes } from '../wire/frames.js';
import { readAreas, reviewAreas } from './areas.js';
import type { Status } from './coverage.js';

interface Desk {
  name: string;
  layout: ReturnType<typeof readAreas>;
  focus: string[];
  maximumEvidence: number;
}

export function readDesk(value: unknown): Desk {
  const row = object(value, 0, 'handoff');
  exact(row, ['name', 'layout', 'focus', 'maximumEvidence'], 0);
  const layout = readAreas(row.layout);
  demand(Array.isArray(row.focus) && row.focus.length <= layout.areas.length, 'focus', 0, '交接重点数量不符');
  const focus = row.focus.map((entry, i) => key(entry, 'focus', i));
  const areas = new Set(layout.areas.map(area => area.id));
  demand(new Set(focus).size === focus.length && focus.every(id => areas.has(id)),
    'focus', 0, '交接重点重复或未经登记');
  return {
    name: key(row.name, 'name', 0),
    layout,
    focus,
    maximumEvidence: integer(row.maximumEvidence, 'maximumEvidence', 0, 1, 5000),
  };
}

type ReviewedArea = ReturnType<typeof reviewAreas>['areas'][number];
type Span = ReviewedArea['spans'][number];
type Urgency = 'priority' | 'routine';
type Question = 'recheck-overlap' | 'check-sample' | 'request-observation';

function question(state: Status): Question | null {
  if (state === 'disputed') return 'recheck-overlap';
  if (state === 'unknown') return 'check-sample';
  if (state === 'empty') return 'request-observation';
  return null;
}

interface Action {
  area: string;
  district: string;
  sector: string;
  batch: string | null;
  from: number;
  to: number;
  urgency: Urgency;
  action: Question;
  support: string[];
}

function actionFor(area: ReviewedArea, span: Span, urgency: Urgency): Action | null {
  const action = question(span.state);
  if (!action) return null;
  return {
    area: area.id, district: area.district, sector: area.scope.sector, batch: area.batch,
    from: span.from, to: span.to, urgency, action, support: [...span.support],
  };
}

const urgencyOrder: Record<Urgency, number> = {priority: 0, routine: 1};
const actionOrder: Record<Question, number> = {'recheck-overlap': 0, 'request-observation': 1, 'check-sample': 2};

function compareActions(left: Action, right: Action): number {
  return urgencyOrder[left.urgency] - urgencyOrder[right.urgency] ||
    actionOrder[left.action] - actionOrder[right.action] ||
    (right.to - right.from) - (left.to - left.from) ||
    (left.area < right.area ? -1 : Number(left.area > right.area)) || left.from - right.from;
}

interface Reference {
  batch: string;
  strip: string;
  frame: Bytes;
  payload: Bytes;
  checksum: string;
}

function reference(batch: string, item: SampleEvidence): Reference {
  return {
    batch, strip: item.sample.strip, frame: item.frame,
    payload: item.payload, checksum: item.checksum,
  };
}

function lookup(ledger: Ledger, areas: ReviewedArea[]) {
  const required = new Set(areas.flatMap(area => area.batch === null ? [] : [area.batch]));
  const index = new Map<string, Map<string, SampleEvidence>>();
  for (const edition of ledger.current()) {
    if (!required.has(edition.begin.batch)) continue;
    index.set(edition.begin.batch, new Map(edition.samples.map(item => [item.sample.strip, item])));
  }
  return (batch: string, strip: string): Reference => {
    const item = index.get(batch)?.get(strip);
    if (!item) throw new Error('coverage source lost: ' + batch + '/' + strip);
    return reference(batch, item);
  };
}

function collect(actions: Action[], get: ReturnType<typeof lookup>, limit: number) {
  const refs: Reference[] = [];
  const keys = new Map<string, number>();
  const work = actions.map(action => {
    const pointers: number[] = [];
    let omitted = 0;
    for (const strip of action.support) {
      if (action.batch === null) throw new Error('missing batch for coverage source');
      const id = action.batch + '/' + strip;
      const previous = keys.get(id);
      if (previous !== undefined) {
        pointers.push(previous);
      } else if (refs.length < limit) {
        pointers.push(refs.length);
        keys.set(id, refs.length);
        refs.push(get(action.batch, strip));
      } else {
        omitted++;
      }
    }
    const { support, ...task } = action;
    return {...task, evidence: pointers, omitted, supportCount: support.length};
  });
  return {work, refs};
}

export function handoff(ledger: Ledger, desk: Desk) {
  const review = reviewAreas(ledger, desk.layout);
  const focus = new Set(desk.focus);
  const actions: Action[] = [];
  for (const area of review.areas) {
    for (const span of area.spans) {
      const action = actionFor(area, span, focus.has(area.id) ? 'priority' : 'routine');
      if (action) actions.push(action);
    }
  }
  actions.sort(compareActions);
  const {work, refs} = collect(actions, lookup(ledger, review.areas), desk.maximumEvidence);
  const totals = {
    overlap: work.filter(item => item.action === 'recheck-overlap').length,
    requests: work.filter(item => item.action === 'request-observation').length,
    ambiguous: work.filter(item => item.action === 'check-sample').length,
    partialEvidence: work.filter(item => item.omitted > 0).length,
  };
  return {
    desk: desk.name, network: review.network, through: ledger.offset, chain: ledger.fingerprint,
    areas: review.areas.map(({id, batch, district, scope, status, length}) => ({id,batch,district,scope,status,length})),
    observed: review.total, manual: review.manual, totals, work, sources: refs,
  };
}
