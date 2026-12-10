// xlsx-repack core — rewrite an XLSX/DOCX/PPTX/ODS/ZIP package in the plain classic ZIP layout that older readers such as
// Apache OpenOffice accept: no ZIP64 version marks or extra fields, no data descriptors, sizes and CRC in every local header.
// Compressed data and the original file-name bytes of every entry are copied unchanged (nothing is recompressed).
// Every entry is verified first: local vs central header, data descriptor, streamed inflate with running size and CRC.
export const VERSION = "0.2.0";
export const MAX_INPUT = 200 * 1048576,
  MAX_ENTRY = 512 * 1048576,
  MAX_UNZIPPED_TOTAL = 1024 * 1048576,
  MAX_ENTRIES = 20000;
export class ZipError extends Error {
  constructor(m) {
    super(m);
    this.name = "ZipError";
  }
}
const bad = (m) => {
  throw new ZipError(m);
};

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(bytes, crc = 0) {
  crc = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

const label = (b) => new TextDecoder("utf-8").decode(b); // for messages only
// path safety: no absolute paths, drive letters, backslashes, NUL or ".." segments
export function checkName(nameBytes, utf8Flag) {
  if (!nameBytes.length) bad("An entry has an empty name.");
  let s;
  if (utf8Flag) {
    try {
      s = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(nameBytes);
    } catch {
      bad("An entry name is marked UTF-8 but is not valid UTF-8.");
    }
  } else {
    if (nameBytes.some((x) => x > 0x7e || x < 0x20))
      bad(`The entry name "${label(nameBytes)}" uses a legacy (non-UTF-8) encoding, which is not supported.`);
    s = String.fromCharCode(...nameBytes);
  }
  if (
    /[\\\u0000:]/.test(s) ||
    s.startsWith("/") ||
    /^[A-Za-z]:/.test(s) ||
    s.split("/").some((p) => p === ".." || p === ".")
  )
    bad(`The entry name "${s}" is not a safe relative path.`);
  return s;
}

// read the ZIP64 extended-information extra field (0x0001) of a local header; returns {usize, csize} for the fields present
function zip64Extra(v, start, len, wantU, wantC) {
  let p = start;
  const end = start + len;
  while (p + 4 <= end) {
    const id = v.getUint16(p, true),
      n = v.getUint16(p + 2, true);
    if (p + 4 + n > end) bad("Damaged file (extra field outside its header).");
    if (id === 0x0001) {
      let q = p + 4;
      const r = {};
      if (wantU) {
        if (q + 8 > p + 4 + n) bad("Damaged file (short ZIP64 extra field).");
        r.usize = v.getBigUint64(q, true);
        q += 8;
      }
      if (wantC) {
        if (q + 8 > p + 4 + n) bad("Damaged file (short ZIP64 extra field).");
        r.csize = v.getBigUint64(q, true);
        q += 8;
      }
      return r;
    }
    p += 4 + n;
  }
  return null;
}

export function listEntries(u8) {
  const size = u8.length,
    v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const need = (o, n, what) => {
    if (o < 0 || n < 0 || o + n > size) bad(`Damaged file (${what} is outside the file).`);
  };
  if (size < 22) bad("This file is not a valid ZIP-based document.");
  let eocd = -1;
  for (let i = size - 22; i >= Math.max(0, size - 65557); i--)
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) bad("This file is not a valid ZIP-based document.");
  const disk = v.getUint16(eocd + 4, true),
    cdDisk = v.getUint16(eocd + 6, true),
    countDisk = v.getUint16(eocd + 8, true),
    count = v.getUint16(eocd + 10, true);
  const cdSize = v.getUint32(eocd + 12, true),
    cdOff = v.getUint32(eocd + 16, true),
    commentLen = v.getUint16(eocd + 20, true);
  if (eocd + 22 + commentLen !== size) bad("Damaged file (unexpected data after the archive end).");
  if (disk || cdDisk || countDisk !== count) bad("Multi-disk archives are not supported.");
  if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff)
    bad("Archives that really need ZIP64 are not supported.");
  if (count > MAX_ENTRIES) bad("The archive has too many entries.");
  need(cdOff, cdSize, "central directory");
  if (cdOff + cdSize > eocd) bad("Damaged file (central directory overlaps its end record).");
  const out = [],
    names = new Set();
  let p = cdOff;
  for (let k = 0; k < count; k++) {
    need(p, 46, "directory entry");
    if (v.getUint32(p, true) !== 0x02014b50) bad("Damaged file (bad directory entry).");
    const e = {
      madeBy: v.getUint16(p + 4, true),
      needed: v.getUint16(p + 6, true),
      flags: v.getUint16(p + 8, true),
      method: v.getUint16(p + 10, true),
      time: v.getUint16(p + 12, true),
      date: v.getUint16(p + 14, true),
      crc: v.getUint32(p + 16, true),
      csize: v.getUint32(p + 20, true),
      usize: v.getUint32(p + 24, true),
      extAttr: v.getUint32(p + 38, true),
      lho: v.getUint32(p + 42, true),
    };
    const nlen = v.getUint16(p + 28, true),
      elen = v.getUint16(p + 30, true),
      clen = v.getUint16(p + 32, true),
      diskStart = v.getUint16(p + 34, true);
    need(p + 46, nlen + elen + clen, "directory entry name");
    if (p + 46 + nlen + elen + clen > cdOff + cdSize)
      bad("Damaged file (directory entry overruns the directory).");
    if (e.csize === 0xffffffff || e.usize === 0xffffffff || e.lho === 0xffffffff)
      bad("Archives that really need ZIP64 are not supported.");
    if (diskStart) bad("Multi-disk archives are not supported.");
    e.nameBytes = u8.slice(p + 46, p + 46 + nlen);
    e.extraLen = elen;
    e.name = checkName(e.nameBytes, e.flags & 0x800);
    // only regular files and directories: Unix-style mode (any host that stores one) and the Windows reparse-point attribute
    const mode = (e.extAttr >>> 16) & 0xf000;
    if (mode && mode !== 0x8000 && mode !== 0x4000)
      bad(`"${e.name}" is a link or special file; only regular files and folders are supported.`);
    if (e.extAttr & 0x400) bad(`"${e.name}" is a Windows reparse point (link); links are not supported.`);
    if (e.flags & 1) bad("Encrypted files are not supported.");
    if (e.method !== 0 && e.method !== 8)
      bad(`"${e.name}" uses an unsupported compression method (${e.method}).`);
    if (names.has(e.name)) bad(`The archive contains "${e.name}" twice.`);
    names.add(e.name);
    out.push(e);
    p += 46 + nlen + elen + clen;
  }
  if (p !== cdOff + cdSize) bad("Damaged file (directory size mismatch).");
  // local headers, data and optional data descriptors; check consistency and that nothing overlaps
  const sorted = [...out].sort((a, b) => a.lho - b.lho);
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i],
      L = e.lho;
    need(L, 30, "entry header");
    if (v.getUint32(L, true) !== 0x04034b50) bad("Damaged file (bad entry header).");
    const lflags = v.getUint16(L + 6, true),
      lmethod = v.getUint16(L + 8, true),
      lcrc = v.getUint32(L + 14, true),
      lcs = v.getUint32(L + 18, true),
      lus = v.getUint32(L + 22, true);
    const lnlen = v.getUint16(L + 26, true),
      lelen = v.getUint16(L + 28, true);
    need(L + 30, lnlen + lelen, "entry header");
    const lname = u8.subarray(L + 30, L + 30 + lnlen);
    if (lname.length !== e.nameBytes.length || lname.some((x, j) => x !== e.nameBytes[j]))
      bad(`Damaged file (local and central names of "${e.name}" disagree).`);
    if (lmethod !== e.method) bad(`Damaged file (compression method of "${e.name}" disagrees).`);
    if ((lflags & 0x809) !== (e.flags & 0x809)) bad(`Damaged file (flags of "${e.name}" disagree).`);
    e.dataStart = L + 30 + lnlen + lelen;
    need(e.dataStart, e.csize, "entry data");
    // ZIP64 placeholders in the local header must be backed by a ZIP64 extra field with the real (or zero, if deferred) sizes
    const z64u = lus === 0xffffffff,
      z64c = lcs === 0xffffffff;
    let z64 = null;
    if (z64u || z64c) {
      z64 = zip64Extra(v, L + 30 + lnlen, lelen, z64u, z64c);
      if (!z64) bad(`Damaged file (ZIP64 placeholders without a ZIP64 extra field in "${e.name}").`);
      const deferred = !!(e.flags & 8);
      if (z64u && !(z64.usize === BigInt(e.usize) || (deferred && z64.usize === 0n)))
        bad(`Damaged file (ZIP64 size of "${e.name}" disagrees).`);
      if (z64c && !(z64.csize === BigInt(e.csize) || (deferred && z64.csize === 0n)))
        bad(`Damaged file (ZIP64 size of "${e.name}" disagrees).`);
    }
    const limit = i + 1 < sorted.length ? sorted[i + 1].lho : cdOff;
    let end = e.dataStart + e.csize;
    if (e.flags & 8) {
      const ok = (x, real) => x === 0 || x === real || x === 0xffffffff;
      if (!ok(lcrc, e.crc) || (!z64c && !ok(lcs, e.csize)) || (!z64u && !ok(lus, e.usize)))
        bad(`Damaged file (local header of "${e.name}" disagrees).`);
      // the descriptor must end exactly where the next entry (or the central directory) begins; exactly one layout may fit
      const fits = [];
      for (const sig of [true, false])
        for (const wide of [false, true]) {
          const d0 = end,
            len = (sig ? 4 : 0) + 4 + (wide ? 16 : 8);
          if (d0 + len !== limit || d0 + len > size) continue;
          if (sig && v.getUint32(d0, true) !== 0x08074b50) continue;
          const d = d0 + (sig ? 4 : 0);
          const cs = wide ? v.getBigUint64(d + 4, true) : BigInt(v.getUint32(d + 4, true)),
            us = wide ? v.getBigUint64(d + 12, true) : BigInt(v.getUint32(d + 8, true));
          fits.push({ crc: v.getUint32(d, true), cs, us, len });
        }
      if (fits.length !== 1)
        bad(`Damaged file (the data descriptor of "${e.name}" is missing or ambiguous).`);
      const f = fits[0];
      if (f.crc !== e.crc) bad(`Damaged file (data descriptor CRC of "${e.name}" disagrees).`);
      if (f.cs !== BigInt(e.csize) || f.us !== BigInt(e.usize))
        bad(`Damaged file (data descriptor of "${e.name}" disagrees with the directory).`);
      end += f.len;
    } else {
      if (lcrc !== e.crc || (!z64c && lcs !== e.csize) || (!z64u && lus !== e.usize))
        bad(`Damaged file (local header of "${e.name}" disagrees with the directory).`);
    }
    if (end > limit) bad("Damaged file (entries overlap).");
  }
  return sorted;
}

