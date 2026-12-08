const polynomial = 0x82f63b78;

const table = Uint32Array.from({ length: 256 }, (_, value) => {
  let work = value;
  for (let bit = 0; bit < 8; bit++) {
    work = (work >>> 1) ^ (work & 1 ? polynomial : 0);
  }
  return work >>> 0;
});

export class Checksum {
  private current = 0xffffffff;

  append(bytes: Uint8Array): void {
    let value = this.current;
    for (let i = 0; i < bytes.length; i++) {
      value = table[(value ^ bytes[i]) & 255] ^ (value >>> 8);
    }
    this.current = value >>> 0;
  }

  hex(): string {
    return ((this.current ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
  }
}

export function crc(bytes: Uint8Array): string {
  const sum = new Checksum();
  sum.append(bytes);
  return sum.hex();
}
