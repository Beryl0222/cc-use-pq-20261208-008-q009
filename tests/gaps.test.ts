import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { FrameReader, frameBytes } from '../src/wire/frames.js';
import { Ledger } from '../src/state/ledger.js';
import { parseEvent } from '../src/protocol/events.js';
import { readManifest, multipartError } from '../src/protocol/manifest.js';
import { scanParts, MissingPartFailure, PartIntegrityFailure } from '../src/protocol/gaps.js';
import { gapHandoff, independentReceipts, reviewRanges } from '../src/view/gap-handoff.js';
import { bindHandoffRecord, readHandoffRecord, recheckParts } from '../src/replay/recheck.js';
import { readDesk } from '../src/view/handoff.js';
import { batch, begin, day, desk, intake, material, scratch, sha, wire } from './fixtures.js';

/** 把一条观测流按给定切点切成多个分片文件，返回清单路径与解析后的清单。 */
async function splitAt(directory: string, bytes: Buffer, cuts: number[]) {
  const bounds = [0, ...cuts, bytes.length];
  const parts = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const block = bytes.subarray(bounds[i], bounds[i + 1]);
    const name = 'piece' + i;
    await material(directory, name, block);
    parts.push({ name, bytes: block.length, hash: sha(block) });
  }
  const path = await material(directory, 'manifest.json', JSON.stringify({ version: 1, name: 'incoming', parts }));
  return { path, manifest: readManifest({ version: 1, name: 'incoming', parts }), parts };
}

test('skipGap 推进绝对坐标并回到帧边界，缺片后仍按拼接坐标解析', () => {
  const reader = new FrameReader();
  const first = frameBytes(Buffer.from('{"a":1}'));
  reader.push(first, () => {});
  assert.equal(reader.atBoundary(), true);
  const at = reader.position;
  const result = reader.skipGap(50);
  assert.equal(result.resumingAt, at + 50);
  assert.equal(reader.position, at + 50);
  assert.equal(reader.atBoundary(), true);
  const second = frameBytes(Buffer.from('{"b":2}'));
  const seen: { from: number; to: number }[] = [];
  reader.push(second, frame => seen.push(frame.frame));
  reader.finish();
  assert.deepEqual(seen, [{ from: at + 50, to: at + 50 + second.length }]);
});

test('缺片打断帧时重同步跳过残余，只在标记处恢复解析', async () => {
  await scratch(async directory => {
    const bytes = wire(intake());
    const { path, manifest } = await splitAt(directory, bytes, [29]);
    // 清单仍声明两片（含缺片字节数与哈希），仅删除第二片文件。
    await rm(join(directory, manifest.parts[1].name));
    const scan = await scanParts(path, manifest, 3, false);
    // 没有任何批次能在缺片前完整收尾。
    assert.equal(scan.ledger.receipts.length, 0);
    assert.ok(scan.gaps.length >= 1);
    // 第一片在帧内部结束，待复核范围回退到被打断帧的起点 0。
    assert.equal(scan.gaps[0].from, 0);
    assert.equal(scan.gaps.at(-1)!.to, bytes.length);
    assert.equal(scan.reader.position, bytes.length);
    assert.deepEqual(scan.missing.map(item => item.part), ['piece1']);
  });
});

test('删除中间分片：两侧完整批次独立可证，跨片批次与缺片列入待复核', async () => {
  await scratch(async directory => {
    const events = [
      ...intake('left', day(8), 'north'),
      ...batch('cross', day(8), 'south'),
      ...batch('right', day(9), 'north'),
    ];
    const bytes = wire(events);
    const leftLen = wire(intake('left', day(8), 'north')).length;
    const crossLen = wire(batch('cross', day(8), 'south')).length;
    const crossEnd = leftLen + crossLen;
    // piece0 恰在 left 收尾处结束；piece1 覆盖整个 cross（将被删除）；piece2 从 right 开始。
    const { path, manifest } = await splitAt(directory, bytes, [leftLen, crossEnd]);
    await rm(join(directory, manifest.parts[1].name));

    const scan = await scanParts(path, manifest, 5, false);

    // left 完整落在 piece0；right 在 piece2 重同步后完整解析。
    const batches = scan.ledger.receipts.map(r => r.batch);
    assert.ok(batches.includes('left'));
    assert.ok(batches.includes('right'));
    assert.ok(!batches.includes('cross'));
    // 独立可证收据的字节范围不触及任何缺片。
    const independent = independentReceipts(scan.ledger, scan.gaps);
    assert.deepEqual(independent.map(r => r.batch).sort(), ['left', 'right']);
    // 待复核范围恰好覆盖整个 cross 批次。
    const pending = reviewRanges(scan.gaps);
    assert.ok(pending.some(g => g.from <= leftLen && g.to >= crossEnd));
    assert.ok(pending.every(g => g.from < g.to));
    // cross 的全部字节都落在待复核范围内，没有任何帧被当作独立结论。
    assert.ok(pending.some(g => g.from <= leftLen && g.to >= crossEnd));
  });
});

