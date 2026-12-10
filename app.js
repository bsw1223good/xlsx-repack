import { count, statsAllowed, setStatsAllowed, onStatsChange } from "./count.js";
import { repack, ZipError, MAX_INPUT } from "./core.js";
const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
let req = 0,
  url = null;
$("file").addEventListener("change", async () => {
  const f = $("file").files[0];
  const my = ++req;
  $("out").hidden = true;
  $("status").innerHTML = "";
  if (url) {
    URL.revokeObjectURL(url);
    url = null;
  }
  if (!f) return;
  try {
    if (f.size > MAX_INPUT) throw new ZipError(`The file is larger than ${MAX_INPUT / 1048576} MB.`);
    $("status").innerHTML = `<div class="empty" role="status">Checking ${esc(f.name)}…</div>`;
    let bytes;
    try {
      bytes = new Uint8Array(await f.arrayBuffer());
    } catch {
      throw new ZipError("The file could not be read.");
    }
    if (my !== req) return;
    const r = await repack(bytes);
    if (my !== req) return;
    const b = r.before;
    $("sum").innerHTML =
      `<div><b>${r.entries}</b>parts copied unchanged</div><div><b>${b.zip64Version}</b>with ZIP64 version marks</div><div><b>${b.dataDescriptors}</b>with data descriptors</div><div><b>${b.extraFields}</b>with extra fields</div>`;
    url = URL.createObjectURL(new Blob([r.bytes], { type: "application/octet-stream" }));
    $("dl").href = url;
    $("dl").download = f.name.replace(/(\.[^.]+)$/, "-repacked$1");
    $("out").hidden = false;
    $("status").innerHTML =
      `<div class="empty" role="status">${b.zip64Version || b.dataDescriptors || b.extraFields ? "Repacked" : "This file already uses the classic layout; a repacked copy is still offered"}: ${esc(f.name)}</div>`;
    count("xlsxrepack", "run-ok");
  } catch (e) {
    if (my !== req) return;
    count("xlsxrepack", e instanceof ZipError ? "run-rejected" : "run-error");
    $("status").innerHTML =
      `<div class="error" role="alert">No file was created. ${esc(e instanceof ZipError ? e.message : "Unexpected error.")}</div>`;
  }
});
const statsBox = $("stats");
if (statsBox) {
  statsBox.checked = statsAllowed();
  onStatsChange((v) => {
    statsBox.checked = v;
  });
  statsBox.addEventListener("change", () => {
    setStatsAllowed(statsBox.checked);
    if (statsBox.checked) count("xlsxrepack", "view");
  });
}
count("xlsxrepack", "view");
