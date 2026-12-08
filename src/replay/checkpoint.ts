import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { demand, exact, integer, object } from '../protocol/events.js';
import { createScan, fault } from '../run/scan.js';

export interface Cursor {
  version: 1;
  offset: number;
  receipts: number;
  chain: string;
  prefix: string;
}

const emptyHash = createHash('sha256').digest('hex');

export function parseCursor(value: unknown): Cursor {
  const row = object(value, 0, 'cursor');
  exact(row, ['version','offset','receipts','chain','prefix'], 0);
  demand(row.version === 1, 'version', 0, '不支持的恢复记录');
  const offset = integer(row.offset, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
  const receipts = integer(row.receipts, 'receipts', 0, 0, 6000);
  const chain = row.chain;
  const prefix = row.prefix;
  demand(typeof chain === 'string' && /^[a-f0-9]{64}$/.test(chain), 'chain', 0, '收据摘要无效');
  demand(typeof prefix === 'string' && /^[a-f0-9]{64}$/.test(prefix), 'prefix', 0, '前缀摘要无效');
  if (offset === 0) {
    demand(receipts === 0 && chain === '0'.repeat(64) && prefix === emptyHash,
      'cursor', 0, '零偏移恢复记录包含额外状态');
  } else {
    demand(receipts > 0, 'cursor', offset, '非零偏移缺少收尾记录');
  }
  return { version: 1, offset, receipts, chain, prefix };
}

export async function scanFile(path: string, marks: { chunk: number; resume?: Cursor; salvage: boolean; stopAtCursor?: boolean }) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stats = await file.stat();
    demand(stats.isFile(), 'file', 0, '需要普通观测文件');
    demand(Number.isInteger(marks.chunk) && marks.chunk >= 1 && marks.chunk <= 1024 * 1024, 'chunk', 0, '分块大小不合法');
    demand(!marks.stopAtCursor || marks.resume, 'cursor', 0, '读取已验证前缀需要恢复记录');
    const state = createScan();
    const hash = createHash('sha256');
    let position = 0;
    let savedPosition = 0;
    let savedPrefix = emptyHash;
    let savedSequence = 0;
    let savedChain = '0'.repeat(64);
    const buffer = Buffer.alloc(marks.chunk);
    function feed(chunk: Uint8Array, base: number) {
      let error: unknown;
      try {
        state.consume(chunk);
      } catch (cause) {
        error = cause;
      }
      const boundary = state.ledger.offset;
      if (boundary > savedPosition) {
        if (boundary < base || boundary > base + chunk.length) throw new Error('invalid terminal position');
        const stop = boundary - base;
        hash.update(chunk.subarray(0, stop));
        savedPrefix = hash.copy().digest('hex');
        hash.update(chunk.subarray(stop));
        savedPosition = boundary;
        savedSequence = state.ledger.sequence;
        savedChain = state.ledger.fingerprint;
      } else {
        hash.update(chunk);
      }
      if (error) throw error;
    }
    async function read(maximum: number): Promise<Uint8Array> {
      const { bytesRead } = await file.read(buffer, 0, maximum, position);
      return buffer.subarray(0, bytesRead);
    }
    if (marks.resume) {
      const expected = marks.resume;
      while (position < expected.offset) {
        const chunk = await read(Math.min(buffer.length, expected.offset - position));
        demand(chunk.length > 0, 'short-prefix', position, '源文件短于恢复位置');
        feed(chunk, position);
        position += chunk.length;
      }
      demand(state.reader.atBoundary() && savedPosition === expected.offset && savedSequence === expected.receipts
        && savedChain === expected.chain && savedPrefix === expected.prefix,
        'prefix-mismatch', position, '恢复记录与源文件已提交前缀不符');
    }
    let failure = null;
    try {
      while (!marks.stopAtCursor) {
        const chunk = await read(buffer.length);
        if (!chunk.length) break;
        feed(chunk, position);
        position += chunk.length;
      }
      state.finish();
    } catch (error) {
      if (!marks.salvage) throw error;
      failure = fault(error);
    }
    const cursor: Cursor = { version: 1, offset: savedPosition, receipts: savedSequence, chain: savedChain, prefix: savedPrefix };
    return { ledger: state.ledger, failure, cursor, consumed: state.reader.position,
      newReceipts: state.ledger.receipts.slice(marks.resume?.receipts ?? 0) };
  } finally {
    await file.close();
  }
}
