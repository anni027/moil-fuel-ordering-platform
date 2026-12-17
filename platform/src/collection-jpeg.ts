// Staging only accepts a single-scan, 8-bit baseline JPEG (as exported by a
// canvas), not arbitrary browser-decodable image formats. Walk the complete
// entropy stream without allocating pixels or running a native decoder.
export const maxPhotoBytes = 512 * 1024;
export const maxPhotoBase64 = 4 * Math.ceil(maxPhotoBytes / 3);

type Huffman = (Map<number, number> | undefined)[];
type Component = { h: number; v: number; quant: number };
type Frame = { width: number; height: number; components: Map<number, Component> };
type ScanComponent = Component & { dc: Huffman; ac: Huffman };

class InvalidJpeg extends Error {}
function assertJpeg(condition: unknown): asserts condition {
  if (!condition) throw new InvalidJpeg();
}

function readFrame(bytes: Buffer): Frame {
  assertJpeg(bytes.length >= 6 && bytes[0] === 8);
  const height = bytes.readUInt16BE(1);
  const width = bytes.readUInt16BE(3);
  const n = bytes[5];
  assertJpeg(width > 0 && height > 0 && width <= 4096 && height <= 4096 && width * height <= 8_000_000);
  assertJpeg((n === 1 || n === 3) && bytes.length === 6 + 3 * n);
  const components = new Map<number, Component>();
  let blocks = 0;
  for (let i = 6; i < bytes.length; i += 3) {
    const id = bytes[i];
    const h = bytes[i + 1] >> 4;
    const v = bytes[i + 1] & 15;
    const quant = bytes[i + 2];
    assertJpeg(!components.has(id) && h >= 1 && h <= 4 && v >= 1 && v <= 4 && quant <= 3);
    components.set(id, { h, v, quant });
    blocks += h * v;
  }
  assertJpeg(n === 1 ? blocks === 1 : blocks <= 10);
  return { width, height, components };
}

function readQuant(bytes: Buffer, tables: Set<number>) {
  assertJpeg(bytes.length > 0 && bytes.length % 65 === 0);
  for (let i = 0; i < bytes.length; i += 65) {
    const id = bytes[i];
    assertJpeg(id <= 3 && !tables.has(id) && !bytes.subarray(i + 1, i + 65).includes(0));
    tables.add(id);
  }
}

function readHuffman(bytes: Buffer, tables: Map<number, Huffman>) {
  assertJpeg(bytes.length > 0);
  let p = 0;
  while (p < bytes.length) {
    assertJpeg(p + 17 <= bytes.length);
    const id = bytes[p++];
    const isAc = (id >> 4) === 1;
    assertJpeg((id & 15) <= 3 && (id >> 4) <= 1 && !tables.has(id));
    const counts = bytes.subarray(p, p + 16);
    p += 16;
    const n = counts.reduce((sum, count) => sum + count, 0);
    assertJpeg(n > 0 && n <= 256 && p + n <= bytes.length);
    const map: Huffman = [];
    const seen = new Set<number>();
    let first = 0;
    for (let bits = 1; bits <= 16; bits++) {
      const count = counts[bits - 1];
      // Neither oversubscribed nor allowed to use an all-ones code (fill bits).
      assertJpeg(first + count < (1 << bits));
      if (count) {
        const codes = new Map<number, number>();
        for (let j = 0; j < count; j++) {
          const value = bytes[p++];
          const size = value & 15;
          assertJpeg(!seen.has(value) && (isAc ? (size === 0 ? value === 0 || value === 0xf0 : size <= 10) : value <= 11));
          seen.add(value);
          codes.set(first + j, value);
        }
        map[bits] = codes;
      }
      first = (first + count) << 1;
    }
    tables.set(id, map);
  }
}

