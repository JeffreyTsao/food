// recipes.js — the Recipes tab of the PFC app (index.html). Loaded after foods_config.js, which shares its helpers as window.PFC.
//
// Two kinds of recipes:
//   * Recipes from the Hugging Face dataset datahiveai/recipes-with-nutrition (CC BY-NC 4.0), prepared by
//     "npm run recipes" (update-foods.mjs --recipes) and served from Cloudflare like the food data:
//       r/picks.json   low-carb picks for the first screen
//       r/s/<key>.json search pieces (short rows), r/d/<n>.json full recipes (manifest.recipes.bucket per file)
//     Each one says whether its PFC is confirmed: its ingredients, matched to foods in this app, add up to the nutrition the recipe states.
//   * Recipes people add in the app (Google sign-in): Firestore collection "recipes", photos in "recipe_photos"
//     (one document per photo, shrunk in the browser, so no paid Firebase Storage is needed).
(function () {
'use strict';
const P = window.PFC;
if (!P || !document.getElementById('tab-recipes')) return;
const $ = id => document.getElementById(id);
const { esc, num } = P;
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const r1 = v => Math.round(v * 10) / 10;
const fmt = v => { const x = Math.abs(v) >= 100 ? Math.round(v) : r1(v); return x.toLocaleString(); };
const safeUrl = u => /^https?:\/\/[^\s"'<>]+$/i.test(String(u || '').trim()) ? String(u).trim() : '';
const safeImg = u => /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(u || '') ? u : '';
const hostOf = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (_) { return ''; } };
const col = name => P.pfcCol(name);   // artifacts/<appId>/public/data/pfc/app/<name>
const STOP = new Set(['and', 'with', 'without', 'or', 'of', 'in', 'the', 'to', 'from', 'for', 'made', 'added', 'not', 'no', 'oz', 'fl', 'ns', 'nfs']);
const MAX_PHOTOS = 6, MAX_INGREDIENTS = 100, MAX_STEPS = 100, MAX_EQUIPMENT = 50;

// carbs as % of calories (total carbs), the same check as the other tabs
function split(p, f, c) {
  const kcal = p * 4 + f * 9 + c * 4;
  const pct = v => kcal ? v / kcal * 100 : 0;
  return { kcal, pp: pct(p * 4), fp: pct(f * 9), cp: pct(c * 4) };
}
const zoneOf = cp => P.carbZone(cp);

// =====================================================================
// Data: dataset recipes (Cloudflare)
// =====================================================================
const ds = { info: undefined, picks: null, searches: new Map() };
async function dsInfo() {
  if (ds.info !== undefined) return ds.info;
  if (!P.foodApi.on) return (ds.info = null);
  try {
    let m = await P.foodApi.manifest();
    // this browser may have saved the food data list before the recipes were uploaded: check Cloudflare once
    if (!m.recipes && P.foodApi.refresh) m = await P.foodApi.refresh();
    ds.info = m.recipes || null;
  } catch (err) { P.dbg({ source: 'Recipes', error: err.message }); ds.info = undefined; throw err; }
  return ds.info;
}
const imgOf = (info, im) => !im ? '' : /^https?:\/\//.test(im) ? im : info && info.imgBase ? info.imgBase + im : '';
function keysFor(tok, sp) {
  let k = tok.slice(0, 2);
  while (sp[k] != null && tok.length > k.length) k = tok.slice(0, k.length + 1);
  if (sp[k] == null) return [k];
  const out = [k];
  for (const ch of sp[k]) { if (out.length >= 4) break; out.push(k + ch); }
  return out;
}
async function dsSearch(q) {
  const info = await dsInfo();
  if (!info) return [];
  const words = norm(q).split(/[^a-z0-9]+/).filter(Boolean);
  const key = words.join(' ');
  if (!ds.searches.has(key)) {
    const p = (async () => {
      const toks = words.filter(t => t.length >= 2 && !STOP.has(t));
      if (!toks.length) return [];
      const big = info.big || {}, cost = keys => keys.reduce((s, k) => s + (big[k] || 1000), 0);
      const pick = toks.map(t => ({ t, keys: keysFor(t, info.split || {}) })).sort((a, b) => cost(a.keys) - cost(b.keys) || b.t.length - a.t.length)[0];
      const parts = await Promise.all(pick.keys.map(k => P.foodApi.get(`r/s/${k}.json`)));
      const seen = new Set(), out = [];
      for (const r of parts.flat()) {
        if (!r || seen.has(r.i)) continue;
        seen.add(r.i);
        const name = norm(r.n), hay = name + ' ' + norm(r.h || '');
        if (!words.every(w => hay.includes(w))) continue;
        out.push({ ...r, rank: words.every(w => name.includes(w)) ? 0 : 1 });
      }
      return out;
    })();
    ds.searches.set(key, p);
    p.catch(() => ds.searches.delete(key));
  }
  return ds.searches.get(key);
}
async function dsKeto() {
  if (!ds.keto) { ds.keto = (async () => { const info = await dsInfo(); return info && info.keto ? ((await P.foodApi.get('r/keto.json')) || []).map(r => fromShort(info, r)) : []; })(); ds.keto.catch(() => { ds.keto = null; }); }
  return ds.keto;
}
async function dsPicks() {
  if (!ds.picks) { ds.picks = (async () => (await dsInfo()) ? (await P.foodApi.get('r/picks.json')) || [] : [])(); ds.picks.catch(() => { ds.picks = null; }); }
  return ds.picks;
}
// for "PFC not confirmed" with no search: the picks are all confirmed, so look through the first few recipe files instead
async function dsBrowse() {
  if (!ds.browse) {
    ds.browse = (async () => {
      const info = await dsInfo();
      if (!info) return [];
      const n = Math.min(8, Math.ceil(info.count / info.bucket));
      const lists = await Promise.all(Array.from({ length: n }, (_, i) => P.foodApi.get(`r/d/${i}.json`).catch(() => [])));
      return lists.flat().filter(Boolean).map(r => fromFull(info, r));
    })();
    ds.browse.catch(() => { ds.browse = null; });
  }
  return ds.browse;
}
// recipes whose ingredient weights were corrected show the ingredient total (their own numbers came from the wrong weights)
const nutOf = r => r.fx ? r.cm : r.st;
function fromFull(info, r) {
  const sv = r.sv || 1;
  return { key: String(r.id), kind: 'd', id: r.id, kt: !!r.kt, n: r.n, s: r.src, img: imgOf(info, r.img), sv, p: nutOf(r).p / sv, f: nutOf(r).f / sv, c: nutOf(r).c / sv, fb: (nutOf(r).fb || 0) / sv, v: r.v, rank: 0, al: (alcoholOf(r) || {}).kind || null };
}
async function dsRecipe(id) {
  const info = await dsInfo();
  if (!info) return null;
  const list = await P.foodApi.get(`r/d/${Math.floor(id / info.bucket)}.json`);
  return (list || []).find(r => r.id === id) || null;
}

// =====================================================================
// Data: recipes added in the app (Firestore)
// =====================================================================
let community = null, communityErr = null;
async function loadCommunity(force = false) {
  if (community && !force) return community;
  await P.store.ready;
  const fs = P.store.fs;
  const snap = await fs.getDocs(fs.query(col('recipes'), fs.orderBy('createdAt', 'desc'), fs.limit(500)));
  community = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  return community;
}
// totals of a recipe added in the app, from its ingredient rows (each row keeps a copy of its food's values)
function rowMacros(row) {
  const fd = row.food;
  if (!fd) return { p: 0, f: 0, c: 0, fb: 0 };
  const k = fd.so ? num(row.q) : num(row.g) / 100;
  return { p: num(fd.p) * k, f: num(fd.f) * k, c: num(fd.c) * k, fb: Math.min(num(fd.fb), num(fd.c)) * k };
}
function sumRows(rows) {
  const t = { p: 0, f: 0, c: 0, fb: 0 };
  for (const r of rows || []) { const m = rowMacros(r); t.p += m.p; t.f += m.f; t.c += m.c; t.fb += m.fb; }
  return t;
}
// =====================================================================
// Admin fixes: one Firestore document, overrides/recipes, map r: recipe key -> {hide, ing, tot, by, at}.
// They live apart from the recipe data, so "npm run recipes" never undoes them (recipe ids stay the same between updates).
//   hide: true            removed: not shown to anyone (admins can list and restore them)
//   ing: {"<i>": {t, g, food: {ref, n, p, f, c, fb} per 100 g} | {t, g, none: true}}   ingredient i remapped, typed in or not counted
//        {"+<n>": {t, g, food}}                                                         an ingredient the recipe data left out
//   tot: {p, f, c, fb}    whole-recipe totals after the fixes (so lists can show them without loading the recipe)
// =====================================================================
const fixes = { map: null, p: null };
function fixesRef() { return P.store.fs.doc(col('overrides'), 'recipes'); }
async function loadFixes(force = false) {
  if (fixes.map && !force) return fixes.map;
  if (!fixes.p || force) fixes.p = (async () => {
    await P.store.ready;
    try { const s = await P.store.fs.getDoc(fixesRef()); fixes.map = (s.exists() && s.data().r) || {}; }
    catch (err) { console.warn('recipe fixes not loaded', err); fixes.map = fixes.map || {}; }
    return fixes.map;
  })();
  return fixes.p;
}
const fixOf = key => (fixes.map && fixes.map[key]) || null;
const isHidden = key => !!(fixOf(key) || {}).hide;
const hasIngFix = f => !!f && !!f.ing && Object.keys(f.ing).length > 0;
// the recipe with its fixes applied: changed ingredient rows, added rows, and totals worked out from the ingredients
function applyFix(r, f) {
  if (!hasIngFix(f)) return r;
  const ing = r.ing.map(it => ({ ...it }));
  const used = new Set();
  for (const [k, v] of Object.entries(f.ing)) {
    if (k[0] === '+') continue;
    // the row is found by its number, or by its text if the recipe data changed order
    let i = +k;
    if (!ing[i] || (v.t && ing[i].t !== v.t)) i = ing.findIndex((it, j) => !used.has(j) && it.t === v.t);
    if (i < 0) continue;
    used.add(i);
    ing[i] = fixedRow(ing[i].t, v);
  }
  for (const [k, v] of Object.entries(f.ing)) if (k[0] === '+') ing.push({ ...fixedRow(v.t, v), add: true });
  const cm = { p: 0, f: 0, c: 0, fb: 0 };
  for (const it of ing) if (it.m) { const k = num(it.g) / 100; cm.p += num(it.p) * k; cm.f += num(it.f) * k; cm.c += num(it.c) * k; cm.fb += Math.min(num(it.fb), num(it.c)) * k; }
  cm.k = cm.p * 4 + cm.f * 9 + cm.c * 4;
  const miss = (r.miss || []).filter(t => !Object.values(f.ing).some(v => v.t === t));
  return { ...r, ing, cm, fx: 1, v: 'fixed', miss, fixed: true };
}
function fixedRow(t, v) {
  const g = num(v.g);
  if (v.none) return { t, g, m: 'Not counted', r: 'none', p: 0, f: 0, c: 0, fb: 0, fix: true };
  const fd = v.food || {};
  return { t, g, m: fd.n || 'Entered by hand', r: fd.ref || 'manual', p: num(fd.p), f: num(fd.f), c: num(fd.c), fb: num(fd.fb), w: fd.w || null, s: fd.s || null, fix: true };
}
// list cards: fixed recipes show the fixed totals
function withFix(x) {
  const f = fixOf(x.key);
  if (!f || x.kind === 'c' || !hasIngFix(f) || !f.tot) return x;
  const sv = x.sv || 1;
  return { ...x, p: f.tot.p / sv, f: f.tot.f / sv, c: f.tot.c / sv, fb: (f.tot.fb || 0) / sv, v: 'fixed' };
}
async function saveFix(key, entry) {
  await P.store.ready;
  const fs = P.store.fs, u = P.store.user;
  if (!P.isAdmin(u)) throw new Error('Only an admin can change recipes.');
  const keep = entry && (entry.hide || hasIngFix(entry));
  const val = keep ? { ...entry, by: { uid: u.uid, name: P.userName(u) }, at: Date.now() } : null;
  try {
    if (val) await fs.updateDoc(fixesRef(), new fs.FieldPath('r', key), val);
    else await fs.updateDoc(fixesRef(), new fs.FieldPath('r', key), fs.deleteField());
  } catch (err) {
    if (!/not.found|no document/i.test(err.code + ' ' + err.message) || !val) throw err;
    await fs.setDoc(fixesRef(), { r: { [key]: val } }, { merge: true });
  }
  fixes.map = { ...(fixes.map || {}) };
  if (val) fixes.map[key] = val; else delete fixes.map[key];
}

// =====================================================================
// Likes and dislikes: recipe_likes/<recipe>__<uid> {uid, recipe, v: 1 like | -1 dislike} (one per person)
// + recipe_like_counts/<recipe> {n: likes, d: dislikes}, changed together in one transaction
// =====================================================================
const likes = { counts: null, mine: null, uid: null, top: null };
async function loadLikeCounts(force = false) {
  if (likes.counts && !force) return likes.counts;
  await P.store.ready;
  const fs = P.store.fs;
  const snap = await fs.getDocs(fs.query(col('recipe_like_counts'), fs.limit(5000)));
  likes.counts = new Map(snap.docs.map(d => [d.id, { n: d.data().n || 0, d: d.data().d || 0 }]));
  return likes.counts;
}
async function loadMyLikes() {
  await P.store.ready;
  const u = P.store.user;
  if (!u) { likes.mine = new Map(); likes.uid = null; return likes.mine; }
  if (likes.mine && likes.uid === u.uid) return likes.mine;
  const fs = P.store.fs;
  const snap = await fs.getDocs(fs.query(col('recipe_likes'), fs.where('uid', '==', u.uid), fs.limit(5000)));
  likes.mine = new Map(snap.docs.map(d => [d.data().recipe, d.data().v === -1 ? -1 : 1]));
  likes.uid = u.uid;
  return likes.mine;
}
const voteCounts = key => (likes.counts && likes.counts.get(key)) || { n: 0, d: 0 };
const likeCount = key => voteCounts(key).n;
const dislikeCount = key => voteCounts(key).d;
const likeScore = key => { const c = voteCounts(key); return c.n - c.d; };
const myVote = key => (likes.mine && likes.uid && likes.mine.get(key)) || 0;
const iLike = key => myVote(key) === 1;
// want: 1 like, -1 dislike; tapping the one already chosen takes it back
async function vote(key, want) {
  const u = await P.requireUser();
  if (!u) return false;
  await loadMyLikes();
  const fs = P.store.fs;
  const lref = fs.doc(col('recipe_likes'), key + '__' + u.uid), cref = fs.doc(col('recipe_like_counts'), key);
  const res = await fs.runTransaction(P.store.db, async tx => {
    const [l, c] = [await tx.get(lref), await tx.get(cref)];
    const was = l.exists() ? (l.data().v === -1 ? -1 : 1) : 0, now = was === want ? 0 : want;
    const cd = c.exists() ? c.data() : {};
    const n = Math.max(0, (cd.n || 0) + (now === 1) - (was === 1)), d = Math.max(0, (cd.d || 0) + (now === -1) - (was === -1));
    if (!now) tx.delete(lref);
    else if (!was) tx.set(lref, { uid: u.uid, recipe: key, v: now, at: fs.serverTimestamp() });
    else tx.update(lref, { v: now, at: fs.serverTimestamp() });
    tx.set(cref, { n, d });
    return { now, n, d };
  });
  if (res.now) likes.mine.set(key, res.now); else likes.mine.delete(key);
  if (!likes.counts) likes.counts = new Map();
  likes.counts.set(key, { n: res.n, d: res.d });
  return true;
}
const HEART = on => on ? '♥' : '♡';
const THUMB_DOWN = '<svg class="rx-thumb" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 14V2"/><path d="M9 18.1 10 14H4.2a2 2 0 0 1-1.9-2.5l2.3-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.8a2 2 0 0 0-1.8 1.1L12 22a3.1 3.1 0 0 1-3-3.9z"/></svg>';

// alcohol words in a recipe (dataset record or community doc): from its name and each ingredient's text and matched food
// alcohol in a recipe: { kind: 'drink' | 'dish' (made with alcohol, often cooked) | 'trace', words } or null
const AL_KINDS = { 1: 'drink', 2: 'dish', 3: 'trace' };
function alcoholOf(x) {
  const texts = x.ing ? [x.n, ...x.ing.flatMap(it => [it.t, it.m])] : [x.name, ...(x.ingredients || []).flatMap(r => [r.t, r.food && r.food.n])];
  const infos = texts.map(t => t && P.alcoholInfo(t)).filter(Boolean);
  if (!infos.length) return null;
  const full = infos.filter(a => !a.trace);
  const words = [...new Set((full.length ? full : infos).map(a => a.w))];
  if (!full.length) return { kind: 'trace', words };
  return { kind: /drink|cocktail|beverage/i.test((x.dt || []).join(' ')) ? 'drink' : 'dish', words };
}
const alcOfShort = r => AL_KINDS[r.al] || (r.al ? 'drink' : null);
function ingAlcTag(...texts) {
  const a = texts.map(t => t && P.alcoholInfo(t)).find(Boolean);
  return a ? P.alcBadge(a.trace ? 'trace' : 'drink') : '';
}
const alcWarn = a => a ? P.alcLine(a.kind, a.words) : '';

// one shape for cards and the detail view
function fromCommunity(d) {
  const t = sumRows(d.ingredients), sv = Math.max(1, num(d.servings) || 1);
  return { key: 'c-' + d.id, kind: 'c', doc: d, kt: (t.c - t.fb) / sv <= 7, al: (alcoholOf(d) || {}).kind || null, n: d.name, s: d.createdBy ? `Added by ${d.createdBy.name}` : 'Added in the app', img: safeImg(d.thumb),
    sv, p: t.p / sv, f: t.f / sv, c: t.c / sv, fb: t.fb / sv, v: null, time: num(d.timeMin) };
}
function fromShort(info, r) {
  return { key: String(r.i), kind: 'd', id: r.i, kt: !!r.kt, n: r.n, s: r.s, img: imgOf(info, r.im), sv: r.sv, p: r.p, f: r.f, c: r.c, fb: r.fb, v: r.v, rank: r.rank, al: alcOfShort(r) || (P.alcoholInfo(r.n) ? (P.alcoholInfo(r.n).trace ? 'trace' : 'dish') : null) };
}

// =====================================================================
// List
// =====================================================================
// PFC confirmed is on by default; "not confirmed" (for checking the matcher) is the opposite, and turning one on turns the other off
// carbs filter: 'mod' = low to moderate (guideline + 10 points, the map's yellow zone) by default, 'low' = within the guideline, 'any'
const ui = { alc: 'trace', q: '', carbs: 'mod', onlyOk: true, onlyNotOk: false, sort: 'likes', source: '', seq: 0, timer: null, shown: 60 };
const VERIFY = {
  ok: ['ok', '✓', 'PFC confirmed', 'The ingredients, matched to foods in this app, add up to about the nutrition the recipe states.'],
  check: ['check', '!', 'PFC not confirmed', 'The ingredients add up to notably different protein, fat or carbs than the recipe states.'],
  partial: ['partial', '?', 'PFC partly checked', 'Some ingredients matched no food in this app, so the recipe could only be partly checked.'],
  fixed: ['ok', '✓', 'PFC confirmed (fixed)', 'An admin checked and fixed this recipe’s ingredients. The numbers are the total of its ingredients.'],
};
function card(x) {
  const s = split(x.p, x.f, x.c), z = zoneOf(s.cp);
  const ver = x.v && VERIFY[x.v];
  return `<button class="rx-card" type="button" data-open="${esc(x.key)}">
    <span class="rx-img">${x.img ? `<img src="${esc(x.img)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}<span class="rx-ph" aria-hidden="true">🍽</span></span>
    <span class="rx-body">
      <span class="rx-name">${esc(x.n)}${x.al ? P.alcBadge(x.al) : ''}</span>
      <span class="rx-src">${esc(x.s || '')}</span>
      <span class="rx-line"><span class="pill ${z}">${Math.round(s.cp)}% carbs</span>${x.kt ? '<span class="rx-keto" title="Keto-Friendly: 7 g net carbs or less per serving">Keto</span>' : ''}<span class="rx-kcal">${Math.round(s.kcal)} kcal</span>${likeCount(x.key) || dislikeCount(x.key) || myVote(x.key) ? `<span class="rx-likes${iLike(x.key) ? ' on' : ''}" title="Likes">${HEART(iLike(x.key))} ${likeCount(x.key)}</span>` : ''}${dislikeCount(x.key) ? `<span class="rx-likes rx-dis${myVote(x.key) === -1 ? ' on' : ''}" title="Dislikes">${THUMB_DOWN} ${dislikeCount(x.key)}</span>` : ''}</span>
      <span class="rx-macros">P ${fmt(x.p)} g <i>${Math.round(s.pp)}%</i> · F ${fmt(x.f)} g <i>${Math.round(s.fp)}%</i> · C ${fmt(x.c)} g <i>${Math.round(s.cp)}%</i> <small>per serving</small></span>
      ${ver ? `<span class="rx-ver ${ver[0]}" title="${esc(ver[3])}">${ver[1]} ${ver[2]}</span>` : x.kind === 'c' ? '<span class="rx-ver mine">Community recipe</span>' : ''}
    </span></button>`;
}
function filterRows(list) {
  const G = P.guideline().pct;
  const max = ui.carbs === 'low' ? G : ui.carbs === 'mod' ? G + 10 : Infinity;
  // alcohol: 'none' = no alcohol at all, 'trace' = none or a trace (extracts, non-alcoholic drinks), 'cooked' = also dishes cooked with it
  const alcOk = x => ui.alc === 'any' || !x.al || (x.al === 'trace' && ui.alc !== 'none') || (x.al === 'dish' && ui.alc === 'cooked');
  return list.filter(x => alcOk(x) && split(x.p, x.f, x.c).cp <= max && (ui.carbs !== 'keto' || x.kt) && (!ui.onlyOk || x.kind === 'c' || x.v === 'ok' || x.v === 'fixed')
    && (!ui.onlyNotOk || (x.kind !== 'c' && x.v !== 'ok' && x.v !== 'fixed'))
    && (!ui.source || (ui.source === COMMUNITY ? x.kind === 'c' : x.kind !== 'c' && x.s === ui.source)));
}
const COMMUNITY = '__community';
const kcalOf = x => split(x.p, x.f, x.c).kcal;
// Sort menu; "match" keeps each list's own order (search: name matches first; picks: as chosen)
const SORTS = {
  match: null,
  likes: (a, b) => likeScore(b.key) - likeScore(a.key) || likeCount(b.key) - likeCount(a.key),
  kcalUp: (a, b) => kcalOf(a) - kcalOf(b),
  kcalDown: (a, b) => kcalOf(b) - kcalOf(a),
  carbs: (a, b) => split(a.p, a.f, a.c).cp - split(b.p, b.f, b.c).cp,
};
function sorted(list) {
  const f = SORTS[ui.sort];
  return f ? list.map((x, i) => [x, i]).sort((a, b) => f(a[0], b[0]) || a[1] - b[1]).map(a => a[0]) : list;
}
// Source menu: the sources in the recipe collection (from the upload) plus any seen in results, most recipes first
const seenSources = new Map();
function renderSources(info, items) {
  for (const x of items) if (x.kind !== 'c' && x.s && !seenSources.has(x.s)) seenSources.set(x.s, 0);
  for (const [n, c] of (info && info.sources) || []) seenSources.set(n, c);
  const sel = $('rxSource'), names = [...seenSources.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(e => e[0]);
  if (ui.source && ui.source !== COMMUNITY && !names.includes(ui.source)) names.unshift(ui.source);
  const html = `<option value="">All sources</option><option value="${COMMUNITY}">Community recipes</option>` + names.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
  if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; }
  sel.value = ui.source;
}
function section(title, items, more = '', note = '') {
  return `<section class="rx-section"><h2 class="rx-h">${title}</h2>${note}${items.length ? `<div class="rx-grid">${items.map(card).join('')}</div>` : ''}${more}</section>`;
}
function carbLabels() {
  const G = P.guideline().pct, sel = $('rxCarbs');
  const t = { mod: `Low to moderate carbs (${G + 10}% or under)`, low: `Low carbs (${G}% or under)`, keto: 'Keto (7 g net carbs or less per serving)', any: 'Any carbs' };
  for (const o of sel.options) o.textContent = t[o.value];
}
// one list: community recipes, liked recipes and the picks (no search) or the search results, all filtered and sorted together
async function renderList() {
  const box = $('rxList'), seq = ++ui.seq, q = ui.q.trim();
  carbLabels();
  let info = null, infoErr = null;
  try { info = await dsInfo(); } catch (err) { infoErr = err; }
  let comm = [];
  try { comm = (await loadCommunity()).map(fromCommunity); communityErr = null; } catch (err) { communityErr = err; }
  try { await Promise.all([loadLikeCounts(), loadMyLikes()]); } catch (err) { P.dbg({ source: 'Recipe likes', error: err.message }); }
  await loadFixes();
  if (seq !== ui.seq) return;
  if (ui.removed) { await renderRemoved(box, seq, info, q); return; }
  const qn = norm(q), words = qn.split(/\s+/).filter(Boolean);
  const commHit = ui.onlyNotOk || (ui.source && ui.source !== COMMUNITY) ? [] : q ? comm.filter(x => words.every(w => norm(x.n + ' ' + (x.doc.notes || '') + ' ' + (x.doc.ingredients || []).map(r => r.food ? r.food.n : r.t).join(' ')).includes(w))) : comm;
  const commNote = communityErr ? `<p class="rx-note err">Community recipes could not be loaded: ${esc(communityErr.message)}</p>` : '';
  const filtersOn = ui.alc !== 'any' || ui.carbs !== 'any' || ui.onlyOk || ui.onlyNotOk || ui.source;
  const more = n => n > ui.shown ? '<button class="btn rx-more" type="button" data-more="1">Show more</button>' : '';
  let rows = [], title = 'Recipes', note = '', empty = '';
  if (!info || ui.source === COMMUNITY) {
    rows = commHit;
    if (info) renderSources(info, []);
    else note = datasetMissing(infoErr);
    empty = `<p class="rx-note">${q ? `No recipe matches “${esc(q)}”${filtersOn ? ' with these filters' : ''}.` : 'No community recipes yet with these filters.'}</p>`;
  } else {
    box.innerHTML = `<p class="rx-note">${q ? 'Searching…' : 'Loading recipes…'}</p>`;
    let ds = [];
    try {
      if (q) ds = (await dsSearch(q)).map(r => fromShort(info, r)).sort((a, b) => a.rank - b.rank || a.n.localeCompare(b.n));
      else {
        const [picks, liked] = await Promise.all([ui.carbs === 'keto' ? dsKeto() : ui.onlyNotOk ? dsBrowse() : dsPicks().then(l => l.map(r => fromShort(info, r))), ui.onlyNotOk ? [] : mostLiked(info)]);
        ds = [...liked.filter(x => x.kind !== 'c'), ...picks];
      }
    } catch (err) { if (seq === ui.seq) box.innerHTML = commNote + `<p class="rx-note err">${q ? 'Search failed' : 'Recipes could not be loaded'}: ${esc(err.message)}</p>`; return; }
    if (seq !== ui.seq) return;
    renderSources(info, ds);
    const seen = new Set();
    rows = [...commHit, ...ds].filter(x => !seen.has(x.key) && seen.add(x.key));
    if (q) title = 'Recipes (%n)';
    else if (ui.onlyNotOk) { title = 'PFC not confirmed'; note = '<p class="rx-note">A sample of recipes whose ingredients don’t add up to the stated protein, fat or carbs, or that could only be partly checked. Search above to find more.</p>'; }
    else if (ui.carbs === 'keto') note = `<p class="rx-note">${(info.keto || 0).toLocaleString()} recipes the collection labels Keto-Friendly (7 g net carbs or less per serving). Search above to find more of them.</p>`;
    else note = `<p class="rx-note">${info.count.toLocaleString()} recipes from the web, each checked against its ingredients. Search above to find any of them.</p>`;
    empty = `<p class="rx-note">${q ? `No recipe matches “${esc(q)}”${filtersOn ? ' with these filters' : ''}.` : 'No recipes with these filters.'}</p>`;
  }
  const shown = sorted(filterRows(rows.filter(x => !isHidden(x.key)).map(withFix)));
  box.innerHTML = commNote + section(title.replace('%n', shown.length.toLocaleString()), shown.slice(0, ui.shown), more(shown.length), shown.length ? note : empty + note);
}
// admins: the removed recipes, to look at or restore
async function renderRemoved(box, seq, info, q) {
  const keys = Object.entries(fixes.map || {}).filter(e => e[1].hide).sort((a, b) => num(b[1].at) - num(a[1].at)).map(e => e[0]);
  box.innerHTML = '<p class="rx-note">Loading removed recipes…</p>';
  const items = (await Promise.all(keys.map(async key => {
    if (key.startsWith('c-')) { const d = (community || []).find(r => r.id === key.slice(2)); return d ? fromCommunity(d) : null; }
    if (!info || !/^\d+$/.test(key)) return null;
    try { const r = await dsRecipe(+key); return r ? withFix(fromFull(info, r)) : null; } catch (_) { return null; }
  }))).filter(Boolean).filter(x => !q || norm(x.n).includes(norm(q)));
  if (seq !== ui.seq) return;
  box.innerHTML = section(`Removed recipes (${items.length.toLocaleString()})`, items, '', items.length
    ? '<p class="rx-note">Nobody else sees these. Open one to restore it.</p>' : '<p class="rx-note">No recipes have been removed.</p>');
}
// the most-liked recipes (up to 60), loaded from their recipe files; community ones come from the loaded list
async function mostLiked(info) {
  const top = [...(likes.counts || new Map()).entries()].filter(e => e[1].n > e[1].d).sort((a, b) => (b[1].n - b[1].d) - (a[1].n - a[1].d)).slice(0, 60);
  const out = await Promise.all(top.map(async ([key]) => {
    if (key.startsWith('c-')) { const d = (community || []).find(r => r.id === key.slice(2)); return d ? fromCommunity(d) : null; }
    if (!info || !/^\d+$/.test(key)) return null;
    try { const r = await dsRecipe(+key); return r ? fromFull(info, r) : null; } catch (_) { return null; }
  }));
  return out.filter(Boolean);
}
function datasetMissing(err) {
  if (err) return `<p class="rx-note err">Recipes could not be loaded: ${esc(err.message)}</p>`;
  return `<p class="rx-note">The recipe collection isn’t uploaded yet${P.foodApi.on ? ' (run <code>npm run recipes</code>)' : ' (it needs the Cloudflare food data address in foods_config.js)'}.</p>`;
}
$('rxSearch').addEventListener('input', () => {
  clearTimeout(ui.timer);
  ui.timer = setTimeout(() => { ui.q = $('rxSearch').value; ui.shown = 60; renderList(); }, 300);
});
$('rxSearchClear').addEventListener('click', () => { $('rxSearch').value = ''; ui.q = ''; ui.shown = 60; renderList(); $('rxSearch').focus(); });
$('rxCarbs').addEventListener('change', () => { ui.carbs = $('rxCarbs').value; ui.shown = 60; renderList(); });
// PFC check menu: admins only (to look at recipes the check flagged); everyone else always sees PFC-confirmed recipes
function setPfc(v) { ui.onlyOk = v === 'ok'; ui.onlyNotOk = v === 'not'; ui.removed = v === 'removed'; }
$('rxPfc').addEventListener('change', () => { setPfc($('rxPfc').value); ui.shown = 60; renderList(); });
function renderAdminControls() {
  const admin = P.isAdmin(P.store.user);
  $('rxPfcWrap').classList.toggle('hidden', !admin);
  if (!admin) { $('rxPfc').value = 'ok'; setPfc('ok'); }
  $('rxAdd').classList.toggle('hidden', !P.store.user);
}
$('rxAlc').addEventListener('change', () => { ui.alc = $('rxAlc').value; ui.shown = 60; renderList(); });
$('rxSort').addEventListener('change', () => { ui.sort = $('rxSort').value; ui.shown = 60; renderList(); });
$('rxSource').addEventListener('change', () => { ui.source = $('rxSource').value; ui.shown = 60; renderList(); });
$('rxList').addEventListener('click', e => {
  const more = e.target.closest('[data-more]');
  if (more) { ui.shown += 60; renderList(); return; }
  const b = e.target.closest('[data-open]');
  if (b) openRecipe(b.dataset.open, true);
});

// =====================================================================
// Detail
// =====================================================================
const sheet = $('recipeSheet');
let current = null, pushedDetail = false;
function setHash(h, push) { try { history[push ? 'pushState' : 'replaceState'](null, '', h); } catch (_) {} }
async function openRecipe(key, push) {
  if (push) {
    // already showing a recipe address (e.g. back from the editor): replace it, so Back still returns to the list
    const inDetail = /^#recipes?\//i.test(location.hash);
    setHash('#recipes/' + key, !inDetail);
    if (!inDetail) pushedDetail = true;
  }
  sheet.classList.remove('hidden');
  document.body.classList.add('sheet-open');
  fixUi.key = fixUi.i = null;
  $('rxDetail').innerHTML = '<p class="rx-note">Loading…</p>';
  $('rxDetailTitle').textContent = 'Recipe';
  try {
    let x;
    if (key.startsWith('c-')) {
      const id = key.slice(2);
      let d = community && community.find(r => r.id === id);
      if (!d) { await P.store.ready; const s = await P.store.fs.getDoc(P.store.fs.doc(col('recipes'), id)); d = s.exists() ? { id: s.id, ...s.data() } : null; }
      x = d && { kind: 'c', key, doc: d };
    } else {
      const r = await dsRecipe(+key);
      x = r && { kind: 'd', key, r, info: await dsInfo() };
    }
    await loadFixes();
    if (x && isHidden(key) && !P.isAdmin(P.store.user)) x = null;
    if (!x) { $('rxDetail').innerHTML = '<p class="rx-note err">This recipe wasn’t found. It may have been removed.</p>'; return; }
    current = x;
    renderDetail();
  } catch (err) { console.error(err); $('rxDetail').innerHTML = `<p class="rx-note err">Could not load the recipe: ${esc(err.message)}</p>`; }
}
function closeRecipe(fromHistory = false) {
  sheet.classList.add('hidden');
  document.body.classList.remove('sheet-open');
  current = null;
  if (!fromHistory) {
    if (pushedDetail) { pushedDetail = false; try { history.back(); } catch (_) {} }
    else setHash('#recipes', false);
  }
}
$('rxDetailClose').addEventListener('click', () => closeRecipe());
sheet.addEventListener('click', e => { if (e.target === sheet) closeRecipe(); });

// total or net carbs (carbs minus fiber) in a recipe's chart; the button shows which one is used, like the map's
let netCarbs = false;
function macroBlock(p, f, c, fb, sv) {
  const cTotal = c;
  if (netCarbs) c = Math.max(0, c - (fb || 0));
  const s = split(p, f, c), [z, html] = P.statusHtml(s.cp);
  return `<div class="rx-macro-card">
    <canvas class="donut" id="rxDonut" width="132" height="132"></canvas>
    <div class="legend-col">
      <div class="legend">
        <div class="legend-item"><span class="swatch protein"></span><span class="legend-label">Protein</span><span class="legend-value">${fmt(p)} g · ${s.pp.toFixed(0)}%</span></div>
        <div class="legend-item"><span class="swatch fat"></span><span class="legend-label">Fat</span><span class="legend-value">${fmt(f)} g · ${s.fp.toFixed(0)}%</span></div>
        <div class="legend-item"><span class="swatch carbs"></span><span class="legend-label">${netCarbs ? 'Net carbs' : 'Carbs'}</span><span class="legend-value">${fmt(c)} g · ${s.cp.toFixed(0)}%</span></div>
      </div>
      <div class="kcal">${Math.round(split(p, f, cTotal).kcal)} kcal per serving${fb ? ` · fiber ${fmt(fb)} g` : ''}${sv > 1 ? ` · serves ${fmt(sv)}` : ''}</div>
      <button class="btn rx-net" type="button" data-act="net" title="Switch between total carbs and net carbs (carbs minus fiber)">${netCarbs ? 'Net carbs' : 'Total carbs'}</button>
    </div>
  </div>
  <div class="status-bar ${z}"><div class="dot"></div><div class="status-text">${html}</div></div>`;
}
function renderDetail() {
  const x = current;
  if (!x) return;
  const u = P.store.user;
  let html = '', perServing;
  const admin = P.isAdmin(u), hidden = isHidden(x.key);
  if (hidden) html += `<p class="rx-note err rx-removed">Removed: nobody else sees this recipe.${admin ? ' <button class="btn" type="button" data-act="restore">Restore</button>' : ''}</p>`;
  if (x.kind === 'd') {
    const r = applyFix(x.r, fixOf(x.key)), sv = r.sv || 1, st = r.st, cm = r.cm;
    const nu = nutOf(r);
    perServing = { p: nu.p / sv, f: nu.f / sv, c: nu.c / sv, fb: (nu.fb || 0) / sv };
    $('rxDetailTitle').textContent = r.n;
    const img = imgOf(x.info, r.img);
    const src = safeUrl(r.u);
    html += img ? `<img class="rx-hero" src="${esc(img)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : '';
    html += alcWarn(alcoholOf(r));
    if (r.dead) html += `<p class="rx-note err">The recipe’s original page is gone (${esc(r.dead)}), so it no longer appears in search.</p>`;
    html += likeBtn(x.key, stepsBtn(x));
    html += `<p class="rx-meta">${src ? `<a href="${esc(src)}" target="_blank" rel="noopener">${esc(r.src || hostOf(src))} ↗</a>` : esc(r.src || '')}${r.tw ? ` · ${fmt(r.tw)} g in all` : ''}</p>`;
    const tags = [...(r.kt ? ['Keto-Friendly'] : []), ...(r.dl || []), ...(r.cu || []), ...(r.dt || [])];
    if (tags.length) html += `<p class="rx-tags">${tags.map(t => `<span>${esc(t)}</span>`).join('')}</p>`;
    html += macroBlock(perServing.p, perServing.f, perServing.c, perServing.fb, sv);
    // the check: the recipe's own numbers next to the sum of its ingredients
    const ver = VERIFY[r.v] || VERIFY.partial;
    const sa = split(st.p, st.f, st.c), sb = split(cm.p, cm.f, cm.c), PK = { p: 'pp', f: 'fp', c: 'cp' };
    const row = (label, k) => {
      const a = st[k] / sv, b = cm[k] / sv, off = (r.off || []).includes(k);
      const pc = sp => PK[k] ? ` <i>${Math.round(sp[PK[k]])}%</i>` : '';
      return `<tr class="${off ? 'off' : ''}"><th>${label}</th><td>${fmt(a)}${k === 'k' ? '' : ' g'}${pc(sa)}</td><td>${fmt(b)}${k === 'k' ? '' : ' g'}${pc(sb)}</td></tr>`;
    };
    html += `<section class="rx-verify ${ver[0]}">
      <h3><span class="rx-ver ${ver[0]}">${ver[1]} ${ver[2]}</span></h3>
      <p>${esc(ver[3])}${r.v === 'partial' ? ` Matched: ${Math.round((r.cov || 0) * 100)}% of the weight.` : ''}${r.v === 'check' && (r.off || []).length ? ` Differs: ${(r.off || []).map(k => ({ p: 'protein', f: 'fat', c: 'carbs' })[k]).join(', ')}.` : ''}</p>
      ${(r.qc || []).includes('amounts') && r.ing.some(it => it.wq && !it.fix) ? `<p class="rx-qc">⚠ Some ingredient weights in the recipe data don’t fit their written amounts (marked below). The recipe’s own numbers were worked out from those weights, so they can’t be trusted.${r.fx ? ' The numbers above use the corrected weights instead.' : ''}</p>` : ''}
      ${(r.qc || []).includes('matches') && r.ing.some(it => it.mq && !it.fix) ? '<p class="rx-qc">? Some ingredients may be matched to the wrong food (marked below).</p>' : ''}
      ${(r.miss || []).length ? `<p class="rx-qc">⚠ The recipe data leaves out ${r.miss.length === 1 ? 'this line' : 'these lines'}, so the numbers miss ${r.miss.length === 1 ? 'it' : 'them'}: ${r.miss.map(esc).join('; ')}</p>` : ''}
      <table class="rx-vt"><thead><tr><th>Per serving</th><th>Recipe says</th><th>Ingredients total</th></tr></thead>
      <tbody>${row('Protein', 'p')}${row('Fat', 'f')}${row('Carbs', 'c')}${row('Calories', 'k')}</tbody></table>
      ${r.fixed ? `<p class="rx-qc">✓ Fixed by ${esc((fixOf(x.key).by || {}).name || 'an admin')}: the numbers above are the total of the ingredients below.</p>` : ''}
      <p class="rx-small">Allowed difference: 3 g or 25%, whichever is more. Each ingredient’s weight comes from the recipe data; the food it was matched to is shown below.</p>
    </section>`;
    x.shown = r;
    html += `<h3 class="rx-h3">Ingredients</h3><table class="rx-ing"><tbody>${r.ing.map((it, i) => {
      const k = it.g / 100, open = admin && fixUi.key === x.key && fixUi.i === i;
      const link = it.r === 'none' || it.r === 'manual' ? esc(it.m) : foodLink(`d:${i}`, it.m);
      return `<tr class="${it.m ? '' : 'nomatch'}${it.fix ? ' fixed' : ''}"><td>${esc(it.t)}${ingAlcTag(it.t, it.m)}<span class="rx-match">${it.m ? '→ ' + link : 'no matching food in the app'}</span>${it.fix ? `<span class="rx-fixed">✓ ${it.add ? 'Added' : 'Fixed'} by an admin</span>` : ''}${!it.fix && it.mq ? '<span class="rx-wq">? This match may be the wrong food</span>' : ''}${!it.fix && it.wq ? `<span class="rx-wq">⚠ ${it.g0 != null ? `The recipe data says ${fmt(it.g0)} g; ` : 'Weight looks wrong: '}${esc(it.wq)}${it.g0 != null ? ' (used)' : ''}</span>` : ''}${admin ? `<button class="rx-fixbtn" type="button" data-fix="${i}">${open ? 'Close' : 'Fix'}</button>` : ''}</td>
        <td class="num">${fmt(it.g)} g</td><td class="num rx-pfc">${it.m ? `P ${fmt(it.p * k)} · F ${fmt(it.f * k)} · C ${fmt(it.c * k)}` : '—'}</td></tr>${open ? `<tr class="rx-fixrow"><td colspan="3">${fixPanel(it)}</td></tr>` : ''}`;
    }).join('')}${admin ? `<tr class="rx-addrow"><td colspan="3"><button class="rx-fixbtn" type="button" data-fix="add">+ Add a missing ingredient</button>${fixUi.key === x.key && fixUi.i === 'add' ? fixPanel(null) : ''}</td></tr>` : ''}</tbody></table><p class="rx-small">Grams of protein (P), fat (F) and carbs (C) for the whole recipe.</p>`;
    html += `<h3 class="rx-h3">Instructions</h3><p>${src ? `The steps are on the recipe’s own page: <a href="${esc(src)}" target="_blank" rel="noopener">${esc(r.src || hostOf(src))} ↗</a>` : 'This recipe has no instructions.'}</p>`;
    html += `<p class="rx-credit">From the <a href="https://huggingface.co/datasets/datahiveai/recipes-with-nutrition" target="_blank" rel="noopener">recipes-with-nutrition</a> dataset (CC BY-NC 4.0).</p>`;
    html += `<div class="btn-row rx-actions"><button class="btn" type="button" data-act="copy">${u ? 'Copy and edit' : 'Sign in to copy and edit'}</button>${admin && !hidden ? '<button class="btn danger" type="button" data-act="remove">Remove recipe</button>' : ''}</div>`;
  } else {
    const d = x.doc, sv = Math.max(1, num(d.servings) || 1), t = sumRows(d.ingredients);
    perServing = { p: t.p / sv, f: t.f / sv, c: t.c / sv, fb: t.fb / sv };
    $('rxDetailTitle').textContent = d.name;
    html += `<div class="rx-photos" id="rxPhotos">${(d.photos || []).length ? '<p class="rx-note">Loading photos…</p>' : safeImg(d.thumb) ? `<img class="rx-hero" src="${esc(safeImg(d.thumb))}" alt="">` : ''}</div>`;
    const bits = [];
    if (d.createdBy) bits.push(`Added by ${esc(d.createdBy.name)}`);
    if (num(d.timeMin)) bits.push(`⏱ ${timeText(num(d.timeMin))}`);
    bits.push(`Serves ${fmt(sv)}`);
    if (d.basedOn && safeUrl(d.basedOn.u)) bits.push(`adapted from <a href="${esc(safeUrl(d.basedOn.u))}" target="_blank" rel="noopener">${esc(d.basedOn.n || 'the original')} ↗</a>`);
    html += alcWarn(alcoholOf(d));
    html += likeBtn(x.key, stepsBtn(x));
    html += `<p class="rx-meta">${bits.join(' · ')}</p>`;
    html += macroBlock(perServing.p, perServing.f, perServing.c, perServing.fb, sv);
    html += `<h3 class="rx-h3">Ingredients</h3><table class="rx-ing"><tbody>${(d.ingredients || []).map((row, i) => {
      const m = rowMacros(row), fd = row.food;
      const vendor = fd ? fd.v || sourceName(fd.ref) : '';
      return `<tr class="${fd ? '' : 'nomatch'}"><td>${esc(rowText(row))}${ingAlcTag(rowText(row), fd && fd.n)}${fd ? `<span class="rx-match">→ ${foodLink(`c:${i}`, shortName(fd.n) || fd.n)}${vendor ? ' · ' + esc(vendor) : ''}</span>` : '<span class="rx-match">not counted</span>'}</td>
        <td class="num">${row.g ? fmt(row.g) + ' g' : ''}</td><td class="num rx-pfc">${fd ? `P ${fmt(m.p)} · F ${fmt(m.f)} · C ${fmt(m.c)}` : '—'}</td></tr>`;
    }).join('')}</tbody></table><p class="rx-small">Grams of protein (P), fat (F) and carbs (C) for the whole recipe.</p>`;
    if ((d.equipment || []).length) html += `<h3 class="rx-h3">Equipment</h3><ul class="rx-equip">${d.equipment.map(e => {
      const link = safeUrl(e.u);
      return `<li>${link ? `<a href="${esc(link)}" target="_blank" rel="noopener nofollow">${esc(e.n || hostOf(link))} ↗</a>` : esc(e.n)}</li>`;
    }).join('')}</ul>`;
    if ((d.steps || []).length) html += `<h3 class="rx-h3" id="rxStepsHead">Instructions</h3><ol class="rx-steps">${d.steps.map(s => `<li>${esc(s)}</li>`).join('')}</ol>`;
    if (d.notes) html += `<h3 class="rx-h3">Notes</h3><p class="rx-notes">${esc(d.notes)}</p>`;
    const mine = u && (u.uid === (d.createdBy && d.createdBy.uid) || P.isAdmin(u));
    html += `<div class="btn-row rx-actions">
      ${mine ? '<button class="btn" type="button" data-act="edit">Edit</button><button class="btn danger" type="button" data-act="delete">Delete</button>' : `<button class="btn" type="button" data-act="copy">${u ? 'Copy and edit' : 'Sign in to copy and edit'}</button>`}${admin && !hidden && !mine ? '<button class="btn danger" type="button" data-act="remove">Remove recipe</button>' : ''}</div>`;
  }
  html += '<div class="toast hidden" id="rxDetailToast"></div>';
  $('rxDetail').innerHTML = html;
  x.perServing = perServing;
  P.drawDonut($('rxDonut'), (() => { const s = split(perServing.p, perServing.f, netCarbs ? Math.max(0, perServing.c - (perServing.fb || 0)) : perServing.c); return [s.pp, s.fp, s.cp]; })(),
    [P.MACRO.protein, P.MACRO.fat, P.MACRO.carbs], netCarbs ? 'NET CARBS' : 'CARBS', 132);
  if (x.kind === 'c' && (x.doc.photos || []).length) loadPhotos(x);
}
async function loadPhotos(x) {
  const ids = x.doc.photos.slice(0, MAX_PHOTOS);
  try {
    await P.store.ready;
    const snaps = await Promise.all(ids.map(id => P.store.fs.getDoc(P.store.fs.doc(col('recipe_photos'), id)).catch(() => null)));
    if (current !== x) return;
    const imgs = snaps.filter(s => s && s.exists()).map(s => safeImg(s.data().data)).filter(Boolean);
    $('rxPhotos').innerHTML = imgs.length ? `<div class="rx-gallery${imgs.length > 1 ? ' many' : ''}">${imgs.map(src => `<img src="${src}" alt="">`).join('')}</div>` : '';
  } catch (err) { if (current === x) $('rxPhotos').innerHTML = ''; console.warn(err); }
}
const timeText = m => m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ' ' + (m % 60) + ' min' : ''}` : `${m} min`;
function rowText(row) {
  if (!row.food) return row.t || '';
  if (row.t) return row.t;
  const q = num(row.q), name = shortName(row.food.n);
  if (row.u === 'portion') return `${q === 1 ? '' : fmt(q) + ' × '}${row.food.s || 'portion'} ${name}`;
  if (row.u === 'serving') return `${fmt(q)} ${q === 1 ? 'serving' : 'servings'} ${name}`;
  return `${fmt(q)} ${row.u} ${name}`;
}
const shortName = n => P.shownName(n, '').replace(/,\s*(raw|unprepared)$/i, '');

function likeBtn(key, extra = '') {
  const v = myVote(key), n = likeCount(key), d = dislikeCount(key), signed = !!P.store.user;
  return `<p class="rx-likerow">${extra}<button class="rx-like${v === 1 ? ' on' : ''}" type="button" data-act="like" aria-pressed="${v === 1}" title="${signed ? 'Like' : 'Sign in to like'}">${HEART(v === 1)} ${n.toLocaleString()}<span class="rx-vl"> ${v === 1 ? 'Liked' : 'Like'}</span></button>
    <button class="rx-like rx-dis${v === -1 ? ' on' : ''}" type="button" data-act="dislike" aria-pressed="${v === -1}" title="${signed ? 'Dislike' : 'Sign in to dislike'}">${THUMB_DOWN} ${d.toLocaleString()}<span class="rx-vl"> ${v === -1 ? 'Disliked' : 'Dislike'}</span></button>
    ${signed ? '' : '<span class="rx-likecount">Sign in to like or dislike</span>'}</p>`;
}
const foodLink = (id, name) => `<a class="rx-foodlink" href="#map" data-map="${id}" title="See this food on the Food map">${esc(name)}</a>`;
const BOOK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z"/><path d="M4 20.5A2.5 2.5 0 0 0 6.5 23H20v-5"/><path d="M8 7h8M8 11h6"/></svg>';
// dataset recipes: the steps are on the source page; community recipes: jump to their Instructions section
function stepsBtn(x) {
  if (x.kind === 'd') { const u = safeUrl(x.r.u); return u ? `<a class="rx-steps-btn" href="${esc(u)}" target="_blank" rel="noopener">${BOOK}Instructions ↗</a>` : ''; }
  return (x.doc.steps || []).length ? `<button class="rx-steps-btn" type="button" data-act="steps">${BOOK}Instructions</button>` : '';
}
$('rxDetail').addEventListener('click', async e => {
  if ((e.target.closest('[data-fix], [data-fx], [data-fxk]')) && await onFix(e)) return;
  const mb = e.target.closest('[data-map]');
  if (mb) e.preventDefault();
  if (mb && current) {
    const [kind, i] = mb.dataset.map.split(':'), x = current;
    let fd = null;
    if (kind === 'd' && x.kind === 'd') { const it = x.r.ing[+i]; if (it && it.m) fd = { ref: it.r, n: it.m, p: it.p, f: it.f, c: it.c, fb: it.fb || 0, w: it.w || null, s: it.s || null, so: false }; }
    if (kind === 'c' && x.kind === 'c') { const row = (x.doc.ingredients || [])[+i]; if (row && row.food) fd = row.food; }
    if (!fd) return;
    closeRecipe(true);          // Back returns to this recipe (its address stays in the history)
    try { await P.showFoodOnMap(fd); } catch (err) { console.error(err); }
    return;
  }
  const b = e.target.closest('[data-act]');
  if (!b || !current) return;
  const x = current, act = b.dataset.act;
  if (act === 'net') { netCarbs = !netCarbs; renderDetail(); return; }
  if (act === 'remove' || act === 'restore') {
    if (act === 'remove' && !confirm(`Remove “${x.kind === 'd' ? x.r.n : x.doc.name}”? Nobody else will see it, also after updates. You can restore it from PFC › Removed recipes.`)) return;
    b.disabled = true;
    try {
      const f = { ...(fixOf(x.key) || {}) };
      if (act === 'remove') f.hide = true; else delete f.hide;
      delete f.by; delete f.at;
      await saveFix(x.key, f);
      if (listShown) renderList();
      if (act === 'remove') closeRecipe(); else renderDetail();
    } catch (err) { console.error(err); P.toast($('rxDetailToast'), 'Could not save: ' + err.message, true, 0); b.disabled = false; }
    return;
  }
  if (act === 'steps') { const h = $('rxStepsHead'); if (h) h.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
  if (act === 'like' || act === 'dislike') {
    b.disabled = true;
    try { if (await vote(x.key, act === 'like' ? 1 : -1)) { if (current === x) renderDetail(); if (listShown) renderList(); } }
    catch (err) { console.error(err); P.toast($('rxDetailToast'), 'Could not save your vote: ' + err.message, true, 0); }
    finally { b.disabled = false; }
    return;
  }
  if (act === 'copy' || act === 'edit') {
    try { if (!await P.requireUser()) return; } catch (err) { P.toast($('rxDetailToast'), err.message, true, 0); return; }
    if (act === 'edit') openEditor(x.doc);
    else openEditor(x.kind === 'd' ? copyOfDataset(x.r) : copyOfCommunity(x.doc));
    return;
  }
  if (act === 'delete') {
    if (!confirm(`Delete “${x.doc.name}”? This can’t be undone.`)) return;
    try {
      await P.store.ready;
      const fs = P.store.fs;
      await fs.deleteDoc(fs.doc(col('recipes'), x.doc.id));
      await Promise.all((x.doc.photos || []).map(id => fs.deleteDoc(fs.doc(col('recipe_photos'), id)).catch(err => console.warn('photo not deleted', id, err))));
      community = (community || []).filter(r => r.id !== x.doc.id);
      closeRecipe(); renderList();
    } catch (err) { console.error(err); P.toast($('rxDetailToast'), `Delete failed: ${err.message}`, true, 0); }
  }
});
// ---------- admin: fix an ingredient (another food, values typed in, not counted) or add a missing one ----------
const fixUi = { key: null, i: null, items: [], timer: null, seq: 0 };
function fixPanel(it) {
  const g = it ? it.g : '';
  return `<div class="rx-fix" id="rxFix">
    <label class="rx-fix-g">Weight <input type="number" id="rxFixG" min="0" step="any" inputmode="decimal" value="${g === '' ? '' : esc(r1(g))}"> g</label>
    ${it ? '' : '<input type="text" id="rxFixT" placeholder="Ingredient as written, e.g. 2 cups flour" aria-label="Ingredient text">'}
    <div class="rx-fix-sec"><b>Match to a food</b>
      <input type="text" id="rxFixQ" placeholder="Search a food, e.g. flour" autocomplete="off" aria-label="Search a food">
      <div class="rx-fix-list" id="rxFixList"></div></div>
    <div class="rx-fix-sec"><b>Or type in its values</b> <span class="rx-small">for this weight</span>
      <div class="rx-fix-vals"><label>Protein <input type="number" id="rxFixP" min="0" step="any" inputmode="decimal"> g</label><label>Fat <input type="number" id="rxFixF" min="0" step="any" inputmode="decimal"> g</label><label>Carbs <input type="number" id="rxFixC" min="0" step="any" inputmode="decimal"> g</label><label>Fiber <input type="number" id="rxFixFb" min="0" step="any" inputmode="decimal"> g</label></div>
      <button class="btn primary" type="button" data-fx="vals">Use these values</button></div>
    <div class="btn-row">${it && it.m && !it.fix ? '<button class="btn" type="button" data-fx="weight">Save weight only</button>' : ''}${it && it.fix && it.m && it.r !== 'none' ? '<button class="btn" type="button" data-fx="weight">Save weight only</button>' : ''}
      ${it ? '<button class="btn" type="button" data-fx="none">Don’t count it</button>' : ''}
      ${it && it.fix ? `<button class="btn danger" type="button" data-fx="undo">${it.add ? 'Remove this ingredient' : 'Undo fix'}</button>` : ''}
      <button class="btn" type="button" data-fx="cancel">Cancel</button></div>
    <p class="rx-small">Only admins see this. Fixes are kept apart from the recipe data, so updates don’t undo them.</p>
  </div>`;
}
// which fix-entry key an ingredient row has: its number, or "+n" for an added one
function fixKeyOf(x, i) {
  const f = fixOf(x.key), it = x.shown && x.shown.ing[i];
  if (!it) return null;
  if (it.add) { const adds = Object.keys((f && f.ing) || {}).filter(k => k[0] === '+'); return adds[i - x.r.ing.length] || null; }
  // the original row number with the same text (the order can differ after an update)
  const j = x.r.ing[i] && x.r.ing[i].t === it.t ? i : x.r.ing.findIndex(o => o.t === it.t);
  return j < 0 ? null : String(j);
}
async function applyFixEdit(x, i, val) {
  const f = JSON.parse(JSON.stringify(fixOf(x.key) || {}));
  f.ing = f.ing || {};
  let k;
  if (i === 'add') { k = '+' + (Math.max(-1, ...Object.keys(f.ing).filter(k => k[0] === '+').map(k => +k.slice(1))) + 1); }
  else k = fixKeyOf(x, i);
  if (k == null) throw new Error('This ingredient could not be found.');
  if (val === null) delete f.ing[k]; else f.ing[k] = val;
  if (!Object.keys(f.ing).length) delete f.ing;
  if (f.ing) { const r = applyFix(x.r, f); f.tot = { p: r1(r.cm.p), f: r1(r.cm.f), c: r1(r.cm.c), fb: r1(r.cm.fb) }; } else delete f.tot;
  delete f.by; delete f.at;
  await saveFix(x.key, f);
}
function fixToast(msg, err) { P.toast($('rxDetailToast'), msg, err, err ? 0 : 3000); }
async function runFixSearch(q) {
  const seq = ++fixUi.seq, box = $('rxFixList');
  if (!box) return;
  if (q.trim().length < 2) { box.innerHTML = ''; return; }
  box.innerHTML = '<div class="pk-note">Searching…</div>';
  let items = [];
  try { items = await findFoods(q); } catch (err) { if (seq === fixUi.seq) box.innerHTML = `<div class="pk-note err">Search failed: ${esc(err.message)}</div>`; return; }
  if (seq !== fixUi.seq || !$('rxFixList')) return;
  fixUi.items = items.filter(fd => !fd.so);
  $('rxFixList').innerHTML = fixUi.items.length ? fixUi.items.map((fd, k) => `<button type="button" class="pk-item" data-fxk="${k}"><span class="pk-name">${esc(shortName(fd.n))}</span>
    <span class="pk-sub">${esc(fd.v || sourceName(fd.ref))} · P ${fmt(fd.p)} · F ${fmt(fd.f)} · C ${fmt(fd.c)} g per 100 g</span></button>`).join('') : '<div class="pk-note">No food found. Try fewer words, or type in the values below.</div>';
}
$('rxDetail').addEventListener('input', e => {
  if (e.target.id !== 'rxFixQ') return;
  clearTimeout(fixUi.timer);
  const q = e.target.value;
  fixUi.timer = setTimeout(() => runFixSearch(q), 250);
});
async function onFix(e) {
  const x = current;
  if (!x || x.kind !== 'd') return false;
  const open = e.target.closest('[data-fix]');
  if (open) {
    const i = open.dataset.fix === 'add' ? 'add' : +open.dataset.fix;
    const same = fixUi.key === x.key && fixUi.i === i;
    fixUi.key = same ? null : x.key; fixUi.i = same ? null : i; fixUi.items = [];
    renderDetail();
    if (!same) { const el = $('rxFix'); if (el) { el.scrollIntoView({ block: 'nearest' }); const t = $('rxFixT') || $('rxFixQ'); if (t) t.focus(); } }
    return true;
  }
  const b = e.target.closest('[data-fx], [data-fxk]');
  if (!b || !$('rxFix')) return false;
  const i = fixUi.i, it = i === 'add' ? null : x.shown.ing[i];
  const g = num($('rxFixG').value), t = it ? it.t : ($('rxFixT').value || '').trim();
  const act = b.dataset.fx;
  if (act === 'cancel') { fixUi.key = fixUi.i = null; renderDetail(); return true; }
  let val;
  if (b.dataset.fxk != null) {
    const fd = fixUi.items[+b.dataset.fxk];
    if (!fd) return true;
    val = { t, g, food: { ref: fd.ref, n: fd.n, p: r1(num(fd.p) * 10) / 10, f: r1(num(fd.f) * 10) / 10, c: r1(num(fd.c) * 10) / 10, fb: r1(num(fd.fb) * 10) / 10, ...(fd.w ? { w: fd.w, s: fd.s || null } : {}) } };
  } else if (act === 'vals') {
    const pv = $('rxFixP').value, fv = $('rxFixF').value, cv = $('rxFixC').value;
    if (pv === '' && fv === '' && cv === '') { fixToast('Type in protein, fat or carbs first.', true); return true; }
    const per = g > 0 ? 100 / g : 1;   // no weight: the values count as they are (weight 100 g)
    const c = num(cv), fb = Math.min(num($('rxFixFb').value), c);
    val = { t, g: g > 0 ? g : 100, food: { ref: 'manual', n: 'Entered by hand', p: num(pv) * per, f: num(fv) * per, c: c * per, fb: fb * per } };
  } else if (act === 'none') val = { t, g, none: true };
  else if (act === 'weight') {
    if (!(g > 0)) { fixToast('Type in a weight first.', true); return true; }
    val = { t, g, food: { ref: it.r, n: it.m, p: it.p, f: it.f, c: it.c, fb: it.fb || 0, ...(it.w ? { w: it.w, s: it.s || null } : {}) } };
  } else if (act === 'undo') val = null;
  else return true;
  if (val && !val.t) { fixToast('Type in the ingredient as written first.', true); return true; }
  if (val && i === 'add' && !(num(val.g) > 0)) { fixToast('Type in a weight first.', true); return true; }
  b.disabled = true;
  try {
    await applyFixEdit(x, i, val);
    fixUi.key = fixUi.i = null;
    if (current === x) { renderDetail(); fixToast('Saved.'); }
    if (listShown) renderList();
  } catch (err) { console.error(err); fixToast('Could not save: ' + err.message, true); b.disabled = false; }
  return true;
}
function copyOfDataset(r) {
  return { name: r.n, servings: r.sv, timeMin: null, steps: [], equipment: [], notes: '', photos: [],
    basedOn: { kind: 'dataset', id: r.id, n: r.n, u: r.u || '' },
    ingredients: r.ing.map(it => it.m
      ? { t: it.t, q: it.g, u: 'g', g: it.g, food: { ref: it.r, n: it.m, p: it.p, f: it.f, c: it.c, fb: it.fb || 0, w: it.w || null, s: it.s || null, so: false } }
      : { t: it.t, q: null, u: 'g', g: 0, food: null }) };
}
function copyOfCommunity(d) {
  const { id: _i, createdBy: _c, createdAt: _a, updatedBy: _b, updatedAt: _u, photos: _p, thumb: _t, ...rest } = d;
  return { ...JSON.parse(JSON.stringify(rest)), photos: [], basedOn: { kind: 'community', id: d.id, n: d.name, u: '' } };
}

// =====================================================================
// Editor (add or change a recipe; needs a Google sign-in)
// =====================================================================
const ed = { doc: null, rows: [], photos: [], removed: [], busy: false };
const edSheet = $('recipeEditor');
const UNITS = { g: ['g', 1], oz: ['oz', 28.3495], lb: ['lb', 453.592], kg: ['kg', 1000] };
function unitsFor(fd) {
  if (!fd) return [['g', 'g']];
  if (fd.so) return [['serving', fd.s ? `serving (${fd.s})` : 'serving']];
  const out = Object.entries(UNITS).map(([k, [l]]) => [k, l]);
  if (fd.w) out.unshift(['portion', `× ${fd.s || 'portion'} (${fmt(fd.w)} g)`]);
  return out;
}
function gramsOf(row) {
  if (!row.food || row.food.so) return 0;
  const q = num(row.q);
  if (row.u === 'portion') return q * num(row.food.w);
  return q * (UNITS[row.u] ? UNITS[row.u][1] : 1);
}
function newRow(row = {}) { return { t: row.t || '', q: row.q ?? '', u: row.u || 'g', g: row.g || 0, food: row.food || null, _id: Math.random().toString(36).slice(2) }; }
function openEditor(doc) {
  ed.doc = doc && doc.id ? doc : null;
  const d = doc || { name: '', servings: 4, ingredients: [], steps: [], equipment: [], notes: '', photos: [] };
  ed.base = d;
  $('rxEdTitle').textContent = ed.doc ? 'Edit recipe' : 'Add recipe';
  $('rxEdName').value = d.name || '';
  $('rxEdServings').value = d.servings || '';
  const t = num(d.timeMin);
  $('rxEdHours').value = t >= 60 ? Math.floor(t / 60) : '';
  $('rxEdMinutes').value = t ? t % 60 || '' : '';
  $('rxEdNotes').value = d.notes || '';
  ed.rows = (d.ingredients || []).map(newRow);
  if (!ed.rows.length) ed.rows.push(newRow(), newRow(), newRow());
  ed.steps = (d.steps || []).slice();
  if (!ed.steps.length) ed.steps.push('');
  ed.equipment = (d.equipment || []).map(e => ({ n: e.n || '', u: e.u || '' }));
  ed.photos = [];
  ed.removed = [];
  ed.thumb = ed.doc ? d.thumb || null : null;
  renderEditor();
  if (ed.doc && (d.photos || []).length) loadEditorPhotos(d.photos);
  closeRecipe(true);
  edSheet.classList.remove('hidden');
  document.body.classList.add('sheet-open');
  $('rxEdToast').classList.add('hidden');
  setTimeout(() => $('rxEdName').focus(), 50);
}
async function loadEditorPhotos(ids) {
  await P.store.ready;
  const snaps = await Promise.all(ids.map(id => P.store.fs.getDoc(P.store.fs.doc(col('recipe_photos'), id)).catch(() => null)));
  snaps.forEach((s, i) => { if (s && s.exists() && safeImg(s.data().data)) ed.photos.push({ id: ids[i], data: s.data().data }); });
  renderPhotos();
}
function closeEditor() {
  edSheet.classList.add('hidden');
  document.body.classList.remove('sheet-open');
  hidePicker();
}
// Cancel goes back to the recipe the editor was opened from (its address is still in the URL)
$('rxEdCancel').addEventListener('click', () => { if (!ed.busy) { closeEditor(); syncFromUrl(); } });

function renderEditor() {
  renderRows(); renderSteps(); renderEquipment(); renderPhotos(); renderTotals();
}
function renderRows() {
  $('rxEdRows').innerHTML = ed.rows.map((row, i) => {
    const m = rowMacros({ ...row, g: gramsOf(row) });
    return `<div class="ed-row${row.food ? '' : ' empty-food'}" data-i="${i}">
      <div class="ed-food">
        <input type="text" class="ed-food-input" value="${esc(row.food ? shortName(row.food.n) : row.t)}" placeholder="Search a food, e.g. eggs" autocomplete="off" aria-label="Ingredient ${i + 1}">
        ${row.food ? `<span class="ed-food-src">${esc(row.food.v || sourceName(row.food.ref))}${row.t ? ' · ' + esc(row.t) : ''}</span>` : row.t ? '<span class="ed-food-src warn">Not counted: pick a food to count it</span>' : ''}
      </div>
      <div class="ed-amt">
        <input type="number" class="ed-q" value="${row.q === '' || row.q == null ? '' : esc(row.q)}" min="0" step="any" inputmode="decimal" placeholder="Qty" aria-label="Amount"${row.food ? '' : ' disabled'}>
        <select class="ed-u" aria-label="Unit"${row.food ? '' : ' disabled'}>${unitsFor(row.food).map(([k, l]) => `<option value="${k}"${k === row.u ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>
        <span class="ed-pfc">${row.food ? `P ${fmt(m.p)} · F ${fmt(m.f)} · C ${fmt(m.c)}` : ''}</span>
        <button class="icon-x" type="button" data-del-row="${i}" aria-label="Remove ingredient">×</button>
      </div>
    </div>`;
  }).join('');
}
const sourceName = ref => /^usda:|^common:/.test(ref || '') ? 'USDA' : /^off:/.test(ref || '') ? 'Open Food Facts' : /^food:/.test(ref || '') ? 'App food list' : /^ff:/.test(ref || '') ? 'Restaurant' : '';
function renderTotals() {
  ed.rows.forEach(r => { r.g = gramsOf(r); });
  const t = sumRows(ed.rows), sv = Math.max(1, num($('rxEdServings').value) || 1), s = split(t.p / sv, t.f / sv, t.c / sv);
  const [z, html] = P.statusHtml(s.cp);
  const counted = ed.rows.filter(r => r.food).length, loose = ed.rows.filter(r => !r.food && r.t.trim()).length;
  $('rxEdTotals').className = 'ed-totals ' + (s.kcal ? z : '');
  $('rxEdTotals').innerHTML = s.kcal
    ? `<div class="ed-tot-line"><b>Per serving</b> <span>${Math.round(s.kcal)} kcal</span> <span>P ${fmt(t.p / sv)} g</span> <span>F ${fmt(t.f / sv)} g</span> <span>C ${fmt(t.c / sv)} g</span> <span class="pill ${z}">${Math.round(s.cp)}% carbs</span></div>
       <div class="ed-tot-sub">Whole recipe: P ${fmt(t.p)} g · F ${fmt(t.f)} g · C ${fmt(t.c)} g · ${Math.round(t.p * 4 + t.f * 9 + t.c * 4)} kcal · ${counted} ingredient${counted === 1 ? '' : 's'} counted${loose ? `, ${loose} not counted` : ''}</div>
       <div class="ed-tot-status">${html}</div>`
    : '<div class="ed-tot-sub">Add ingredients with amounts to see protein, fat and carbs.</div>';
}
function updateRowMacros(i) {
  const row = ed.rows[i], el = $('rxEdRows').querySelector(`.ed-row[data-i="${i}"] .ed-pfc`);
  row.g = gramsOf(row);
  const m = rowMacros(row);
  if (el) el.textContent = row.food ? `P ${fmt(m.p)} · F ${fmt(m.f)} · C ${fmt(m.c)}` : '';
  renderTotals();
}
$('rxEdRows').addEventListener('input', e => {
  const rowEl = e.target.closest('.ed-row');
  if (!rowEl) return;
  const i = +rowEl.dataset.i, row = ed.rows[i];
  if (e.target.classList.contains('ed-q')) { row.q = e.target.value; updateRowMacros(i); }
  else if (e.target.classList.contains('ed-food-input')) {
    // typing a new name lets go of the picked food (its values would no longer fit the name)
    if (row.food) { row.food = null; row.q = ''; row.t = ''; rowEl.classList.add('empty-food'); rowEl.querySelector('.ed-q').disabled = true; rowEl.querySelector('.ed-u').disabled = true; updateRowMacros(i); const src = rowEl.querySelector('.ed-food-src'); if (src) src.remove(); }
    row.t = e.target.value;
    schedulePicker(i, e.target);
  }
});
$('rxEdRows').addEventListener('change', e => {
  const rowEl = e.target.closest('.ed-row');
  if (!rowEl || !e.target.classList.contains('ed-u')) return;
  const i = +rowEl.dataset.i, row = ed.rows[i], old = gramsOf(row);
  row.u = e.target.value;
  // keep the same weight when the unit changes (100 g -> 3.5 oz)
  if (old && !row.food.so) { const per = row.u === 'portion' ? num(row.food.w) : UNITS[row.u][1]; if (per) row.q = +(old / per).toFixed(2); rowEl.querySelector('.ed-q').value = row.q; }
  updateRowMacros(i);
});
$('rxEdRows').addEventListener('focusin', e => {
  if (e.target.classList.contains('ed-food-input')) { const i = +e.target.closest('.ed-row').dataset.i; if (!ed.rows[i].food && e.target.value.trim().length >= 2) schedulePicker(i, e.target); }
  if (e.target.classList.contains('ed-q')) setTimeout(() => { try { e.target.select(); } catch (_) {} }, 0);
});
$('rxEdRows').addEventListener('click', e => {
  const del = e.target.closest('[data-del-row]');
  if (!del) return;
  ed.rows.splice(+del.dataset.delRow, 1);
  if (!ed.rows.length) ed.rows.push(newRow());
  hidePicker(); renderRows(); renderTotals();
});
$('rxEdAddRow').addEventListener('click', () => {
  if (ed.rows.length >= MAX_INGREDIENTS) return;
  ed.rows.push(newRow()); renderRows();
  const inputs = $('rxEdRows').querySelectorAll('.ed-food-input'); inputs[inputs.length - 1].focus();
});
$('rxEdServings').addEventListener('input', renderTotals);

