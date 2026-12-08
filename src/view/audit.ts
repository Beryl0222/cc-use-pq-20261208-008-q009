import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { demand } from '../protocol/events.js';
import type { Edition, Ledger, SampleEvidence } from '../state/ledger.js';
import { crc } from '../wire/checksum.js';
import type { Bytes } from '../wire/frames.js';
import { summarize } from './coverage.js';

export function editionFor(ledger: Ledger, id: string): Edition {
  const found = ledger.editions.find(row => row.begin.batch === id);
  demand(found, 'batch', 0, '找不到已提交观测批次');
  return found;
}

export async function payloadEvidence(path: string, evidence: SampleEvidence) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    demand((await file.stat()).isFile(), 'file', 0, '需要普通观测文件');
    const position = evidence.payload.from;
    const length = evidence.payload.to - position;
    demand(length > 0 && length <= 65_536, 'length', position, '载荷范围无效');
    const bytes = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await file.read(bytes, offset, length - offset, position + offset);
      demand(bytesRead > 0, 'short-read', position + offset, '载荷已不完整');
      offset += bytesRead;
    }
    demand(crc(bytes) === evidence.checksum, 'checksum', position, '原始载荷与解析时不符');
    return { ...evidence, raw: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
      sha: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    await file.close();
  }
}

export function timeline(ledger: Ledger, district: string) {
  const items = ledger.editions.filter(row => row.begin.district === district);
  return items.map(row => ({ ...summarize(row), samples: row.samples.length }));
}

export function sourceRange(ledger: Ledger, range: Bytes) {
  const startsBefore = (a: Bytes) => a.from < range.to && a.to > range.from;
  return {
    receipts: ledger.receipts.filter(item => startsBefore(item.byteRange)),
    samples: ledger.editions.flatMap(edition => edition.samples.filter(item => startsBefore(item.frame))
      .map(row => ({ batch: edition.begin.batch, strip: row.sample.strip, frame: row.frame, payload: row.payload }))),
  };
}