class Entropy {
  private byte = 0;
  private bits = 0;
  constructor(private readonly bytes: Buffer, private position: number) {}
  private bit() {
    if (!this.bits) {
      assertJpeg(this.position < this.bytes.length);
      this.byte = this.bytes[this.position++];
      if (this.byte === 0xff) assertJpeg(this.bytes[this.position++] === 0);
      this.bits = 8;
    }
    return (this.byte >> --this.bits) & 1;
  }
  private skip(bits: number) {
    while (bits--) this.bit();
  }
  private symbol(table: Huffman) {
    let code = 0;
    for (let bits = 1; bits < table.length; bits++) {
      code = (code << 1) | this.bit();
      const value = table[bits]?.get(code);
      if (value !== undefined) return value;
    }
    throw new InvalidJpeg();
  }
  block({ dc, ac }: ScanComponent) {
    this.skip(this.symbol(dc));
    for (let coefficient = 1; coefficient < 64; ) {
      const value = this.symbol(ac);
      if (value === 0) return;
      const size = value & 15;
      if (!size) {
        coefficient += 16; // ZRL: sixteen zero coefficients.
        assertJpeg(coefficient <= 64);
      } else {
        coefficient += (value >> 4) + 1;
        assertJpeg(coefficient <= 64);
        this.skip(size);
      }
    }
  }
  marker(expected: number) {
    const fill = (1 << this.bits) - 1;
    assertJpeg((this.byte & fill) === fill && this.bytes[this.position++] === 0xff);
    this.bits = 0;
    while (this.bytes[this.position] === 0xff) this.position++;
    assertJpeg(this.bytes[this.position++] === expected);
  }
  end() {
    this.marker(0xd9);
    assertJpeg(this.position === this.bytes.length);
  }
}

function readScan(bytes: Buffer, position: number, header: Buffer, frame: Frame, quant: Set<number>,
    tables: Map<number, Huffman>, restartInterval: number) {
  const n = frame.components.size;
  assertJpeg(header.length === 4 + 2 * n && header[0] === n &&
    header[1 + 2 * n] === 0 && header[2 + 2 * n] === 63 && header[3 + 2 * n] === 0);
  const seen = new Set<number>();
  const scan: ScanComponent[] = [];
  for (let p = 1; p < 1 + 2 * n; p += 2) {
    const id = header[p];
    const t = header[p + 1];
    const c = frame.components.get(id);
    const dc = tables.get(t >> 4);
    const ac = tables.get(0x10 | (t & 15));
    assertJpeg(c && !seen.has(id) && quant.has(c.quant) && dc && ac);
    scan.push({ ...c, dc, ac });
    seen.add(id);
  }
  const hMax = Math.max(...scan.map(({ h }) => h));
  const vMax = Math.max(...scan.map(({ v }) => v));
  const units = Math.ceil(frame.width / (8 * hMax)) * Math.ceil(frame.height / (8 * vMax));
  const entropy = new Entropy(bytes, position);
  for (let unit = 0; unit < units; unit++) {
    if (restartInterval && unit && unit % restartInterval === 0) {
      entropy.marker(0xd0 + ((unit / restartInterval - 1) % 8));
    }
    for (const component of scan) {
      for (let block = 0; block < component.h * component.v; block++) entropy.block(component);
    }
  }
  entropy.end();
}

function completeJpeg(bytes: Buffer) {
  assertJpeg(bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8);
  const quant = new Set<number>();
  const tables = new Map<number, Huffman>();
  let frame: Frame | undefined;
  let restartInterval: number | undefined;
  let position = 2;
  for (let markers = 0; markers < 128; markers++) {
    assertJpeg(bytes[position++] === 0xff);
    while (bytes[position] === 0xff) position++;
    const marker = bytes[position++];
    assertJpeg(position + 2 <= bytes.length);
    const length = bytes.readUInt16BE(position);
    assertJpeg(length >= 2 && position + length <= bytes.length);
    const header = bytes.subarray(position + 2, position + length);
    position += length;
    if (marker === 0xc0) {
      assertJpeg(!frame);
      frame = readFrame(header);
    } else if (marker === 0xdb) {
      readQuant(header, quant);
    } else if (marker === 0xc4) {
      readHuffman(header, tables);
    } else if (marker === 0xdd) {
      assertJpeg(header.length === 2 && restartInterval === undefined);
      restartInterval = header.readUInt16BE(0);
    } else if (marker === 0xda) {
      assertJpeg(frame);
      readScan(bytes, position, header, frame, quant, tables, restartInterval ?? 0);
      return { width: frame.width, height: frame.height, components: frame.components.size };
    } else {
      // Standard metadata may be present, but cannot be read from the API.
      assertJpeg((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe);
    }
  }
  throw new InvalidJpeg();
}

export function readCollectionPhoto(base64: string) {
  if (!base64.length || base64.length > maxPhotoBase64 || base64.length % 4 !== 0) return null;
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > maxPhotoBytes || bytes.toString('base64') !== base64) return null;
  try {
    return { bytes, ...completeJpeg(bytes) };
  } catch (error) {
    if (!(error instanceof InvalidJpeg)) throw error;
    return null;
  }
}
