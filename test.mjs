import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { repack, ZipError } from "./core.js";
import { listEntries, verifyEntry, checkName } from "./core.js";
const inflate = async (u8, e) =>
  e.method === 0
    ? u8.slice(e.dataStart, e.dataStart + e.csize)
    : new Uint8Array(
        await new Response(
          new Blob([u8.subarray(e.dataStart, e.dataStart + e.csize)])
            .stream()
            .pipeThrough(new DecompressionStream("deflate-raw")),
        ).arrayBuffer(),
      );
let n = 0;
const t = async (name, fn) => {
  try {
    await fn();
    n++;
  } catch (e) {
    console.log("FAIL:", name);
    console.log(e);
    process.exit(1);
  }
};
const S = process.env.SAMPLES,
  PY = process.env.PY;
await t(
  "real DBeaver XLSX (issue #43178 attachment): ZIP64 marks + data descriptors removed, contents identical",
  async () => {
    const src = new Uint8Array(fs.readFileSync(`${S}/in/dbeaver.xlsx`));
    const r = await repack(src);
    assert.equal(r.entries, 9);
    assert.equal(r.before.zip64Version, 9);
    assert.equal(r.before.dataDescriptors, 9);
    fs.writeFileSync(`${S}/out.xlsx`, r.bytes);
    const a = listEntries(src),
      b = listEntries(r.bytes);
    assert.deepEqual(
      b.map((e) => e.name),
      a.map((e) => e.name),
    );
    for (const e of b) {
      assert.equal(e.flags & 8, 0);
      assert.equal(e.needed, 20);
      assert.equal(e.extraLen, 0);
      await verifyEntry(r.bytes, e);
    }
    for (let i = 0; i < a.length; i++) {
      assert.deepEqual(b[i].nameBytes, a[i].nameBytes);
      assert.deepEqual(await inflate(r.bytes, b[i]), await inflate(src, a[i]));
    }
    assert.match(execFileSync("unzip", ["-t", `${S}/out.xlsx`]).toString(), /No errors detected/);
    const py = execFileSync(PY, [
      "-I",
      "-c",
      `import zipfile;z=zipfile.ZipFile('${S}/out.xlsx');assert z.testzip() is None;print([ (i.extract_version,i.flag_bits,len(i.extra)) for i in z.infolist()][:2])`,
    ]).toString();
    assert.match(py, /\(20, 0, 0\)/);
  },
);
await t("LibreOffice opens the repacked file (headless conversion to CSV)", async () => {
  const soffice = "/Applications/LibreOffice.app/Contents/MacOS/soffice";
  if (!fs.existsSync(soffice)) return;
  fs.rmSync(`${S}/csv`, { recursive: true, force: true });
  execFileSync(soffice, ["--headless", "--convert-to", "csv", "--outdir", `${S}/csv`, `${S}/out.xlsx`], {
    stdio: "ignore",
    timeout: 120000,
  });
  assert.ok(fs.readFileSync(`${S}/csv/out.csv`, "utf8").length > 0);
});
await t("damaged input is rejected (CRC / truncation)", async () => {
  const src = new Uint8Array(fs.readFileSync(`${S}/in/dbeaver.xlsx`));
  const bad = src.slice();
  bad[60] ^= 0xff;
  await assert.rejects(repack(bad), ZipError);
  await assert.rejects(repack(src.subarray(0, src.length - 10)), ZipError);
  await assert.rejects(repack(new Uint8Array(100)), ZipError);
});
await t("a plain classic ZIP made by the system zip is repacked to identical contents", async () => {
  fs.writeFileSync(`${S}/a.txt`, "hello ünïcode ✓\n".repeat(50));
  fs.rmSync(`${S}/plain.zip`, { force: true });
  execFileSync("zip", ["-q", "-j", `${S}/plain.zip`, `${S}/a.txt`]);
  const src = new Uint8Array(fs.readFileSync(`${S}/plain.zip`));
  const r = await repack(src);
  fs.writeFileSync(`${S}/plain2.zip`, r.bytes);
  assert.match(execFileSync("unzip", ["-p", `${S}/plain2.zip`, "a.txt"]).toString(), /ünïcode ✓/);
});