// ---------- food picker (search the app's foods while typing an ingredient) ----------
const picker = $('rxPicker');
let pick = { i: -1, timer: null, seq: 0, items: [] };
function schedulePicker(i, input) {
  clearTimeout(pick.timer);
  pick.i = i;
  const q = input.value.trim();
  if (q.length < 2) { hidePicker(); return; }
  pick.timer = setTimeout(() => runPicker(i, input, q), 250);
}
function hidePicker() { picker.classList.add('hidden'); pick.i = -1; }
function placePicker(input) {
  const host = input.closest('.ed-food');
  host.appendChild(picker);
  picker.classList.remove('hidden');
}
async function runPicker(i, input, q) {
  const seq = ++pick.seq;
  placePicker(input);
  picker.innerHTML = '<div class="pk-note">Searching…</div>';
  let items = [];
  try { items = await findFoods(q); } catch (err) { if (seq === pick.seq) picker.innerHTML = `<div class="pk-note err">Search failed: ${esc(err.message)}</div>`; return; }
  if (seq !== pick.seq || pick.i !== i) return;
  pick.items = items;
  picker.innerHTML = items.map((fd, k) => {
    const per = fd.so ? 'per serving' : 'per 100 g';
    return `<button type="button" class="pk-item" data-k="${k}"><span class="pk-name">${esc(shortName(fd.n))}</span>
      <span class="pk-sub">${esc(fd.v || sourceName(fd.ref))} · P ${fmt(fd.p)} · F ${fmt(fd.f)} · C ${fmt(fd.c)} g ${per}</span></button>`;
  }).join('') + `<button type="button" class="pk-item pk-loose" data-k="-1"><span class="pk-name">Keep “${esc(q)}” without nutrition</span><span class="pk-sub">e.g. “salt to taste”; it is listed but not counted</span></button>`;
}
// stop the input losing focus before the tap on a result counts (iPhone)
picker.addEventListener('mousedown', e => e.preventDefault());
picker.addEventListener('click', e => {
  const b = e.target.closest('.pk-item');
  if (!b || pick.i < 0) return;
  const i = pick.i, row = ed.rows[i], k = +b.dataset.k;
  if (k >= 0) {
    const fd = pick.items[k];
    row.food = fd;
    row.u = fd.so ? 'serving' : fd.w ? 'portion' : 'g';
    row.q = fd.so || fd.w ? 1 : 100;
    row.t = '';
  }
  hidePicker(); renderRows(); renderTotals();
  const rowEl = $('rxEdRows').querySelector(`.ed-row[data-i="${i}"]`);
  if (rowEl && row.food) rowEl.querySelector('.ed-q').focus();
});
document.addEventListener('click', e => { if (!picker.classList.contains('hidden') && !e.target.closest('.ed-food')) hidePicker(); });

