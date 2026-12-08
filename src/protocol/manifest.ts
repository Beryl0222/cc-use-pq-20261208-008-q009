import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { demand, exact, integer, key, object } from './events.js';
import { createScan, fault } from '../run/scan.js';

export interface Part {
  name: string;
  bytes: number;
  hash: string;
}

export interface Manifest {
  name: string;
  parts: Part[];
}

function part(value: unknown, index: number): Part {
  const row = object(value, index, 'part');
  exact(row, ['name','bytes','hash'], index);
  const name = row.name;
  const hash = row.hash;
  demand(typeof name === 'string' && /^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(name) && basename(name) === name,
    'part.name', index, '分片必须是同目录下的普通文件名');
  demand(typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash), 'part.hash', index, '分片哈希格式不正确');
  return { name, bytes: integer(row.bytes,'part.bytes',index,0,64*1024*1024), hash };
}

export function readManifest(value: unknown): Manifest {
  const row = object(value, 0, 'manifest');
  exact(row, ['version','name','parts'], 0);
  demand(row.version === 1, 'version', 0, '不支持的分片清单');
  demand(Array.isArray(row.parts) && row.parts.length >= 1 && row.parts.length <= 512,
    'parts', 0, '分片数量超过范围');
  const entries = row.parts.map(part);
  demand(new Set(entries.map(x => x.name)).size === entries.length, 'parts', 0, '同一分片不能重复入流');
  const size = entries.reduce((sum,row) => sum+row.bytes,0);
  demand(size <= 256*1024*1024,'parts',0,'分片总字节超限');
  return {name:key(row.name,'manifest.name',0),parts:entries};
}

class PartFailure extends Error {
  constructor(readonly part: string, readonly offset: number, readonly issue: string) {
    super(issue + '：' + part);
  }
}

export { PartFailure };

export async function inspectParts(path: string, manifest: Manifest, chunk: number) {
  integer(chunk, 'chunk', 0, 1, 1024 * 1024);
  const state = createScan();
  const buffer = Buffer.alloc(chunk);
  const slices = [];
  let offset = 0;
  for (const part of manifest.parts) {
    const current = resolve(dirname(path),part.name);
    const file = await open(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== part.bytes) throw new PartFailure(part.name, offset, '分片长度不符');
      const sum = createHash('sha256');
      let delivered = 0;
      let invalid: unknown;
      while (delivered < part.bytes) {
        const { bytesRead } = await file.read(buffer,0,Math.min(buffer.length,part.bytes-delivered),delivered);
        if (!bytesRead) throw new PartFailure(part.name, offset+delivered, '分片中途变短');
        const next = buffer.subarray(0,bytesRead);
        sum.update(next);
        if (!invalid) {
          try { state.consume(next); } catch (error) { invalid = error; }
        }
        delivered += bytesRead;
      }
      const more = await file.read(buffer,0,1,delivered);
      if (more.bytesRead || sum.digest('hex') !== part.hash) {
        throw new PartFailure(part.name,offset,'分片内容与清单不一致');
      }
      if (invalid) throw invalid;
      slices.push({ part:part.name, from:offset, to:offset+part.bytes, hash:part.hash });
      offset += part.bytes;
    } finally {
      await file.close();
    }
  }
  state.finish();
  return {name:manifest.name, slices, ledger:state.ledger};
}

type Slice = { part: string; from: number; to: number; hash: string };

export function sourceParts(slices: Slice[], from: number, to: number) {
  const result = [];
  for (const row of slices) {
    const left=Math.max(row.from,from);
    const right=Math.min(row.to,to);
    if (left<right) result.push({ part:row.part, from:left-row.from, to:right-row.from, hash:row.hash });
  }
  return result;
}

interface PartError {
  part: string;
  offset: number;
  issue: string;
}

function isPartError(error: unknown): error is PartError {
  return error instanceof Error && typeof (error as { part?: unknown }).part === 'string' &&
    typeof (error as { offset?: unknown }).offset === 'number' &&
    typeof (error as { issue?: unknown }).issue === 'string';
}

export function multipartError(error: unknown) {
  if (isPartError(error)) return { issue: error.issue, part: error.part, offset: error.offset };
  return fault(error);
}
