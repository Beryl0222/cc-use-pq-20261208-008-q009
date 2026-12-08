import assert from 'node:assert/strict';
import test from 'node:test';
import { crc } from '../src/wire/checksum.js';
import { FrameReader, frameBytes, WireError, type RawFrame } from '../src/wire/frames.js';
import { parseEvent, ProtocolError } from '../src/protocol/events.js';
import { parseJson } from '../src/protocol/json.js';
import { atEvery, batch, sample, wire } from './fixtures.js';

function read(chunks: Uint8Array[]): RawFrame[] {
  const reader = new FrameReader();
  const seen: RawFrame[] = [];
  for (const part of chunks) reader.push(part,frame=>seen.push(frame));
  assert.equal(reader.atBoundary(),true);
  reader.finish();
  return seen;
}

function eventFrom(text: string) {
  const [row] = read([frameBytes(Buffer.from(text))]);
  return parseEvent(row);
}

test('Castagnoli 的公开校验样例在分块场景下保持相同帧范围', () => {
  assert.equal(crc(Buffer.from('123456789')),'e3069283');
  const raw = Buffer.from('123456789');
  const encoded = frameBytes(raw);
  const [result] = read(atEvery(encoded,1));
  assert.equal(result.checksum,'e3069283');
  assert.deepEqual(result.frame,{from:0,to:22});
  assert.deepEqual(result.payload,{from:12,to:21});
  assert.equal(result.text,'123456789');
});

test('帧头、校验值、中文和换行任意位置断开均得到同一绝对坐标', () => {
  const blob = wire(batch('x'));
  const full = read([blob]);
  for (let offset = 0; offset <= blob.length; offset++) {
    assert.deepEqual(read([blob.subarray(0,offset),new Uint8Array(),blob.subarray(offset)]),full);
  }
  assert.match(full[1].text,/海冰观测 🧊/u);
  assert.equal(full[0].frame.to,full[1].frame.from);
  assert.equal(full.at(-1)?.frame.to,blob.length);
  assert.deepEqual(full[1].payload,{from:full[1].frame.to - Buffer.byteLength(full[1].text) - 1,to:full[1].frame.to-1});
});

test('完整帧后遇到损坏校验值，错误位置不取决于剩余块', () => {
  const first = frameBytes(Buffer.from('{}'));
  const last = frameBytes(Buffer.from('[]'));
  last[last.length-2] = 0x7d;
  const bytes = Buffer.concat([first,last,first]);
  for (const width of [1,2,7,1024]) {
    let delivered = 0;
    const reader = new FrameReader();
    assert.throws(()=>{
      for (const block of atEvery(bytes,width)) reader.push(block,()=>delivered++);
    }, (error: unknown)=>error instanceof WireError && error.issue === 'checksum' &&
      error.frameStart === first.length && error.offset === first.length+last.length-1);
    assert.equal(delivered,1);
    assert.equal(reader.atBoundary(),false);
  }
});

test('不完整帧和非法头产生独立错误，拒绝超限长度及非小写校验值', () => {
  const entries = [
    {input:'#2:abcdef12:{}\n',issue:'marker',at:0},
    {input:'@02:abcdef12:{}\n',issue:'header',at:1},
    {input:'@2:ABcdef12:{}\n',issue:'header',at:3},
    {input:'@65537:abcdef12:',issue:'length',at:5},
    {input:'@2:abcdef12:{',issue:'truncated',at:13},
  ];
  for (const {input,issue,at} of entries) {
    const reader = new FrameReader();
    assert.throws(()=>{
      reader.push(Buffer.from(input),()=>assert.fail('unexpected frame'));
      reader.finish();
    },(error: unknown)=>error instanceof WireError && error.issue === issue && error.offset === at, input);
  }
  assert.throws(()=>new FrameReader(0),RangeError);
  assert.throws(()=>frameBytes(new Uint8Array(65537)),RangeError);
});

test('合法校验并不能掩盖非法 UTF-8 或帧尾', () => {
  const invalidUtf8 = frameBytes(Uint8Array.from([0xef,0xbb,0xc0]));
  assert.throws(()=>read([invalidUtf8]),(error: unknown)=>error instanceof WireError && error.issue==='utf8');
  const invalidEnd = frameBytes(Buffer.from('{}'));
  invalidEnd[invalidEnd.length-1] = 0x0d;
  assert.throws(()=>read([invalidEnd]),(error: unknown)=>error instanceof WireError && error.issue==='terminator');
});

test('重复键按解码后的字段识别，错误偏移按 UTF-8 字节计', () => {
  const text = '{"说明":"雪","nest":{"k":1,"\\u006b":2}}';
  const frame = frameBytes(Buffer.from(text));
  const [raw] = read([frame]);
  const prefix = '{"说明":"雪","nest":{"k":1,"\\u006b"';
  assert.throws(()=>parseEvent(raw),(error:unknown)=>error instanceof ProtocolError &&
    error.issue==='json-duplicate' && error.offset===raw.payload.from+Buffer.byteLength(prefix));
  const proto = parseJson('{"__proto__":{"safe":true}}',0) as Record<string,unknown>;
  assert.equal(Object.getPrototypeOf(proto),null);
  assert.equal(Object.hasOwn(proto,'__proto__'),true);
});

test('JSON 拒绝超深结构、孤立代理项、无穷数值和残缺对象', () => {
  const inputs = [
    ['['.repeat(51)+'0'+']'.repeat(51),'json-capacity'],
    ['{"value":"\\ud800"}','json-unicode'],
    ['1e9999','json-number'],
    ['{"missing":}','json'],
    ['{"trailing":1},','json'],
  ];
  for (const [line,expected] of inputs) {
    assert.throws(()=>parseJson(line,90),(error:unknown)=>error instanceof ProtocolError &&
      error.issue===expected && error.offset>=90);
  }
  assert.throws(()=>parseJson('[1,2,3]',0,3),(error:unknown)=>error instanceof ProtocolError && error.issue==='json-capacity');
  assert.equal(parseJson('"\\ud83e\\uddca"',0),'🧊');
});

test('格式正确的 JSON 也必须符合观测协议', () => {
  const original = sample('alpha',1);
  assert.deepEqual(eventFrom(JSON.stringify(original)).event,original);
  const inputs = [
    [{...original,to:0},'to'],
    [{...original,note:'next\nline'},'note'],
    [{...original,extra:true},'fields'],
    [{...original,seq:'1'},'seq'],
    [{...original,state:'pending'},'state'],
    [{kind:'begin',batch:'a',district:'ice',observed:'2026-02-30T00:00:00Z',count:0},'observed'],
    [{kind:'notice',batch:'a'},'kind'],
  ];
  for (const [row,expected] of inputs) {
    assert.throws(()=>eventFrom(JSON.stringify(row)),(error:unknown)=>error instanceof ProtocolError && error.issue===expected);
  }
});