// foods: the app's own list (Firebase), then USDA, Open Food Facts and restaurant menus (Cloudflare, or foods.js)
async function findFoods(q) {
  const words = norm(q).split(/\s+/).filter(Boolean);
  const hit = s => { const n = norm(s); return words.every(w => n.includes(w)); };
  const out = [], seen = new Set();
  const add = fd => { const key = norm(fd.n) + '|' + norm(fd.v); if (!seen.has(key)) { seen.add(key); out.push(fd); } };
  try { await P.ensureFoodsLoaded(); } catch (err) { console.warn(err); }
  for (const d of P.baseFoods()) {
    if (!hit(d.name + ' ' + (d.vendor || ''))) continue;
    add({ ref: d.id ? 'food:' + d.id : 'common:' + d.name, n: d.name, v: d.vendor || '', p: d.p, f: d.f, c: d.c, fb: d.fbr || 0,
      w: d.pwKnown ? d.pw : null, s: d.pwKnown ? d.portion : null, so: !!d.servingOnly });
  }
  if (P.foodApi.on) {
    const rows = await P.foodApi.search(q);
    for (const r of rows) {
      if (r.t === 'u') add({ ref: 'usda:' + r.id, n: r.n, v: P.brandInName(r.n) || '', p: r.p, f: r.f, c: r.c, fb: r.fb || 0, w: r.w || null, s: r.w ? r.s : null, so: false });
      else if (r.t === 'o') add({ ref: 'off:' + r.id, n: r.n, v: r.b || '', p: r.p, f: r.f, c: r.c, fb: r.fb || 0, w: r.w || null, s: r.w ? 'serving' : null, so: false });
      else if (r.t === 'f') {
        const w = +r.w > 0 ? +r.w : null, k = w ? 100 / w : 1;
        add({ ref: `ff:${r.r}:${r.n}`, n: r.n, v: r.rn || '', p: num(r.p) * k, f: num(r.f) * k, c: num(r.c) * k, fb: Math.min(num(r.fb), num(r.c)) * k,
          w, s: r.s || 'serving', so: !w });
      }
    }
  } else {
    for (const d of await P.ensureUSDA()) {
      if (!hit(d.name)) continue;
      add({ ref: 'usda:' + d.usdaId, n: d.name, v: '', p: d.p, f: d.f, c: d.c, fb: d.fbr || 0, w: d.pwKnown ? d.pw : null, s: d.pwKnown ? d.portion : null, so: false });
      if (out.length > 200) break;
    }
  }
  // best first: the searched words as whole words near the start of the name ("Fish, salmon, ..." for "salmon", not
  // "Salmonberries"), the app's own list, plain raw foods; brands, packaged and restaurant foods later; shorter names first
  const score = fd => {
    const n = norm(fd.n), segs = n.split(','), lead = segs.slice(0, 2).join(' ').split(/[^a-z0-9]+/), all = n.split(/[^a-z0-9]+/);
    let s = 0;
    for (const w of words) s += lead.includes(w) || lead.includes(w + 's') ? 12 : all.includes(w) || all.includes(w + 's') ? 6 : 0;
    if (all[0] === words[0] || all[0] === words[0] + 's') s += 4;
    if (fd.ref.startsWith('food:') || fd.ref.startsWith('common:')) s += 5;
    if (/\braw\b/.test(n)) s += 2;
    if (/[A-Z]{3,}/.test(fd.n.replace(/^[^,]*,/, ''))) s -= 4;
    if (fd.ref.startsWith('off:')) s -= 3;
    if (fd.ref.startsWith('ff:')) s -= 5;
    return s - n.length / 40;
  };
  return out.sort((a, b) => score(b) - score(a)).slice(0, 25);
}