// stream-inflate an entry and check its size and CRC without keeping the output
export async function verifyEntry(u8, e) {
  const data = u8.subarray(e.dataStart, e.dataStart + e.csize);
  if (e.method === 0) {
    if (e.csize !== e.usize) bad(`Damaged file (stored size of "${e.name}" mismatch).`);
    if (crc32(data) !== e.crc) bad(`Damaged file (checksum of "${e.name}" mismatch).`);
    return;
  }
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  let total = 0,
    crc = 0;
  for (;;) {
    let r;
    try {
      r = await reader.read();
    } catch {
      bad(`Damaged file (compressed data of "${e.name}" is invalid).`);
    }
    if (r.done) break;
    total += r.value.byteLength;
    if (total > e.usize || total > MAX_ENTRY) {
      try {
        await reader.cancel();
      } catch {}
      bad(`Damaged file (unpacked size of "${e.name}" mismatch).`);
    }
    crc = crc32(r.value, crc);
  }
  if (total !== e.usize) bad(`Damaged file (unpacked size of "${e.name}" mismatch).`);
  if (crc !== e.crc) bad(`Damaged file (checksum of "${e.name}" mismatch).`);
}

export function inspect(entries, u8) {
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return {
    zip64Version: entries.filter(
      (e) =>
        (e.needed & 0xff) >= 45 || (e.madeBy & 0xff) >= 45 || (v.getUint16(e.lho + 4, true) & 0xff) >= 45,
    ).length,
    dataDescriptors: entries.filter((e) => e.flags & 8).length,
    extraFields: entries.filter((e) => e.extraLen > 0 || v.getUint16(e.lho + 28, true) > 0).length,
  };
}

