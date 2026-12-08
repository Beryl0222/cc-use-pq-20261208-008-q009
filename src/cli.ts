import { listReceipts, outcomeFor } from './view/receipts.js';
import { inspectParts, multipartError, readManifest, sourceParts } from './protocol/manifest.js';
import { scanParts } from './protocol/gaps.js';
import { fullHandoff, gapHandoff } from './view/gap-handoff.js';
import { bindHandoffRecord, loadHandoffRecord, recheckParts } from './replay/recheck.js';
import { readAreas, reviewAreas } from './view/areas.js';
import { handoff, readDesk } from './view/handoff.js';
import { diagnose } from './view/diagnose.js';
import { certify, readCertificate, scopeFor, verifyCertificate } from './replay/certificate.js';
import { demand, integer, key } from './protocol/events.js';
import { changes, explain, summarize } from './view/coverage.js';
import { editionFor, payloadEvidence, sourceRange, timeline } from './view/audit.js';
import { parseCursor, scanFile } from './replay/checkpoint.js';
import { json, readObject, writeExclusive, writeJson } from './replay/output.js';
import { encodeEvents, validateChunkSize } from './run/encode.js';

const commands = {
  inspect: ['file','chunk','salvage','cursor','save'],
  compare: ['file','first','second'],
  coverage: ['file','batch','sector','from','to','chunk'],
  evidence: ['file','batch','strip','chunk'],
  timeline: ['file','district','chunk'],
  changes: ['file','before','after','chunk'],
  locate: ['file','from','to','chunk'],
  encode: ['events','output'],
  parts: ['file','chunk','from','to'],
  'parts-gap': ['file','desk','chunk','save'],
  recheck: ['file','record','chunk'],
  areas: ['file','layout','chunk'],
  handoff: ['file','desk','chunk','save'],
  certify: ['file','district','sector','from','to','chunk','save'],
  verify: ['file','proof','chunk'],
  diagnose: ['file','chunks','layout'],
  receipts: ['file','after','limit','district','outcome','chunk'],
} as const;

type Command = keyof typeof commands;

class Options {
  private values = new Map<string,string>();
  constructor(args: string[], allowed: readonly string[]) {
    demand(args.length % 2 === 0, 'args', 0, '每个选项都需要一个值');
    for (let i = 0; i < args.length; i += 2) {
      const flag = args[i];
      const name = flag.slice(2);
      demand(flag.startsWith('--') && allowed.includes(name), 'args', 0, '不支持的选项 ' + flag);
      demand(!this.values.has(name) && args[i+1] && !args[i+1].startsWith('--'), 'args', 0, '选项重复或缺值');
      this.values.set(name,args[i+1]);
    }
  }
  get(name: string, fallback?: string): string {
    const value = this.values.get(name) ?? fallback;
    demand(value !== undefined, 'args', 0, '缺少 --' + name);
    return value;
  }
  has(name: string): boolean {
    return this.values.has(name);
  }
  id(name: string): string {
    return key(this.get(name),name,0);
  }
  index(name: string, minimum: number): number {
    const text = this.get(name);
    demand(/^\d{1,15}$/.test(text), name, 0, '需要整数范围');
    return integer(Number(text),name,0,minimum,Number.MAX_SAFE_INTEGER);
  }
}

function boolean(value: string): boolean {
  demand(value === 'yes' || value === 'no', 'salvage', 0, '须为 yes 或 no');
  return value === 'yes';
}

async function compare(path: string, first: number, second: number) {
  const a = await scanFile(path, { chunk: first, salvage: true });
  const b = await scanFile(path, { chunk: second, salvage: true });
  const firstReport = { cursor: a.cursor, receipts: a.ledger.receipts, fault: a.failure, seen: a.consumed };
  const secondReport = { cursor: b.cursor, receipts: b.ledger.receipts, fault: b.failure, seen: b.consumed };
  demand(firstReport.cursor.prefix === secondReport.cursor.prefix &&
    JSON.stringify(firstReport) === JSON.stringify(secondReport), 'comparison', 0, '不同分块产生不同复算结果');
  return { equal: true, committedThrough: a.cursor.offset, outcomes: a.ledger.receipts.length, fault: a.failure };
}

async function inspect(path: string, options: Options, chunk: number) {
  const resume = options.has('cursor') ? parseCursor(await readObject(options.get('cursor'), 4096)) : undefined;
  const salvage = boolean(options.get('salvage','no'));
  const report = await scanFile(path,{chunk, resume, salvage});
  if (options.has('save')) await writeJson(options.get('save'),report.cursor);
  return { cursor: report.cursor, failure: report.failure, received: report.consumed, newlySeen: report.newReceipts,
    summaries: report.ledger.current().map(edition => summarize(edition)) };
}