// ---------- steps, equipment ----------
function renderSteps() {
  $('rxEdSteps').innerHTML = ed.steps.map((s, i) => `<div class="ed-step"><span class="ed-step-n">${i + 1}</span>
    <textarea rows="2" data-step="${i}" placeholder="${i ? 'Next step' : 'First step, e.g. Heat the oven to 200 °C (400 °F).'}" aria-label="Step ${i + 1}">${esc(s)}</textarea>
    <button class="icon-x" type="button" data-del-step="${i}" aria-label="Remove step">×</button></div>`).join('');
}
$('rxEdSteps').addEventListener('input', e => { if (e.target.dataset.step != null) ed.steps[+e.target.dataset.step] = e.target.value; });
$('rxEdSteps').addEventListener('click', e => {
  const b = e.target.closest('[data-del-step]'); if (!b) return;
  ed.steps.splice(+b.dataset.delStep, 1); if (!ed.steps.length) ed.steps.push(''); renderSteps();
});
$('rxEdAddStep').addEventListener('click', () => {
  if (ed.steps.length >= MAX_STEPS) return;
  ed.steps.push(''); renderSteps(); const t = $('rxEdSteps').querySelectorAll('textarea'); t[t.length - 1].focus();
});
function renderEquipment() {
  $('rxEdEquip').innerHTML = ed.equipment.map((e, i) => `<div class="ed-eq">
    <input type="text" data-eq="${i}" data-k="n" value="${esc(e.n)}" placeholder="e.g. Cast-iron skillet" aria-label="Equipment ${i + 1}">
    <input type="url" data-eq="${i}" data-k="u" value="${esc(e.u)}" placeholder="Link (optional)" inputmode="url" aria-label="Link for equipment ${i + 1}">
    <button class="icon-x" type="button" data-del-eq="${i}" aria-label="Remove equipment">×</button></div>`).join('');
}
$('rxEdEquip').addEventListener('input', e => { const i = e.target.dataset.eq; if (i != null) ed.equipment[+i][e.target.dataset.k] = e.target.value; });
$('rxEdEquip').addEventListener('click', e => { const b = e.target.closest('[data-del-eq]'); if (!b) return; ed.equipment.splice(+b.dataset.delEq, 1); renderEquipment(); });
$('rxEdAddEquip').addEventListener('click', () => {
  if (ed.equipment.length >= MAX_EQUIPMENT) return;
  ed.equipment.push({ n: '', u: '' }); renderEquipment(); const t = $('rxEdEquip').querySelectorAll('input[data-k="n"]'); t[t.length - 1].focus();
});

