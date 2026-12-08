import { createHash } from 'node:crypto';
import { demand, type Begin, type Located, type Sample } from '../protocol/events.js';
import type { Bytes } from '../wire/frames.js';

export type SampleEvidence = { sample: Sample; frame: Bytes; payload: Bytes; checksum: string };

interface OpenBatch {
  opener: Begin;
  from: number;
  samples: SampleEvidence[];
  strips: Set<string>;
}

export interface Edition {
  begin: Begin;
  samples: SampleEvidence[];
  byteRange: Bytes;
  digest: string;
}

export interface Receipt {
  batch: string;
  district: string;
  observed: string;
  outcome: 'published' | 'replay' | 'cancelled';
  received: number;
  byteRange: Bytes;
  digest: string | null;
}

export const maxBatches = 6000;

function order(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}

function shape(open: OpenBatch) {
  return { begin: open.opener, samples: open.samples.map(item => item.sample) };
}

function identify(open: OpenBatch): string {
  return createHash('sha256').update(JSON.stringify(shape(open))).digest('hex');
}

export class Ledger {
  private active: OpenBatch | null = null;
  private registered = new Map<string, Edition>();
  private latestByDistrict = new Map<string, Edition>();
  private terminalOffset = 0;
  private terminalCount = 0;
  private retainedSamples = 0;
  private chain = '0'.repeat(64);
  readonly receipts: Receipt[] = [];

  get offset(): number { return this.terminalOffset; }
  get sequence(): number { return this.terminalCount; }
  get fingerprint(): string { return this.chain; }

  get editions(): Edition[] {
    return [...this.registered.values()];
  }

  current(district?: string): Edition[] {
    if (district !== undefined) {
      const edition = this.latestByDistrict.get(district);
      return edition ? [edition] : [];
    }
    return [...this.latestByDistrict.values()].sort((a, b) => order(a.begin.district,b.begin.district));
  }

  private record(receipt: Receipt): void {
    this.terminalCount++;
    this.terminalOffset = receipt.byteRange.to;
    this.chain = createHash('sha256').update(this.chain).update(JSON.stringify(receipt)).digest('hex');
    this.receipts.push(receipt);
  }

  private begin(located: Located, event: Begin): void {
    const at = located.frame.from;
    demand(!this.active, 'nested-begin', at, '上一个观测批次仍在接收中');
    demand(this.terminalCount < maxBatches, 'capacity', at, '已达到本次复核上限');
    this.active = { opener: event, from: at, samples: [], strips: new Set() };
  }

  private append(open: OpenBatch, located: Located, event: Sample): void {
    const at = located.frame.from;
    const seq = open.samples.length + 1;
    demand(event.seq === seq, 'sequence', at, '观测编号不连续');
    demand(seq <= open.opener.count, 'count', at, '超过登记的观测记录数');
    demand(!open.strips.has(event.strip), 'duplicate-strip', at, '一个批次不能重复登记条带');
    open.strips.add(event.strip);
    open.samples.push({ sample: event, frame: located.frame, payload: located.payload, checksum: located.checksum });
  }

  private commit(open: OpenBatch, bytes: Bytes): void {
    demand(open.samples.length === open.opener.count, 'count', bytes.to, '已收观测数量与登记不符');
    const digest = identify(open);
    const { batch, district, observed } = open.opener;
    const previous = this.registered.get(batch);
    if (previous) {
      demand(previous.digest === digest, 'identity-conflict', bytes.to, '批次编号已经绑定不同观测');
      this.record({ batch, district, observed, byteRange: bytes, outcome: 'replay', received: open.samples.length, digest });
      return;
    }
    const current = this.latestByDistrict.get(district);
    demand(!current || current.begin.observed < observed, 'observation-order', bytes.to, '同一区域需要更新的观测时刻');
    demand(this.retainedSamples + open.samples.length <= 80_000, 'capacity', bytes.to, '已达到本次观测留存上限');
    const edition = { begin: open.opener, samples: open.samples, byteRange: bytes, digest };
    this.retainedSamples += open.samples.length;
    this.registered.set(batch, edition);
    this.latestByDistrict.set(district, edition);
    this.record({ batch, district, observed, byteRange: bytes, outcome: 'published', received: open.samples.length, digest });
  }

  apply(located: Located): void {
    const { event, frame } = located;
    if (event.kind === 'begin') { this.begin(located, event); return; }
    const open = this.active;
    demand(open && event.batch === open.opener.batch, 'batch', frame.from, '事件与当前观测批次不符');
    if (event.kind === 'sample') { this.append(open, located, event); return; }
    demand(event.count === open.samples.length, 'count', frame.from, '收尾记录数与暂存记录不一致');
    const byteRange = { from: open.from, to: frame.to };
    if (event.kind === 'commit') {
      this.commit(open, byteRange);
    } else {
      this.record({ batch: open.opener.batch, district: open.opener.district, observed: open.opener.observed,
        byteRange, received: open.samples.length, outcome: 'cancelled', digest: null });
    }
    this.active = null;
  }

  finish(at: number): void {
    demand(!this.active, 'open-batch', at, '观测流结束时仍有未提交批次');
  }
}