// ---- R2 regression (GPT R1) ----
import zlib from "node:zlib";
function zip(entries) {
  // writer for crafted cases: {nameBytes, data, method, flags, dd: "none"|"32"|"64", lcrc, lcs, lus, madeBy, extAttr, lname}
  const locals = [],
    cds = [];
  let off = 0;
  for (const e of entries) {
    const name = Buffer.from(e.nameBytes ?? Buffer.from(e.name));
    const data = Buffer.from(e.data);
    const comp = (e.method ?? 8) === 8 ? zlib.deflateRawSync(data) : data;
    const crc = crc32Node(data),
      flags = (e.flags ?? 0x800) | (e.dd && e.dd !== "none" ? 8 : 0);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(45, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(e.method ?? 8, 8);
    const ph = e.dd && e.dd !== "none";
    lh.writeUInt32LE(e.lcrc ?? (ph ? 0 : crc), 14);
    lh.writeUInt32LE(e.lcs ?? (ph ? 0 : comp.length), 18);
    lh.writeUInt32LE(e.lus ?? (ph ? 0 : data.length), 22);
    const lname = Buffer.from(e.lname ?? name);
    lh.writeUInt16LE(lname.length, 26);
    let extra = Buffer.alloc(0);
    if (e.z64) {
      extra = Buffer.alloc(20);
      extra.writeUInt16LE(1, 0);
      extra.writeUInt16LE(16, 2);
      extra.writeBigUInt64LE(BigInt(e.z64.u ?? data.length), 4);
      extra.writeBigUInt64LE(BigInt(e.z64.c ?? comp.length), 12);
    }
    lh.writeUInt16LE(extra.length, 28);
    let dd = Buffer.alloc(0);
    if (e.dd === "32") {
      dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(e.ddcrc ?? crc, 4);
      dd.writeUInt32LE(comp.length, 8);
      dd.writeUInt32LE(data.length, 12);
    }
    if (e.dd === "64") {
      dd = Buffer.alloc(24);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(e.ddcrc ?? crc, 4);
      dd.writeBigUInt64LE(BigInt(e.ddcs ?? comp.length), 8);
      dd.writeBigUInt64LE(BigInt(data.length), 16);
    }
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(e.madeBy ?? 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(e.method ?? 8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(e.extAttr ?? 0, 38);
    cd.writeUInt32LE(off, 42);
    locals.push(lh, lname, extra, comp, dd);
    cds.push(cd, name);
    off += 30 + lname.length + extra.length + comp.length + dd.length;
  }
  const cd = Buffer.concat(cds),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(off, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, end]));
}
function crc32Node(b) {
  let c = ~0 >>> 0;
  for (const x of b) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return ~c >>> 0;
}
await t(
  "X64-01: original name bytes kept exactly (incl. a leading U+FEFF); non-UTF-8 legacy names rejected",
  async () => {
    const nb = Buffer.from("﻿data/ünï ✓.xml");
    const r = await repack(zip([{ nameBytes: nb, data: "x" }]));
    assert.deepEqual(Buffer.from(listEntries(r.bytes)[0].nameBytes), nb);
    await assert.rejects(
      repack(zip([{ nameBytes: Buffer.from([0x63, 0xe9, 0x2e, 0x78]), data: "x", flags: 0 }])),
      /legacy/,
    );
  },
);
await t("X64-02: local/central disagreements rejected; ZIP64-style local placeholders accepted", async () => {
  await assert.rejects(repack(zip([{ name: "a.xml", data: "hello", lname: "b.xml" }])), /names .* disagree/);
  await assert.rejects(
    repack(zip([{ name: "a.xml", data: "hello", lcrc: 123 }])),
    /local header .* disagrees/,
  );
  await repack(zip([{ name: "a.xml", data: "hello", lcs: 0xffffffff, lus: 0xffffffff, z64: {} }]));
});
await t("X64-03: 32- and 64-bit data descriptors validated; wrong descriptor CRC/size rejected", async () => {
  for (const dd of ["32", "64"])
    assert.equal(
      (
        await repack(
          zip([
            { name: "a.xml", data: "hello world", dd },
            { name: "b.xml", data: "x", dd },
          ]),
        )
      ).entries,
      2,
    );
  await assert.rejects(repack(zip([{ name: "a.xml", data: "hello", dd: "64", ddcrc: 1 }])), /descriptor CRC/);
  await assert.rejects(
    repack(zip([{ name: "a.xml", data: "hello", dd: "64", ddcs: 999 }])),
    /descriptor .* disagrees/,
  );
});
await t(
  "X64-04: verification streams with a running CRC (no full copy kept) and catches a wrong CRC",
  async () => {
    const big = "row,".repeat(300000);
    const z = zip([{ name: "big.xml", data: big }]);
    await repack(z);
    const e = listEntries(z)[0];
    e.crc ^= 1;
    await assert.rejects(verifyEntry(z, e), /checksum/);
  },
);
await t("X64-05: unsafe paths and symbolic links rejected; normal Office sub-paths kept", async () => {
  for (const n of ["/etc/x", "../x", "a/../../x", "a\\b.xml", "C:x.xml", "./a"])
    await assert.rejects(repack(zip([{ name: n, data: "x" }])), /safe relative path/);
  await assert.rejects(
    repack(zip([{ name: "link", data: "target", madeBy: (3 << 8) | 20, extAttr: (0o120777 << 16) >>> 0 }])),
    /link or special/,
  );
  assert.equal(
    checkName(Buffer.from("xl/worksheets/_rels/sheet1.xml.rels"), 0x800),
    "xl/worksheets/_rels/sheet1.xml.rels",
  );
});

// ---- R3 regression (GPT R2) ----
await t("X64-R2-01: ZIP64 placeholders need a matching ZIP64 extra field", async () => {
  await assert.rejects(
    repack(zip([{ name: "a.xml", data: "hello", lcs: 0xffffffff, lus: 0xffffffff }])),
    /without a ZIP64 extra/,
  );
  await assert.rejects(
    repack(zip([{ name: "a.xml", data: "hello", lcs: 0xffffffff, lus: 0xffffffff, z64: { u: 999 } }])),
    /ZIP64 size .* disagrees/,
  );
  await repack(
    zip([{ name: "a.xml", data: "hello", dd: "64", lcs: 0xffffffff, lus: 0xffffffff, z64: { u: 0, c: 0 } }]),
  );
});
await t(
  "X64-R2-02: descriptor layout is fixed by the entry boundary; empty entries with 64-bit descriptors are fully checked",
  async () => {
    assert.equal(
      (
        await repack(
          zip([
            { name: "empty.xml", data: "", dd: "64" },
            { name: "b.xml", data: "x", dd: "64" },
          ]),
        )
      ).entries,
      2,
    );
    const z = zip([
      { name: "empty.xml", data: "", dd: "64" },
      { name: "b.xml", data: "x" },
    ]);
    const e0 = listEntries(z)[0];
    const dv = new DataView(z.buffer);
    const ddAt = e0.dataStart + e0.csize;
    dv.setUint32(ddAt + 4 + 4 + 8 + 4, 1, true); // high half of the 64-bit uncompressed size
    await assert.rejects(repack(z), /descriptor/);
  },
);
await t("X64-R2-03: colon paths, links and special files on any host rejected", async () => {
  await assert.rejects(repack(zip([{ name: "xl/a.xml:stream", data: "x" }])), /safe relative path/);
  await assert.rejects(
    repack(zip([{ name: "link", data: "t", madeBy: (19 << 8) | 20, extAttr: (0o120777 << 16) >>> 0 }])),
    /link or special/,
  );
  await assert.rejects(
    repack(zip([{ name: "fifo", data: "t", madeBy: (3 << 8) | 20, extAttr: (0o010644 << 16) >>> 0 }])),
    /link or special/,
  );
  await assert.rejects(repack(zip([{ name: "win", data: "t", madeBy: 20, extAttr: 0x400 }])), /reparse/);
  await repack(zip([{ name: "ok.xml", data: "t", madeBy: (3 << 8) | 20, extAttr: (0o100644 << 16) >>> 0 }]));
});
console.log(`ALL OK (${n} tests)`);