// ---------- photos: shrunk in the browser and kept in Firestore (one document per photo, under 1 MB) ----------
function renderPhotos() {
  $('rxEdPhotos').innerHTML = ed.photos.map((ph, i) => `<span class="ed-photo"><img src="${esc(ph.data)}" alt=""><button class="icon-x" type="button" data-del-photo="${i}" aria-label="Remove photo">×</button></span>`).join('');
  $('rxEdPhotoBtn').classList.toggle('hidden', ed.photos.length >= MAX_PHOTOS);
}
function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`${file.name || 'This file'} is not a picture this browser can read (HEIC photos: choose “Most Compatible” in the iPhone camera settings, or take a screenshot).`)); };
    img.src = url;
  });
}
function shrink(img, max, limit) {
  const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(img.naturalWidth * scale)); c.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(img, 0, 0, c.width, c.height);
  for (let q = 0.82; q >= 0.4; q -= 0.08) { const d = c.toDataURL('image/jpeg', q); if (d.length <= limit) return d; }
  return null;
}
$('rxEdPhotoInput').addEventListener('change', async e => {
  const files = [...e.target.files].slice(0, MAX_PHOTOS - ed.photos.length);
  e.target.value = '';
  for (const f of files) {
    try {
      const img = await loadImage(f);
      const data = shrink(img, 1280, 850000) || shrink(img, 900, 850000);
      if (!data) throw new Error('This photo is too large even after shrinking it.');
      ed.photos.push({ data, img });
    } catch (err) { P.toast($('rxEdToast'), err.message, true, 8000); }
  }
  renderPhotos();
});
$('rxEdPhotos').addEventListener('click', e => {
  const b = e.target.closest('[data-del-photo]'); if (!b) return;
  const [ph] = ed.photos.splice(+b.dataset.delPhoto, 1);
  if (ph && ph.id) ed.removed.push(ph.id);
  renderPhotos();
});
async function thumbOf(ph) {
  const img = ph.img || await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = ph.data; });
  return shrink(img, 360, 38000) || shrink(img, 220, 38000);
}

