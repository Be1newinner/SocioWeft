import { deflateSync, inflateSync } from "node:zlib";

/**
 * A small PDF writer with no dependencies, enough for the branded client
 * reports: A4 pages, Helvetica and Helvetica-Bold (the PDF standard fonts, so
 * nothing is embedded), text with measuring and wrapping, filled rectangles,
 * lines, and JPEG or PNG images (PNG transparency kept as a soft mask).
 *
 * Text uses the standard fonts' WinAnsi encoding: Latin letters and common
 * punctuation. Characters outside it (for example Devanagari or emoji) are
 * printed as "?", which the report pages say.
 */

export const A4 = { w: 595.28, h: 841.89 };

// Glyph widths (per 1000 em) for characters 32 to 126, from the standard Helvetica AFM files.
const HELV = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278,
  500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500,
  722, 500, 500, 500, 334, 260, 334, 584,
];
const HELV_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278,
  556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556,
  778, 556, 556, 500, 389, 280, 389, 584,
];

/** Unicode characters that WinAnsi places in 0x80 to 0x9F. */
const WIN_ANSI_EXTRA: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e,
  0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
  0x2212: 0x2d, 0x25b2: 0x5e, 0x25bc: 0x76,
};

/** Text as WinAnsi bytes; anything the standard fonts can't show becomes "?". */
export function winAnsi(text: string): Buffer {
  const out: number[] = [];
  for (const ch of text.normalize("NFC")) {
    const c = ch.codePointAt(0)!;
    if (c === 10 || c === 13 || c === 9) out.push(32);
    else if ((c >= 32 && c <= 126) || (c >= 0xa0 && c <= 0xff)) out.push(c);
    else out.push(WIN_ANSI_EXTRA[c] ?? 63);
  }
  return Buffer.from(out);
}

export type Font = "regular" | "bold";

/** Width of a text in points at a size. */
export function textWidth(text: string, size: number, font: Font = "regular"): number {
  const table = font === "bold" ? HELV_BOLD : HELV;
  let w = 0;
  for (const b of winAnsi(text)) w += b >= 32 && b <= 126 ? table[b - 32] : 556;
  return (w * size) / 1000;
}

/** Splits a text into lines no wider than `width`, breaking at spaces (or inside a word too long for a line). */
export function wrap(text: string, size: number, width: number, font: Font = "regular"): string[] {
  const lines: string[] = [];
  for (const para of text.split(/\n/)) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (textWidth(next, size, font) <= width) {
        line = next;
        continue;
      }
      if (line) lines.push(line);
      line = word;
      while (textWidth(line, size, font) > width && line.length > 1) {
        let cut = line.length - 1;
        while (cut > 1 && textWidth(line.slice(0, cut), size, font) > width) cut--;
        lines.push(line.slice(0, cut));
        line = line.slice(cut);
      }
    }
    lines.push(line);
  }
  return lines;
}

/** Shortens a text with "…" to fit a width. */
export function fit(text: string, size: number, width: number, font: Font = "regular"): string {
  if (textWidth(text, size, font) <= width) return text;
  let t = text;
  while (t.length > 1 && textWidth(`${t}…`, size, font) > width) t = t.slice(0, -1);
  return `${t}…`;
}

export type Rgb = [number, number, number];

/** #rrggbb to 0..1 components. */
export function hexColor(hex: string, fallback: Rgb = [0.08, 0.13, 0.24]): Rgb {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return fallback;
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

// ---------- Images ----------

/** An image ready to embed: JPEG bytes as they are, or PNG pixels (RGB or gray, 8 bits) with an optional alpha mask, both deflated. */
export type PdfImage =
  | { kind: "jpeg"; width: number; height: number; components: 1 | 3; data: Buffer }
  | { kind: "raw"; width: number; height: number; components: 1 | 3; data: Buffer; alpha: Buffer | null };

export const MAX_IMAGE_SIDE = 2000;

/** Reads a JPEG's size and colour type from its SOF marker; only gray and RGB JPEGs are taken. */
export function readJpeg(buf: Buffer): PdfImage {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error("That isn't a JPEG file.");
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) throw new Error("The JPEG file is damaged.");
    const marker = buf[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    // SOF0 to SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      const height = buf.readUInt16BE(i + 5);
      const width = buf.readUInt16BE(i + 7);
      const comps = buf[i + 9];
      if (comps !== 1 && comps !== 3) throw new Error("Use an RGB or grayscale JPEG (CMYK isn't supported).");
      if (!width || !height || width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE) throw new Error(`The image must be at most ${MAX_IMAGE_SIDE} pixels on each side.`);
      return { kind: "jpeg", width, height, components: comps, data: buf };
    }
    i += 2 + len;
  }
  throw new Error("The JPEG file has no size information.");
}

