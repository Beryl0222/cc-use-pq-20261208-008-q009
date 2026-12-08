import { demand, integer, object, parseEvent, type Event } from '../protocol/events.js';
import { Ledger } from '../state/ledger.js';
import { FrameReader, frameBytes } from '../wire/frames.js';

function bytesFor(row: unknown): Buffer {
  return frameBytes(Buffer.from(JSON.stringify(row), 'utf8'));
}

export function encodeEvents(value: unknown): Buffer {
  demand(Array.isArray(value) && value.length <= 16_384, 'events', 0, '需要容量有限的事件数组');
  const reader = new FrameReader();
  const ledger = new Ledger();
  const blocks: Buffer[] = [];
  let size = 0;
  for (const raw of value) {
    const block = bytesFor(object(raw, size, 'event'));
    size += block.length;
    demand(size <= 20 * 1024 * 1024, 'events', size, '编码输出超过容量限制');
    reader.push(block, frame => ledger.apply(parseEvent(frame)));
    blocks.push(block);
  }
  reader.finish();
  ledger.finish(reader.position);
  return Buffer.concat(blocks, size);
}

export function serialize(event: Event): Buffer {
  return bytesFor(event);
}

export function validateChunkSize(text: string): number {
  demand(/^\d{1,8}$/.test(text), 'chunk', 0, '需要整数分块大小');
  return integer(Number(text), 'chunk', 0, 1, 1024 * 1024);
}
