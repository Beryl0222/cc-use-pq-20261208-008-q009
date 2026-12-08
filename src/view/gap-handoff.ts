import { demand } from '../protocol/events.js';
import { reviewRanges, type Gap, type GapScan } from '../protocol/gaps.js';
import type { Ledger } from '../state/ledger.js';
import type { Bytes } from '../wire/frames.js';
import { reviewAreas, type readAreas } from './areas.js';
import { handoff, readDesk } from './handoff.js';

type Layout = ReturnType<typeof readAreas>;
type Desk = ReturnType<typeof readDesk>;

/** 半开区间是否相交。 */
function overlaps(range: Bytes, other: Bytes): boolean {
  return range.from < other.to && other.from < range.to;
}

/**
 * 一条收据只有在其完整收尾字节范围不触及任何缺片时才可独立证明：它的每一帧都
 * 来自已核验分片，收据链此前的结论同样如此。跨缺片的开放批次不会产生收据。
 */
export function independentReceipts(ledger: Ledger, gaps: Gap[]) {
  return ledger.receipts.filter(receipt => gaps.every(gap => !overlaps(receipt.byteRange, gap)));
}

/** 待复核区间规范化由协议层提供，视图层原样转出便于调用方复用。 */
export { reviewRanges };

/**
 * 缺片下的有限交接：
 * - 只有独立可证的收据（区域版本）进入交接结论；
 * - 区域当前版本若不是独立可证收据（跨缺片或仅存孤儿帧），整体降级为待复核，
 *   不输出覆盖判定，避免沿用旧覆盖冒充本日结论；
 * - 缺片及跨缺片未知范围按字节坐标单独列出，引用当时的分片清单以便日后复算。
 */
export function gapHandoff(scan: GapScan, desk: Desk) {
  const ranges = reviewRanges(scan.gaps);
  const verifiedBatches = new Set(independentReceipts(scan.ledger, scan.gaps).map(item => item.batch));
  const review = reviewAreas(scan.ledger, desk.layout);

  const areas = review.areas.map(area => {
    // 区域绑定的批次未通过独立可证检验时（含批次缺失），该区域不能出具本日结论。
    const blocked = area.batch === null || !verifiedBatches.has(area.batch);
    return {
      id: area.id,
      district: area.district,
      scope: area.scope,
      batch: blocked ? null : area.batch,
      status: blocked ? ('pending-shard' as const) : area.status,
    };
  });

  const work = ranges.map(range => ({
    from: range.from,
    to: range.to,
    reason: 'shard-missing' as const,
    batch: range.batch,
    parts: scan.missing
      .filter(part => overlaps(part, range))
      .map(part => ({ part: part.part, from: part.from, to: part.to, hash: part.hash })),
  }));

  return {
    desk: desk.name,
    network: review.network,
    manifest: scan.name,
    total: scan.total,
    complete: scan.gaps.length === 0,
    through: scan.ledger.offset,
    chain: scan.ledger.fingerprint,
    verifiedReceipts: scan.ledger.receipts.length,
    areas,
    pending: work,
  };
}

/**
 * 全量交接（无缺片时）复用标准交接单，保证补片后的报告结构与既有值班流程一致。
 */
export function fullHandoff(scan: GapScan, desk: Desk) {
  demand(scan.gaps.length === 0, 'gaps', 0, '仍有缺片时不能出具完整交接单');
  return handoff(scan.ledger, desk);
}
