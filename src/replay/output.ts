import { randomUUID } from 'node:crypto';
import { link, open, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { constants } from 'node:fs';
import { parseJson } from '../protocol/json.js';

export async function readObject(file: string, limit: number): Promise<unknown> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw new RangeError('配置必须为容量有限的普通文件');
    // Limit the read even if a file is extended after stat.
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, length);
      if (read.bytesRead === 0) break;
      length += read.bytesRead;
    }
    if (length > limit) throw new RangeError('配置文件超过上限');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
    return parseJson(text, 0, Math.min(1_000_000, limit));
  } finally {
    await handle.close();
  }
}

export async function writeExclusive(file: string, bytes: Uint8Array): Promise<void> {
  const directory = dirname(file);
  const pending = join(directory, '.' + basename(file) + '-' + randomUUID() + '.tmp');
  const handle = await open(pending, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(pending, file);
    const parent = await open(directory, 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  } finally {
    await unlink(pending);
  }
}

export function json(data: unknown): string {
  return JSON.stringify(data, null, 2) + '\n';
}

export async function writeJson(file: string, data: unknown): Promise<void> {
  await writeExclusive(file, Buffer.from(json(data), 'utf8'));
}
