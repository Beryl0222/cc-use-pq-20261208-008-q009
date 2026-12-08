import { ProtocolError } from './errors.js';

const maximumDepth = 48;
const maximumNodes = 12_000;
const numberPattern = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

class JsonReader {
  private cursor = 0;
  private nodes = 0;

  constructor(private readonly text: string, private readonly base: number, private readonly maxNodes: number) {}

  private fail(issue: string, message: string): never {
    const byte = this.base + Buffer.byteLength(this.text.slice(0, this.cursor), 'utf8');
    throw new ProtocolError(issue, byte, message);
  }

  private blank(): void {
    while (this.cursor < this.text.length && /[ \n\r\t]/.test(this.text[this.cursor])) this.cursor++;
  }

  private skip(character: string): boolean {
    if (this.text[this.cursor] !== character) return false;
    this.cursor++;
    return true;
  }

  private quoted(): string {
    const start = this.cursor;
    if (!this.skip('"')) this.fail('json', '需要字符串');
    while (this.cursor < this.text.length) {
      const char = this.text[this.cursor++];
      if (char === '"') {
        try {
          const value = JSON.parse(this.text.slice(start, this.cursor)) as string;
          if (/[\uD800-\uDFFF]/u.test(value)) this.fail('json-unicode', '字符串含孤立的 UTF-16 代理项');
          return value;
        } catch (error) {
          if (error instanceof ProtocolError) throw error;
          this.fail('json', '字符串转义无效');
        }
      }
      if (char === '\\' && this.cursor < this.text.length) this.cursor++;
      else if (char.charCodeAt(0) < 32) this.fail('json', '字符串含未转义控制字符');
    }
    this.fail('json', '字符串意外结束');
  }

  private object(depth: number): Record<string, unknown> {
    const obj: Record<string, unknown> = Object.create(null);
    this.blank();
    if (this.skip('}')) return obj;
    for (;;) {
      this.blank();
      const key = this.quoted();
      if (Object.hasOwn(obj, key)) this.fail('json-duplicate', 'JSON 对象内的字段重复');
      this.blank();
      if (!this.skip(':')) this.fail('json', '字段缺少冒号');
      obj[key] = this.value(depth);
      this.blank();
      if (this.skip('}')) return obj;
      if (!this.skip(',')) this.fail('json', '对象缺少逗号或结束符');
    }
  }

  private array(depth: number): unknown[] {
    const result: unknown[] = [];
    this.blank();
    if (this.skip(']')) return result;
    for (;;) {
      result.push(this.value(depth));
      this.blank();
      if (this.skip(']')) return result;
      if (!this.skip(',')) this.fail('json', '数组缺少逗号或结束符');
    }
  }

  private value(depth: number): unknown {
    this.blank();
    this.nodes++;
    if (depth > maximumDepth || this.nodes > this.maxNodes) this.fail('json-capacity', 'JSON 结构超出容量');
    if (this.skip('{')) return this.object(depth + 1);
    if (this.skip('[')) return this.array(depth + 1);
    if (this.text[this.cursor] === '"') return this.quoted();
    for (const [word,value] of [['true',true],['false',false],['null',null]] as const) {
      if (this.text.startsWith(word, this.cursor)) {
        this.cursor += word.length;
        return value;
      }
    }
    numberPattern.lastIndex = this.cursor;
    const matched = numberPattern.exec(this.text);
    if (!matched) this.fail('json', '无法识别 JSON 值');
    this.cursor = numberPattern.lastIndex;
    const value = Number(matched[0]);
    if (!Number.isFinite(value)) this.fail('json-number', '数值超出可表示范围');
    return value;
  }

  root(): unknown {
    const value = this.value(0);
    this.blank();
    if (this.cursor !== this.text.length) this.fail('json', '根值之后有额外字符');
    return value;
  }
}

export function parseJson(text: string, position: number, nodes = maximumNodes): unknown {
  return new JsonReader(text, position, nodes).root();
}
