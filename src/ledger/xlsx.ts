// Minimal spreadsheet reader for stock opname import: .xlsx (zip + first sheet) and CSV/TSV.
import { inflateRawSync } from "node:zlib";

function xmlUnescape(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#([0-9]+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Invalid xlsx file (zip directory not found)");
  const count = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) throw new Error("Invalid xlsx file (zip entry)");
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");
    ptr += 46 + nameLen + extraLen + commentLen;
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`Unsupported xlsx compression method ${method}`);
    out.set(name, data);
  }
  return out;
}

function colIndex(ref: string): number {
  const m = /^([A-Z]+)/i.exec(ref);
  if (!m) return 0;
  let n = 0;
  for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Read rows of the first worksheet in an .xlsx buffer. Returns raw string cells. */
export function readXlsxRows(buf: Buffer): string[][] {
  const entries = readZipEntries(buf);
  const sheetName =
    [...entries.keys()].find((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)) ??
    [...entries.keys()].find((k) => /^xl\/worksheets\/.*\.xml$/i.test(k));
  if (!sheetName) throw new Error("Invalid xlsx file (no worksheet found)");
  const shared: string[] = [];
  const sharedBuf = entries.get("xl/sharedStrings.xml");
  if (sharedBuf) {
    const xml = sharedBuf.toString("utf8");
    for (const si of xml.match(/<si\b[^>]*>[\s\S]*?<\/si>/g) ?? []) {
      const parts = [...si.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => xmlUnescape(m[1]));
      shared.push(parts.join(""));
    }
  }
  const sheet = entries.get(sheetName)!.toString("utf8");
  const rows: string[][] = [];
  for (const rowMatch of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = [];
    let nextCol = 0;
    for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cellMatch[1];
      const inner = cellMatch[2] ?? "";
      const ref = /\br="([^"]+)"/.exec(attrs)?.[1];
      const col = ref ? colIndex(ref) : nextCol;
      nextCol = col + 1;
      const t = /\bt="([^"]*)"/.exec(attrs)?.[1] ?? "";
      let value = "";
      if (t === "inlineStr") {
        value = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
          .map((m) => xmlUnescape(m[1]))
          .join("");
      } else {
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1];
        if (v !== undefined) {
          if (t === "s") value = shared[Number(v)] ?? "";
          else if (t === "b") value = v === "1" ? "TRUE" : "FALSE";
          else value = xmlUnescape(v);
        }
      }
      while (cells.length < col) cells.push("");
      cells[col] = value;
      while (cells.length < col + 1) cells.push("");
    }
    rows.push(cells.map((c) => c ?? ""));
  }
  return rows;
}

/** Parse CSV/TSV text (RFC 4180 quoting, auto-detects comma/semicolon/tab delimiter). */
export function readCsvRows(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, "");
  const firstLine = clean.split(/\r?\n/, 1)[0] ?? "";
  const delim = ["\t", ";", ","]
    .map((d) => ({ d, n: firstLine.split(d).length }))
    .sort((a, b) => b.n - a.n)[0].d;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (quoted) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === delim) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && clean[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    if (row.some((c) => c.trim() !== "")) rows.push(row);
  }
  return rows;
}

/** Parse either an .xlsx base64 payload or CSV/TSV text. */
export function readSpreadsheetRows(contentBase64: string, filename = ""): string[][] {
  const buf = Buffer.from(contentBase64, "base64");
  const isZip = buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50;
  if (isZip || /\.xlsx$/i.test(filename)) return readXlsxRows(buf);
  return readCsvRows(buf.toString("utf8"));
}
