import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Begin, End, Event, Sample } from '../src/protocol/events.js';
import { serialize } from '../src/run/encode.js';

export const day = (number: number) => '2026-12-' + String(number).padStart(2, '0') + 'T02:30:00Z';

export function begin(batch = 'intake', count = 3, observed = day(8), district = 'north'): Begin {
  return {kind:'begin',batch,district,observed,count};
}

export function sample(batch: string, seq: number, changes: Partial<Sample> = {}): Sample {
  return {kind:'sample',batch,seq,strip:'band'+seq,sector:'east',from:0,to:10,state:'clear',note:'海冰观测 🧊',...changes};
}

export function end(batch: string, count: number, kind: End['kind'] = 'commit'): End {
  return {kind,batch,count};
}

export function intake(id = 'intake', observed = day(8), district = 'north'): Event[] {
  return [
    begin(id,3,observed,district),
    sample(id,1,{from:2,to:12}),
    sample(id,2,{from:8,to:15,state:'drift'}),
    sample(id,3,{from:15,to:19,state:'unknown'}),
    end(id,3),
  ];
}

export function batch(id: string, observed = day(8), district = 'north'): Event[] {
  return [begin(id,1,observed,district),sample(id,1),end(id,1)];
}

export function wire(events: Event[]): Buffer {
  return Buffer.concat(events.map(serialize));
}

export function atEvery(bytes: Uint8Array, width: number): Uint8Array[] {
  const chunks = [];
  for (let pos = 0; pos < bytes.length; pos += width) {
    chunks.push(bytes.subarray(pos, pos + width));
  }
  return chunks;
}

export async function scratch<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'ice-stream-'));
  try {
    return await fn(directory);
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
}

export function sha(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function material(directory: string, name: string, bytes: Uint8Array | string) {
  const path = join(directory,name);
  await writeFile(path,bytes);
  return path;
}

export const layout = {
  network:'bay',
  maxUnknown:25,
  areas:[
    {id:'front',district:'north',sector:'east',from:0,to:20},
    {id:'outer',district:'south',sector:'east',from:5,to:11},
    {id:'west',district:'north',sector:'west',from:3,to:7},
  ],
};

export function desk(maximumEvidence = 10) {
  return {name:'night',layout,focus:['front','outer'],maximumEvidence};
}
