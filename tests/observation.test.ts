import assert from 'node:assert/strict';
import test from 'node:test';
import { scan } from '../src/run/scan.js';
import { encodeEvents } from '../src/run/encode.js';
import { summarize, changes, explain } from '../src/view/coverage.js';
import { editionFor, payloadEvidence, sourceRange, timeline } from '../src/view/audit.js';
import { readAreas, reviewAreas } from '../src/view/areas.js';
import { handoff, readDesk } from '../src/view/handoff.js';
import { atEvery, batch, begin, day, desk, end, intake, layout, material, sample, scratch, wire } from './fixtures.js';

test('同批次内容相同的重传只留一版，取消和重传仍各有收据', async () => {
  const accepted = intake();
  const cancelled = [begin('abandoned',2),sample('abandoned',1),end('abandoned',1,'cancel')];
  const data = wire([...accepted,...cancelled,...accepted]);
  const {ledger,failure,consumed} = await scan(atEvery(data,5));
  assert.equal(failure,null);
  assert.equal(consumed,data.length);
  assert.equal(ledger.sequence,3);
  assert.equal(ledger.editions.length,1);
  assert.deepEqual(ledger.receipts.map(row=>[row.batch,row.outcome,row.received]),[
    ['intake','published',3],['abandoned','cancelled',1],['intake','replay',3],
  ]);
  const first = ledger.receipts[0];
  const last = ledger.receipts[2];
  assert.equal(first.digest,last.digest);
  assert.equal(ledger.editions[0].byteRange.from,0);
  assert.equal(ledger.offset,data.length);
  assert.ok(last.byteRange.from > first.byteRange.to);
});

test('冲突重传、序号错乱、错误批次、缺尾和倒序版本互不混淆', async () => {
  const valid = batch('x',day(8));
  const cases = [
    {name:'identity-conflict',events:[...valid,begin('x',1),sample('x',1,{to:11}),end('x',1)]},
    {name:'sequence',events:[...valid,begin('y',2),sample('y',2)]},
    {name:'batch',events:[...valid,begin('y',1),sample('z',1)]},
    {name:'open-batch',events:[...valid,begin('y',1),sample('y',1)]},
    {name:'observation-order',events:[...valid,...batch('y',day(7))]},
    {name:'nested-begin',events:[...valid,begin('y',0),begin('z',0)]},
    {name:'duplicate-strip',events:[...valid,begin('y',2),sample('y',1),sample('y',2,{strip:'band1'})]},
    {name:'count',events:[...valid,begin('y',2),sample('y',1),end('y',1)]},
  ];
  for (const {name,events} of cases) {
    const {ledger,failure} = await scan(atEvery(wire(events),3),true);
    assert.equal(failure?.issue,name);
    assert.equal(failure?.layer,'protocol');
    assert.ok(failure && failure.offset >= wire(valid).length);
    assert.equal(ledger.current()[0].begin.batch,'x');
    assert.equal(ledger.receipts.length,1);
  }
});

test('新增地区和同区较新版本对当前覆盖与历史视图影响不同', async () => {
  const {ledger} = await scan([wire([...intake(),...batch('southfirst',day(7),'south'),...batch('new',day(9))])]);
  assert.deepEqual(ledger.current().map(row=>row.begin.batch),['new','southfirst']);
  assert.deepEqual(timeline(ledger,'north').map(row=>row.batch),['intake','new']);
  assert.deepEqual(timeline(ledger,'west'),[]);
  assert.equal(editionFor(ledger,'intake').samples.length,3);
  assert.throws(()=>editionFor(ledger,'missing'),/找不到/);
  const delta = changes(editionFor(ledger,'intake'),editionFor(ledger,'new'));
  assert.deepEqual(delta.differences.map(row=>[row.from,row.to,row.before,row.after]),[
    [0,2,'empty','clear'],[8,10,'disputed','clear'],[10,12,'disputed','empty'],
    [12,15,'drift','empty'],[15,19,'unknown','empty'],
  ]);
  assert.throws(()=>changes(editionFor(ledger,'new'),editionFor(ledger,'intake')),RangeError);
  assert.throws(()=>changes(editionFor(ledger,'intake'),editionFor(ledger,'southfirst')),RangeError);
});

