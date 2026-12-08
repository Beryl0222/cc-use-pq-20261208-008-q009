import { createHash } from 'node:crypto';
import { readObject } from './output.js';
import { type Manifest, readManifest } from '../protocol/manifest.js';
import { scanParts, type GapScan } from '../protocol/gaps.js';
import { independentReceipts, reviewRanges } from '../view/gap-handoff.js';

/** 有限交接时固化的分片清单快照（含每片哈希），日后按同一清单即可复算。 */
export interface HandoffRecord {
  version: 1;
  manifest: Manifest;
  chunk: number;
  gaps: { from: number; to: number; batch: string | null }[];
  receipts: { batch: string; byteRange: { from: number; to: number } }[];
  digest: string;
}

const digestPattern = /^[a-f0-9]{64}$/;

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

export function readHandoffRecord(value: unknown): HandoffRecord {
  const row = value as Record<string, unknown>;
  if (!row || typeof row !== 'object') throw new Error('交接记录需要 JSON 对象');
  if (row.version !== 1) throw new Error('不支持的交接记录版本');
  if (typeof row.chunk !== 'number' || typeof row.digest !== 'string' || !digestPattern.test(row.digest)) {
    throw new Error('交接记录摘要无效');
  }
  // 记录里固化的是解析后的清单（name + 含哈希的 parts），补回 version 再走同一校验。
  const manifest = readManifest({ version: 1, ...(row.manifest as object) });
  const gaps = Array.isArray(row.gaps) ? row.gaps : [];
  const receipts = Array.isArray(row.receipts) ? row.receipts : [];
  const record: HandoffRecord = {
    version: 1,
    manifest,
    chunk: row.chunk,
    gaps: gaps.map(item => ({
      from: (item as { from: number }).from,
      to: (item as { to: number }).to,
      batch: (item as { batch: string | null }).batch,
    })),
    receipts: receipts.map(item => ({
      batch: (item as { batch: string }).batch,
      byteRange: {
        from: (item as { byteRange: { from: number } }).byteRange.from,
        to: (item as { byteRange: { to: number } }).byteRange.to,
      },
    })),
    digest: row.digest,
  };
  if (fingerprint({ ...record, digest: undefined }) !== record.digest) {
    throw new Error('交接记录已被改动');
  }
  return record;
}

export function bindHandoffRecord(manifest: Manifest, chunk: number, scan: GapScan): HandoffRecord {
  const record = {
    version: 1 as const,
    manifest,
    chunk,
    gaps: reviewRanges(scan.gaps),
    receipts: independentReceipts(scan.ledger, scan.gaps).map(item => ({
      batch: item.batch,
      byteRange: item.byteRange,
    })),
    digest: '',
  };
  return { ...record, digest: fingerprint({ ...record, digest: undefined }) };
}

export async function loadHandoffRecord(path: string): Promise<HandoffRecord> {
  return readHandoffRecord(await readObject(path, 4 * 1024 * 1024));
}

interface RecheckResult {
  complete: boolean;
  stillMissing: { part: string; from: number; to: number }[];
  /** 旧记录中独立可证的收据在补片后是否逐条重现（批次与字节范围一致）。 */
  priorReportReproducible: boolean;
  unchangedReceipts: string[];
  /** 只落在补片影响范围内的新收据，即本次需要接续更新的结论。 */
  affectedReceipts: string[];
  /** 跨缺片观测：补片后首次完整解析、此前无法独立证明的批次。 */
  crossGapBatches: string[];
  pendingRanges: { from: number; to: number; batch: string | null }[];
}

/**
 * 补片后的有限复算。只重新扫描清单声明的分片文件：补到的分片凭自身哈希独立验明，
 * 与缺片无关的已确认材料正文不会被重新读取为结论依据。对照旧记录核对：
 * 1. 当时独立可证的收据仍按原分片清单逐条重现；
 * 2. 新增收据只来自受影响范围；
 * 3. 跨缺片批次在补齐后才出现，列入接续更新；
 * 4. 仍缺的分片继续保留待复核范围。
 */
export async function recheckParts(
  manifestPath: string,
  record: HandoffRecord,
): Promise<RecheckResult> {
  const scan = await scanParts(manifestPath, record.manifest, record.chunk, false);
  const oldRanges = reviewRanges(record.gaps);
  const current = scan.ledger.receipts;

  const priorByName = new Map(record.receipts.map(item => [item.batch, item.byteRange]));
  const currentByName = new Map(current.map(item => [item.batch, item.byteRange]));

  const unchangedReceipts: string[] = [];
  let priorReportReproducible = true;
  for (const [batch, range] of priorByName) {
    const now = currentByName.get(batch);
    if (now && now.from === range.from && now.to === range.to) {
      unchangedReceipts.push(batch);
    } else {
      priorReportReproducible = false;
    }
  }

  const touchesOldGap = (range: { from: number; to: number }) =>
    oldRanges.some(gap => gap.from < range.to && range.from < gap.to);

  const affectedReceipts: string[] = [];
  const crossGapBatches: string[] = [];
  for (const receipt of current) {
    if (priorByName.has(receipt.batch)) continue;
    if (touchesOldGap(receipt.byteRange)) {
      affectedReceipts.push(receipt.batch);
      crossGapBatches.push(receipt.batch);
    }
  }

  return {
    complete: scan.gaps.length === 0,
    stillMissing: scan.missing.map(item => ({ part: item.part, from: item.from, to: item.to })),
    priorReportReproducible,
    unchangedReceipts,
    affectedReceipts,
    crossGapBatches,
    pendingRanges: reviewRanges(scan.gaps),
  };
}
