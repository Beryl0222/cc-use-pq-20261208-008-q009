import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { integer, parseEvent } from './events.js';
import { createScan } from '../run/scan.js';
import { Ledger } from '../state/ledger.js';
import { FrameReader, startMarker, type RawFrame } from '../wire/frames.js';
import type { Manifest, Part } from './manifest.js';

/** 一段无法核实内容的逻辑字节范围（拼接坐标，[from,to)）。 */
export interface Gap {
  from: number;
  to: number;
  /** 缺片开始时仍在接收、因而被丢弃暂存证据的批次；边界对齐时为 null。 */
  batch: string | null;
}

/** 已核验分片在拼接坐标中的切片。 */
export interface VerifiedSlice {
  part: string;
  from: number;
  to: number;
  hash: string;
}

/** 缺片登记项：清单声明的分片在补片前无法读取。 */
export interface MissingPart {
  part: string;
  bytes: number;
  hash: string;
  from: number;
  to: number;
}

export interface GapScan {
  name: string;
  total: number;
  slices: VerifiedSlice[];
  missing: MissingPart[];
  gaps: Gap[];
  ledger: Ledger;
  reader: FrameReader;
}

/** 缺片是可恢复的清单异常：不中止整份清单，而以与其它分片错误相同的形状登记。 */
export class MissingPartFailure extends Error {
  constructor(readonly part: string, readonly offset: number, readonly issue = '缺少分片') {
    super(issue + '：' + part);
    this.name = 'MissingPartFailure';
  }
}

/** 哈希不符或长度不符：分片未通过独立完整性摘要，内容不得进入解析。 */
export class PartIntegrityFailure extends Error {
  constructor(readonly part: string, readonly offset: number, readonly issue: string) {
    super(issue + '：' + part);
    this.name = 'PartIntegrityFailure';
  }
}

function merge(gaps: Gap[], next: Gap): void {
  const previous = gaps.at(-1);
  if (previous && previous.to === next.from) {
    previous.to = next.to;
    // 任一相邻区间能归属到批次，合并后的待复核范围就保留该批次。
    previous.batch = previous.batch ?? next.batch;
    return;
  }
  gaps.push({ ...next });
}

/** 把可能重叠或乱序的待复核区间做并集规范化，批次身份在合并时尽量保留。 */
export function reviewRanges(gaps: Gap[]): Gap[] {
  const ordered = [...gaps].sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: Gap[] = [];
  for (const gap of ordered) {
    const previous = merged.at(-1);
    if (previous && gap.from <= previous.to) {
      previous.to = Math.max(previous.to, gap.to);
      previous.batch = previous.batch ?? gap.batch;
    } else {
      merged.push({ ...gap });
    }
  }
  return merged;
}

/**
 * 缺片后的重同步。缺片会把一帧切成两半：缺片之后的连续已核验字节是一个"段"，
 * 段首可能是被打断帧的残余。载荷内部也可能出现 '@' 字节，因此不能把第一个 '@'
 * 当作边界，而要对每个候选标记做完整帧探测（帧头、CRC、UTF-8），取能解析出最长
 * 合法帧前缀的候选；之前与之后的残余字节都无法成帧，并入待复核范围。
 */
interface SyncPoint {
  /** 候选标记在段内的下标；-1 表示整段都无法成帧。 */
  index: number;
  /** 从候选标记起、被完整帧干净消费的字节数。 */
  consumed: number;
}

/**
 * 探测从 start 起能干净解析多少个完整帧。返回最后一个完整帧的结束位置（相对段
 * 起点的绝对下标）；残帧会让读取器在帧中途停止，那部分字节不计入完整前缀。
 */
function probeFrames(segment: Uint8Array, start: number): number {
  const reader = new FrameReader();
  let lastComplete = start;
  try {
    reader.push(segment.subarray(start), frame => { lastComplete = start + frame.frame.to; });
    reader.finish();
  } catch {
    // 探测只读线框，不触碰协议；残帧触发错误时保留此前最后一个完整帧边界。
  }
  return lastComplete;
}

function resync(segment: Uint8Array): SyncPoint {
  let best: SyncPoint = { index: -1, consumed: 0 };
  for (let i = 0; i < segment.length; i++) {
    if (segment[i] !== startMarker) continue;
    const completeEnd = probeFrames(segment, i);
    const consumed = completeEnd - i;
    if (consumed > best.consumed) best = { index: i, consumed };
  }
  return best;
}

/** 把一段已核验字节按分块宽度喂给正式读取器，保持与逐块读取相同的边界行为。 */
function feedInChunks(reader: FrameReader, bytes: Uint8Array, chunk: number, apply: (frame: RawFrame) => void): void {
  let cursor = 0;
  while (cursor < bytes.length) {
    const block = bytes.subarray(cursor, cursor + chunk);
    reader.push(block, apply);
    cursor += block.length;
  }
}

/**
 * 按分片清单依次读取。strict 模式下任何缺片都会抛出 MissingPartFailure（保持原有
 * 整流语义）；非 strict 模式下缺片被登记为逻辑间隙。每个分片先通过独立 SHA-256
 * 摘要核验才进入解析，因此未通过核验的内容永远不会被解读为观测帧。
 */