export async function repack(u8) {
  if (u8.length > MAX_INPUT) bad(`The file is larger than ${MAX_INPUT / 1048576} MB.`);
  const entries = listEntries(u8);
  if (!entries.length) bad("The archive is empty.");
  let unzipped = 0;
  for (const e of entries) {
    unzipped += e.usize;
    if (e.usize > MAX_ENTRY || unzipped > MAX_UNZIPPED_TOTAL)
      bad("The unpacked contents are too large for this browser tool.");
  }
  for (const e of entries) await verifyEntry(u8, e);
  const locals = [],
    central = [];
  let off = 0;
  for (const e of entries) {
    const name = e.nameBytes,
      flags = e.flags & 0x0806; // keep UTF-8 flag and deflate option bits; drop the data-descriptor bit
    const lh = new Uint8Array(30 + name.length),
      l = new DataView(lh.buffer);
    l.setUint32(0, 0x04034b50, true);
    l.setUint16(4, 20, true);
    l.setUint16(6, flags, true);
    l.setUint16(8, e.method, true);
    l.setUint16(10, e.time, true);
    l.setUint16(12, e.date, true);
    l.setUint32(14, e.crc, true);
    l.setUint32(18, e.csize, true);
    l.setUint32(22, e.usize, true);
    l.setUint16(26, name.length, true);
    lh.set(name, 30);
    const ch = new Uint8Array(46 + name.length),
      c = new DataView(ch.buffer);
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, (e.madeBy & 0xff00) | 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, flags, true);
    c.setUint16(10, e.method, true);
    c.setUint16(12, e.time, true);
    c.setUint16(14, e.date, true);
    c.setUint32(16, e.crc, true);
    c.setUint32(20, e.csize, true);
    c.setUint32(24, e.usize, true);
    c.setUint16(28, name.length, true);
    c.setUint32(38, e.extAttr, true);
    c.setUint32(42, off, true);
    ch.set(name, 46);
    locals.push(lh, u8.subarray(e.dataStart, e.dataStart + e.csize));
    central.push(ch);
    off += lh.length + e.csize;
    if (off > 0xfffffffe) bad("The result would need ZIP64 (larger than 4 GB).");
  }
  const cdSize = central.reduce((s, a) => s + a.length, 0),
    end = new Uint8Array(22),
    ed = new DataView(end.buffer);
  ed.setUint32(0, 0x06054b50, true);
  ed.setUint16(8, entries.length, true);
  ed.setUint16(10, entries.length, true);
  ed.setUint32(12, cdSize, true);
  ed.setUint32(16, off, true);
  const all = [...locals, ...central, end],
    out = new Uint8Array(all.reduce((s, a) => s + a.length, 0));
  let o = 0;
  for (const a of all) {
    out.set(a, o);
    o += a.length;
  }
  return { bytes: out, entries: entries.length, before: inspect(entries, u8) };
}