// ---------- save ----------
$('rxEdSave').addEventListener('click', async () => {
  if (ed.busy) return;
  const toastEl = $('rxEdToast');
  const name = $('rxEdName').value.trim(), servings = num($('rxEdServings').value);
  if (!name) { P.toast(toastEl, 'Give the recipe a name.', true); $('rxEdName').focus(); return; }
  if (!(servings > 0)) { P.toast(toastEl, 'Enter how many servings the recipe makes.', true); $('rxEdServings').focus(); return; }
  const rows = ed.rows.filter(r => r.food || r.t.trim());
  if (!rows.some(r => r.food)) { P.toast(toastEl, 'Pick at least one ingredient from the food list, so protein, fat and carbs can be counted.', true); return; }
  if (rows.some(r => r.food && !(num(r.q) > 0))) { P.toast(toastEl, 'Some ingredients have no amount.', true); return; }
  for (const e of ed.equipment) if (e.u.trim() && !safeUrl(e.u)) { P.toast(toastEl, `“${e.u}” is not a web link (it should start with https://).`, true); return; }
  let user;
  try { user = await P.requireUser(); } catch (err) { P.toast(toastEl, err.message, true, 0); return; }
  if (!user) return;
  ed.busy = true; $('rxEdSave').disabled = true; $('rxEdSave').textContent = 'Saving…';
  try {
    await P.store.ready;
    const fs = P.store.fs, by = { uid: user.uid, name: P.userName(user) };
    const ref = ed.doc ? fs.doc(col('recipes'), ed.doc.id) : fs.doc(col('recipes'));
    for (const ph of ed.photos) {
      if (ph.id) continue;
      const pr = await fs.addDoc(col('recipe_photos'), { data: ph.data, recipe: ref.id, createdBy: by, createdAt: fs.serverTimestamp() });
      ph.id = pr.id;
    }
    const ingredients = rows.map(r => {
      const g = gramsOf(r);
      const o = { q: r.food ? num(r.q) : null, u: r.food ? r.u : 'g', g: r1(g) };
      if (r.t.trim()) o.t = r.t.trim().slice(0, 300);
      if (r.food) { const fd = r.food; o.food = { ref: String(fd.ref || ''), n: String(fd.n), v: String(fd.v || ''), p: +num(fd.p).toFixed(3), f: +num(fd.f).toFixed(3), c: +num(fd.c).toFixed(3), fb: +num(fd.fb).toFixed(3), w: fd.w ? +num(fd.w) : null, s: fd.s || null, so: !!fd.so }; }
      else o.food = null;
      return o;
    });
    const t = sumRows(ingredients), sv = servings;
    const minutes = Math.round(num($('rxEdHours').value) * 60 + num($('rxEdMinutes').value));
    const data = {
      name: name.slice(0, 200), servings: sv, timeMin: minutes > 0 ? minutes : null,
      ingredients, steps: ed.steps.map(s => s.trim()).filter(Boolean).map(s => s.slice(0, 3000)),
      equipment: ed.equipment.filter(e => e.n.trim() || e.u.trim()).map(e => ({ n: e.n.trim().slice(0, 200), u: safeUrl(e.u) })),
      notes: $('rxEdNotes').value.trim().slice(0, 5000),
      photos: ed.photos.map(p => p.id),
      thumb: ed.photos.length ? await thumbOf(ed.photos[0]) : null,
      totals: { p: r1(t.p), f: r1(t.f), c: r1(t.c), fb: r1(t.fb), k: Math.round(t.p * 4 + t.f * 9 + t.c * 4) },
      perServing: { p: r1(t.p / sv), f: r1(t.f / sv), c: r1(t.c / sv), fb: r1(t.fb / sv) },
      ...(ed.base.basedOn ? { basedOn: ed.base.basedOn } : {}),
    };
    if (ed.doc) await fs.updateDoc(ref, { ...data, updatedBy: by, updatedAt: fs.serverTimestamp() });
    else await fs.setDoc(ref, { ...data, createdBy: by, createdAt: fs.serverTimestamp() });
    for (const id of ed.removed) await fs.deleteDoc(fs.doc(col('recipe_photos'), id)).catch(err => console.warn('photo not deleted', id, err));
    await loadCommunity(true).catch(() => {});
    ed.busy = false;
    closeEditor();
    renderList();
    openRecipe('c-' + ref.id, true);
  } catch (err) {
    console.error(err);
    P.toast(toastEl, `Save failed: ${err.message}${/permission/i.test(err.message) ? ' (the Firestore rules may need updating: see firestore.rules)' : ''}`, true, 0);
  } finally {
    ed.busy = false; $('rxEdSave').disabled = false; $('rxEdSave').textContent = 'Save';
  }
});