const paeth = (a: number, b: number, c: number) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/**
 * Decodes a PNG (8 bits per channel, not interlaced: gray, RGB, palette,
 * gray with alpha, RGBA) into pixels and an alpha mask, using Node's zlib.
 */
export function readPng(buf: Buffer): PdfImage {
  const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(SIG)) throw new Error("That isn't a PNG file.");
  let width = 0;
  let height = 0;
  let depth = 0;
  let type = 0;
  let interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idat: Buffer[] = [];
  for (let i = 8; i + 8 <= buf.length; ) {
    const len = buf.readUInt32BE(i);
    const name = buf.toString("latin1", i + 4, i + 8);
    const data = buf.subarray(i + 8, i + 8 + len);
    if (name === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      type = data[9];
      interlace = data[12];
    } else if (name === "PLTE") palette = data;
    else if (name === "tRNS") trns = data;
    else if (name === "IDAT") idat.push(data);
    else if (name === "IEND") break;
    i += 12 + len;
  }
  if (!width || !height || width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE) throw new Error(`The image must be at most ${MAX_IMAGE_SIDE} pixels on each side.`);
  if (depth !== 8 || interlace !== 0 || ![0, 2, 3, 4, 6].includes(type)) throw new Error("Use an 8-bit PNG that isn't interlaced, or a JPEG.");
  if (type === 3 && !palette) throw new Error("The PNG file is damaged (no palette).");
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type as 0 | 2 | 3 | 4 | 6];
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height + 16 });
  if (raw.length < (stride + 1) * height) throw new Error("The PNG file is damaged.");
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[dst + x - channels] : 0;
      const b = y ? px[dst - stride + x] : 0;
      const c = y && x >= channels ? px[dst - stride + x - channels] : 0;
      const v = raw[src + x];
      px[dst + x] = (f === 0 ? v : f === 1 ? v + a : f === 2 ? v + b : f === 3 ? v + ((a + b) >> 1) : paeth(a, b, c) + v) & 255;
    }
  }
  const n = width * height;
  const color = type === 0 || type === 4 ? 1 : 3;
  const rgb = Buffer.alloc(n * color);
  let alpha: Buffer | null = type === 4 || type === 6 || (type === 3 && trns) ? Buffer.alloc(n, 255) : null;
  for (let i = 0; i < n; i++) {
    if (type === 0) rgb[i] = px[i];
    else if (type === 4) {
      rgb[i] = px[i * 2];
      alpha![i] = px[i * 2 + 1];
    } else if (type === 2) px.copy(rgb, i * 3, i * 3, i * 3 + 3);
    else if (type === 6) {
      px.copy(rgb, i * 3, i * 4, i * 4 + 3);
      alpha![i] = px[i * 4 + 3];
    } else {
      const k = px[i];
      palette!.copy(rgb, i * 3, k * 3, k * 3 + 3);
      if (alpha && trns && k < trns.length) alpha[i] = trns[k];
    }
  }
  if (alpha && alpha.every((v) => v === 255)) alpha = null;
  return { kind: "raw", width, height, components: color as 1 | 3, data: deflateSync(rgb), alpha: alpha ? deflateSync(alpha) : null };
}

/** A JPEG or PNG, by its first bytes. */
export function readImage(buf: Buffer): PdfImage {
  if (buf[0] === 0xff && buf[1] === 0xd8) return readJpeg(buf);
  if (buf[0] === 0x89 && buf[1] === 0x50) return readPng(buf);
  throw new Error("Use a PNG or JPEG image.");
}

/** Kept as text in the database: the image already decoded, so building a report never fetches or decodes it again. */
export const imageToJson = (img: PdfImage) =>
  JSON.stringify(img.kind === "jpeg" ? { ...img, data: img.data.toString("base64") } : { ...img, data: img.data.toString("base64"), alpha: img.alpha ? img.alpha.toString("base64") : null });

export function imageFromJson(s: string | null | undefined): PdfImage | null {
  if (!s) return null;
  try {
    const j = JSON.parse(s) as { kind: string; width: number; height: number; components: 1 | 3; data: string; alpha?: string | null };
    if (j.kind === "jpeg") return { kind: "jpeg", width: j.width, height: j.height, components: j.components, data: Buffer.from(j.data, "base64") };
    if (j.kind === "raw") return { kind: "raw", width: j.width, height: j.height, components: j.components, data: Buffer.from(j.data, "base64"), alpha: j.alpha ? Buffer.from(j.alpha, "base64") : null };
  } catch {
    // a broken row just means no logo
  }
  return null;
}

// ---------- Document ----------

const num = (n: number) => (Math.round(n * 100) / 100).toString();

/** One page's drawing commands. y is measured from the top of the page, like the screen. */
export class Page {
  readonly ops: string[] = [];
  readonly images = new Set<number>();

