import { demand, integer, key } from '../protocol/events.js';
import type { Ledger, Receipt } from '../state/ledger.js';

const outcomes = ['published','replay','cancelled'] as const;
type Outcome = Receipt['outcome'];

export function outcomeFor(value: string): Outcome {
  const outcome = outcomes.find(item => item === value);
  demand(outcome, 'outcome', 0, '不支持的收据状态');
  return outcome;
}

export function listReceipts(ledger: Ledger, options: {
  after: number;
  limit: number;
  district?: string;
  outcome?: Outcome;
}) {
  const after = integer(options.after,'after',0,0,ledger.sequence);
  const limit = integer(options.limit,'limit',0,1,250);
  const district = options.district === undefined ? undefined : key(options.district,'district',0);
  let seen = after;
  const entries = [];
  while (seen < ledger.sequence && entries.length < limit) {
    const receipt = ledger.receipts[seen++];
    if (district !== undefined && receipt.district !== district) continue;
    if (options.outcome !== undefined && receipt.outcome !== options.outcome) continue;
    entries.push({number:seen,...receipt});
  }
  return {
    receipts: entries,
    next: seen < ledger.sequence ? seen : null,
    scannedThrough: seen,
    sourceThrough: ledger.offset,
    chain: ledger.fingerprint,
  };
}
