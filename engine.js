/* Maximo offline search engine (same rules as the desktop app, src/core/search.py).
   Runs in a Web Worker (or main thread as fallback, or Node for tests). Created by Daniel Barros. */
"use strict";
const MaximoEngine = (() => {
  const SITES = ["All", "Sweden", "S-TÄLJE", "O-HAMN", "LULEÅ", "SPC"];
  const STATUSES = ["ACTIVE", "NONSTOCK", "PENDOBS", "PLANNING", "PENDING", "OBSOLETE"];
  const WEIGHTS = [10, 4, 6, 2, 6, 1, 0.5]; // item, description, type, manufacturer, mfr part no, dimension, additional
  const FIELD_MASK = { all: 0x7f, description: 0x02, type: 0x14, item: 0x01 };
  const EXACT_COLS = { all: ["item", "type", "mpn"], type: ["type", "mpn"], item: ["item"], description: [] };
  const PREFIX_FACTOR = 0.8;
  const MAX_LIST = 500;
  // As translations these match whole words only: as prefixes they pull in unrelated words (rem -> remote).
  const WHOLE_EXTRA = ["skar", "niva"];
  const NO_MATCH = "No match – check the filters, try another term or the other language (EN/SV)";
  const RELATED_FASTENERS = ["passkruv", "passbult", "ansatsskruv", "shoulder screw", "fitted bolt"];
  let D = null; // loaded data

  // ---------- text helpers (match Python db.fold / fts_fold / compact) ----------
  const MARKS = /\p{M}/gu;
  const fold = (s) => (s ? String(s).normalize("NFD").replace(MARKS, "").toUpperCase() : "");
  const ftsFold = (s) => fold(s).toLowerCase();
  const compact = (s) => fold(s).replace(/[^0-9A-Z]/g, "");
  const tokens = (text) => ftsFold(text).match(/[\p{L}\p{N}]+/gu) || [];
  const isAlpha = (w) => /^\p{L}+$/u.test(w);

  // ---------- loading ----------
  const TYPED = { I: Uint32Array, B: Uint8Array, H: Uint16Array };

  function openPack(buf) {
    if (typeof DecompressionStream === "undefined") throw Error("This app needs iOS 16.4 or newer");
    const reader = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
    let chunk = new Uint8Array(0), cursor = 0;
    async function bytes(length) {
      if (!Number.isSafeInteger(length) || length < 0 || length > 128*1024*1024) throw Error("Invalid segment size");
      const out = new Uint8Array(length);
      for (let at=0; at<length;) {
        if (cursor === chunk.length) {
          const next = await reader.read();
          if (next.done) throw Error("Incomplete catalog");
          chunk = next.value; cursor = 0;
        }
        const count = Math.min(chunk.length-cursor,length-at);
        out.set(chunk.subarray(cursor,cursor+count),at); cursor += count; at += count;
      }
      return out;
    }
    const decoder = new TextDecoder();
    async function segment(){
      const size = new DataView((await bytes(4)).buffer).getUint32(0,true);
      return JSON.parse(decoder.decode(await bytes(size)));
    }
    async function header() {
      if (decoder.decode(await bytes(4)) !== "MXP2") throw Error("A full article catalog is required");
      return segment();
    }
    async function finish() { if (cursor !== chunk.length || !(await reader.read()).done) throw Error("Unexpected catalog data"); }
    return { bytes, segment, header, finish, close: () => reader.cancel().catch(() => {}) };
  }
  // date and size of a catalog file without loading it
  async function peek(buf) {
    const pack = openPack(buf);
    try { const h = await pack.header(); return { date: String(h.date || ""), items: h.n_items, locations: h.n_locs }; }
    finally { await pack.close(); }
  }
  async function load(buf) {
    const t0 = Date.now(), pack = openPack(buf), { bytes, segment } = pack;
    let head, A = {};
    D = null; // two catalogs at once would not fit in a phone's memory
    const shared = new Map();
    const share = (v) => { const o = shared.get(v); if (o !== undefined) return o; shared.set(v, v); return v; };
    const twin = { cmp_item: ["item"], mpn: ["type"], cmp_type: ["type"], cmp_mpn: ["mpn", "cmp_type"], mfr_fold: ["mfr"] };
    try {
      head = await pack.header(); head.cols = {};
      for (const [name, length] of Object.entries(head.vectors)) {
        if (!Number.isSafeInteger(length) || length<0 || length>10000000) throw Error("Invalid catalog column");
        const values = new Array(length);
        for (let i=0; i<length;) {
          const part = await segment();
          if (!Array.isArray(part) || !part.length || part.length>length-i) throw Error("Invalid column segment");
          const twins = (twin[name] || []).map((k) => head.cols[k]).filter((a) => a && a.length === length);
          const repeated = name === "mfr" || name === "mfr_fold";
          for (const value of part) {
            let v = value;
            const same = twins.find((a) => a[i] === value);
            if (same) v = same[i]; else if (repeated) v = share(value);
            values[i++] = v;
          }
        }
        if (name === "terms" || name === "bins") head[name] = values;
        else head.cols[name] = values;
      }
      for (const [name, tc, length] of head.arrays) {
        const T = TYPED[tc];
        A[name] = new T((await bytes(length*T.BYTES_PER_ELEMENT)).buffer);
      }
      await pack.finish();
    } finally { await pack.close(); shared.clear(); }
    const n = head.n_items, c = head.cols;
    const cols = ["item","desc","type","mfr","mpn","dim","add","cmp_item","cmp_type","cmp_mpn","mfr_fold"];
    if (!Number.isSafeInteger(n) || n < 1 || !Number.isSafeInteger(head.n_locs) || head.n_locs < 1 ||
        cols.some(key => !Array.isArray(c[key]) || c[key].length !== n) ||
        ["loc_item","loc_site","loc_store","loc_status","loc_inv"].some(key => A[key]?.length !== head.n_locs) ||
        head.bins.length !== head.n_locs || ["site","store","status"].some(key => !Array.isArray(head.dicts[key])) ||
        !Array.isArray(head.terms) || !head.synonyms || A.offs.length !== head.terms.length + 1 ||
        A.pitems.length !== A.pmasks.length || !A.code_item || !A.code_type || !A.code_mpn || A.item_link.length !== n || A.item_status?.length !== n)
      throw new Error("Incomplete catalog");
    const locStart = new Uint32Array(n + 1);
    for (let k = 0; k < head.n_locs; k++) locStart[A.loc_item[k] + 1]++;
    for (let i = 0; i < n; i++) locStart[i + 1] += locStart[i];
    const norm = new Float32Array(n); let tot = 0;
    for (let i = 0; i < n; i++) { norm[i] = (c.desc[i].length + c.type[i].length + c.mfr[i].length + c.mpn[i].length) || 1; tot += norm[i]; }
    const avg = tot / n;
    for (let i = 0; i < n; i++) norm[i] = 1 / (0.25 + 0.75 * norm[i] / avg);
    const byItem = new Map();
    for (let i = 0; i < n; i++) byItem.set(c.item[i], i);
    const maskW = {};
    for (const [f, fm] of Object.entries(FIELD_MASK)) {
      const w = new Float32Array(128);
      for (let m = 0; m < 128; m++) for (let b = 0; b < 7; b++) if (m & fm & (1 << b)) w[m] = Math.max(w[m], WEIGHTS[b]);
      maskW[f] = w;
    }
    D = { codes: joinCodes(n, c), head, n, c, A, locStart, norm, byItem, maskW, terms: head.terms, syn: head.synonyms,
          dicts: head.dicts, bins: head.bins, wordCache: new Map(), pools: new Map(), alpha: null, meta: null };
    D.whole = new Set([...Object.keys(head.synonyms).filter((t) => t.length <= 3), ...WHOLE_EXTRA]);
    D.siteIdx = new Map(D.dicts.site.map((s, i) => [s, i]));
    D.storeIdx = new Map(D.dicts.store.map((s, i) => [s, i]));
    D.statusIdx = new Map(D.dicts.status.map((s, i) => [s, i]));
    return { date: head.date, items: n, locations: head.n_locs, ms: Date.now() - t0 };
  }

  // ---------- term lookup ----------
  function lowerBound(arr, x) {
    let lo = 0, hi = arr.length;
    while (lo < hi) { const m = (lo + hi) >>> 1; if (arr[m] < x) lo = m + 1; else hi = m; }
    return lo;
  }
  function prefixRange(w) { return [lowerBound(D.terms, w), lowerBound(D.terms, w + "\uffff")]; }

  // relevance of one query word (prefix match) per item, restricted to a field set
  function wordScores(w, field, whole = false) {
    const key = field + (whole ? "\u0001" : "\u0000") + w;
    const cache = D.wordCache;
    if (cache.has(key)) { const v = cache.get(key); cache.delete(key); cache.set(key, v); return v; }
    const out = new Float32Array(D.n), mw = D.maskW[field], { offs, pitems, pmasks } = D.A;
    let [lo, hi] = prefixRange(w);
    if (whole) hi = D.terms[lo] === w ? lo + 1 : lo;
    for (let t = lo; t < hi; t++) {
      const f = D.terms[t] === w ? 1 : PREFIX_FACTOR;
      for (let p = offs[t], e = offs[t + 1]; p < e; p++) {
        const s = mw[pmasks[p]] * f;
        if (s > out[pitems[p]]) out[pitems[p]] = s;
      }
    }
    cache.set(key, out);
    if (cache.size > 8) cache.delete(cache.keys().next().value);
    return out;
  }

  // ---------- expression building (mirrors build_expr) ----------
  function units(toks, synonyms) {
    const out = [];
    let i = 0;
    while (i < toks.length) {
      let done = false;
      if (synonyms) {
        for (const n of [3, 2, 1]) {
          if (i + n > toks.length) continue;
          const phrase = toks.slice(i, i + n).join(" ");
          if (D.syn[phrase]) { out.push([phrase, ...D.syn[phrase].filter((s) => s !== phrase)]); i += n; done = true; break; }
        }
      }
      if (!done) { out.push([toks[i]]); i++; }
    }
    return out;
  }
  // AND/OR combination of Float32Arrays (0 = no match); returns summed relevance
  function combine(arrs, mode) {
    const n = D.n, out = new Float32Array(n);
    if (arrs.length === 1) { out.set(arrs[0]); return out; }
    if (mode === "and") {
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (let k = 0; k < arrs.length; k++) { const v = arrs[k][i]; if (!v) { s = 0; break; } s += v; }
        out[i] = s;
      }
    } else {
      for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < arrs.length; k++) s += arrs[k][i]; out[i] = s; }
    }
    return out;
  }
  function maxInto(out, a) { for (let i = 0; i < out.length; i++) if (a[i] > out[i]) out[i] = a[i]; }
  function altScores(term, field, translated) {
    if (translated && D.whole.has(term)) return wordScores(term, field, true);
    return combine(term.split(" ").map((w) => wordScores(w, field)), "and");
  }
  function unitScores(unit, field) {
    if (unit.length === 1) return altScores(unit[0], field);
    const out = new Float32Array(D.n);
    unit.forEach((t, n) => maxInto(out, altScores(t, field, n > 0)));
    return out;
  }
  function exprScores(toks, mode, synonyms, field) {
    const res = combine(units(toks, synonyms).map((u) => unitScores(u, field)), mode);
    if (mode === "and" && toks.length > 1 && toks.length <= 6) {
      for (let k = 0; k < toks.length - 1; k++) {
        const v = [...toks.slice(0, k), toks[k] + toks[k + 1], ...toks.slice(k + 2)];
        maxInto(res, combine(units(v, synonyms).map((u) => unitScores(u, field)), "and"));
      }
      if (toks.length > 2) maxInto(res, wordScores(toks.join(""), field));
    }
    return res;
  }

  // ---------- candidates: Map item index -> score (lower = better) ----------
  function addCand(cand, i, s) { const o = cand.get(i); if (o === undefined || s < o) cand.set(i, s); }

  function exactCands(text, field, cand) {
    const p = compact(text);
    if (p.length < 2) return;
    const prefix = p.length >= 3 && /\d/.test(p);
    const scores = { item: -1200, type: -1100, mpn: -1000 };
    for (const col of EXACT_COLS[field]) {
      const order = D.A["code_" + col], vals = D.c["cmp_" + col];
      let lo = 0, hi = order.length;
      while (lo < hi) { const m = (lo + hi) >>> 1; if (vals[order[m]] < p) lo = m + 1; else hi = m; }
      for (let k = lo; k < order.length; k++) {
        const v = vals[order[k]];
        if (v === p) addCand(cand, order[k], scores[col]);
        else if (prefix && v.startsWith(p)) addCand(cand, order[k], -500);
        else break;
      }
    }
  }

  function excludeMask(words) {
    if (!words.length) return null;
    const mask = new Uint8Array(D.n);
    for (const w of words) { const sc = wordScores(w, "all"); for (let i = 0; i < D.n; i++) if (sc[i]) mask[i] = 1; }
    return mask;
  }
  // items whose code contains p: one long text with the three codes of every item is much faster to scan
  function containing(p, cols, visit) {
    const { text, at } = D.codes, vals = cols.map((c) => D.c["cmp_" + c]);
    let i = 0;
    for (let k = text.indexOf(p); k >= 0; k = text.indexOf(p, at[i])) {
      let hi = D.n; // last item that starts at or before k
      while (i < hi) { const m = (i + hi) >>> 1; if (at[m + 1] <= k) i = m + 1; else hi = m; }
      if (vals.length === 3 || vals.some((v) => v[i].includes(p))) visit(i);
      if (++i >= D.n) break;
    }
  }
  function joinCodes(n, c) {
    const at = new Uint32Array(n + 1), blocks = [];
    for (let i = 0; i < n;) {
      const block = [];
      for (const end = Math.min(n, i + 8192); i < end; i++) {
        const a = c.cmp_item[i], t = c.cmp_type[i], m = c.cmp_mpn[i], line = a + "|" + t + (m === t ? "\n" : "|" + m + "\n");
        block.push(line); at[i + 1] = at[i] + line.length;
      }
      blocks.push(block.join(""));
    }
    const text = blocks.join("");
    text.indexOf("~"); // makes it one flat text now, not at the first search
    return { text, at };
  }

  function run(q, text, toks, mode) {
    const cand = new Map();
    exactCands(text, q.field, cand);
    const code = compact(text);
    if (code.length >= 3 && /[0-9]/.test(code)) containing(code, EXACT_COLS[q.field], (i) => addCand(cand, i, 1));
    if (mode === "and" && toks.length === 2 && toks.join("").length >= 5 && exactTerm(toks.join("")) >= 0) toks = [toks.join("")];
    const plain = exprScores(toks, mode, false, q.field);
    const hasSyn = units(toks, true).some((u) => u.length > 1);
    const expanded = hasSyn ? exprScores(toks, mode, true, q.field) : null;
    const split = mode === "and" && toks.length === 1 ? splitScores(toks[0], q.field) : null;
    for (let i = 0; i < D.n; i++) {
      if (plain[i]) addCand(cand, i, -plain[i] * D.norm[i] - 50);
      if (expanded && expanded[i]) addCand(cand, i, -expanded[i] * D.norm[i]);
      if (split && split[i]) addCand(cand, i, -split[i] * D.norm[i] + 10);
    }
    return select(q, cand);
  }

  function exactTerm(word) {
    const p = lowerBound(D.terms, word);
    return p < D.terms.length && D.terms[p] === word ? p : -1;
  }
  function splitVariants(word) {
    if (!isAlpha(word) || word.length < 5 || word.length > 24) return [];
    const valid = [];
    for (let i = 1; i < word.length; i++) {
      if (Math.min(i, word.length-i) === 1 && Math.max(i, word.length-i) < 4) continue;
      const left = word.slice(0,i), right = word.slice(i);
      const a = exactTerm(left), b = exactTerm(right);
      if (a >= 0 && b >= 0) valid.push({left,right,count:Math.min(D.A.offs[a+1]-D.A.offs[a],D.A.offs[b+1]-D.A.offs[b])});
    }
    valid.sort((a,b) => b.count-a.count);
    return valid.slice(0,2);
  }
  function adjacent(i,left,right,field) {
    const cols = ["item","desc","type","mfr","mpn","dim","add"];
    for (let bit = 0; bit < cols.length; bit++) {
      if (!(FIELD_MASK[field] & (1 << bit))) continue;
      const words = tokens(D.c[cols[bit]][i]);
      for (let j = 0; j < words.length-1; j++) {
        if ((words[j] === left && words[j+1] === right) ||
            (words[j] === right && words[j+1] === left)) return true;
      }
    }
    return false;
  }
  function splitScores(word,field) {
    const splits = splitVariants(word);
    if (!splits.length) return null;
    const out = new Float32Array(D.n);
    for (const {left,right} of splits) {
      const l = wordScores(left,field), r = wordScores(right,field);
      for (let i = 0; i < D.n; i++) {
        if (l[i] && r[i] && adjacent(i,left,right,field)) out[i] = Math.max(out[i], l[i]+r[i]);
      }
    }
    return out;
  }

  // ---------- filters + rows (mirrors _select) ----------
  function filterFns(q) {
    const st = q.statuses && q.statuses.length ? new Set(q.statuses.map((s) => D.statusIdx.get(s)).filter((x) => x !== undefined)) : null;
    const isSweden = q.site === "Sweden";
    const site = q.site && q.site !== "All" && !isSweden ? D.siteIdx.get(canonicalSite(q.site)) : null;
    const store = q.storeroom ? D.storeIdx.get(q.storeroom) : null;
    const mfr = (q.manufacturer || "").trim() ? fold(q.manufacturer.trim()) : null;
    const favs = q.favorites ? new Set(q.favorites.map((f) => D.byItem.get(f)).filter((x) => x !== undefined)) : null;
    const noMatch = (q.site && q.site !== "All" && !isSweden && site === undefined) || (q.storeroom && store === undefined);
    const A = D.A;
    const locOk = (k) => !noMatch && (site == null || A.loc_site[k] === site)
      && (store == null || A.loc_store[k] === store)
      && (q.location === "all" || (q.location === "with_bin" ? !!D.bins[k].trim() : !D.bins[k].trim()));
    const itemOk = (i) => (!q.exMask || !q.exMask[i]) && (!st || st.has(A.item_status[i])) && (!mfr || D.c.mfr_fold[i].includes(mfr)) && (!favs || favs.has(i));
    return { locOk, itemOk };
  }

  function select(q, cand) {
    const { locOk, itemOk } = filterFns(q);
    let order;
    if (cand) {
      order = [...cand.keys()];
      order.sort((a, b) => cand.get(a) - cand.get(b) || a - b);
    }
    const rows = [], lim = q.limit;
    let skip = q.offset || 0;
    let totalRows = 0, totalItems = 0;
    const visit = (i) => {
      if (!itemOk(i)) return;
      const locs = [];
      for (let k = D.locStart[i]; k < D.locStart[i + 1]; k++) if (locOk(k)) locs.push(k);
      if (!locs.length) {
        if (D.locStart[i] !== D.locStart[i+1] || q.site !== "All" || q.storeroom || q.location === "with_bin") return;
        totalRows++; totalItems++;
        if (skip) { skip--; return; }
        if (rows.length < lim) rows.push({...groupRow(i, []), noLocation:true}); return;
      }
      totalRows += locs.length; totalItems++;
      const count = q.group ? 1 : locs.length;
      if (skip >= count) { skip -= count; return; }
      if (skip) { locs.splice(0, skip); skip = 0; }
      if (q.group) { if (rows.length < lim) rows.push(groupRow(i, locs)); }
      else for (const k of locs) { if (rows.length >= lim) break; rows.push(locRow(i, k)); }
    };
    if (order) { for (const i of order) visit(i); }
    else { for (let i = 0; i < D.n; i++) visit(i); }
    rows.totalRows = totalRows;
    rows.totalItems = totalItems;
    return rows;
  }
  function locStr(k) { return `${D.dicts.site[D.A.loc_site[k]]}/${D.dicts.store[D.A.loc_store[k]]}:${D.bins[k] || "-"}`; }
  function base(i) {
    const c = D.c;
    return { item: c.item[i], description: c.desc[i], type: c.type[i], manufacturer: c.mfr[i], mpn: c.mpn[i], dimension: c.dim[i] };
  }
  function locRow(i, k) {
    return { key: k, ...base(i), site: D.dicts.site[D.A.loc_site[k]], storeroom: D.dicts.store[D.A.loc_store[k]],
      bin: D.bins[k], status: D.dicts.status[D.A.item_status[i]], locations: locStr(k) };
  }
  function groupRow(i, locs) {
    const uniq = (f) => [...new Set(locs.map(f))].filter(Boolean);
    return { key: "i" + i, ...base(i),
      site: uniq((k) => D.dicts.site[D.A.loc_site[k]]).join(", "),
      storeroom: uniq((k) => D.dicts.store[D.A.loc_store[k]]).join(", "),
      bin: locs.map((k) => D.bins[k] || "-").join(" · "),
      status: D.dicts.status[D.A.item_status[i]],
      locations: locs.map(locStr).join(" ; ") };
  }

  // ---------- typo correction (mirrors correct / _fuzzy) ----------
  function alphaWords() {
    if (!D.alpha) {
      const words = [], counts = [], { offs } = D.A;
      for (let t = 0; t < D.terms.length; t++) {
        const w = D.terms[t];
        if (w.length >= 3 && isAlpha(w)) { words.push(w); counts.push(offs[t + 1] - offs[t]); }
      }
      D.alpha = { words, counts };
    }
    return D.alpha;
  }
  function pool(len) {
    if (!D.pools.has(len)) {
      const { words, counts } = alphaWords(), m = new Map();
      for (let j = 0; j < words.length; j++) {
        const w = words[j];
        for (const k of [len - 1, len, len + 1]) {
          if (k > 0 && w.length >= k) { const p = w.slice(0, k); const o = m.get(p); if (o === undefined || counts[j] > o) m.set(p, counts[j]); }
        }
      }
      D.pools.set(len, m);
    }
    return D.pools.get(len);
  }
  function lcs(a, b) {
    const n = b.length; let prev = new Uint16Array(n + 1), cur = new Uint16Array(n + 1);
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= n; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
      [prev, cur] = [cur, prev];
    }
    return prev[n];
  }
  function known(w) { const p = lowerBound(D.terms, w); return p < D.terms.length && D.terms[p] === w; }
  function fuzzy(w) {
    const cutoff = w.length <= 5 ? 74 : 80;
    let best = null, bs = 0, bc = -1;
    for (const [k, cnt] of pool(w.length)) {
      const tot = w.length + k.length;
      if ((200 * Math.min(w.length, k.length)) / tot < cutoff) continue;
      const s = (200 * lcs(w, k)) / tot;
      if (s >= cutoff && (s > bs || (s === bs && cnt > bc))) { best = k; bs = s; bc = cnt; }
    }
    return best;
  }
  function correct(toks) {
    return toks.map((t) => (t.length >= 4 && isAlpha(t) && !known(t) ? fuzzy(t) || t : t));
  }

  // ---------- public search (mirrors search / _search / _search_list) ----------
  function normQuery(p) {
    const q = { text: "", manufacturer: "", site: "All", storeroom: "", statuses: D.dicts.status.filter(s=>s && s!=="OBSOLETE"), location: "all",
      field: "auto", group: true, favorites: null, limit: 500, ...p };
    if (!["auto","designation"].includes(q.field) && !FIELD_MASK[q.field]) q.field = "all";
    if (!["all","with_bin","without_bin"].includes(q.location)) q.location = "all";
    return q;
  }
  function matchField(q, row, text) {
    text = text.trim();
    if (!text) return "";
    const needle = compact(text), i = D.byItem.get(row.item);
    if (!needle || i === undefined) return "Related term";
    const fields = [["Item",row.item],["Type",row.type],["Mfr part no",row.mpn],
      ["Description",row.description],["Manufacturer",row.manufacturer],["Dimension",row.dimension],
      ["Additional data",D.c.add[i]]];
    const allowed = {designation:["Type"],type:["Type","Mfr part no"],item:["Item"],description:["Description"]}[q.field];
    const eligible = allowed ? fields.filter(([name]) => allowed.includes(name)) : fields;
    for (const [name,value] of eligible) if (compact(value) === needle) return name;
    const originalWords = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    const tokenFields = eligible.map(([name,value]) => [name,tokens(value || "")]);
    const matched = [], translated = [];
    for (const [index,token] of tokens(text).entries()) {
      let hit = tokenFields.find(([,words]) => words.includes(token));
      if (!hit) {
        for (const alternative of D.syn[token] || []) {
          if (alternative === token) continue;
          const phrase = alternative.split(" ");
          hit = tokenFields.find(([,words]) => words.some((_,i) => phrase.every((part,j) => words[i+j] === part)));
          if (hit) { translated.push(`${originalWords[index]} → ${alternative}`); break; }
        }
      }
      if (!hit) hit = tokenFields.find(([,words]) => words.some((word) => word.startsWith(token)));
      if (hit) matched.push(hit[0]);
    }
    if (matched.length && matched.length === tokens(text).length) {
      const label = [...new Set(matched)].join(" + ");
      return label + (translated.length ? ` (${translated[0]})` : "");
    }
    for (const [name,value] of eligible) if (compact(value).includes(needle)) return name;
    const variants = splitVariants(ftsFold(text));
    for (const [name,value] of eligible) {
      const words = tokens(value);
      for (let j = 0; j < words.length - 1; j++) {
        if (variants.some(({left,right}) =>
          (words[j] === left && words[j+1] === right) ||
          (words[j] === right && words[j+1] === left))) return name;
      }
    }
    return "Related term";
  }
  function search(params) {
    const q = normQuery(params);
    const offset = Math.max(0, params.offset || 0);
    const res = _search({ ...q, offset, limit: q.limit + 1 });
    res.totalRows = res.rows.totalRows ?? res.rows.length;
    res.totalItems = res.rows.totalItems ?? new Set(res.rows.map((r) => r.item)).size;
    const related = ftsFold(q.text.trim());
    res.suggestions = RELATED_FASTENERS.includes(related) ? RELATED_FASTENERS.filter((term) => term !== related) : [];
    res.more = offset + q.limit < (q.group ? res.totalItems : res.totalRows);
    res.rows = res.rows.slice(0, q.limit);
    for (const row of res.rows) row.match = res.entries.length ? "List match" : matchField(q, row, res.matched);
    res.limit = q.limit;
    if (!res.terms.length) res.terms = res.entries.length ? res.entries.map((e) => e.text) : tokens(res.matched);
    res.hints = res.entries.length || offset ? [] : findHints(q, res.rows);
    if (res.hints.length && !res.rows.length) res.note = "Nothing with exactly this code and these filters, but check the lines below.";
    return res;
  }

  // ---------- close codes (mirrors find_hints): never verified substitutes ----------
  const alikeMap = (groups) => { const m = {}; for (const g of groups) for (const c of g) m[c] = g; return m; };
  const ALIKE = alikeMap(["0OQ", "1IL", "5S", "8B", "2Z", "6G"]);
  const PHOTO_ALIKE = alikeMap(["0OQDC", "1IL", "5S", "8B", "2Z", "6G"]); // in photos the zero is also taken for other round letters
  const CUT = 4, SHORTEST = 7;
  const isDigits = (s) => /^\d+$/.test(s);
  function codeVariants(code, changes = 3, most = 1500, alike = ALIKE) { // spelling -> number of changed characters
    const out = new Map([[code, 0]]);
    let layer = [[code, 0]];
    for (let n = 1; n <= changes; n++) {
      const following = [];
      for (const [text, start] of layer) for (let i = start; i < text.length; i++) {
        for (const ch of alike[text[i]] || "") {
          if (ch === text[i]) continue;
          const v = text.slice(0, i) + ch + text.slice(i + 1);
          if (!out.has(v)) { out.set(v, n); following.push([v, i + 1]); }
        }
        if (out.size >= most) return out;
      }
      layer = following;
    }
    return out;
  }
  function placesOf(i) {
    const list = [];
    for (let k = D.locStart[i]; k < D.locStart[i + 1]; k++) list.push([D.dicts.site[D.A.loc_site[k]] || "", D.dicts.store[D.A.loc_store[k]] || "", D.bins[k]]);
    list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    return [...new Set(list.filter((x) => x[0]).map(([site, room, bin]) => `${site} / ${room || "-"} / ${bin || "no bin"}`))];
  }
  function registered(codes) { // code -> Map(item index -> places), without obsolete items
    const found = new Map(), obsolete = D.statusIdx.get("OBSOLETE");
    for (const col of ["item", "type", "mpn"]) for (let a = 0; a < codes.length; a += 900) {
      const hits = [], order = D.A["code_" + col], vals = D.c["cmp_" + col];
      for (const code of codes.slice(a, a + 900))
        for (let k = firstCode(col, code); k < order.length && vals[order[k]] === code; k++)
          if (D.A.item_status[order[k]] !== obsolete) hits.push([D.c.item[order[k]], code, order[k]]);
      hits.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
      for (const [, code, i] of hits) {
        if (!found.has(code)) found.set(code, new Map());
        if (!found.get(code).has(i)) found.get(code).set(i, placesOf(i));
      }
    }
    return found;
  }
  function shorterCodes(code) {
    const out = [];
    if (!isDigits(code)) for (let n = 1; n <= CUT; n++) if (code.length - n >= SHORTEST && /\d/.test(code.slice(0, -n))) out.push(code.slice(0, -n));
    return out; // neighbouring numbers are different articles
  }
  function longerCodes(code) {
    const out = new Set();
    if (!isDigits(code)) for (const col of ["type", "mpn"]) {
      const order = D.A["code_" + col], vals = D.c["cmp_" + col], own = new Set();
      for (let k = firstCode(col, code); k < order.length && own.size < 20; k++) {
        const v = vals[order[k]];
        if (!v.startsWith(code)) break;
        if (v !== code && v.length <= code.length + CUT) own.add(v);
      }
      for (const v of own) out.add(v);
    }
    return [...out].sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
  }
  function placeText(items) {
    const all = [...items.values()].flat();
    return all.slice(0, 3).join(", ") + (all.length > 3 ? ` and ${all.length - 3} more` : "");
  }
  function itemVisible(q) {
    const { itemOk, locOk } = filterFns(q);
    return (i) => {
      if (!itemOk(i)) return false;
      if (D.locStart[i] === D.locStart[i + 1]) return q.site === "All" && !q.storeroom && q.location !== "with_bin";
      for (let k = D.locStart[i]; k < D.locStart[i + 1]; k++) if (locOk(k)) return true;
      return false;
    };
  }
  function findHints(q, rows) {
    const [text, excludes] = parseExcludes(q.text.trim()), code = compact(text);
    if (excludes.length || q.field === "description" || q.favorites || code.length < SHORTEST || code.length > 30 || !/\d/.test(code)
        || text.split(/\s+/).length > 4) return [];
    const hints = [], shown = new Set(rows.map((r) => r.item)), visible = itemVisible(q);
    const names = (items) => [...items.keys()].slice(0, 3).map((i) => D.c.item[i]).join(", ");
    const located = (items, skip) => new Map([...(items || [])].filter(([i, p]) => p.length && !(skip && skip.has(i))));
    const add = (kind, c, items, words) => { const some = [...items.keys()].slice(0, 5); hints.push({ kind, code: c, items: some.map((i) => D.c.item[i]), text: words, visible: some.some(visible) }); };
    const shorter = shorterCodes(code), known = registered([code, ...shorter]), same = known.get(code) || new Map(), here = located(same);
    if (same.size && !here.size) add("same", code, same, `${code} is registered (item ${names(same)}) without a storage location. The part can still be in storage.`);
    else if (here.size && ![...here.keys()].some((i) => shown.has(D.c.item[i]))) add("same", code, here, `${code} is hidden by your filters: item ${names(here)} at ${placeText(here)}`);
    for (const s of shorter) {
      const items = located(known.get(s), same);
      if (items.size) add("shorter", s, items, `Worth checking: ${s} (without "${code.slice(s.length)}" at the end), item ${names(items)} at ${placeText(items)}`);
    }
    if (!rows.length) {
      for (const [long, all] of registered(longerCodes(code))) {
        const items = located(all);
        if (items.size && hints.length < 4) add("longer", long, items, `Worth checking: ${long} (with "${long.slice(code.length)}" at the end), item ${names(items)} at ${placeText(items)}`);
      }
      if (!same.size) {
        const alike = registered([...codeVariants(code)].filter(([, n]) => n).map(([v]) => v));
        for (const other of [...alike.keys()].slice(0, 2)) add("look-alike", other, alike.get(other), `Did you mean ${other}? Characters such as 0/O and 1/I are easy to mix up.`);
      }
    }
    return hints.slice(0, 4);
  }
  function locatedShorter(code) { // for a code registered without any location: shorter codes that have one
    const shorter = code.length >= SHORTEST ? shorterCodes(code) : [];
    if (!shorter.length || [...codeItems(code)].some((i) => placesOf(i).length)) return [];
    const known = registered(shorter);
    return shorter.filter((c) => [...(known.get(c) || new Map()).values()].some((p) => p.length));
  }

  // ---------- codes in the text of a photo (mirrors photo.find_codes) ----------
  const digitCount = (s) => (s.match(/\d/g) || []).length;
  function pieces(line) { // the reader often puts a space inside a code
    const words = line.replace(/[:=]/g, " ").split(/\s+/).filter(Boolean), out = [];
    for (const size of [1, 2, 3]) for (let i = 0; i + size <= words.length; i++) {
      const text = words.slice(i, i + size).join(" ").replace(/^[.,;:()[\]]+|[.,;:()[\]]+$/g, ""), code = compact(text);
      if (code.length >= 6 && code.length <= 30 && (code.length >= 7 || !isDigits(code))) out.push([text, code]);
    }
    return out;
  }
  function codes(lines) { // [text, registered], best first
    const read = new Map(), split = [];
    lines = lines.map((l) => l.trim()).filter(Boolean).slice(0, 300);
    for (let k = 0; k + 1 < lines.length; k++) for (const n of [1, 2])
      split.push([lines[k].split(/\s+/).pop(), ...lines[k + 1].split(/\s+/).slice(0, n)].join(" "));
    for (const line of [...lines, ...split]) for (const [text, code] of pieces(line)) if (!read.has(code)) read.set(code, text);
    const wanted = new Map();
    for (const code of read.keys()) for (const [v, n] of codeVariants(code, 3, 600, PHOTO_ALIKE)) {
      if (digitCount(v) < 2) continue; // words are not codes
      const o = wanted.get(v);
      if (!o || n < o[0] || (n === o[0] && code < o[1])) wanted.set(v, [n, code]);
    }
    const found = new Map();
    for (const col of ["type", "mpn", "item"]) {
      const order = D.A["code_" + col], vals = D.c["cmp_" + col];
      for (const v of wanted.keys()) {
        if (found.has(v)) continue;
        let best = null;
        for (let k = firstCode(col, v); k < order.length && vals[order[k]] === v; k++) { const raw = D.c[col][order[k]]; if (best === null || raw < best) best = raw; }
        if (best !== null) found.set(v, best);
      }
    }
    // Longest first: a longer registered code is much less likely to match by chance.
    const best = [...found.keys()].sort((a, b) => b.length - a.length || wanted.get(a)[0] - wanted.get(b)[0] || (a < b ? -1 : 1));
    const out = best.slice(0, 6).map((v) => [found.get(v), true]), covered = [...new Set(best.map((v) => wanted.get(v)[1]))];
    const rest = [...read.keys()].filter((c) => digitCount(c) >= 2 && /[A-Z]/.test(c) && !covered.some((k) => k.includes(c) || c.includes(k)));
    rest.sort((a, b) => b.length - a.length);
    if (!out.length) for (const code of rest.slice(0, 12)) { // perhaps only a part of the code was read
      if (code.length < 7) continue;
      const whole = new Map();
      containing(code, ["type"], (i) => { if (whole.size < 4) whole.set(D.c.type[i], D.c.cmp_type[i]); });
      out.push(...[...whole].filter(([text, v]) => v.length <= code.length + 8 && !out.some((o) => o[0] === text)).slice(0, 2).map(([text]) => [text, true]));
    }
    return [...out.slice(0, 6), ...rest.filter((c) => !read.get(c).includes(" ")).slice(0, 4).map((c) => [read.get(c), false])];
  }
  const R = (rows = [], note = "", extra = {}) => ({ rows, note, approximate: false, terms: [], entries: [], matched: "", ...extra });

  function _search(q) {
    const text = q.text.trim();
    if (!text) {
      if ((q.manufacturer || "").trim() || q.site !== "All" || q.location !== "all" || q.storeroom || q.favorites) return R(select(q, null));
      return R();
    }
    let parts = text.split(/[;\n\t]+/).map((s) => s.trim()).filter(Boolean);
    if (parts.length === 1 && text.includes(",")) {
      const commas = text.split(",").map((s) => s.trim()).filter(Boolean);
      if (commas.length > 1 && commas.every((s) => /\d/.test(s))) parts = commas;
    }
    if (parts.length > 1) return searchList(q, parts);
    const [posText, excludes] = parseExcludes(text);
    const toks = tokens(posText);
    if (toks.reduce((a, t) => a + t.length, 0) < 2)
      return R([], excludes.length ? "Add a word to search for before the words to exclude." : "");
    q = { ...q, field: q.field === "auto" ? "all" : q.field, exMask: excludeMask(excludes) };
    const matched = posText, code = compact(posText);
    if (q.field === "designation") {
      const cand = new Map();
      if (code) containing(code, ["type"], (i) => cand.set(i, D.c.cmp_type[i] === code ? -1000 : 0));
      const rows = select(q, cand);
      return R(rows, rows.length ? "" : NO_MATCH, { matched });
    }
    let rows = run(q, posText, toks, "and");
    if (rows.totalItems) return R(rows, "", { matched });
    const fixed = correct(toks);
    if (fixed.join(" ") !== toks.join(" ")) {
      rows = run(q, posText, fixed, "and");
      if (rows.totalItems) return R(rows, `Did you mean "${fixed.join(" ")}"? Showing those results.`, { approximate: true, terms: fixed, matched: fixed.join(" ") });
    }
    const cols = EXACT_COLS[q.field];
    if (code.length >= 4 && cols.length) {
      const cand = new Map();
      containing(code, cols, (i) => cand.set(i, 0));
      rows = select(q, cand);
      if (rows.totalItems) return R(rows, "Matched ignoring spaces and punctuation", { approximate: true, matched });
    }
    if (toks.length > 1) return R([], "No item matches all search terms with these filters. Try fewer words or change a filter.");
    return R([], NO_MATCH);
  }
  // "-word" removes items that mention the word
  function parseExcludes(text) {
    const words = [];
    const rest = text.replace(/(^|\s)-([\p{L}\p{N}_]+)/gu, (_, gap, w) => {
      const f = ftsFold(w);
      if (f.length >= 2) words.push(f);
      return " ";
    }).trim();
    return [rest, words];
  }

  // ---------- list search: one code per line, with the outcome of every line ----------
  function firstCode(col, code) { // position of the first code >= code
    const order = D.A["code_" + col], vals = D.c["cmp_" + col];
    let lo = 0, hi = order.length;
    while (lo < hi) { const m = (lo + hi) >>> 1; if (vals[order[m]] < code) lo = m + 1; else hi = m; }
    return lo;
  }
  function codeItems(code) {
    const out = new Set();
    for (const col of ["item", "type", "mpn"]) {
      const order = D.A["code_" + col], vals = D.c["cmp_" + col];
      for (let k = firstCode(col, code); k < order.length && vals[order[k]] === code; k++) out.add(order[k]);
    }
    return out;
  }
  function searchList(q, all) {
    const skipped = Math.max(0, all.length - MAX_LIST), parts = all.slice(0, MAX_LIST);
    const visible = itemVisible(q), cand = new Map(), entries = [];
    let typos = 0;
    parts.forEach((text, n) => {
      const code = compact(text);
      let found = code ? codeItems(code) : new Set(), words = [];
      if (code && !found.size) { // "6206 -skf": exclusion, unless the whole line is itself a code
        const [positive, ex] = parseExcludes(text);
        if (ex.length && compact(positive)) {
          words = ex; found = codeItems(compact(positive));
          const mask = excludeMask(ex);
          for (const i of found) if (mask[i]) found.delete(i);
        }
      }
      if (!found.size) {
        const similar = code && !words.length ? similarCodes(code, ++typos <= 100) : [];
        entries.push({ text, status: similar.length ? "Similar" : "Not found", items: 0, similar });
        return;
      }
      let shown = 0;
      for (const i of found) { addCand(cand, i, n); if (visible(i)) shown++; }
      entries.push({ text, status: shown ? "Found" : "Hidden by filters", items: shown || found.size, similar: words.length ? [] : locatedShorter(code) });
    });
    const count = (s) => entries.filter((e) => e.status === s).length;
    let note = `List: ${count("Found")} of ${parts.length} found`;
    for (const [s, label] of [["Hidden by filters", "hidden by filters"], ["Similar", "with similar codes"], ["Not found", "not found"]])
      if (count(s)) note += ` · ${count(s)} ${label}`;
    if (skipped) note += ` · only the first ${MAX_LIST} lines were searched (${skipped} skipped)`;
    return R(select(q, cand), note, { approximate: skipped > 0 || count("Found") < parts.length, entries });
  }
  // Codes that differ by lost leading zeros, a longer or shorter ending or one typed character; not verified substitutes.
  function similarCodes(code, typos) {
    if (code.length < 4 || !/\d/.test(code)) return [];
    const digits = /^\d+$/.test(code), found = new Map();
    let wanted = [];
    if (digits) { // Excel removes leading zeros; neighbouring numbers are different articles, so no typo guesses here
      for (let n = code.length + 1; n < code.length + 5; n++) wanted.push(code.padStart(n, "0"));
      const bare = code.replace(/^0+/, "");
      if (bare && bare !== code) wanted.push(bare);
    } else wanted = [...shorterCodes(code), ...(typos && code.length >= 5 && code.length <= 24 ? oneEdit(code) : [])];
    for (const [col, raw] of [["item", "item"], ["type", "type"], ["mpn", "mpn"]]) {
      const order = D.A["code_" + col], vals = D.c["cmp_" + col];
      const add = (i) => { if (!found.has(vals[i])) found.set(vals[i], D.c[raw][i]); };
      if (!digits) {
        const seen = new Set();
        for (let k = firstCode(col, code); k < order.length && vals[order[k]].startsWith(code) && seen.size < 5; k++) { seen.add(vals[order[k]]); add(order[k]); }
      }
      for (const w of wanted) { const k = firstCode(col, w); if (k < order.length && vals[order[k]] === w) add(order[k]); }
    }
    return [...found.keys()].sort((a, b) => Math.abs(a.length - code.length) - Math.abs(b.length - code.length) || (a < b ? -1 : 1))
      .slice(0, 5).map((v) => found.get(v));
  }
  function oneEdit(code) {
    const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ", out = new Set();
    for (let i = 0; i <= code.length; i++) {
      const left = code.slice(0, i), right = code.slice(i);
      for (const c of chars) { out.add(left + c + right); if (right) out.add(left + c + right.slice(1)); }
      if (right) out.add(left + right.slice(1));
      if (right.length > 1) out.add(left + right[1] + right[0] + right.slice(2));
    }
    out.delete(code);
    return [...out].sort();
  }

  // ---------- details / meta ----------
  function canonicalSite(s) { return SITES.find((x) => fold(x) === fold(s)) || s; }
  function item(num) {
    const i = D.byItem.get(String(num).trim());
    if (i === undefined) return { rows: [] };
    const c = D.c;
    const article = {item_number:c.item[i], description:c.desc[i], type_designation:c.type[i], manufacturer:c.mfr[i],
      manufacturers_product_number:c.mpn[i], dimension_quality:c.dim[i], additional_data:c.add[i],
      status:D.dicts.status[D.A.item_status[i]], item_link:D.A.item_link[i] ? D.head.link_item+D.A.item_link[i] : ""};
    const rows = [];
    for (let k=D.locStart[i]; k<D.locStart[i+1]; k++) {
      rows.push({site:D.dicts.site[D.A.loc_site[k]], storeroom:D.dicts.store[D.A.loc_store[k]], bin:D.bins[k],
        status:D.dicts.status[D.A.loc_status[k]], inventory_link:D.A.loc_inv[k] ? D.head.link_inv+D.A.loc_inv[k] : ""});
    }
    return {article,rows};
  }
  function storerooms(site = "All") {
    const s = site && site !== "All" && site !== "Sweden" ? D.siteIdx.get(canonicalSite(site)) : null;
    if (s === undefined) return { storerooms: [] };
    const set = new Set();
    for (let k = 0; k < D.head.n_locs; k++) if (s == null || D.A.loc_site[k] === s) set.add(D.A.loc_store[k]);
    return { storerooms: [...set].map((x) => D.dicts.store[x]).filter(Boolean).sort() };
  }
  function meta() {
    if (!D.meta) {
      const cnt = new Map();
      for (let i = 0; i < D.n; i++) {
        const m = D.c.mfr[i];
        if (m) cnt.set(m, (cnt.get(m) || 0) + (D.locStart[i + 1] - D.locStart[i]));
      }
      const manufacturers = [...cnt.entries()].sort((a, b) => b[1] - a[1]).slice(0, 600).map((e) => e[0]);
      D.meta = { sites: SITES, statuses: D.dicts.status.filter(Boolean).sort(), date: D.head.date, manufacturers, storerooms: storerooms().storerooms,
        items: D.n, locations: D.head.n_locs };
    }
    return D.meta;
  }
  function warmUp() { alphaWords(); for (const n of [5, 6, 7, 8]) pool(n); }

  return { load, peek, search, codes, item, storerooms, meta, warmUp, _fold: fold, _compact: compact, _tokens: tokens };
})();

// ---------- worker protocol: newest search wins ----------
if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  let pending = null, busy = false;
  const reply = (id, fn) => { try { self.postMessage({ id, result: fn() }); } catch (e) { self.postMessage({ id, error: String(e && e.message || e) }); } };
  const pump = () => {
    if (busy || !pending) return;
    const m = pending; pending = null; busy = true;
    reply(m.id, () => MaximoEngine.search(m.args));
    busy = false;
    if (pending) setTimeout(pump, 0);
  };
  self.onmessage = async (ev) => {
    const { id, op, args } = ev.data;
    if (op === "load" || op === "peek") {
      try { self.postMessage({ id, result: await MaximoEngine[op](args) }); }
      catch (e) { self.postMessage({ id, error: String(e && e.message || e) }); }
    } else if (op === "search") {
      if (pending) self.postMessage({ id: pending.id, cancelled: true });
      pending = { id, args }; setTimeout(pump, 0);
    } else reply(id, () => MaximoEngine[op === "export" ? "search" : op](args)); // an export is not cancelled by typing
  };
}
if (typeof module !== "undefined") module.exports = MaximoEngine;
