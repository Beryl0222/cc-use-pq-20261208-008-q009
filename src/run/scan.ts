import { FrameReader, WireError } from '../wire/frames.js';
import { parseEvent, ProtocolError } from '../protocol/events.js';
import { Ledger } from '../state/ledger.js';

export interface Fault {
  layer: 'wire' | 'protocol';
  issue: string;
  offset: number;
  frameStart: number | null;
  message: string;
}

export function fault(error: unknown): Fault {
  if (error instanceof WireError) return { layer: 'wire', issue: error.issue, offset: error.offset,
    frameStart: error.frameStart, message: error.message };
  if (error instanceof ProtocolError) return { layer: 'protocol', issue: error.issue, offset: error.offset,
    frameStart: null, message: error.message };
  throw error;
}

export interface Scan {
  ledger: Ledger;
  failure: Fault | null;
  consumed: number;
}

export function createScan() {
  const reader = new FrameReader();
  const ledger = new Ledger();
  const consume = (chunk: Uint8Array) => reader.push(chunk, frame => ledger.apply(parseEvent(frame)));
  const finish = () => { reader.finish(); ledger.finish(reader.position); };
  return { reader, ledger, consume, finish };
}

export async function scan(input: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, salvage = false): Promise<Scan> {
  const state = createScan();
  try {
    for await (const chunk of input) state.consume(chunk);
    state.finish();
    return { ledger: state.ledger, failure: null, consumed: state.reader.position };
  } catch (error) {
    if (!salvage) throw error;
    return { ledger: state.ledger, failure: fault(error), consumed: state.reader.position };
  }
}
