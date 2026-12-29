"use strict";
const $ = (s) => document.querySelector(s);
const LS = {
  get: (k, d) => { try { const v = localStorage.getItem("mb_" + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem("mb_" + k, JSON.stringify(v)); } catch { /* storage full: keep working */ } },
};
const VERSION = "1.13";
const PAGE = 100, EXPORT_MAX = 5000;
let pinned = null;
const state = {
  field: "auto", mfr: "", site: LS.get("defaultSite", "Sweden"), store: "", statuses: LS.get("articleStatuses", null),
  location: "all", group: LS.get("articleGroup", true), favsOnly: false, limit: PAGE,
  rows: [], terms: [], selected: null, favs: new Set(LS.get("favs", [])), history: LS.get("history", []),
};
let meta = { sites: ["All"], statuses: [], manufacturers: [], storerooms: [], date: "" };
let seq = 0, timer = null;

// ---------- problems, kept on this phone only (Data > Copy app information) ----------
function logProblem(where, e) {
  const line = `${new Date().toISOString().slice(0, 16)} ${where}: ${String(e?.message || e).slice(0, 200)}`;
  LS.set("problems", [line, ...LS.get("problems", [])].slice(0, 20));
}
window.addEventListener("error", (e) => logProblem("app", `${e.message} (${String(e.filename).split("/").pop()}:${e.lineno})`));
window.addEventListener("unhandledrejection", (e) => { if (e.reason?.name !== "AbortError") logProblem("app", e.reason); });

// ---------- helpers ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const foldCh = (c) => c.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
const foldTerms = (terms) => [...new Set(terms.map((t) => [...t].map(foldCh).join("").trim()))].filter((t) => t.length > 1);
function hl(text, terms) { // terms come from foldTerms
  text = String(text ?? "");
  if (!text || !terms.length) return esc(text);
  let folded = "", map = [];
  if (/^[\x00-\x7f]*$/.test(text)) {
    folded = text.toUpperCase();
    if (!terms.some((t) => folded.includes(t))) return esc(text);
    map = { length: 0 };
  } else for (let i = 0; i < text.length; i++) { const f = foldCh(text[i]); for (const _ of f) map.push(i); folded += f; }
  const mark = new Array(text.length).fill(false);
  for (const ft of terms) {
    let p = folded.indexOf(ft);
    while (p >= 0) { for (let k = p; k < p + ft.length; k++) mark[map.length ? map[k] : k] = true; p = folded.indexOf(ft, p + 1); }
  }
  let out = "", open = false;
  for (let i = 0; i < text.length; i++) {
    if (mark[i] !== open) { out += mark[i] ? "<mark>" : "</mark>"; open = mark[i]; }
    out += esc(text[i]);
  }
  return out + (open ? "</mark>" : "");
}
function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 1800);
}
async function copy(text, msg = "Copied") {
  if (window.Android?.copyText) { window.Android.copyText(text); toast(msg); return; }
  try { await navigator.clipboard.writeText(text); }
  catch { const ta = document.createElement("textarea"); ta.value = text; document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
  toast(msg);
}
// ---------- offline engine (Web Worker) ----------
const Engine = (() => {
  let worker = null, next = 1;
  const waiting = new Map();
  function call(op, args, transfer) {
    return new Promise((resolve, reject) => {
      if (!worker) { reject(new Error("The search stopped. Close and open the app.")); return; }
      const id = next++;
      waiting.set(id, { resolve, reject });
      worker.postMessage({ id, op, args }, transfer || []);
    });
  }
  function start() {
    if (worker) return;
    worker = new Worker("engine.js");
    worker.onerror = (e) => { logProblem("search", e.message || "worker stopped"); for (const w of waiting.values()) w.reject(new Error("Search engine could not load the catalog")); waiting.clear(); worker.terminate(); worker = null; };
    worker.onmessage = (ev) => {
      const { id, result, error, cancelled } = ev.data, w = waiting.get(id);
      if (!w) return;
      waiting.delete(id);
      if (cancelled) w.reject(Object.assign(new Error("cancelled"), { name: "AbortError" }));
      else if (error) w.reject(new Error(error));
      else w.resolve(result);
    };
  }
  return { start, call };
})();
const engineArgs = (p) => ({ text: p.q || "", field: p.field, manufacturer: p.mfr, site: p.site, storeroom: p.store,
  statuses: p.status ? p.status.split(",") : [], location: p.location, group: !!p.group,
  favorites: p.favs !== undefined ? p.favs.split(",").filter(Boolean) : null, limit: PAGE, offset: p.limit - PAGE });
async function api(path, p = {}) {
  if (path === "api/search") return Engine.call("search", engineArgs(p));
  if (path === "api/item") return Engine.call("item", p.n);
  if (path === "api/storerooms") return Engine.call("storerooms", p.site);
  if (path === "api/meta") return Engine.call("meta");
  throw new Error("unknown " + path);
}

// ---------- data pack storage (imported updates live in IndexedDB) ----------
const Store = {
  db() {
    return new Promise((res, rej) => {
      const r = indexedDB.open("maximo", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("files");
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  },
  async op(mode, fn) {
    const db = await this.db();
    return new Promise((res, rej) => {
      const tx = db.transaction("files", mode), req = fn(tx.objectStore("files"));
      tx.oncomplete = () => res(req && req.result); tx.onerror = () => rej(tx.error);
    });
  },
  get: (k) => Store.op("readonly", (s) => s.get(k)),
  put: (k, v) => Store.op("readwrite", (s) => s.put(v, k)),
  del: (k) => Store.op("readwrite", (s) => s.delete(k)),
};
function loading(msg) {
  const o = $("#loading");
  if (msg === null) { o.hidden = true; return; }
  o.hidden = false; $("#loadingMsg").textContent = msg;
}
async function loadData(buf, label) {
  loading(label || "Loading parts database…");
  try {
    const info = await Engine.call("load", buf, buf instanceof ArrayBuffer ? [buf] : []);
    meta = await api("api/meta");
    $("#dataDate").textContent = "Data: " + meta.date;
    $("#dataInfo").textContent = `${meta.items.toLocaleString()} items · ${meta.locations.toLocaleString()} locations · data from ${meta.date}`;
    const usual = !state.statuses || state.statuses.join() === DEFAULTS.statuses.join();
    DEFAULTS.statuses = meta.statuses.filter(s => s !== "OBSOLETE");
    state.statuses = usual ? [...DEFAULTS.statuses] : state.statuses.filter((s) => meta.statuses.includes(s));
    fillFilters(); await loadStores();
    return info;
  } finally { loading(null); }
}
// ---------- the program and the catalog both stay on this phone ----------
const installed = () => navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
const appleMobile = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
function setup(show) {
  $("#setup").hidden = !show;
  document.body.classList.toggle("no-catalog", show);
  // Safari and the installed app do not share data, so the catalog is only asked for in the installed app.
  const install = appleMobile() && !installed();
  $("#setupInstall").hidden = !install; $("#setupImport").hidden = install;
}
// The web address can also hold a catalog; it is downloaded once and then stays on the phone.
async function serverCatalog() {
  try {
    const r = await fetch("catalog.json", { cache: "no-store", signal: AbortSignal.timeout(15000) });
    const c = r.ok ? await r.json() : null;
    if (!c?.date || !c.items) return null;
    if (c.link !== undefined) { // the catalog is in a company folder: only open it, the user signs in there
      const u = new URL(c.link);
      if (u.protocol !== "https:" || !u.hostname.endsWith(".sharepoint.com")) return null;
      for (const id of ["#setupDownload", "#dataDownload"]) { $(id).href = u.href; $(id).hidden = false; }
      $("#setupSteps").hidden = false; $("#setupPlain").hidden = true;
    }
    return c;
  } catch { return null; } // offline, or no catalog on the server
}
async function download() {
  const r = await fetch("data.mxpack", { cache: "no-store" });
  if (!r.ok) throw new Error("download " + r.status);
  const total = Number(r.headers.get("Content-Length")) || 0, reader = r.body.getReader(), parts = [];
  let size = 0, shown = -1;
  for (let x = await reader.read(); !x.done; x = await reader.read()) {
    parts.push(x.value); size += x.value.length;
    const percent = total ? Math.min(99, Math.floor((size / total) * 100)) : 0;
    if (percent !== shown) { shown = percent; loading(`Downloading the catalog… ${total ? percent + "%" : Math.round(size / 1e6) + " MB"}`); }
  }
  return new Blob(parts).arrayBuffer();
}
async function fetchCatalog() {
  const before = meta.date;
  $("#newData").hidden = true;
  await importPack({ name: "the catalog", arrayBuffer: download });
  if (meta.date !== before) return;
  const msg = "The catalog could not be downloaded. Check the connection and open the app again.";
  if (before) { $("#newData").hidden = false; toast(msg); } else $("#setupError").textContent = msg;
}
async function checkNewer() {
  const c = await serverCatalog();
  if (!c || (c.link ? c.date.slice(0, 10) <= meta.date.slice(0, 10) : c.date <= meta.date)) return;
  $("#newData").textContent = `New catalog available (${c.date.slice(0, 10)}) – update now`; $("#newData").hidden = false;
  $("#newData").onclick = c.link ? () => openSheet("#dataSheet") : fetchCatalog;
}
async function boot() {
  Engine.start();
  loading("Loading parts database…");
  let data = null;
  try { data = await Store.get("articlePack"); } catch (e) { logProblem("storage", e); }
  if (!data) {
    $("#btnRestore").hidden = true;
    if (!appleMobile() || installed()) {
      const offer = await serverCatalog();
      if (offer && !offer.link) { await fetchCatalog(); if (meta.date) return; }
    }
    loading(null); setup(true); return;
  }
  try { await loadData(data); setup(false); $("#btnRestore").hidden = false; checkNewer(); }
  catch (e) { // the stored file is kept: a memory problem may be gone at the next start
    logProblem("catalog", e); loading(null); setup(true);
    $("#setupError").textContent = "Could not load the saved catalog: " + e.message + ". Close other apps and open Maximo Search again, or import the file again.";
  }
}
let reviewDone;
function reviewCatalog(info) {
  $("#previewText").textContent = "Current: " + meta.date + " · " + meta.items.toLocaleString() +
    " items. New: " + info.date + " · " + info.items.toLocaleString() + " items. Favorites will be kept.";
  openSheet("#preview");
  $("#confirmPack").focus();
  return new Promise(resolve => { reviewDone = resolve; });
}
$("#confirmPack").onclick = () => {
  $("#preview").hidden = true;
  reviewDone?.(true); reviewDone = null;
};
async function importPack(file) {
  if (!file) return;
  const fail = (msg) => { $("#importError").textContent = msg; $("#setupError").textContent = msg; };
  fail("");
  let data, info;
  try {
    loading("Checking the file…");
    data = await file.arrayBuffer(); // own copy: the file may live in a cloud folder
    info = await Engine.call("peek", data.slice(0, 1 << 20));
  } catch (e) {
    logProblem("import", e); return fail("This is not a full catalog file. Choose the monthly .mxpack file.");
  } finally { loading(null); }
  if (meta.date && info.date < meta.date) return fail(`This file is from ${info.date}. The app already has newer data (${meta.date}).`);
  if (meta.items && info.items < meta.items * 0.8) return fail(`This file has only ${info.items.toLocaleString()} items, so it looks incomplete. Nothing was changed.`);
  if (meta.date && !await reviewCatalog(info)) return;
  if (info.items < 1000) return fail("This file does not hold the full catalog.");
  try {
    await loadData(new Blob([data]), `Importing ${file.name}…`);
  } catch (e) {
    logProblem("import", e); await boot(); schedule(0);
    return fail("The file is damaged. The previous data is still in use.");
  }
  resetDetails(); schedule(0);
  setup(false); $("#newData").hidden = true; checkNewer();
  navigator.storage?.persist?.().catch(() => {}); // ask iOS not to clear the catalog
  try { await Store.put("articlePack", data); }
  catch (e) { logProblem("import", e); return fail("Data updated for now, but there is not enough free space to keep it. Free some space and import again."); }
  $("#btnRestore").hidden = false; closeSheets(); toast("Data updated: " + meta.date);
}

// ---------- search ----------
function params() {
  const p = { q: $("#q").value, field: state.field, mfr: state.mfr, site: state.site, store: state.store,
    status: (state.statuses || []).join(","), location: state.location, group: state.group ? 1 : 0, limit: state.limit };
  if (state.favsOnly) p.favs = [...state.favs].join(",");
  return p;
}
// Close codes: the same part can be registered with a shorter or longer ending.
function showHints(hints) {
  state.hints = hints;
  $("#hints").hidden = !hints.length;
  $("#hints").innerHTML = hints.map((h, i) => `<div class="hint"><span>${esc(h.text)}</span><button class="mini" data-hint="${i}">Show</button></div>`).join("") +
    (hints.some((h) => h.kind !== "same") ? '<p class="muted">Close codes are not always the same part. Compare the item details.</p>' : "");
}
$("#hints").onclick = async (e) => {
  const b = e.target.closest("[data-hint]"); if (!b) return;
  const h = state.hints[Number(b.dataset.hint)];
  $("#q").value = h.code;
  if (!h.visible) { // open the filters that hide it
    Object.assign(state, { site: "All", store: "", mfr: "", location: "all", favsOnly: false, statuses: [...DEFAULTS.statuses] });
    await loadStores();
  }
  if (["description", "designation", "item"].includes(state.field)) $('[data-field="auto"]').click();
  changed();
};
function hasFilterOnly() { return state.site !== "All" || state.location !== "all" || state.mfr || state.store || state.favsOnly; }
let pending = false, exporting = false, displayed = "";
function busy(value) {
  if (value) $("#filterDone").textContent = "Counting…";
  $("#filterDone").disabled = value;
  pending = value;
  $("#results").setAttribute("aria-busy", String(value));
  $("#btnMore").disabled = $("#btnPrev").disabled = value;
  $("#btnExport").disabled = value || exporting || !displayed;
}
function schedule(delay = 220) {
  ++seq;
  clearTimeout(timer);
  busy(true);
  timer = setTimeout(run, delay);
}
async function run() {
  const my = ++seq;
  const query = params();
  displayed = "";
  busy(true);
  try {
    const text = $("#q").value.trim();
    $("#btnClear").hidden = !$("#q").value;
    if (!text && !hasFilterOnly()) { render({ rows: [], note: "" }); showSuggest(); $("#count").textContent = ""; return; }
    $("#suggest").innerHTML = "";
    $("#count").textContent = "Searching…";
    const res = await api("api/search", query);
    if (my !== seq) return;
    render(res);
    displayed = JSON.stringify(query);
    if (text && !res.entries?.length && (query.site !== "All" || query.store) && query.limit === PAGE) {
      setTimeout(async () => {
        if (my !== seq) return;
        try {
          const all = await Engine.call("search", {...engineArgs(query), site:"All", storeroom:"", limit:1});
          if (my !== seq) return;
          const extra = state.group ? all.totalItems - res.totalItems : all.totalRows - res.totalRows;
          if (extra > 0) {
            $("#count").textContent += " · " + extra.toLocaleString() + " filtered";
            $("#allSites").hidden = !!res.rows.length;

            $("#count").classList.add("expandable");
          }
        } catch (e) { if (e.name !== "AbortError") logProblem("site count", e); }
      }, 450);
    }
    if (state.favsOnly && !state.favs.size) $("#note").textContent = "Tap ☆ on an item to add a favorite.";
  } catch (e) {
    if (e.name !== "AbortError" && my === seq) { render({rows: []}); $("#count").textContent = ""; $("#note").textContent = "Error: " + e.message; }
  } finally { if (my === seq) busy(false); }
}
function render(res) {
  readyFile = null; $("#btnExport").textContent = "Export results to Excel";
  state.rows = res.rows; state.terms = foldTerms(res.terms || []); state.entries = res.entries || [];
  const n = res.rows.length;
  $("#filterDone").textContent = res.totalItems == null ? "Done" : "Show " + res.totalItems.toLocaleString() + " items";
  $("#density").hidden = !n;
  showRecent();
  const first = state.limit - PAGE + 1;
  const end = first + n - 1;
  $("#count").textContent = n ? (state.group
    ? res.totalItems.toLocaleString() + " items" : res.totalRows.toLocaleString() + " rows") + (first>1 ? " · " + first + "–" + end : "")
    : ($("#q").value.trim() || hasFilterOnly() ? "No results" : "");
  $("#note").textContent = state.entries.length ? "" : res.note || "";
  $("#suggest").innerHTML = res.suggestions?.length
    ? `<h3>Related searches · compare the item details before choosing a part</h3><div class="hist">${res.suggestions.map((term) =>
        `<button data-h="${esc(term)}">${esc(term)}</button>`).join("")}</div>` : "";
  state.listNote = (res.note || "").replace(/^List: /, "");
  showReport(state.entries);
  showHints(res.hints || []);
  $("#count").classList.remove("expandable");
  const otherFilters = state.mfr || state.favsOnly || state.location !== "all" || state.statuses.join() !== DEFAULTS.statuses.join();
  $("#allSites").textContent = otherFilters ? "Clear filters and show all sites" : "Show all sites";
  $("#allSites").hidden = !!n || !$("#q").value.trim() || (state.site === "All" && !state.store && !otherFilters) || state.entries.length > 0;
  $("#btnMore").hidden = !res.more;
  $("#btnPrev").hidden = first <= 1;
  const box = $("#results");
  box.innerHTML = res.rows.map((r, i) => card(r, i)).join("");
  if (state.selected && !res.rows.some((r) => r.item === state.selected)) state.selected = null;
  markSelected();
}
// what happened to every line of a pasted list
let reportOpen = false;
function showReport(entries) {
  const box = $("#report");
  box.hidden = !entries.length;
  if (!entries.length) { box.innerHTML = ""; reportOpen = false; return; }
  const kinds = [["Not found", "bad"], ["Similar", "warn"], ["Hidden by filters", "info"]];
  const problems = kinds.flatMap(([kind, cls]) => entries.filter((e) => e.status === kind).map((e) => ({ ...e, cls })));
  const matched = entries.filter(e => e.status === "Found");
  const line = (e) => `<li><b>${esc(e.text)}</b> <span class="${e.cls}">${esc(e.status)}</span>${e.similar.length
    ? `<div class="similar">${e.similar.map((c) => `<button data-code="${esc(c)}">${esc(c)}</button>`).join("")}</div>` : ""}</li>`;
  box.innerHTML = `<div class="report-head"><b>${esc(state.listNote)}</b>${problems.length
      ? `<button class="mini" data-toggle>${reportOpen ? "Hide" : "Show"} the other ${problems.length}</button>` : ""}
      ${entries.some((e) => e.status === "Hidden by filters") ? '<button class="mini" data-all>Clear filters and show all sites</button>' : ""}</div>` +
    (matched.length ? `<details><summary>Matched codes (${matched.length})</summary><ul>${matched.map(e=>`<li>${esc(e.text)} · ${e.items} item(s)</li>`).join("")}</ul></details>` : "") +
    (reportOpen ? `<ul>${problems.map(line).join("")}</ul>${problems.some((e) => e.similar.length)
      ? '<p class="muted">Similar codes only look alike. Compare the item details before choosing a part.</p>' : ""}` : "");
}
$("#report").onclick = (e) => {
  if (e.target.closest("[data-toggle]")) { reportOpen = !reportOpen; showReport(state.entries); }
  if (e.target.closest("[data-all]")) clearScope();
  const code = e.target.closest("[data-code]");
  if (code) { $("#q").value = code.dataset.code; state.limit = PAGE; schedule(0); }
};
async function allSites() { state.site = "All"; state.store = ""; await loadStores(); changed(); }
async function clearScope() {
  Object.assign(state, {mfr:"", location:"all", favsOnly:false, statuses:[...DEFAULTS.statuses]});
  await allSites();
}
$("#allSites").onclick = clearScope;
$("#count").tabIndex = 0;
$("#count").onkeydown = e => { if (e.key === "Enter") $("#count").click(); };
$("#count").onclick = () => { if (!pending && $("#count").classList.contains("expandable")) allSites(); };
// one place, drawn like the tag on the shelf
const shelf = (site, room, bin) => `<span class="shelf"><b>${esc(room || "–")}</b><span>${esc(!bin || bin === "-" ? "no bin" : bin)}</span><small>${esc(site)}</small></span>`;
function locChips(r) {
  if (r.noLocation) return '<span class="chip">No stock location recorded</span>';
  if (state.group && r.locations) {
    return r.locations.split(" ; ").slice(0, 8).map((l) => { // site/storeroom:bin
      const a = l.indexOf("/"), b = l.indexOf(":", a); return shelf(l.slice(0, a), l.slice(a + 1, b), l.slice(b + 1)); }).join("") +
      (r.locations.split(" ; ").length > 8 ? `<span class="chip">+${r.locations.split(" ; ").length - 8}</span>` : "");
  }
  return shelf(r.site, r.storeroom, r.bin);
}
function card(r, i) {
  const t = state.terms, fav = state.favs.has(r.item);
  const sub = [r.type && `<span>${hl(r.type, t)}</span>`, r.manufacturer && `<span>${hl(r.manufacturer, t)}</span>`,
    r.mpn && r.mpn !== r.type && `<span>PN ${hl(r.mpn, t)}</span>`].filter(Boolean).join(", ");
  const sts = String(r.status || "").split(",").filter(Boolean).map((s) => `<span class="st ${esc(s)}">${esc(s)}</span>`).join(" ");
  return `<div class="card" data-i="${i}" data-item="${esc(r.item)}">
    <div class="card-top"><span class="item-no">${hl(r.item, t)}</span>${sts}
      <button class="star ${fav ? "on" : ""}" data-star="${esc(r.item)}" aria-label="Favorite">${fav ? "★" : "☆"}</button></div>
    <div class="desc">${hl(r.description, t)}</div>
    ${sub ? `<div class="sub">${sub}</div>` : ""}
    ${r.match ? `<div class="match-reason">${r.match === "List match" ? "" : "Matched in "}${esc(r.match)}</div>` : ""}
    <div class="locs">${locChips(r)}</div></div>`;
}
function markSelected() {
  document.querySelectorAll(".card").forEach((c) => c.classList.toggle("sel", c.dataset.item === state.selected));
}

// ---------- details ----------
const wide = () => matchMedia("(min-width: 900px)").matches;
async function openDetails(item, pushHistory = true) {
  state.selected = item; markSelected();
  const d = $("#details");
  $("#details").scrollTop = 0;
  $("#detailsInner").innerHTML = `<div class="empty">Loading…</div>`;
  d.setAttribute("aria-hidden", "false");
  if (!wide()) { d.classList.add("open"); d.setAttribute("aria-hidden", "false"); if (pushHistory) history.pushState({ d: 1 }, ""); }
  let found;
  try { found = await api("api/item", { n: item }); }
  catch (e) { logProblem("details", e); if (state.selected === item) $("#detailsInner").innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  const { rows, article: r } = found;
  if (state.selected !== item) return;
  if (!r) { closeDetails(); if (!wide()) history.back(); toast("Item no longer in this catalog"); return; }
  const t = state.terms, fav = state.favs.has(item);
  const box = (k, v, cls = "") => `<div class="box ${cls}"><div class="k">${k}</div><div class="v">${v ? hl(v, t) : "–"}</div></div>`;
  rememberItem(item, r.description);
  const sts = [r.status].filter(Boolean);
  $("#detailsInner").innerHTML = `
    <div class="d-head"><button class="round d-back" id="dBack" aria-label="Back"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg></button>${sts.map((s) => `<span class="st ${esc(s)}">${esc(s)}</span>`).join(" ")}</div>
    <h2 class="gig">${esc(item)}</h2>
    <p class="d-desc">${hl(r.description, t)}</p>
    <p class="muted">${[r.manufacturer,r.type_designation,r.dimension_quality].filter(Boolean).map(esc).join(" · ")}</p>
    <h4>${rows.length ? `Stock locations (${rows.length})` : "No stock location recorded"}</h4>
    <div class="locations">${rows.map((x, i) => `<article><b>${safeLink(x.inventory_link) ? `<a href="${esc(x.inventory_link)}">${esc(x.storeroom || "–")}</a>` : esc(x.storeroom || "–")}</b><span>${esc(x.bin || "no bin")}</span>
      <small>${esc(x.site)}, ${esc(x.status)}</small><button class="zoom" data-zoom="${i}">Enlarge location</button><button data-location="${i}" aria-label="Copy location">Copy</button></article>`).join("")}</div>
    <p class="muted">Catalog locations only. Live stock is not verified.</p>
    <div class="actions">
      <a class="btn primary" href="${esc(safeLink(r.item_link) ? r.item_link : "#")}" target="_blank" rel="noopener" ${safeLink(r.item_link) ? "" : "hidden"}>Open in Maximo</a>
      <button class="btn info" id="dGoogle">Google</button>
      <button class="btn ok" id="dCopy">Copy item</button>
      <button class="btn" id="dCompare">${!pinned ? "Select for comparison" : pinned.item === item ? "Clear comparison" : "Compare with " + esc(pinned.item)}</button>
      <button class="btn" id="dDescription">Copy description</button>
      <button class="btn warn" id="dFav">${fav ? "★ Unfavorite" : "☆ Favorite"}</button>
      ${navigator.share || window.Android ? `<button class="btn info" id="dShare">Share</button>` : ""}
    </div>
    <section id="comparison" aria-live="polite"></section>
    <div class="grid">
      ${box("Type", r.type_designation)}${box("Manufacturer", r.manufacturer)}
      ${box("Mfr part no", r.manufacturers_product_number)}${box("Dimension", r.dimension_quality)}
      ${r.additional_data ? box("Additional info", r.additional_data, "wide") : ""}
    </div>`;
  $(".locations").onclick = e => {
    const zoom = e.target.closest("[data-zoom]");
    if (zoom) {
      const x = rows[Number(zoom.dataset.zoom)];
      $("#address").innerHTML = `<strong>${esc(item)}</strong><p>${esc(r.description)}</p>
        <div class="muted">Storeroom · ${esc(x.site)}</div><h2>${esc(x.storeroom || "Not recorded")}</h2>
        <div class="muted">Bin</div><b>${esc(x.bin && x.bin !== "-" ? x.bin : "Not recorded")}</b>
        <p>${esc([r.manufacturer, r.type_designation].filter(Boolean).join(" · "))}</p>`;
      $("#copyBin").onclick = () => copy([item,x.site,x.storeroom,x.bin].filter(Boolean).join(" · "), "Location copied");
      openSheet("#binView"); $("#copyBin").focus(); return;
    }
    const b = e.target.closest("[data-location]");
    if (!b) return;
    const x = rows[Number(b.dataset.location)];
    copy(`Item ${item} | Site ${x.site} | Storeroom ${x.storeroom || "–"} | Bin ${x.bin || "–"}`, "Location copied");
  };
  $("#dDescription").onclick = () => copy(r.description || item);
  $("#dCompare").onclick = () => {
    if (pinned && pinned.item !== item) {
      $("#comparison").innerHTML = compareParts(pinned, {item, row:r, rows});
      $("#comparison").scrollIntoView({block:"start"});
    } else {
      setPin(pinned ? null : {item, row:r, rows});
      $("#dCompare").textContent = pinned ? "Clear comparison" : "Select for comparison";
      if (pinned) { toast("Open another item and tap Compare"); if (!wide()) history.back(); }
    }
  };
  const txt = () => [item, r.description, r.type_designation, r.manufacturer, r.manufacturers_product_number,
    rows.map((x) => `${x.site}/${x.storeroom || ""}:${x.bin || "-"}`).join(" ; ")].filter(Boolean).join(" | ");
  $("#dBack").onclick = () => history.back();
  $("#dGoogle").onclick = () => {
    const q = [r.manufacturer, r.type_designation].filter(Boolean).join(" ") || r.description; // never send item no.
    window.open("https://www.google.com/search?q=" + encodeURIComponent(q), "_blank", "noopener");
  };
  $("#dCopy").onclick = () => copy(txt(), "Item copied");
  $("#dFav").onclick = () => { toggleFav(item); $("#dFav").textContent = state.favs.has(item) ? "★ Unfavorite" : "☆ Favorite"; };
  if ($("#dShare")) $("#dShare").onclick = () => window.Android
    ? window.Android.shareText(`Item ${item}`, txt() + (r.item_link ? "\n" + r.item_link : ""))
    : navigator.share({ title: `Item ${item}`, text: txt(), url: r.item_link || undefined }).catch(() => {});
  saveHistory($("#q").value);
}
function safeLink(value) { // only Maximo and Scania pages, never an address hidden in the data
  try { const u = new URL(value); return u.protocol === "https:" && /(^|\.)(maximo|scania)\.com$/.test(u.hostname) && !u.username; }
  catch { return false; }
}
function setPin(value) {
  pinned = value;
  $("#pinned").hidden = !value;
  $("#pinned span").textContent = value ? "Comparing item " + value.item : "";
}
$("#clearPin").onclick = () => {
  setPin(null);
  if ($("#comparison")) $("#comparison").replaceChildren();
  if ($("#dCompare")) $("#dCompare").textContent = "Select for comparison";
};
function compareParts(left, right) {
  const locations = part => (part.rows || []).map(x => [x.site,x.storeroom,x.bin].filter(Boolean).join(" / ")).join(" · ");
  const fields = [["Location","locationSummary"],["Description","description"],["Type","type_designation"],["Manufacturer","manufacturer"],
    ["Mfr part no","manufacturers_product_number"],["Dimension","dimension_quality"],["Additional info","additional_data"]];
  return `<h4>Part comparison</h4><p class="muted">Check specifications before substituting a part.</p><table class="compare"><thead><tr><th>${esc(left.item)}</th><th>${esc(right.item)}</th></tr></thead><tbody>` +
    fields.map(([label, key]) => {
      const a = key === "locationSummary" ? locations(left) : left.row[key] || "", b = key === "locationSummary" ? locations(right) : right.row[key] || "";
      return `<tr><th class="${a !== b ? "diff" : ""}" colspan="2">${label}${a !== b ? " ≠ Different" : ""}</th></tr><tr class="${a !== b ? "different" : ""}"><td>${esc(a || "–")}</td><td>${esc(b || "–")}</td></tr>`;
    }).join("") + "</tbody></table>";
}
function resetDetails() {
  state.selected = null; setPin(null); closeDetails();
  $("#detailsInner").innerHTML = '<div class="empty">Select an item to see the details</div>';
}
function closeDetails() {
  showRecent();
  const d = $("#details"); d.classList.remove("open"); d.setAttribute("aria-hidden", "true");
}
window.addEventListener("popstate", () => { if ($("#details").classList.contains("open")) closeDetails(); });

// ---------- favorites & history ----------
function toggleFav(item) {
  state.favs.has(item) ? state.favs.delete(item) : state.favs.add(item);
  LS.set("favs", [...state.favs]);
  document.querySelectorAll(`[data-star="${CSS.escape(item)}"]`).forEach((b) => {
    const on = state.favs.has(item); b.classList.toggle("on", on); b.textContent = on ? "★" : "☆";
  });
  toast(state.favs.has(item) ? "Added to favorites" : "Removed from favorites");
  if (state.favsOnly) { if (state.rows.length === 1) state.limit = Math.max(PAGE, state.limit - PAGE); schedule(0); }
}
function saveHistory(text) {
  text = text.trim();
  if (text.length < 2 || text.includes("\n")) return;
  state.history = [text, ...state.history.filter((h) => h.toLowerCase() !== text.toLowerCase())].slice(0, 15);
  LS.set("history", state.history);
}
function showSuggest() {
  const h = state.history;
  $("#suggest").innerHTML = (h.length ? `<div class="suggest-head"><h3>Recent searches</h3><button class="mini" data-clear-history>Clear history</button></div><div class="hist">${h.map((x) =>
    `<button data-h="${esc(x)}">${esc(x)}</button>`).join("")}</div>` : "") +
    (state.favs.size ? `<h3>Favorites</h3><div class="hist"><button data-favs>★ Show my ${state.favs.size} favorites</button></div>` : "") +
    (!h.length && !state.favs.size ? `<div class="empty">Type to search – results appear as you type.<br>Typos, missing spaces and EN/SV words are handled.<br>To read a code with the camera, tap in the search field and choose Scan Text.</div>` : "");
}

// ---------- filters ----------
function fillFilters() {
  if (!meta.sites.includes(state.site)) state.site = "All";
  $("#fSite").innerHTML = meta.sites.map((s) => `<option>${esc(s)}</option>`).join("");
  $("#quickSite").innerHTML = $("#fSite").innerHTML;
  $("#fStatus").innerHTML = meta.statuses.map((s) => `<button data-st="${s}" class="${state.statuses.includes(s) ? "on" : ""}">${s}</button>`).join("");
  syncFilterUI();
}
async function loadStores() {
  const site = state.site;
  const { storerooms } = await api("api/storerooms", { site });
  if (site !== state.site) return;
  $("#fStore").innerHTML = `<option value="">All</option>` + storerooms.map((s) => `<option>${esc(s)}</option>`).join("");
  if (!storerooms.includes(state.store)) state.store = "";
  $("#fStore").value = state.store;
}
function syncFilterUI() {
  $("#fMfr").value = state.mfr; $("#fSite").value = state.site; $("#fLocation").value = state.location;
  $("#fGroup").checked = state.group; $("#fFavs").checked = state.favsOnly;
  document.querySelectorAll("#fStatus button").forEach((b) => b.classList.toggle("on", state.statuses.includes(b.dataset.st)));
  const act = [];
  if (state.mfr) act.push(["mfr", state.mfr]);
  $("#quickSite").value = state.site;
  $("#navSearch").setAttribute("aria-pressed", String(!state.favsOnly));
  $("#navFav").setAttribute("aria-pressed", String(state.favsOnly));
  if (state.store) act.push(["store", "Storeroom " + state.store]);
  if ((state.statuses || []).join() !== DEFAULTS.statuses.join()) act.push(["statuses", `Status: ${state.statuses.join(", ") || "any"}`]);
  if (state.location !== "all") act.push(["location", state.location === "with_bin" ? "With bin" : "Without bin"]);
  if (!state.group) act.push(["group", "One row per location"]);
  if (state.favsOnly) act.push(["favsOnly", "★ Favorites"]);
  $("#activeFilters").innerHTML = act.map(([k, l]) => `<span class="chip" data-rm="${k}">${esc(l)} ✕</span>`).join("");
  $("#filterBadge").hidden = !act.length; $("#filterBadge").textContent = act.length;
}
const DEFAULTS = { mfr: "", site: LS.get("defaultSite", "Sweden"), store: "", statuses: [], location: "all", group: true, favsOnly: false };
function changed() {
  LS.set("articleStatuses", state.statuses.join() === DEFAULTS.statuses.join() ? null : state.statuses); LS.set("articleGroup", state.group);
  state.limit = PAGE; syncFilterUI(); schedule(0);
}
function openSheet(id) { $(id).hidden = false; }
function closeSheets() { reviewDone?.(false); reviewDone = null; document.querySelectorAll(".sheet").forEach((s) => (s.hidden = true)); }

// ---------- events ----------
$("#q").addEventListener("input", () => { state.limit = PAGE; schedule(); });
$("#q").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { saveHistory($("#q").value); schedule(0); $("#q").blur(); }
  if (e.key === "Escape") { $("#q").value = ""; schedule(0); }
});
$("#btnClear").onclick = () => { $("#q").value = ""; state.limit = PAGE; schedule(0); $("#q").focus(); };
$("#chooseField").onclick = () => openSheet("#fieldSheet");
$("#quickSite").onchange = () => {
  $("#fSite").value = $("#quickSite").value;
  $("#fSite").onchange();
};
$("#navSearch").onclick = () => {
  if (state.favsOnly) { state.favsOnly = false; changed(); }
  window.scrollTo(0,0); $("#q").focus();
};
$("#navFav").onclick = () => {
  state.favsOnly = !state.favsOnly;
  window.scrollTo(0,0); changed();
};
$("#fields").onclick = (e) => {
  const b = e.target.closest("[data-field]"); if (!b) return;
  state.field = b.dataset.field;
  $("#chooseField span").textContent = b.textContent;
  $("#fieldSheet").hidden = true;
  document.querySelectorAll("#fields .seg").forEach((x) => x.classList.toggle("on", x === b));
  state.limit = PAGE; schedule(0);
};
$("#results").onclick = (e) => {
  if (pending || displayed !== JSON.stringify(params())) return;
  const s = e.target.closest("[data-star]");
  if (s) { e.stopPropagation(); toggleFav(s.dataset.star); return; }
  const c = e.target.closest(".card"); if (c) openDetails(c.dataset.item);
};
$("#suggest").onclick = (e) => {
  const h = e.target.closest("[data-h]");
  if (h) { state.limit = PAGE; $("#q").value = h.dataset.h; schedule(0); }
  if (e.target.closest("[data-favs]")) { state.favsOnly = true; changed(); }
  if (e.target.closest("[data-clear-history]")) { state.history = []; LS.set("history", []); showSuggest(); toast("History cleared"); }
};
$("#btnMore").onclick = () => { state.limit += PAGE; $(".results-col").scrollTop = 0; window.scrollTo(0,0); schedule(0); };
$("#btnPrev").onclick = () => { state.limit = Math.max(PAGE, state.limit - PAGE); $(".results-col").scrollTop = 0; window.scrollTo(0,0); schedule(0); };
$("#btnFilters").onclick = () => openSheet("#filtersSheet");
$("#btnList").onclick = () => { openSheet("#listSheet"); setTimeout(() => $("#listText").focus(), 50); };
$("#btnListGo").onclick = () => {
  const parts = $("#listText").value.split(/[\n;\t]+/).map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return;
  $("#q").value = parts.join("; "); closeSheets(); state.limit = PAGE; reportOpen = true; schedule(0);
};
document.querySelectorAll(".sheet").forEach((s) => s.addEventListener("click", (e) => {
  if (e.target === s || e.target.closest("[data-close]")) closeSheets();
}));
let mfrTimer, activeMfr = -1;
const mfrFold = (value) => String(value).normalize("NFD").replace(/\p{M}/gu, "").toUpperCase();
function manufacturerMatches(text) {
  const term = mfrFold(text.trim());
  if (!term) return [];
  const matches = meta.manufacturers.filter((name) => mfrFold(name).includes(term));
  matches.sort((a, b) => Number(!mfrFold(a).startsWith(term)) - Number(!mfrFold(b).startsWith(term)));
  return matches.slice(0, 8);
}
function showMfrSuggestions() {
  const matches = manufacturerMatches($("#fMfr").value);
  const list = $("#mfrSuggestions");
  activeMfr = -1;
  list.innerHTML = matches.map((name, i) => `<button type="button" role="option" data-mfr="${esc(name)}" id="mfrOption${i}">${esc(name)}</button>`).join("");
  list.hidden = !matches.length;
  $("#fMfr").setAttribute("aria-expanded", String(!!matches.length));
}
function hideMfrSuggestions() {
  $("#mfrSuggestions").hidden = true;
  $("#fMfr").setAttribute("aria-expanded", "false");
  $("#fMfr").removeAttribute("aria-activedescendant");
  activeMfr = -1;
}
function chooseManufacturer(name) {
  clearTimeout(mfrTimer);
  $("#fMfr").value = name;
  state.mfr = name;
  hideMfrSuggestions();
  $("#fMfr").blur();
  changed();
}
$("#fMfr").addEventListener("input", () => {
  showMfrSuggestions();
  clearTimeout(mfrTimer);
  mfrTimer = setTimeout(() => { state.mfr = $("#fMfr").value.trim(); changed(); }, 300);
});
$("#fMfr").addEventListener("focus", showMfrSuggestions);
$("#fMfr").addEventListener("blur", () => setTimeout(hideMfrSuggestions, 150));
$("#fMfr").addEventListener("keydown", (event) => {
  const options = [...$("#mfrSuggestions").querySelectorAll("button")];
  if (!options.length || $("#mfrSuggestions").hidden) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    activeMfr = Math.max(0, Math.min(options.length - 1, activeMfr + (event.key === "ArrowDown" ? 1 : -1)));
    options.forEach((button, i) => button.classList.toggle("active", i === activeMfr));
    $("#fMfr").setAttribute("aria-activedescendant", options[activeMfr].id);
    options[activeMfr].scrollIntoView({block:"nearest"});
  } else if (event.key === "Enter") {
    event.preventDefault(); chooseManufacturer(options[Math.max(0, activeMfr)].dataset.mfr);
  } else if (event.key === "Escape") {
    event.preventDefault(); hideMfrSuggestions();
  }
});
$("#mfrSuggestions").addEventListener("click", (event) => {
  const button = event.target.closest("[data-mfr]");
  if (button) chooseManufacturer(button.dataset.mfr);
});
$("#fSite").onchange = async () => { ++seq; clearTimeout(timer); busy(true); state.site = $("#fSite").value; try { await loadStores(); }
  catch (error) { state.store = ""; logProblem("storerooms", error); toast("Could not load storerooms"); }
  finally { changed(); }
};
$("#fStore").onchange = () => { state.store = $("#fStore").value; changed(); };
$("#fStatus").onclick = (e) => {
  const b = e.target.closest("[data-st]"); if (!b) return;
  const s = b.dataset.st;
  state.statuses = state.statuses.includes(s) ? state.statuses.filter((x) => x !== s) : [...state.statuses, s];
  changed();
};
$("#fLocation").onchange = () => { state.location = $("#fLocation").value; changed(); };
$("#fGroup").onchange = () => { state.group = $("#fGroup").checked; changed(); };
$("#fFavs").onchange = () => { state.favsOnly = $("#fFavs").checked; changed(); };
$("#saveSite").onclick = () => { LS.set("defaultSite", state.site); DEFAULTS.site = state.site; toast("Default site saved: " + state.site); };
$("#btnReset").onclick = async () => { Object.assign(state, JSON.parse(JSON.stringify(DEFAULTS))); await loadStores(); changed(); };
$("#activeFilters").onclick = async (e) => {
  const c = e.target.closest("[data-rm]"); if (!c) return;
  const k = c.dataset.rm; state[k] = k === "site" ? "All" : JSON.parse(JSON.stringify(DEFAULTS[k]));
  if (k === "site") await loadStores();
  changed();
};
const COLORS = ["blue", "yellow", "green", "orange", "violet"];
function setTheme(mode, color) { // without a value the present one stays
  const d = document.documentElement.dataset;
  if (mode === "light" || mode === "dark") d.theme = mode;
  if (color) d.color = color;
  if (!COLORS.includes(d.color)) d.color = "blue";
  try { localStorage.setItem("mb_theme", d.theme); localStorage.setItem("mb_color", d.color); } catch { /* storage full: keep working */ }
  document.querySelectorAll("#lookSheet [data-pick],#lookSheet [data-mode]").forEach((b) => b.classList.toggle("on", (b.dataset.pick || b.dataset.mode) === (b.dataset.pick ? d.color : d.theme)));
  document.querySelector('meta[name="theme-color"]').content = d.theme === "light" ? "#e6ebf1" : "#000000";
}
// the menu makes room while the keyboard is open
let tall = innerHeight;
addEventListener("resize", () => { tall = Math.max(tall, innerHeight); document.body.classList.toggle("typing", innerHeight < tall * .75 && document.activeElement?.tagName === "INPUT"); });
document.addEventListener("keydown", (e) => {
  if (e.key === "/" && document.activeElement.tagName !== "INPUT" && document.activeElement.tagName !== "TEXTAREA") { e.preventDefault(); $("#q").focus(); }
  if (e.key === "Escape") { closeSheets(); if ($("#details").classList.contains("open")) history.back(); }
});

// ---------- code from a photo (the text reader inside the app; the photo stays on the phone) ----------
const Photo = { ready: false, busy: 0, waiting: null, typed: false, start: null };
const hasReader = () => !!window.Android?.readPhoto;
function openPhoto() {
  closeSheets(); Photo.ready = false; Photo.busy++; Photo.typed = false;
  $("#photoBox").hidden = $("#photoEdit").hidden = $("#photoGo").hidden = $("#photoFrame").hidden = true;
  $("#photoCodes").innerHTML = ""; $("#photoCode").value = "";
  $("#photoMsg").textContent = "Hold the phone straight in front of the label and fill the picture with it.";
  openSheet("#photoSheet");
}
$("#btnPhoto").onclick = () => { openPhoto(); window.Android.takePhoto(); };
$("#photoTake").onclick = () => window.Android.takePhoto();
$("#photoPick").onclick = () => window.Android.pickPhoto();
// Android calls these two
window.photoArrived = () => { if (window.Android?.hasPhoto?.()) { openPhoto(); readPhoto(); } };
window.photoRead = (id, answer) => { if (Photo.waiting?.id === id) { const w = Photo.waiting; Photo.waiting = null; w.resolve(answer); } };
function readText(angle, box = [0, 0, 1, 1]) {
  const id = ++Photo.busy;
  Photo.waiting?.resolve(null);
  return new Promise((resolve) => { Photo.waiting = { id, resolve }; window.Android.readPhoto(id, angle, ...box); });
}
async function readPhoto(box) {
  const wait = box ? "Reading the marked part…" : "Reading the photo…";
  $("#photoMsg").textContent = wait; if (!box) $("#photoCodes").innerHTML = "";
  if (!box) { $("#photoImg").src = "/photo.jpg?" + Date.now(); $("#photoBox").hidden = false; $("#photoFrame").hidden = true; }
  let lines = [], codes = [];
  try {
    for (const angle of [0, 90, 270, 180]) { // the plate may be sideways or upside down
      const answer = await readText(angle, box);
      if (!answer) return; // replaced by a newer photo or frame
      if (answer.error) throw new Error(answer.error);
      const found = await Engine.call("codes", answer.lines);
      if (!codes.length || found.some((c) => c[1])) { codes = found; lines = answer.lines; }
      if (codes.some((c) => c[1])) break;
    }
  } catch (e) {
    logProblem("photo", e); $("#photoMsg").textContent = "The photo could not be read. Type the code instead."; showPhotoCodes([]); return;
  }
  const registered = codes.filter((c) => c[1]);
  if (box && !codes.length && lines.length) codes = lines.slice(0, 4).map((l) => [l, false]);
  $("#photoMsg").textContent = registered.length ? "Codes in the photo that exist in the catalog. Compare with the label:"
    : codes.length ? "Read from the photo, but not found in the catalog. Check every character, or draw a frame around the code:"
      : "No code found. Draw a frame around the code with your finger, or take a closer photo.";
  showPhotoCodes(codes);
}
function showPhotoCodes(codes) {
  $("#photoCodes").innerHTML = codes.map(([text, known]) => `<button data-photo="${esc(text)}">${known ? "✓ " : ""}${esc(text)}</button>`).join("");
  if (codes.length && !Photo.typed) $("#photoCode").value = codes[0][0];
  $("#photoEdit").hidden = $("#photoGo").hidden = false;
}
$("#photoCode").oninput = () => { Photo.typed = true; };
$("#photoCodes").onclick = (e) => { const b = e.target.closest("[data-photo]"); if (b) { $("#photoCode").value = b.dataset.photo; Photo.typed = false; } };
function photoSearch() {
  const code = $("#photoCode").value.trim(); if (!code) return;
  $("#q").value = code; closeSheets(); $("#photoCode").blur(); state.limit = PAGE; saveHistory(code); schedule(0);
}
$("#photoGo").onclick = photoSearch;
$("#photoCode").addEventListener("keydown", (e) => { if (e.key === "Enter") photoSearch(); });
// a frame drawn with the finger is read again, enlarged
const photoPoint = (e) => { const r = $("#photoImg").getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height].map((v) => Math.min(1, Math.max(0, v))); };
function photoRect(e) { const [x, y] = photoPoint(e), [a, b] = Photo.start; return [Math.min(a, x), Math.min(b, y), Math.max(a, x), Math.max(b, y)]; }
$("#photoBox").onpointerdown = (e) => { e.preventDefault(); $("#photoBox").setPointerCapture(e.pointerId); Photo.start = photoPoint(e); };
$("#photoBox").onpointermove = (e) => {
  if (!Photo.start) return;
  const [l, t, r, b] = photoRect(e), s = $("#photoFrame").style;
  s.left = l * 100 + "%"; s.top = t * 100 + "%"; s.width = (r - l) * 100 + "%"; s.height = (b - t) * 100 + "%"; $("#photoFrame").hidden = false;
};
$("#photoBox").onpointerup = (e) => {
  if (!Photo.start) return;
  const box = photoRect(e); Photo.start = null;
  if (box[2] - box[0] < .03 || box[3] - box[1] < .01) { $("#photoFrame").hidden = true; return; }
  Photo.typed = false; readPhoto(box);
};
$("#photoBox").onpointercancel = () => { Photo.start = null; $("#photoFrame").hidden = true; };

// ---------- data / export ----------
$("#btnLook").onclick = () => { closeSheets(); openSheet("#lookSheet"); };
$("#lookSheet").addEventListener("click", (e) => {
  const b = e.target.closest("[data-pick],[data-mode]"); if (b) setTheme(b.dataset.mode, b.dataset.pick);
});
$("#btnData").onclick = () => openSheet("#dataSheet");
$("#btnImport").onclick = () => $("#fileImport").click();
$("#fileImport").onchange = () => { importPack($("#fileImport").files[0]); $("#fileImport").value = ""; };
$("#btnRestore").onclick = async () => {
  if (!confirm("Remove the parts catalog from this iPhone? Favorites are kept.")) return;
  await Store.del("articlePack").catch((e) => logProblem("storage", e));
  location.reload();
};
$("#setupPick").onclick = () => $("#fileImport").click();
$("#btnInfo").onclick = () => copy([`Maximo Search ${VERSION} (iPhone web)`, `Data: ${meta.date} · ${(meta.items || 0).toLocaleString()} items`,
  navigator.userAgent, "Problems:", ...(LS.get("problems", []).length ? LS.get("problems", []) : ["none"])].join("\n"), "App information copied");

// Excel file with every cell as text: keeps leading zeros and never runs a formula.
const xml = (v) => String(v ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function sheetXml(rows, widths) {
  const line = (r, i) => `<row>${r.map((v) => `<c t="inlineStr"${i ? "" : ' s="1"'}><is><t xml:space="preserve">${xml(v).slice(0, 32000)}</t></is></c>`).join("")}</row>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${
    widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols><sheetData>${rows.map(line).join("")}</sheetData></worksheet>`;
}
function workbook(sheets) { // [{name, rows, widths}] -> Uint8Array
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>', pkg = "http://schemas.openxmlformats.org/package/2006/", doc = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const type = "application/vnd.openxmlformats-officedocument.spreadsheetml.", main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  return zip([
    ["[Content_Types].xml", `${head}<Types xmlns="${pkg}content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${type}worksheet+xml"/>`).join("")}</Types>`],
    ["_rels/.rels", `${head}<Relationships xmlns="${pkg}relationships"><Relationship Id="rId1" Type="${doc}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `${head}<workbook xmlns="${main}" xmlns:r="${doc}"><sheets>${sheets.map((s, i) => `<sheet name="${xml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `${head}<Relationships xmlns="${pkg}relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${doc}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="${doc}/styles" Target="styles.xml"/></Relationships>`],
    ["xl/styles.xml", `${head}<styleSheet xmlns="${main}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`],
    ...sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s.rows, s.widths)]),
  ]);
}
let crcTable = null;
function crc32(b) {
  crcTable ||= Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n; });
  let c = -1;
  for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function zip(files) {
  const enc = new TextEncoder(), parts = [], index = [];
  let at = 0;
  for (const [name, text] of files) {
    const n = enc.encode(name), b = enc.encode(text), crc = crc32(b);
    const fields = (v, h) => { v.setUint16(h, 20, true); v.setUint16(h + 2, 0x800, true); v.setUint16(h + 8, 0x21, true); v.setUint32(h + 10, crc, true); v.setUint32(h + 14, b.length, true); v.setUint32(h + 18, b.length, true); v.setUint16(h + 22, n.length, true); };
    const local = new DataView(new ArrayBuffer(30)); local.setUint32(0, 0x04034b50, true); fields(local, 4);
    const entry = new DataView(new ArrayBuffer(46)); entry.setUint32(0, 0x02014b50, true); entry.setUint16(4, 20, true); fields(entry, 6); entry.setUint32(42, at, true);
    parts.push(new Uint8Array(local.buffer), n, b); index.push(new Uint8Array(entry.buffer), n); at += 30 + n.length + b.length;
  }
  const size = index.reduce((a, x) => a + x.length, 0), end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, size, true); end.setUint32(16, at, true);
  const all = [...parts, ...index, new Uint8Array(end.buffer)], out = new Uint8Array(at + size + 22);
  let p = 0; for (const x of all) { out.set(x, p); p += x.length; }
  return out;
}
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
// The iOS share sheet must follow a tap; after a long export the same button asks for one more.
let readyFile = null;
async function shareFile(file) {
  try { await navigator.share({ files: [file] }); }
  catch (e) {
    if (e.name === "AbortError") return;
    if (e.name !== "NotAllowedError") throw e;
    openSheet("#dataSheet"); readyFile = file; $("#btnExport").textContent = "Save Excel"; toast("The file is ready. Tap Save Excel.");
  }
}
async function exportExcel() {
  if (readyFile) { const f = readyFile; readyFile = null; $("#btnExport").textContent = "Export results to Excel"; await shareFile(f).catch((e) => toast("Export failed: " + e.message)); return; }
  if (!state.rows.length && !state.entries.length) { toast("Nothing to export"); return; }
  const cols = [["item", "Item", 14], ["description", "Description", 45], ["type", "Type", 24], ["manufacturer", "Manufacturer", 22], ["mpn", "Mfr part no", 24],
    ["dimension", "Dimension", 18], ["site", "Site", 14], ["storeroom", "Storeroom", 14], ["bin", "Bin", 18], ["status", "Status", 12], ["match", "Matched in", 18]];
  if (pending || exporting || displayed !== JSON.stringify(params())) return;
  exporting = true; busy(pending); closeSheets();
  try {
    const res = await Engine.call("export", { ...engineArgs(params()), offset: 0, limit: EXPORT_MAX });
    const sheets = [{ name: "Results", widths: cols.map((c) => c[2]), rows: [cols.map((c) => c[1]), ...res.rows.map((r) => cols.map((c) => r[c[0]]))] }];
    if (res.entries.length) sheets.push({ name: "List check", widths: [28, 18, 10, 50],
      rows: [["Your code", "Result", "Items", "Similar codes (not verified)"], ...res.entries.map((e) => [e.text, e.status, e.items || "", e.similar.join(", ")])] });
    const bytes = workbook(sheets), d = new Date(), two = (n) => String(n).padStart(2, "0");
    const name = `Maximo_search_${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}.xlsx`;
    if (res.more) toast(`Exported the first ${EXPORT_MAX.toLocaleString()} results`);
    const file = new File([bytes], name, { type: XLSX });
    if (appleMobile() && navigator.canShare?.({ files: [file] })) { await shareFile(file); return; }
    if (window.Android) {
      let text = ""; for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
      window.Android.saveFile(name, XLSX, btoa(text)); return;
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([bytes], { type: XLSX })); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (e) { logProblem("export", e); toast("Export failed: " + e.message); }
  finally { exporting = false; busy(pending); }
}
$("#btnExport").onclick = exportExcel;
// Android back button: true when something was closed here, false when the app may go to the background
window.appBack = () => {
  if ([...document.querySelectorAll(".sheet")].some((x) => !x.hidden)) { closeSheets(); return true; }
  if ($("#details").classList.contains("open")) { history.back(); return true; }
  if ($("#q").value) { $("#btnClear").click(); $("#q").blur(); return true; }
  return false;
};

// Display preferences and local item history
let recent = LS.get("recentItems", []);
function rememberItem(item, description) {
  recent = [{item, description}, ...recent.filter(x => x.item !== item)].slice(0, 6);
  LS.set("recentItems", recent);
}
function showRecent() {
  const box = $("#recent");
  box.hidden = !recent.length || !!$("#q").value.trim() || state.favsOnly || !!state.store || !!state.mfr || state.location !== "all";
  box.innerHTML = box.hidden ? "" : '<h3>Recently viewed · all sites</h3>' + recent.map(x =>
    `<button class="recent" data-recent="${esc(x.item)}"><b>${esc(x.item)}</b><span>${esc(x.description)}</span></button>`).join("");
}
$("#recent").onclick = e => {
  const button = e.target.closest("[data-recent]");
  if (button && !pending) openDetails(button.dataset.recent);
};
$("#forget").onclick = () => {
  recent = []; state.history = []; LS.set("recentItems", []); LS.set("history", []); showRecent();
  if (!$("#q").value && !hasFilterOnly()) showSuggest();
  toast("History cleared");
};
function displaySetting(id, key, on, off) {
  const button = $(id);
  function apply(value) {
    document.body.classList.toggle(key, value);
    button.setAttribute("aria-pressed", String(value));
    button.textContent = value ? on : off;
  }
  apply(LS.get(key, false));
  button.onclick = () => {
    const value = !document.body.classList.contains(key);
    apply(value); LS.set(key, value);
  };
}
displaySetting("#density", "compact", "Full cards", "Compact");
displaySetting("#larger", "largeText", "Standard text", "Larger text");
$("#toggleMode").onclick = () => setTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light");
// ---------- start ----------
(async () => {
  setTheme();
  const u = new URLSearchParams(location.search);
  if (u.get("q")) $("#q").value = u.get("q");
  showSuggest(); showRecent();
  $("#appVersion").textContent = "Maximo Search " + VERSION;
  navigator.serviceWorker?.register("sw.js").catch((e) => logProblem("offline", e));
  $("#btnPhoto").hidden = !hasReader();
  await boot();
  window.photoArrived(); // Android may restart the page while the camera is open
  if (meta.date && ($("#q").value || hasFilterOnly())) schedule(0);
  if (!matchMedia("(pointer: coarse)").matches) $("#q").focus();
})();
