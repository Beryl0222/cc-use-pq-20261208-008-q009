import assert from 'node:assert/strict';
import test from 'node:test';
import { scan } from '../src/run/scan.js';
import { listReceipts, outcomeFor } from '../src/view/receipts.js';
import { batch, begin, day, end, wire } from './fixtures.js';

test('分页按源收尾序号前进，筛掉的地区和撤销批次不导致重复或漏收', async ()=>{
  const received = batch('a',day(8));
  const bytes = wire([
    ...received,
    ...batch('b',day(9),'other'),
    begin('missed',0),end('missed',0,'cancel'),
    ...received,
    ...batch('final',day(10)),
  ]);
  const {ledger} = await scan([bytes]);
  const first = listReceipts(ledger,{after:0,limit:2,district:'north',outcome:outcomeFor('published')});
  assert.deepEqual(first.receipts.map(row=>row.number),[1,5]);
  assert.deepEqual(first.receipts.map(row=>row.batch),['a','final']);
  assert.equal(first.sourceThrough,bytes.length);
  assert.equal(first.next,null);
  const page = listReceipts(ledger,{after:0,limit:1,district:'north'});
  assert.equal(page.next,1);
  const resumed = listReceipts(ledger,{after:page.next!,limit:1,district:'north'});
  assert.equal(resumed.next,3);
  assert.equal(resumed.receipts[0].outcome,'cancelled');
  assert.equal(resumed.receipts[0].number,3);
  assert.deepEqual(listReceipts(ledger,{after:5,limit:1}).receipts,[]);
  assert.throws(()=>listReceipts(ledger,{after:6,limit:25}),/超出/);
  assert.throws(()=>outcomeFor('absent'),/状态/);
});
