import { createHash } from 'node:crypto';
import { demand } from '../protocol/events.js';
import { scanFile } from '../replay/checkpoint.js';
import { reviewAreas, type readAreas } from './areas.js';
import { summarize } from './coverage.js';

type Report = Awaited<ReturnType<typeof scanFile>>;
type Layout = ReturnType<typeof readAreas>;

function representations(scan: Report, layout?: Layout) {
  return {
    transport: {through:scan.cursor.offset, consumed:scan.consumed, failure:scan.failure},
    receipts: scan.ledger.receipts,
    coverage: scan.ledger.current().map(edition => summarize(edition)),
    history: scan.ledger.editions.map(edition => ({
      name: edition.begin.batch,
      range: edition.byteRange,
      evidence: edition.samples.map(({sample, frame, payload, checksum}) => ({
        strip:sample.strip, frame, payload, checksum,
      })),
    })),
    districts: layout ? reviewAreas(scan.ledger, layout) : null,
  };
}

type Section = keyof ReturnType<typeof representations>;

function digestSections(report: ReturnType<typeof representations>): Record<Section, string> {
  const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return {
    transport:digest(report.transport),
    receipts:digest(report.receipts),
    coverage:digest(report.coverage),
    history:digest(report.history),
    districts:digest(report.districts),
  };
}

export async function diagnose(path: string, sizes: number[], layout?: Layout) {
  demand(sizes.length >= 2 && sizes.length <= 8 && new Set(sizes).size === sizes.length,
    'chunks', 0, '至少选择两个不同的分块宽度，最多八个');
  let reference: ReturnType<typeof digestSections> | undefined;
  let fingerprint;
  const cases = [];
  for (const chunk of sizes) {
    const result = await scanFile(path, {chunk, salvage:true});
    const sections = digestSections(representations(result, layout));
    const baseline = reference ??= sections;
    fingerprint ??= result.cursor.prefix;
    const differences = (Object.keys(sections) as Section[]).filter(name => sections[name] !== baseline[name]);
    if (fingerprint !== result.cursor.prefix && !differences.includes('transport')) differences.push('transport');
    cases.push({chunk, sections, differences});
  }
  return {identical:cases.every(row=>row.differences.length===0),cases};
}