$('rxAdd').addEventListener('click', async () => {
  // shown only when signed in (signing in is the link at the top of the page)
  try { if (!await P.requireUser()) return; } catch (err) { alert(err.message); return; }
  openEditor(null);
});
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (!picker.classList.contains('hidden')) { hidePicker(); return; }
  if (!edSheet.classList.contains('hidden')) { if (!ed.busy && confirm('Close without saving?')) closeEditor(); return; }
  if (!sheet.classList.contains('hidden')) closeRecipe();
});

// =====================================================================
// Hooks called by foods_config.js
// =====================================================================
let listShown = false;
function syncFromUrl() {
  const m = decodeURIComponent(location.hash.slice(1)).match(/^recipes?\/(.+)$/i);
  if (m) { if (!current || current.key !== m[1]) { pushedDetail = false; openRecipe(m[1], false); } }
  else if (!sheet.classList.contains('hidden')) closeRecipe(true);
}
window.PFC_RECIPES = {
  onTab(name) {
    if (name !== 'recipes') { if (!sheet.classList.contains('hidden')) closeRecipe(true); return; }
    if (!listShown) { listShown = true; renderList(); }
    syncFromUrl();
  },
  onGuideline() { if (listShown) renderList(); if (current) renderDetail(); if (!edSheet.classList.contains('hidden')) renderTotals(); },
  onAccount() { likes.mine = null; if (listShown) loadMyLikes().then(() => { renderList(); if (current) renderDetail(); }, () => {}); if (current) renderDetail(); const wasAdmin = ui.admin; ui.admin = P.isAdmin(P.store.user); renderAdminControls(); if (listShown && wasAdmin && !ui.admin) renderList(); },
};
window.PFC_RECIPES.onAccount();
// foods_config.js opened the first tab before this file ran
if (!$('tab-recipes').classList.contains('hidden')) window.PFC_RECIPES.onTab('recipes');
})();