async function execute(command: Command, options: Options): Promise<unknown> {
  if (command === 'encode') {
    const bytes = encodeEvents(await readObject(options.get('events'),20 * 1024 * 1024));
    await writeExclusive(options.get('output'),bytes);
    return { written: bytes.length };
  }
  const file = options.get('file');
  if (command === 'compare') return compare(file,validateChunkSize(options.get('first','1')),validateChunkSize(options.get('second','4096')));
  const chunk = validateChunkSize(options.get('chunk','4096'));
  if (command === 'inspect') return inspect(file,options,chunk);
  if (command === 'parts') {
    const manifest = readManifest(await readObject(file,262_144));
    const {name,slices,ledger} = await inspectParts(file,manifest,chunk);
    const total = slices.at(-1)?.to ?? 0;
    demand(options.has('from') === options.has('to'),'args',0,'需同时指定 --from 和 --to');
    const from = options.has('from') ? options.index('from',0) : 0;
    const to = options.has('to') ? options.index('to',from+1) : total;
    demand(to <= total,'to',to,'证据范围超出清单');
    return {name,total,receipts:ledger.receipts,parts:sourceParts(slices,from,to)};
  }
  if (command === 'parts-gap') {
    const manifest = readManifest(await readObject(file,262_144));
    const desk = readDesk(await readObject(options.get('desk'),262_144));
    const scan = await scanParts(file,manifest,chunk,false);
    const body = scan.gaps.length === 0 ? fullHandoff(scan,desk) : gapHandoff(scan,desk);
    const report = {
      mode: scan.gaps.length === 0 ? ('complete' as const) : ('limited' as const),
      complete: scan.gaps.length === 0,
      ...body,
    };
    if (options.has('save')) {
      await writeJson(options.get('save'), bindHandoffRecord(manifest,chunk,scan));
    }
    return { ...report, missing: scan.missing, gaps: scan.gaps };
  }
  if (command === 'recheck') {
    const record = await loadHandoffRecord(options.get('record'));
    const result = await recheckParts(file,record);
    return { manifest: record.manifest.name, ...result };
  }
  if (command === 'diagnose') {
    const sizes = options.get('chunks','1,127,4096').split(',').map(validateChunkSize);
    const layout = options.has('layout') ? readAreas(await readObject(options.get('layout'),262_144)) : undefined;
    return diagnose(file,sizes,layout);
  }
  if (command === 'certify') {
    const from = options.index('from',0);
    const scope = scopeFor({district:options.id('district'),sector:options.id('sector'),from,to:options.index('to',from+1)});
    const certificate = await certify(file,scope,chunk);
    if (options.has('save')) await writeJson(options.get('save'),certificate);
    return certificate;
  }
  if (command === 'verify') {
    const certificate = readCertificate(await readObject(options.get('proof'),2 * 1024 * 1024));
    return verifyCertificate(file,certificate,chunk);
  }
  const parsed = await scanFile(file,{chunk,salvage:false});
  const ledger = parsed.ledger;
  if (command === 'receipts') return listReceipts(ledger,{
    after:options.has('after') ? options.index('after',0) : 0,
    limit:options.has('limit') ? options.index('limit',1) : 25,
    district:options.has('district') ? options.id('district') : undefined,
    outcome:options.has('outcome') ? outcomeFor(options.get('outcome')) : undefined,
  });
  if (command === 'areas') return reviewAreas(ledger,readAreas(await readObject(options.get('layout'),262_144)));
  if (command === 'handoff') {
    const report = handoff(ledger,readDesk(await readObject(options.get('desk'),262_144)));
    if (options.has('save')) await writeJson(options.get('save'),report);
    return report;
  }
  if (command === 'timeline') return timeline(ledger,options.id('district'));
  if (command === 'changes') return changes(editionFor(ledger,options.id('before')),editionFor(ledger,options.id('after')));
  if (command === 'locate') {
    const from = options.index('from',0);
    return sourceRange(ledger,{from,to:options.index('to',from+1)});
  }
  const edition = editionFor(ledger,options.id('batch'));
  if (command === 'coverage') {
    const from = options.index('from',0);
    return summarize(edition,{sector:options.id('sector'),from,to:options.index('to',from+1)});
  }
  const sample = explain(edition,options.id('strip'));
  demand(sample,'strip',0,'找不到已提交条带');
  return payloadEvidence(file,sample);
}

async function main(args: string[]) {
  const command = args[0] as Command | undefined;
  if (command === undefined || args.length === 1 && args[0] === '--help') {
    process.stdout.write(json({usage:'npm start -- <命令> --<选项> <值>',commands:Object.keys(commands),options:commands}));
    return;
  }
  demand(Object.hasOwn(commands,command),'command',0,'未知命令');
  const result = await execute(command,new Options(args.slice(1),commands[command]));
  process.stdout.write(json(result));
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  let report;
  try { report = multipartError(error); } catch { report = { message: error instanceof Error ? error.message : String(error) }; }
  process.stderr.write(json(report));
  process.exitCode = 2;
}