test('半开区间裁剪能区分缺测、未知、相邻和确有冲突', async () => {
  const {ledger} = await scan([wire(intake())]);
  const result = summarize(ledger.editions[0],{sector:'east',from:0,to:21});
  const {spans,lengths} = result.sectors[0];
  assert.deepEqual(spans.map(row=>[row.from,row.to,row.state]),[
    [0,2,'empty'],[2,8,'clear'],[8,12,'disputed'],[12,15,'drift'],[15,19,'unknown'],[19,21,'empty'],
  ]);
  assert.deepEqual(spans[2].support,['band1','band2']);
  assert.deepEqual(lengths,{empty:4,unknown:4,clear:6,drift:3,disputed:4});
  assert.deepEqual(summarize(ledger.editions[0],{sector:'west',from:5,to:7}).sectors[0].spans,[
    {from:5,to:7,state:'empty',support:[]},
  ]);
  assert.equal(explain(ledger.editions[0],'missing'),null);
});

test('原出处按解析跨度回查，篡改后不可用旧条带凭证', async () => {
  await scratch(async directory=>{
    const bytes = wire(intake());
    const {ledger} = await scan(atEvery(bytes,8));
    const found = explain(ledger.editions[0],'band2');
    assert.ok(found);
    const range = sourceRange(ledger,{from:found.frame.from,to:found.frame.to});
    assert.deepEqual(range.samples.map(row=>row.strip),['band2']);
    assert.equal(range.receipts.length,1);
    const raw = await material(directory,'source',bytes);
    const proof = await payloadEvidence(raw,found);
    assert.equal(JSON.parse(proof.raw).strip,'band2');
    assert.equal(proof.sha.length,64);
    assert.equal(proof.raw,bytes.subarray(found.payload.from,found.payload.to).toString('utf8'));
    const altered = Buffer.from(bytes);
    altered[found.payload.from] ^= 1;
    await assert.rejects(payloadEvidence(await material(directory,'altered',altered),found),/原始载荷/);
    await assert.rejects(payloadEvidence(await material(directory,'short',Buffer.alloc(1)),found),/不完整/);
  });
});

test('交接单按登记区域区分补测、重判和无冰，证据限额不能去掉待办', async () => {
  const {ledger} = await scan([wire(intake())]);
  const review = reviewAreas(ledger,readAreas(layout));
  assert.deepEqual(review.manual,['front','outer','west']);
  assert.equal(review.areas[1].batch,null);
  assert.equal(review.total.empty,13);
  const output = handoff(ledger,readDesk(desk(1)));
  assert.equal(output.through,ledger.offset);
  assert.equal(output.sources.length,1);
  assert.equal(output.work[0].action,'recheck-overlap');
  assert.deepEqual(output.work[0].evidence,[0]);
  assert.equal(output.work[0].omitted,1);
  assert.equal(output.work[0].supportCount,2);
  assert.equal(output.sources[0].strip,'band1');
  assert.ok(output.work.some(row=>row.area==='outer' && row.batch===null && row.action==='request-observation'));
  assert.ok(output.work.some(row=>row.area==='west' && row.urgency==='routine'));
  assert.deepEqual(output.totals,{overlap:1,requests:4,ambiguous:1,partialEvidence:2});
});

test('交接区域和范围必须唯一，精确达到缺测限度仍算可用', async () => {
  assert.throws(()=>readDesk({...desk(),focus:['absent']}),/未经登记/);
  assert.throws(()=>readDesk({...desk(),focus:['front','front']}),/重复/);
  assert.throws(()=>readAreas({...layout,areas:[layout.areas[0],{...layout.areas[0],id:'other'}]}),/重叠/);
  const local = readAreas({...layout,maxUnknown:25,areas:[{...layout.areas[0],from:0,to:8}]});
  const {ledger} = await scan([wire(intake())]);
  const exactLimit = reviewAreas(ledger,local);
  assert.equal(exactLimit.areas[0].length.empty,2);
  assert.equal(exactLimit.areas[0].status,'enough');
});

test('编码同样核查提交语义并可原样复算所有观测', async () => {
  const events = intake();
  assert.deepEqual(encodeEvents(events),wire(events));
  const {ledger} = await scan([encodeEvents(events)]);
  assert.deepEqual(ledger.editions[0].samples.map(row=>row.sample),events.slice(1,-1));
  assert.throws(()=>encodeEvents([begin('a',1),sample('a',1)]),/未提交/);
  assert.throws(()=>encodeEvents([[]]),/对象/);
  assert.throws(()=>encodeEvents('text'),/事件数组/);
  assert.equal(encodeEvents([]).length,0);
});