  constructor(private readonly doc: PdfDoc) {}

  private Y = (y: number) => A4.h - y;

  rect(x: number, y: number, w: number, h: number, fill: Rgb): this {
    this.ops.push(`${fill.map(num).join(" ")} rg ${num(x)} ${num(this.Y(y + h))} ${num(w)} ${num(h)} re f`);
    return this;
  }

  line(x1: number, y1: number, x2: number, y2: number, color: Rgb, width = 0.6): this {
    this.ops.push(`${color.map(num).join(" ")} RG ${num(width)} w ${num(x1)} ${num(this.Y(y1))} m ${num(x2)} ${num(this.Y(y2))} l S`);
    return this;
  }

  /** Text whose baseline is at y. align right puts its end at x. */
  text(s: string, x: number, y: number, o: { size?: number; font?: Font; color?: Rgb; align?: "left" | "right" | "center" } = {}): this {
    const size = o.size ?? 10;
    const font = o.font ?? "regular";
    const w = textWidth(s, size, font);
    const left = o.align === "right" ? x - w : o.align === "center" ? x - w / 2 : x;
    this.ops.push(`BT /${font === "bold" ? "F2" : "F1"} ${num(size)} Tf ${(o.color ?? [0, 0, 0]).map(num).join(" ")} rg ${num(left)} ${num(this.Y(y))} Td <${winAnsi(s).toString("hex")}> Tj ET`);
    return this;
  }

  /** An image fitted into a box (keeping its shape), top-left at x, y. Returns the size drawn. */
  image(img: PdfImage, x: number, y: number, maxW: number, maxH: number): { w: number; h: number } {
    const scale = Math.min(maxW / img.width, maxH / img.height);
    const w = img.width * scale;
    const h = img.height * scale;
    const id = this.doc.addImage(img);
    this.images.add(id);
    this.ops.push(`q ${num(w)} 0 0 ${num(h)} ${num(x)} ${num(this.Y(y + h))} cm /Im${id} Do Q`);
    return { w, h };
  }
}

export class PdfDoc {
  readonly pages: Page[] = [];
  private readonly imgs: PdfImage[] = [];
  private readonly imgIds = new Map<PdfImage, number>();

  constructor(private readonly title = "Report") {}

  addPage(): Page {
    const p = new Page(this);
    this.pages.push(p);
    return p;
  }

  addImage(img: PdfImage): number {
    let id = this.imgIds.get(img);
    if (!id) {
      this.imgs.push(img);
      id = this.imgs.length;
      this.imgIds.set(img, id);
    }
    return id;
  }

  /** The finished file. */
  toBuffer(): Buffer {
    const objs: Buffer[] = [];
    const add = (body: string | Buffer) => {
      objs.push(typeof body === "string" ? Buffer.from(body, "latin1") : body);
      return objs.length;
    };
    const stream = (dict: string, data: Buffer) => Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream", "latin1")]);
    // 1 catalog, 2 pages, 3 and 4 fonts, 5 info; the rest follow.
    add("CATALOG");
    add("PAGES");
    add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
    add(`<< /Title <${Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(this.title, "utf16le").swap16()]).toString("hex")}> /Producer (Shipsar MCP) >>`);
    const imageObj = new Map<number, number>();
    this.imgs.forEach((img, i) => {
      const cs = img.components === 1 ? "/DeviceGray" : "/DeviceRGB";
      let smask = "";
      if (img.kind === "raw" && img.alpha) {
        const m = add(stream(`/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`, img.alpha));
        smask = ` /SMask ${m} 0 R`;
      }
      const filter = img.kind === "jpeg" ? "/DCTDecode" : "/FlateDecode";
      imageObj.set(i + 1, add(stream(`/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace ${cs} /BitsPerComponent 8 /Filter ${filter}${smask}`, img.data)));
    });
    const kids: number[] = [];
    for (const p of this.pages) {
      const content = add(stream("/Filter /FlateDecode", deflateSync(Buffer.from(p.ops.join("\n"), "latin1"))));
      const xo = [...p.images].map((id) => `/Im${id} ${imageObj.get(id)} 0 R`).join(" ");
      kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4.w} ${A4.h}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xo ? ` /XObject << ${xo} >>` : ""} >> /Contents ${content} 0 R >>`));
    }
    objs[0] = Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1");
    objs[1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`, "latin1");

    const parts: Buffer[] = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1")];
    let offset = parts[0].length;
    const offsets: number[] = [];
    objs.forEach((o, i) => {
      offsets.push(offset);
      const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, "latin1"), o, Buffer.from("\nendobj\n", "latin1")]);
      parts.push(b);
      offset += b.length;
    });
    const xref = [`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`)].join("");
    parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${offset}\n%%EOF\n`, "latin1"));
    return Buffer.concat(parts);
  }
}
