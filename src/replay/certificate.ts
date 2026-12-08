import { createHash } from 'node:crypto';
import { demand, exact, integer, key, object } from '../protocol/events.js';
import { summarize } from '../view/coverage.js';
import { type Cursor, parseCursor, scanFile } from './checkpoint.js';

interface Scope {
  district: string;
  sector: string;
  from: number;
  to: number;
}

interface Seal {
  batch: string;
  digest: string;
  coverage: string;
}

interface Reference {
  district: string;
  batch: string;
  digest: string;
}

interface Certificate {
  version: 1;
  cursor: Cursor;
  scope: Scope;
  ledger: Reference[];
  selection: Seal | null;
  digest: string;
}

const digestPattern = /^[a-f0-9]{64}$/;
const maximum = 10_000_000;
const byDistrict = (a: Reference, b: Reference) => a.district < b.district ? -1 : Number(a.district > b.district);

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function hash(value: unknown, name: string, at = 0): string {
  demand(typeof value === 'string' && digestPattern.test(value), name, at, '摘要必须为小写 SHA-256');
  return value;
}

export function scopeFor(value: unknown): Scope {
  const row = object(value, 0, 'scope');
  exact(row, ['district', 'sector', 'from', 'to'], 0);
  const from = integer(row.from, 'from', 0, 0, maximum - 1);
  return {
    district: key(row.district, 'district', 0),
    sector: key(row.sector, 'sector', 0),
    from,
    to: integer(row.to, 'to', 0, from + 1, maximum),
  };
}

function parseReference(raw: unknown, at: number): Reference {
  const row = object(raw, at, 'reference');
  exact(row, ['district','batch','digest'], at);
  return {district:key(row.district,'district',at),batch:key(row.batch,'batch',at),digest:hash(row.digest,'edition',at)};
}

function parseSelection(value: unknown): Seal | null {
  if (value === null) return null;
  const row = object(value, 0, 'selection');
  exact(row, ['batch', 'digest', 'coverage'], 0);
  return {batch: key(row.batch, 'batch', 0), digest: hash(row.digest, 'edition'), coverage: hash(row.coverage, 'coverage')};
}

function bind(value: Omit<Certificate, 'digest'>): Certificate {
  return {...value, digest: fingerprint(value)};
}

export function readCertificate(raw: unknown): Certificate {
  const row = object(raw, 0, 'certificate');
  exact(row, ['version','cursor','scope','ledger','selection','digest'], 0);
  demand(row.version === 1, 'version', 0, '不支持的证明版本');
  const cursor = parseCursor(row.cursor);
  demand(Array.isArray(row.ledger) && row.ledger.length <= cursor.receipts, 'ledger', 0, '地区版本数超出收据数量');
  const ledger = row.ledger.map(parseReference);
  for (let i = 1; i < ledger.length; i++) {
    demand(byDistrict(ledger[i-1], ledger[i]) < 0, 'ledger-order', i, '区域须唯一且按编号排序');
  }
  const scope = scopeFor(row.scope);
  const selection = parseSelection(row.selection);
  const match = ledger.find(item => item.district === scope.district);
  demand(match ? selection?.batch === match.batch && selection.digest === match.digest : selection === null,
    'selection', 0, '报告选择与区域版本不符');
  const certificate = bind({version:1,cursor,scope,ledger,selection});
  demand(certificate.digest === hash(row.digest, 'digest'), 'certificate-digest', 0, '证明记录被改动');
  return certificate;
}

function forScan(result: Awaited<ReturnType<typeof scanFile>>, scope: Scope): Certificate {
  const ledger = result.ledger.current().map(item => ({
    district: item.begin.district, batch: item.begin.batch, digest: item.digest,
  })).sort(byDistrict);
  const edition = result.ledger.current(scope.district)[0];
  const selection = edition ? {
    batch: edition.begin.batch, digest: edition.digest, coverage: fingerprint(summarize(edition, scope)),
  } : null;
  return bind({version:1,cursor: result.cursor,scope,ledger,selection});
}

export async function certify(path: string, scope: Scope, chunk: number): Promise<Certificate> {
  const result = await scanFile(path, {chunk,salvage:false});
  return forScan(result, scope);
}

export async function verifyCertificate(path: string, certificate: Certificate, chunk: number) {
  const result = await scanFile(path,{chunk,salvage:false,resume:certificate.cursor,stopAtCursor:true});
  const actual = forScan(result,certificate.scope);
  demand(actual.selection?.coverage === certificate.selection?.coverage,
    'coverage-mismatch', certificate.cursor.offset, '复算覆盖与证明不一致');
  demand(actual.digest === certificate.digest,
    'certificate-mismatch', certificate.cursor.offset, '区域版本或覆盖证明与源文件不一致');
  return {
    verified: true, through: actual.cursor.offset, district: actual.scope.district,
    batch: actual.selection?.batch ?? null, digest: actual.digest,
  };
}
