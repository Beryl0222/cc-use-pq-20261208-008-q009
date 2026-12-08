import { Checksum, crc } from './checksum.js';

export interface Bytes {
  from: number;
  to: number;
}

export type WireIssue = 'marker' | 'header' | 'length' | 'checksum' | 'terminator' | 'utf8' | 'truncated';

export class WireError extends Error {
  constructor(readonly issue: WireIssue, readonly frameStart: number, readonly offset: number) {
    super(issue + ' @' + offset);
    this.name = 'WireError';
  }
}

export interface RawFrame {
  frame: Bytes;
  payload: Bytes;
  checksum: string;
  text: string;
}

type Phase = 'marker' | 'length' | 'checksum' | 'payload' | 'newline';

export const maximumFrame = 65_536;
export const startMarker = 0x40;
const separator = 0x3a;
const lineEnd = 0x0a;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function digit(byte: number): boolean {
  return byte >= 48 && byte <= 57;
}

function demandGap(value: boolean, message: string): void {
  if (!value) throw new RangeError(message);
}

function lowerHex(byte: number): boolean {
  return digit(byte) || (byte >= 97 && byte <= 102);
}

export class FrameReader {
  private phase: Phase = 'marker';
  private start = 0;
  private offset = 0;
  private digits = '';
  private expected = '';
  private payloadStart = 0;
  private body = new Uint8Array(0);
  private used = 0;
  private sum = new Checksum();
  private stopped = false;

  constructor(readonly limit = maximumFrame) {
    if (!Number.isInteger(limit) || limit < 1 || limit > maximumFrame) {
      throw new RangeError('frame limit outside supported range');
    }
  }

  get position(): number { return this.offset; }

  atBoundary(): boolean { return !this.stopped && this.phase === 'marker'; }

  /**
   * 跳过一段无法核实的字节（缺片）。缺片可能打断当前帧：被打断的帧无法
   * 恢复，解析状态回到帧边界，绝对坐标继续推进，使后续分片仍按拼接坐标解析。
   * 在帧边界调用时没有被打断的帧，frameStart 即当前位置；否则返回当前帧起点。
   */
  skipGap(length: number): { frameStart: number; resumingAt: number } {
    if (this.stopped) throw new Error('reader already stopped');
    demandGap(Number.isSafeInteger(length) && length >= 0, 'gap length outside supported range');
    const frameStart = this.phase === 'marker' ? this.offset : this.start;
    const resumingAt = this.offset + length;
    this.offset = resumingAt;
    this.reset();
    return { frameStart, resumingAt };
  }

  private fail(reason: WireIssue, offset: number): never {
    this.stopped = true;
    throw new WireError(reason, this.start, offset);
  }

  private reset(): void {
    this.phase = 'marker';
    this.digits = '';
    this.expected = '';
    this.body = new Uint8Array(0);
    this.used = 0;
    this.sum = new Checksum();
  }

  private header(byte: number, at: number): void {
    if (this.phase === 'marker') {
      this.start = at;
      if (byte !== startMarker) this.fail('marker', at);
      this.phase = 'length';
      return;
    }
    if (this.phase === 'length') {
      if (byte === separator) {
        if (!this.digits.length) this.fail('header', at);
        this.phase = 'checksum';
        return;
      }
      if (!digit(byte) || (!this.digits && byte === 48)) this.fail('header', at);
      this.digits += String.fromCharCode(byte);
      if (Number(this.digits) > this.limit) this.fail('length', at);
      return;
    }
    if (this.expected.length < 8) {
      if (!lowerHex(byte)) this.fail('header', at);
      this.expected += String.fromCharCode(byte);
      return;
    }
    if (byte !== separator) this.fail('header', at);
    this.body = new Uint8Array(Number(this.digits));
    this.payloadStart = this.offset;
    this.phase = 'payload';
  }

  private conclude(at: number): RawFrame {
    const computed = this.sum.hex();
    if (computed !== this.expected) this.fail('checksum', at);
    let text: string;
    try {
      text = utf8.decode(this.body);
    } catch {
      this.fail('utf8', this.payloadStart);
    }
    const frame = { frame: { from: this.start, to: this.offset },
      payload: { from: this.payloadStart, to: at }, checksum: computed, text };
    this.reset();
    return frame;
  }

  push(chunk: Uint8Array, consume: (frame: RawFrame) => void): void {
    if (this.stopped) throw new Error('reader already stopped');
    let next = 0;
    while (next < chunk.length) {
      if (this.phase === 'payload') {
        const length = Math.min(chunk.length - next, this.body.length - this.used);
        const slice = chunk.subarray(next, next + length);
        this.sum.append(slice);
        this.body.set(slice, this.used);
        this.used += length;
        this.offset += length;
        next += length;
        if (this.used === this.body.length) this.phase = 'newline';
        continue;
      }
      const at = this.offset++;
      const byte = chunk[next++];
      if (this.phase === 'newline') {
        if (byte !== lineEnd) this.fail('terminator', at);
        const frame = this.conclude(at);
        try {
          consume(frame);
        } catch (error) {
          this.stopped = true;
          throw error;
        }
      } else {
        this.header(byte, at);
      }
    }
  }

  finish(): void {
    if (this.stopped) throw new Error('reader already stopped');
    if (this.phase !== 'marker') this.fail('truncated', this.offset);
    this.stopped = true;
  }
}

export function frameBytes(bytes: Uint8Array): Buffer {
  if (!bytes.length || bytes.length > maximumFrame) throw new RangeError('payload outside frame capacity');
  const preamble = Buffer.from('@' + bytes.length + ':' + crc(bytes) + ':', 'ascii');
  return Buffer.concat([preamble, bytes, Buffer.from([lineEnd])]);
}
