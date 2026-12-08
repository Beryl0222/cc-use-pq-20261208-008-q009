import assert from 'node:assert/strict';
import test from 'node:test';
import { appendFile, readFile, readdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { parseCursor, scanFile } from '../src/replay/checkpoint.js';
import { certify, readCertificate, scopeFor, verifyCertificate } from '../src/replay/certificate.js';
import { inspectParts, multipartError, readManifest, sourceParts } from '../src/protocol/manifest.js';
import { readObject, writeJson } from '../src/replay/output.js';
import { diagnose } from '../src/view/diagnose.js';
import { readAreas } from '../src/view/areas.js';
import { batch, day, intake, layout, material, scratch, sha, wire } from './fixtures.js';

test('截断保留最后收尾前缀，真实追加能在不同读取宽度正确续接', async () => {
  await scratch(async directory=>{
    const prefix = wire(intake());
    const second = wire(batch('late',day(9)));
    const cut = second.length-3;
    const file = await material(directory,'raw',Buffer.concat([prefix,second.subarray(0,cut)]));
    const first = await scanFile(file,{chunk:10000,salvage:true});
    assert.equal(first.cursor.offset,prefix.length);
    assert.equal(first.cursor.prefix,sha(prefix));
    assert.equal(first.cursor.receipts,1);
    assert.equal(first.failure?.issue,'truncated');
    assert.equal(first.consumed,prefix.length+cut);
    await assert.rejects(scanFile(file,{chunk:7,salvage:false}),/truncated/);
    await appendFile(file,second.subarray(cut));
    const resumed = await scanFile(file,{chunk:3,resume:parseCursor(first.cursor),salvage:false});
    assert.equal(resumed.failure,null);
    assert.equal(resumed.cursor.offset,prefix.length+second.length);
    assert.equal(resumed.cursor.prefix,sha(Buffer.concat([prefix,second])));
    assert.deepEqual(resumed.newReceipts.map(row=>row.batch),['late']);
    assert.deepEqual(resumed.ledger.current().map(row=>row.begin.batch),['late']);
    assert.equal(resumed.ledger.editions.length,2);
  });
});

test('游标绑定收尾范围、原字节和收据，截短或换前缀均被拒绝', async () => {
  await scratch(async directory=>{
    const bytes = wire(batch('first'));
    const file = await material(directory,'main',bytes);
    const {cursor} = await scanFile(file,{chunk:8,salvage:false});
    const replacement = await material(directory,'same-length',wire(batch('other')));
    await assert.rejects(scanFile(replacement,{chunk:2,resume:cursor,salvage:true}),/前缀不符/);
    const short = await material(directory,'short',bytes.subarray(0,-1));
    await assert.rejects(scanFile(short,{chunk:5,resume:cursor,salvage:true}),/短于恢复/);
    const fake = parseCursor({...cursor,chain:'b'.repeat(64)});
    await assert.rejects(scanFile(file,{chunk:1,resume:fake,salvage:true}),/前缀不符/);
    assert.throws(()=>parseCursor({...cursor,offset:0}),/零偏移/);
    assert.throws(()=>parseCursor({...cursor,receipts:-1}),/超出/);
    assert.throws(()=>parseCursor({...cursor,version:2}),/版本|不支持/);
    assert.throws(()=>parseCursor({...cursor,offset:0.5}),/超出/);
  });
});

test('证明固定以往的区域版本，即使当前日志附上了更新或损坏尾部', async () => {
  await scratch(async directory=>{
    const first = wire(intake());
    const file = await material(directory,'room',first);
    const scope = scopeFor({district:'north',sector:'east',from:5,to:17});
    const proof = await certify(file,scope,1024);
    assert.equal(proof.selection?.batch,'intake');
    assert.equal(proof.cursor.offset,first.length);
    assert.equal(proof.ledger.length,1);
    await appendFile(file,wire(batch('second',day(9))));
    await appendFile(file,'garbage');
    const loaded = readCertificate(JSON.parse(JSON.stringify(proof)));
    const checked = await verifyCertificate(file,loaded,1);
    assert.equal(checked.verified,true);
    assert.equal(checked.batch,'intake');
    assert.equal(checked.through,first.length);
    assert.throws(()=>readCertificate({...proof,scope:{...scope,to:18}}),/被改动/);
    const fake = {...proof,selection:{...proof.selection!,coverage:'d'.repeat(64)}};
    await assert.rejects(verifyCertificate(file,fake,7),/复算覆盖/);
    await assert.rejects(certify(file,scope,3),/marker/);
    const absent = scopeFor({district:'outer',sector:'east',from:5,to:17});
    const absentProof = await certify(await material(directory,'clean',first),absent,31);
    assert.equal(absentProof.selection,null);
    assert.equal((await verifyCertificate(file,absentProof,6)).batch,null);
  });
});

test('清单的文件边界可落在帧内，出处按各分片的本地坐标映射', async () => {
  await scratch(async directory=>{
    const data = wire(intake());
    const split = [data.subarray(0,8),data.subarray(8,29),Buffer.alloc(0),data.subarray(29)];
    const parts: {name:string; bytes:number; hash:string}[] = [];
    for (const [i,block] of split.entries()) {
      const name = 'part'+i;
      await material(directory,name,block);
      parts.push({name,bytes:block.length,hash:sha(block)});
    }
    const manifest = readManifest({version:1,name:'incoming',parts});
    const path = join(directory,'manifest.json');
    const result = await inspectParts(path,manifest,7);
    assert.equal(result.ledger.receipts.length,1);
    assert.equal(result.ledger.offset,data.length);
    assert.equal(result.slices.length,4);
    assert.equal(result.slices[2].from,result.slices[2].to);
    const evidence = sourceParts(result.slices,6,34);
    assert.deepEqual(evidence.map(({part,from,to})=>[part,from,to]),[
      ['part0',6,8],['part1',0,21],['part3',0,5],
    ]);
    assert.deepEqual(sourceParts(result.slices,29,29),[]);
    const original = Buffer.concat(evidence.map(row=>{
      const i = Number(row.part.slice(-1));
      return split[i].subarray(row.from,row.to);
    }));
    assert.deepEqual(original,data.subarray(6,34));
    assert.throws(()=>readManifest({version:1,name:'incoming',parts:[parts[0],parts[0]]}),/不能重复/);
    assert.throws(()=>readManifest({version:1,name:'incoming',parts:[{...parts[0],name:'../part0'}]}),/普通文件名/);
  });
});

test('缺片、哈希不符和软链接不能交付整流收据', async () => {
  await scratch(async directory=>{
    const data = wire(intake());
    const source = await material(directory,'source',data);
    const row = {name:'part',bytes:data.length,hash:sha(data)};
    const manifest = readManifest({version:1,name:'incoming',parts:[row]});
    await assert.rejects(inspectParts(join(directory,'list'),manifest,8),{code:'ENOENT'});
    await material(directory,'part',data.subarray(0,-1));
    await assert.rejects(inspectParts(join(directory,'list'),manifest,8),(error:unknown)=>{
      assert.deepEqual(multipartError(error),{issue:'分片长度不符',part:'part',offset:0});
      return true;
    });
    const fake = Buffer.from(data);
    fake[0] ^= 1;
    await material(directory,'part',fake);
    await assert.rejects(inspectParts(join(directory,'list'),manifest,8),(error:unknown)=>{
      assert.deepEqual(multipartError(error),{issue:'分片内容与清单不一致',part:'part',offset:0});
      return true;
    });
    await symlink(source,join(directory,'link'));
    const linked = readManifest({version:1,name:'incoming',parts:[{...row,name:'link'}]});
    await assert.rejects(inspectParts(join(directory,'list'),linked,6),{code:'ELOOP'});
  });
});

test('回放宽度改变时覆盖、出处和停止原因都可以独立复核', async () => {
  await scratch(async directory=>{
    const data = wire(intake());
    const file = await material(directory,'raw',Buffer.concat([data,Buffer.from('!')]));
    const report = await diagnose(file,[1,8,1000],readAreas(layout));
    assert.equal(report.identical,true);
    assert.equal(report.cases.length,3);
    assert.deepEqual(report.cases[1].sections,report.cases[2].sections);
    assert.deepEqual(report.cases[2].differences,[]);
    assert.equal(Object.keys(report.cases[0].sections).length,5);
    await assert.rejects(diagnose(file,[1,1]),/不同/);
    await assert.rejects(diagnose(file,[1,0]),/分块/);
  });
});

test('配置有读取上限且写入原子独占，既有报告和临时文件状态可核对', async () => {
  await scratch(async directory=>{
    const report = join(directory,'report.json');
    await writeJson(report,{generation:'accepted',count:2});
    const saved = await readFile(report,'utf8');
    await assert.rejects(writeJson(report,{generation:'other'}),{code:'EEXIST'});
    assert.equal(await readFile(report,'utf8'),saved);
    assert.deepEqual(await readdir(directory),['report.json']);
    await assert.rejects(readObject(report,3),/配置/);
    const parsed = await readObject(report,1024) as Record<string,unknown>;
    assert.equal(parsed.count,2);
    const duplicate = await material(directory,'duplicate','{"version":1,"version":2}');
    await assert.rejects(readObject(duplicate,4096),/字段重复/);
    const bad = await material(directory,'bad',Uint8Array.from([0xc0]));
    await assert.rejects(readObject(bad,100),TypeError);
  });
});
