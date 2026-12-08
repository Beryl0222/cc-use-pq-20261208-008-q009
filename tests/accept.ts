import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { batch, day, desk, intake, material, scratch, sha, wire } from './fixtures.js';

const program = fileURLToPath(new URL('../src/cli.js',import.meta.url));

function cli(...args: string[]) {
  return JSON.parse(execFileSync(process.execPath,[program,...args],{encoding:'utf8'}));
}

await scratch(async directory=>{
  assert.ok(cli().commands.includes('handoff'));
  const initial = intake();
  const encoded = join(directory,'observations.ice');
  const events = await material(directory,'events.json',JSON.stringify(initial));
  const through = wire(initial).length;
  assert.equal(cli('encode','--events',events,'--output',encoded).written,through);

  const report = join(directory,'shift.json');
  const config = await material(directory,'desk.json',JSON.stringify(desk(2)));
  const shift = cli('handoff','--file',encoded,'--desk',config,'--save',report,'--chunk','1');
  assert.equal(shift.through,through);
  assert.equal(JSON.parse(await readFile(report,'utf8')).desk,'night');
  assert.equal(shift.work[0].action,'recheck-overlap');
  assert.equal(shift.sources[0].strip,'band1');
  const proof = join(directory,'proof.json');
  const certificate = cli('certify','--file',encoded,'--district','north','--sector','east',
    '--from','6','--to','18','--save',proof);
  const cursor = join(directory,'cursor.json');
  assert.equal(cli('inspect','--file',encoded,'--save',cursor).cursor.offset,through);

  const later = batch('recheck',day(9));
  const suffix = wire(later);
  await appendFile(encoded,suffix.subarray(0,-2));
  const broken = cli('inspect','--file',encoded,'--cursor',cursor,'--salvage','yes');
  assert.equal(broken.failure.issue,'truncated');
  assert.equal(broken.cursor.offset,through);
  assert.equal(broken.newlySeen.length,0);
  assert.equal(cli('verify','--file',encoded,'--proof',proof).digest,certificate.digest);
  await appendFile(encoded,suffix.subarray(-2));
  const reopened = cli('inspect','--file',encoded,'--cursor',cursor,'--chunk','3');
  assert.deepEqual(reopened.newlySeen.map((item: {batch:string})=>item.batch),['recheck']);
  assert.equal(reopened.summaries[0].batch,'recheck');
  const evidence = cli('evidence','--file',encoded,'--batch','intake','--strip','band2');
  assert.equal(JSON.parse(evidence.raw).state,'drift');

  const bytes = await readFile(encoded);
  const slabs = [bytes.subarray(0,75),bytes.subarray(75,250),bytes.subarray(250)];
  const records = [];
  for (const [i,slab] of slabs.entries()) {
    const name = 'piece'+i;
    await material(directory,name,slab);
    records.push({name,bytes:slab.length,hash:sha(slab)});
  }
  const manifest = await material(directory,'parts.json',JSON.stringify({version:1,name:'import',parts:records}));
  const apr = cli('parts','--file',manifest,'--from','70','--to','257','--chunk','2');
  assert.equal(apr.receipts.length,2);
  assert.deepEqual(apr.parts.map((item: {part:string})=>item.part),['piece0','piece1','piece2']);
  assert.equal(cli('diagnose','--file',encoded,'--chunks','1,127,65536').identical,true);

  const invalid = spawnSync(process.execPath,[program,'locate','--file',encoded,'--from','9','--to','8'],{encoding:'utf8'});
  assert.equal(invalid.status,2);
  assert.equal(JSON.parse(invalid.stderr).issue,'to');
  process.stdout.write('冻结覆盖、收据恢复、交接反馈和原文分片出处均通过实际命令验证\n');
});