test('有限交接只放行独立可证区域，受缺片影响区域降级为 pending-shard', async () => {
  await scratch(async directory => {
    const events = [
      ...intake('northbatch', day(8), 'north'),
      ...batch('southbatch', day(8), 'south'),
    ];
    const bytes = wire(events);
    const northLen = wire(intake('northbatch', day(8), 'north')).length;
    // 切点恰在 north 收尾处，缺片覆盖整个 south 批次。
    const { path, manifest } = await splitAt(directory, bytes, [northLen]);
    await rm(join(directory, manifest.parts[1].name));

    const scan = await scanParts(path, manifest, 4, false);
    const report = gapHandoff(scan, readDesk(desk()));
    assert.equal(report.complete, false);
    const front = report.areas.find(a => a.district === 'north')!;
    const outer = report.areas.find(a => a.district === 'south')!;
    assert.equal(front.batch, 'northbatch');
    assert.notEqual(front.status, 'pending-shard');
    assert.equal(outer.batch, null);
    assert.equal(outer.status, 'pending-shard');
    assert.ok(report.pending.length >= 1);
  });
});

test('交接记录固化分片清单与哈希，篡改记录或分片均被拒绝', async () => {
  await scratch(async directory => {
    const bytes = wire([...intake(), ...batch('late', day(9))]);
    const firstLen = wire(intake()).length;
    const { path, manifest } = await splitAt(directory, bytes, [firstLen + 15]);
    await rm(join(directory, manifest.parts[1].name));

    const scan = await scanParts(path, manifest, 6, false);
    const record = bindHandoffRecord(manifest, 6, scan);
    assert.equal(readHandoffRecord(JSON.parse(JSON.stringify(record))).digest, record.digest);
    const tampered = { ...record, gaps: [{ from: 1, to: 2, batch: null }] };
    assert.throws(() => readHandoffRecord(tampered), /已被改动/);

    // 哈希不符的分片在解析前被独立摘要拦截。
    const good = await readFile(join(directory, manifest.parts[0].name));
    const fake = Buffer.from(good);
    fake[0] ^= 1;
    await material(directory, manifest.parts[0].name, fake);
    await assert.rejects(scanParts(path, manifest, 6, false), (error: unknown) => {
      assert.ok(error instanceof PartIntegrityFailure);
      assert.deepEqual(multipartError(error), {
        issue: '分片内容与清单不一致', part: manifest.parts[0].name, offset: 0,
      });
      return true;
    });
  });
});

test('补片后旧有限交接可复算，跨片批次进入受影响接续且不改变既有收据', async () => {
  await scratch(async directory => {
    const events = [
      ...intake('kept', day(8), 'north'),
      ...batch('cross', day(8), 'south'),
      ...batch('tail', day(9), 'north'),
    ];
    const bytes = wire(events);
    const keptLen = wire(intake('kept', day(8), 'north')).length;
    const crossLen = wire(batch('cross', day(8), 'south')).length;
    const crossEnd = keptLen + crossLen;
    // piece0 在 kept 收尾处结束；piece1 覆盖整个 cross（删除）；piece2 从 tail 开始。
    const { path, manifest } = await splitAt(directory, bytes, [keptLen, crossEnd]);

    const middle = manifest.parts[1];
    const middleBytes = await readFile(join(directory, middle.name));
    await rm(join(directory, middle.name));

    const limited = await scanParts(path, manifest, 7, false);
    const record = bindHandoffRecord(manifest, 7, limited);
    // 缺片时：kept 与 tail 各自完整落在核验分片内，独立可证；cross 跨缺片被排除。
    const limitedBatches = independentReceipts(limited.ledger, limited.gaps).map(r => r.batch).sort();
    assert.deepEqual(limitedBatches, ['kept', 'tail']);
    assert.ok(!limitedBatches.includes('cross'));

    // 补回中间分片（内容哈希与清单声明一致）。
    await material(directory, middle.name, middleBytes);
    const result = await recheckParts(path, record);
    assert.equal(result.complete, true);
    assert.equal(result.priorReportReproducible, true);
    // 旧有限交接中的独立收据逐条重现，字节范围不变。
    assert.deepEqual(result.unchangedReceipts.sort(), ['kept', 'tail']);
    // 此前跨缺片的 cross 补片后才出现，列入受影响接续。
    assert.deepEqual(result.affectedReceipts, ['cross']);
    assert.deepEqual(result.crossGapBatches, ['cross']);
    assert.deepEqual(result.pendingRanges, []);
    assert.deepEqual(result.stillMissing, []);
  });
});

test('strict 模式遇缺片直接抛出 MissingPartFailure，不出具有限结论', async () => {
  await scratch(async directory => {
    const bytes = wire(intake());
    const { path, manifest } = await splitAt(directory, bytes, [40]);
    await rm(join(directory, manifest.parts[1].name));
    await assert.rejects(scanParts(path, manifest, 8, true), (error: unknown) => {
      assert.ok(error instanceof MissingPartFailure);
      assert.deepEqual(multipartError(error), { issue: '缺少分片', part: manifest.parts[1].name, offset: 40 });
      return true;
    });
  });
});

test('非容忍模式下台账拒绝无 begin 的接续帧，容忍模式登记为孤儿', () => {
  const strict = new Ledger();
  const tolerant = new Ledger();
  tolerant.tolerateGaps();
  // 直接构造一帧 sample，模拟缺片吞掉 begin 后的接续帧。
  const sampleFrame = wire([
    { kind: 'sample', batch: 'b', seq: 1, strip: 'band1', sector: 'east', from: 0, to: 10, state: 'clear', note: 'n' },
  ]);
  const orphan: Parameters<Ledger['apply']>[0][] = [];
  new FrameReader().push(sampleFrame, frame => orphan.push(parseEvent(frame)));
  assert.throws(() => strict.apply(orphan[0]), /批次/);
  assert.doesNotThrow(() => tolerant.apply(orphan[0]));
  assert.deepEqual(tolerant.orphaned.map(o => o.batch), ['b']);
  assert.equal(tolerant.receipts.length, 0);
});