export async function scanParts(path: string, manifest: Manifest, chunk: number, strict: boolean): Promise<GapScan> {
  integer(chunk, 'chunk', 0, 1, 1024 * 1024);
  const state = createScan();
  if (!strict) state.ledger.tolerateGaps();
  const slices: VerifiedSlice[] = [];
  const missing: MissingPart[] = [];
  const gaps: Gap[] = [];
  let offset = 0;

  // 第一阶段：逐片独立完整性核验。未核验的字节不进入第二阶段的解析器。
  const verified: { part: Part; from: number; to: number; bytes: Buffer | null }[] = [];
  for (const part of manifest.parts) {
    const from = offset;
    const to = offset + part.bytes;
    let handle;
    try {
      handle = await open(resolve(dirname(path), part.name),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (strict) throw new MissingPartFailure(part.name, from);
      missing.push({ part: part.name, bytes: part.bytes, hash: part.hash, from, to });
      verified.push({ part, from, to, bytes: null });
      offset = to;
      continue;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== part.bytes) {
        throw new PartIntegrityFailure(part.name, from, '分片长度不符');
      }
      const blocks: Buffer[] = [];
      const sum = createHash('sha256');
      let delivered = 0;
      while (delivered < part.bytes) {
        const width = Math.min(65536, part.bytes - delivered);
        const { bytesRead, buffer } = await handle.read(Buffer.alloc(width), 0, width, delivered);
        if (!bytesRead) throw new PartIntegrityFailure(part.name, from + delivered, '分片中途变短');
        const block = buffer.subarray(0, bytesRead);
        sum.update(block);
        blocks.push(Buffer.from(block));
        delivered += bytesRead;
      }
      const tail = await handle.read(Buffer.alloc(1), 0, 1, delivered);
      if (tail.bytesRead || sum.digest('hex') !== part.hash) {
        throw new PartIntegrityFailure(part.name, from, '分片内容与清单不一致');
      }
      slices.push({ part: part.name, from, to, hash: part.hash });
      verified.push({ part, from, to, bytes: Buffer.concat(blocks, part.bytes) });
      offset = to;
    } finally {
      await handle.close();
    }
  }

  // 第二阶段：把相邻已核验分片合并为段，段与段之间是缺片。首段从帧边界直接解析；
  // 缺片之后的段先重同步，被打断帧的残余与无法成帧的尾部并入待复核范围。
  let suspendedBatch: string | null = null;
  const apply = (frame: RawFrame) => {
    const located = parseEvent(frame);
    if (located.event.kind === 'begin') suspendedBatch = null;
    state.ledger.apply(located);
  };
  /**
   * 登记一个缺片段。待复核范围从"被打断帧的起点（reader 视角）"与"开放批次起点
   * （ledger 视角）"中更早的一个开始，保证跨缺片的整个未知区间都不进入有限交接。
   */
  const registerGap = (from: number, to: number): void => {
    const frameStart = state.reader.skipGap(to - from).frameStart;
    const suspended = state.ledger.suspend(from, to);
    const rangeFrom = Math.min(frameStart, suspended.from);
    const batch = suspended.batch ?? suspendedBatch;
    if (batch !== null) suspendedBatch = batch;
    merge(gaps, { from: rangeFrom, to, batch });
  };
  const segments: { from: number; to: number; bytes: Buffer }[] = [];
  for (const entry of verified) {
    if (entry.bytes === null) {
      segments.push({ from: entry.from, to: entry.to, bytes: Buffer.alloc(0) });
      continue;
    }
    const last = segments.at(-1);
    if (last && last.bytes.length > 0 && last.to === entry.from) {
      last.bytes = Buffer.concat([last.bytes, entry.bytes]);
      last.to = entry.to;
    } else {
      segments.push({ from: entry.from, to: entry.to, bytes: Buffer.from(entry.bytes) });
    }
  }

  let pendingGap = false;
  for (const segment of segments) {
    const isGap = segment.bytes.length === 0;
    if (isGap) {
      registerGap(segment.from, segment.to);
      pendingGap = true;
      continue;
    }
    // 每个已核验段都取最长合法帧前缀：缺片前的段可能以残帧结尾，缺片后的段
    // 可能以残帧开头。残余字节无法成帧，并入待复核范围而不是污染解析器。
    const sync = resync(segment.bytes);
    if (sync.index < 0 || sync.consumed === 0) {
      state.reader.skipGap(segment.bytes.length);
      merge(gaps, { from: segment.from, to: segment.to, batch: suspendedBatch });
      pendingGap = false;
      continue;
    }
    if (sync.index > 0) {
      const residualTo = segment.from + sync.index;
      state.reader.skipGap(sync.index);
      merge(gaps, { from: segment.from, to: residualTo, batch: suspendedBatch });
    }
    feedInChunks(state.reader, segment.bytes.subarray(sync.index, sync.index + sync.consumed), chunk, apply);
    const tail = segment.bytes.length - sync.index - sync.consumed;
    if (tail > 0) {
      const tailFrom = segment.from + sync.index + sync.consumed;
      state.reader.skipGap(tail);
      merge(gaps, { from: tailFrom, to: segment.to, batch: suspendedBatch });
    }
    pendingGap = false;
  }

  state.reader.finish();
  state.ledger.finish(state.reader.position);
  // 残帧与缺片可能以重叠或乱序方式登记，结束时统一做区间并集，输出规范化待复核范围。
  const normalized = reviewRanges(gaps);
  return {
    name: manifest.name,
    total: offset,
    slices,
    missing,
    gaps: normalized,
    ledger: state.ledger,
    reader: state.reader,
  };
}
