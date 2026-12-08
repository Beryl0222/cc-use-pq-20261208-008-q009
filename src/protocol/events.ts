import type { Bytes, RawFrame } from '../wire/frames.js';
import { parseJson } from './json.js';
import { ProtocolError } from './errors.js';

export { ProtocolError };

export function demand(value: unknown, field: string, at: number, message: string): asserts value {
  if (!value) throw new ProtocolError(field, at, message);
}

export function object(value: unknown, at: number, field: string): Record<string, unknown> {
  demand(value !== null && typeof value === 'object' && !Array.isArray(value), field, at, '需要 JSON 对象');
  return value as Record<string, unknown>;
}

export function key(value: unknown, field: string, at: number): string {
  demand(typeof value === 'string' && /^[a-z][a-z0-9_-]{0,47}$/i.test(value), field, at, '编号不合法');
  return value;
}

export function integer(value: unknown, field: string, at: number, low: number, high: number): number {
  demand(typeof value === 'number' && Number.isSafeInteger(value) && value >= low && value <= high,
    field, at, '整数超出允许范围');
  return value;
}

export function timestamp(value: unknown, field: string, at: number): string {
  demand(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value),
    field, at, '需要 UTC 秒时刻');
  const epoch = Date.parse(value);
  demand(Number.isFinite(epoch) && new Date(epoch).toISOString() === value.replace('Z', '.000Z'),
    field, at, '无效日期');
  return value;
}

export function exact(row: Record<string, unknown>, fields: string[], at: number): void {
  const keys = Object.keys(row);
  demand(keys.length === fields.length && fields.every(field => Object.hasOwn(row, field)), 'fields', at, '字段与协议不符');
}

export interface Begin {
  kind: 'begin';
  batch: string;
  district: string;
  observed: string;
  count: number;
}

export interface Sample {
  kind: 'sample';
  batch: string;
  seq: number;
  strip: string;
  sector: string;
  from: number;
  to: number;
  state: 'clear' | 'drift' | 'unknown';
  note: string;
}

export interface End {
  kind: 'commit' | 'cancel';
  batch: string;
  count: number;
}

export type Event = Begin | Sample | End;

export interface Located {
  event: Event;
  frame: Bytes;
  payload: Bytes;
  checksum: string;
}

export const maxSamples = 2048;

function sample(row: Record<string, unknown>, at: number): Sample {
  exact(row, ['kind', 'batch', 'seq', 'strip', 'sector', 'from', 'to', 'state', 'note'], at);
  const state = row.state;
  const note = row.note;
  demand(state === 'clear' || state === 'drift' || state === 'unknown', 'state', at, '未知观测状态');
  demand(typeof note === 'string' && Array.from(note).length <= 240 &&
    !/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(note), 'note', at, '说明过长或包含不可用字符');
  const from = integer(row.from, 'from', at, 0, 10_000_000);
  const to = integer(row.to, 'to', at, from + 1, 10_000_000);
  return { kind: 'sample', batch: key(row.batch, 'batch', at), seq: integer(row.seq, 'seq', at, 1, maxSamples),
    strip: key(row.strip, 'strip', at), sector: key(row.sector, 'sector', at), from, to, state, note };
}

export function parseEvent(frame: RawFrame): Located {
  const at = frame.payload.from;
  const decoded = parseJson(frame.text, at);
  const row = object(decoded, at, 'payload');
  let event: Event;
  if (row.kind === 'sample') {
    event = sample(row, at);
  } else if (row.kind === 'begin') {
    exact(row, ['kind', 'batch', 'district', 'observed', 'count'], at);
    event = { kind: 'begin', batch: key(row.batch, 'batch', at), district: key(row.district, 'district', at),
      observed: timestamp(row.observed, 'observed', at), count: integer(row.count, 'count', at, 0, maxSamples) };
  } else if (row.kind === 'commit' || row.kind === 'cancel') {
    exact(row, ['kind', 'batch', 'count'], at);
    event = { kind: row.kind, batch: key(row.batch, 'batch', at),
      count: integer(row.count, 'count', at, 0, maxSamples) };
  } else {
    throw new ProtocolError('kind', at, '不支持的事件类型');
  }
  return { event, frame: frame.frame, payload: frame.payload, checksum: frame.checksum };
}
