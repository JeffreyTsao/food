#!/usr/bin/env node
// update-foods.mjs — refresh the PFC app's food data: USDA, Open Food Facts and restaurant menus (fastfoodnutrition.org),
// write it into foods.js (offline app) and upload it to Cloudflare (online app).
//
//   node update-foods.mjs --all --cloudflare     # the quarterly run: all three sources, then upload to Cloudflare
//                                                #   (same as: npm run quarterly)
//   node update-foods.mjs                        # restaurant menus only, into foods.js
//   node update-foods.mjs --only mcdonalds,wendys
//   node update-foods.mjs --no-fastfood --cloudflare   # nothing downloaded; just upload the current foods.js to Cloudflare
//   node update-foods.mjs --list                 # show the restaurants the site has, then stop
//
// Sources
//   --all               USDA + Open Food Facts + restaurant menus
//   --usda              refresh the USDA list (SR Legacy + newest Foundation Foods) from USDA's download files
//   --off               refresh the Open Food Facts part (packaged foods)
//   --no-fastfood       skip the restaurant menus
//
// Your own menus (local-foods folder next to this script)
//   Every .csv file in local-foods/ is read on every run and added to the restaurant list (category "Fast food"),
//   e.g. local-foods/cheesecake-factory.csv. Columns (first row): Vendor, Item, Section, Serving, Serving g, kcal,
//   Protein g, Fat g, Carbs g, Fiber g, Link, Note. Values are per serving. "Serving g" may be empty (then the app shows
//   values per serving only). Excel: File > Save As > "CSV UTF-8". A vendor here replaces a fastfoodnutrition.org
//   restaurant with the same name. --local-dir DIR uses another folder.
//
// Recipes (Hugging Face dataset datahiveai/recipes-with-nutrition, CC BY-NC 4.0; same as: npm run recipes)
//   --recipes           download the dataset once (about 450 MB, kept in recipes-cache/), check every recipe's ingredients
//                       against the foods in foods.js, write recipes.json.gz and recipes-report.txt (ingredients that matched
//                       nothing). Run it again after changing RX_ALIASES or after a --usda update. --cloudflare uploads them.
//   --recipes-file F    use a CSV you downloaded yourself instead
//   --recipes-max N     only the first N recipes (for a quick test)
//
// Where the data goes
//   foods.js (next to this script) is always updated; it is what the offline app uses.
//   --cloudflare        also build the Cloudflare files (folder "cloudflare" next to this script) and upload them with wrangler.
//                       First time only: run "npx wrangler login" (opens the browser to sign in to Cloudflare).
//   --no-deploy         build the Cloudflare files but don't upload them
//   --cloudflare-dir D  another folder for the Cloudflare files
//   --firebase FILE     also write restaurant menus to Firestore (old; not needed with Cloudflare, and the new firestore.rules
//                       only let the admin write there, so this anonymous upload is refused)
//
// Restaurant menus (fastfoodnutrition.org)
//   --only a,b,c        only these restaurants (ids as in the site's URLs, e.g. chick-fil-a)
//   --state FILE        download cache (default: fastfood-state.json next to this script)
//   --max-age DAYS      re-download an item page after this many days even if nothing looks changed (default 60; the quarterly run uses 365)
//   --delay MS          wait between requests (default 1500; never below 1000)
//   --max-requests N    stop after N page downloads; the next run carries on where this one stopped
//   --quiet             don't print a line for every page (only one line per restaurant)
//
// USDA FoodData Central (public domain)
//   --usda-dir DIR      where the downloaded USDA zip files are kept (default usda-cache; each file is downloaded once)
//   --usda-foundation NAME   use this Foundation Foods file, e.g. FoodData_Central_foundation_food_json_2027-04-30.zip
//   --usda-key KEY      api.data.gov key, only used to find the newest Foundation Foods file (default DEMO_KEY)
//
// Open Food Facts (packaged foods; data under the Open Database License, ODbL)
//   --off-country C     only products sold in this country (default united-states; "all" for every country)
//   --off-max N         keep the N most-scanned products (default 10000; foods.js grows ~1 MB per 8,000)
//   --off-full          download the whole export again instead of only the daily changes
//   The first --off run downloads the full export (about 1 GB, compressed; it is read as it downloads, nothing
//   that size is saved). Products that pass the filters are kept in off-pool.json; later runs only download
//   Open Food Facts' daily change files (a few MB each) and update that pool.
//
//   --foods FILE        foods.js to update (default: foods.js next to this script)
//   --dry-run           download and report, but don't write foods.js, Cloudflare or Firebase
//
// Progress: every page download prints a line like
//   12:03:04 [3/160 McDonald's 12/120] GET /mcdonalds/big-mac → 200 (0.4 s)
// A page that gets no answer within 30 s is retried; busy answers (HTTP 429/5xx) are retried after a pause that is printed.
//
// What makes it safe to run again and again
//   * Every item page is kept in the state file. An item page is downloaded again only when it is new,
//     when its calories on the restaurant's menu page changed, or when it is older than --max-age.
//   * foods.js is rewritten only when some restaurant's data actually changed.
//   * Firebase keeps one document per restaurant (id = the site's restaurant id, so no duplicates);
//     each document stores a hash and is written only when the hash differs.
//
// Politeness: one request at a time, ~1.5 s apart, generic user agent, follows the site's robots.txt
// (which today only blocks /calc_api, /set_views and /rate). It stops if the site starts refusing requests.

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createReadStream, createWriteStream } from 'node:fs';
import zlib from 'node:zlib';
import readline from 'node:readline';
import vm from 'node:vm';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SITE = process.env.FFN_SITE || 'https://fastfoodnutrition.org';   // FFN_SITE: only for testing against a local copy
const UA = 'pfc-food-updater/1.0 (personal, non-commercial nutrition app)';
const MARKER = '// ===== FAST FOOD: generated by update-foods.mjs — do not edit below this line =====';
const NOT_RESTAURANTS = new Set(['fast-food-restaurants', 'fast-food-meal-calculator', 'new-items', 'gluten-free', 'news',
  'glossary', 'lesson-plans', 'about-us', 'gsearchmobile', 'ca', 'links', 'privacy', 'calculator', 'healthy', 'search']);
const NOT_ITEMS = new Set(['calculator', 'healthy', 'weight-watchers', 'popular', 'gluten-free', 'discontinued', 'keto', 'vegetarian', 'vegan', 'low-carb']);

// ---------------------------------------------------------------- options
function parseArgs(argv) {
  const o = { only: null, foods: path.join(HERE, 'foods.js'), state: path.join(HERE, 'fastfood-state.json'),
    maxAge: 60, delay: 1500, maxRequests: Infinity, firebase: null, dryRun: false, list: false, quiet: false,
    fastfood: true, off: false, offCountry: 'united-states', offMax: 10000, offFull: false,
    offPool: path.join(HERE, 'off-pool.json'), usda: false, usdaDir: path.join(HERE, 'usda-cache'), usdaFoundation: null, usdaKey: 'DEMO_KEY',
    cloudflare: false, deploy: true, cfDir: path.join(HERE, 'cloudflare'), localDir: path.join(HERE, 'local-foods'),
    recipes: false, recipesDir: path.join(HERE, 'recipes-cache'), recipesFile: null, recipesOut: path.join(HERE, 'recipes.json.gz'), recipesMax: Infinity,
    linkCheck: true, linkCache: path.join(HERE, 'recipes-links.json') };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i];
    if (a === '--only') o.only = v().split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--foods') o.foods = path.resolve(v());
    else if (a === '--state') o.state = path.resolve(v());
    else if (a === '--max-age') o.maxAge = +v();
    else if (a === '--delay') o.delay = Math.max(1000, +v());
    else if (a === '--max-requests') o.maxRequests = +v();
    else if (a === '--firebase') o.firebase = path.resolve(v());
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--list') o.list = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--off') o.off = true;
    else if (a === '--no-fastfood') o.fastfood = false;
    else if (a === '--off-country') o.offCountry = v().toLowerCase().replace(/^en:/, '');
    else if (a === '--off-max') o.offMax = Math.max(1, +v());
    else if (a === '--off-full') o.offFull = true;
    else if (a === '--off-pool') o.offPool = path.resolve(v());
    else if (a === '--all') { o.usda = true; o.off = true; o.fastfood = true; }
    else if (a === '--usda') o.usda = true;
    else if (a === '--local-dir') o.localDir = path.resolve(v());
    else if (a === '--recipes') o.recipes = true;
    else if (a === '--recipes-file') { o.recipes = true; o.recipesFile = path.resolve(v()); }
    else if (a === '--recipes-max') o.recipesMax = Math.max(1, +v());
    else if (a === '--no-link-check') o.linkCheck = false;
    else if (a === '--usda-dir') o.usdaDir = path.resolve(v());
    else if (a === '--usda-foundation') o.usdaFoundation = path.basename(v());
    else if (a === '--usda-key') o.usdaKey = v();
    else if (a === '--cloudflare') o.cloudflare = true;
    else if (a === '--no-deploy') { o.cloudflare = true; o.deploy = false; }
    else if (a === '--cloudflare-dir') { o.cloudflare = true; o.cfDir = path.resolve(v()); }
    else if (a === '-h' || a === '--help') { console.log("See the comment block at the top of update-foods.mjs for usage."); process.exit(0); }
    else { console.error('Unknown option ' + a); process.exit(2); }
  }
  return o;
}

// ---------------------------------------------------------------- HTML parsing (no dependencies)
// PARSE-START (these functions are plain JS so they can be tested in a browser too)
function decodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|nbsp|reg|trade);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k[0] === '#') return String.fromCodePoint(k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10));
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', reg: '®', trade: '™' }[k];
  });
}
const textOf = html => decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

// List of restaurants from /fast-food-restaurants
function parseRestaurantList(html) {
  const ids = [];
  for (const m of html.matchAll(/<a\b[^>]*href="\/([a-z0-9-]+)\/?"[^>]*>/gi)) {
    const id = m[1].toLowerCase();
    if (!NOT_RESTAURANTS.has(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

// A restaurant's menu page: its name and items (slug, menu section, calories shown on the menu if any)
function parseRestaurantPage(html, rid) {
  const t = (html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '';
  let name = textOf(t).replace(/\s*Nutrition Facts[\s\S]*$/i, '').trim();
  const h1 = (html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i) || [])[1];
  if (!name && h1) name = textOf(h1).replace(/\s*Nutrition Facts[\s\S]*$/i, '').trim();
  const items = [];
  const seen = new Set();
  let section = '', cal = null;
  // walk the page in order: section headings, menu list entries (with calories), and item links
  const re = new RegExp(
    '<h2\\b[^>]*>([\\s\\S]*?)</h2>' +                                       // 1: section heading (layout A)
    '|<a\\b[^>]*class="[^"]*toggle_category[^"]*"[^>]*>([\\s\\S]*?)</a>' +   // 2: section heading (layout B)
    '|<li\\b[^>]*class="filter_target"[^>]*?data-calories="([^"]*)"' +       // 3: calories of the next item
    '|<a\\b[^>]*href="/' + rid + '/([a-z0-9-]+)/?"', 'gi');                   // 4: item link
  for (const m of html.matchAll(re)) {
    if (m[1] != null || m[2] != null) { section = textOf(m[1] ?? m[2]).replace(/\s*\d+\s+items?$/i, '').trim(); cal = null; continue; }
    if (m[3] != null) { cal = m[3]; continue; }
    const slug = m[4].toLowerCase();
    if (NOT_ITEMS.has(slug)) continue;
    if (!section) continue;                       // links above the menu (navigation)
    if (seen.has(slug)) { cal = null; continue; }
    seen.add(slug);
    items.push({ slug, section, cal });
    cal = null;
  }
  return { name, items };
}

const num = s => { if (s == null) return null; const t = String(s).replace(/,/g, ''); if (/^\s*<\s*1/.test(t)) return 0; const m = t.match(/-?\d+(\.\d+)?/); return m ? +m[0] : null; };

// An item page: either a nutrition table, or (for items sold in sizes) links to one page per size
function parseItemPage(html, rid, slug, restaurantName) {
  const h1 = (html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '';
  let title = textOf(h1).replace(/\s*Nutrition Facts.*$/i, '').trim();
  if (restaurantName && title.toLowerCase().startsWith(restaurantName.toLowerCase())) title = title.slice(restaurantName.length).trim();
  const facts = {};
  const tbl = (html.match(/<table\b[^>]*class="[^"]*item_nutrition[^"]*"[^>]*>([\s\S]*?)<\/table>/i) || [])[1];
  if (tbl) {                                         // layout A: nutrition facts table
    for (const row of tbl.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(c => textOf(c[1]));
      if (cells.length >= 2 && cells[0]) facts[cells[0].toLowerCase()] = cells[1];
    }
  } else {                                           // layout B: "<p>Protein: 57g</p>" lines under a "Nutrition Facts" heading
    const i = html.search(/id="vue-item"/i);
    if (i >= 0) {
      const part = html.slice(i, i + 20000);
      const nf = part.search(/<h2\b[^>]*>\s*Nutrition Facts\s*<\/h2>/i);
      if (nf >= 0) {
        const block = part.slice(nf).replace(/^<h2\b[^>]*>[\s\S]*?<\/h2>/i, '').split(/<h2\b/i)[0];
        for (const p of block.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
          const m = textOf(p[1]).match(/^([^:]{2,40}):\s*(.+)$/);
          if (m) facts[m[1].trim().toLowerCase()] = m[2].trim();
        }
      }
    }
  }
  if (facts['protein'] == null && facts['calories'] == null) {
    const sizes = [];
    const re = new RegExp('href="/' + rid + '/' + slug + '/([a-z0-9-]+)/?"', 'gi');
    for (const m of html.matchAll(re)) if (!sizes.includes(m[1].toLowerCase())) sizes.push(m[1].toLowerCase());
    return { title, sizes };
  }
  let serving = facts['serving size'] || '';
  if (/^n\/?a$/i.test(serving)) serving = '';
  if (/^\d+(\.\d+)?$/.test(serving)) serving += ' g';          // some pages give the weight as a bare number of grams
  const g = serving.match(/(\d+(?:\.\d+)?)\s*(?:g|grams?)\b/i);
  return {
    title,
    nutrition: {
      s: serving,
      w: g ? +g[1] : null,
      cal: num(facts['calories']),
      p: num(facts['protein']),
      f: num(facts['total fat']),
      c: num(facts['total carbohydrates'] ?? facts['total carbohydrate'] ?? facts['carbohydrates']),
      fb: num(facts['dietary fiber']) ?? 0,
    },
  };
}
// PARSE-END

// ---------------------------------------------------------------- polite fetching
const sleep = ms => new Promise(r => setTimeout(r, ms));
const stamp = () => new Date().toTimeString().slice(0, 8);
const log = msg => console.log(`${stamp()} ${msg}`);
let where = '';                       // progress label, e.g. "[3/160 McDonald's 12/120]"
let lastRequest = 0, requests = 0, refusals = 0;
const TIMEOUT_MS = +process.env.FFN_TIMEOUT_MS || 30000, TRIES = 4;
class StopRun extends Error {}
async function get(url, opt) {
  if (requests >= opt.maxRequests) throw new StopRun(`reached --max-requests ${opt.maxRequests}`);
  const short = url.replace(SITE, '') || '/';
  for (let attempt = 1; ; attempt++) {
    const wait = lastRequest + opt.delay + Math.random() * 500 - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequest = Date.now(); requests++;
    const t0 = Date.now(), secs = () => ((Date.now() - t0) / 1000).toFixed(1) + ' s';
    const tag = `${where ? where + ' ' : ''}GET ${short}${attempt > 1 ? ` (try ${attempt}/${TRIES})` : ''}`;
    let res, text;
    try {
      res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': 'text/html' }, redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS) });
      text = await res.text();
    } catch (e) {
      const why = e.name === 'TimeoutError' || e.name === 'AbortError' ? `no answer within ${TIMEOUT_MS / 1000} s` : `${e.name}: ${e.cause && e.cause.code || e.message}`;
      if (attempt < TRIES) { const p = 5000 * attempt; log(`${tag} → ${why}; waiting ${p / 1000} s, then trying again`); await sleep(p); continue; }
      log(`${tag} → ${why}; giving up on this page`);
      throw new StopRun(`could not reach ${short} after ${TRIES} tries (${why}). Check your internet connection and run again`);
    }
    if (res.ok) {
      refusals = 0;
      if (!opt.quiet) log(`${tag} → ${res.status} (${secs()})`);
      if (/just a moment|cf-chl|captcha/i.test(text.slice(0, 3000)) && !/item_nutrition|vue-item|rest_item_list/.test(text))
        throw new StopRun('the site answered with a bot check (Cloudflare) instead of the page; try again later');
      return text;
    }
    if (res.status === 404 || res.status === 410) { log(`${tag} → ${res.status} not found, skipped`); return null; }
    if (res.status === 403 || res.status === 429 || res.status >= 500) {
      if (res.status !== 500) refusals++;
      if (refusals >= 5) throw new StopRun(`the site refused ${refusals} requests in a row (HTTP ${res.status}); stopping to be polite. Try again later`);
      if (attempt < TRIES) { const p = Math.min(120000, 15000 * 2 ** (attempt - 1)); log(`${tag} → HTTP ${res.status}; waiting ${p / 1000} s, then trying again`); await sleep(p); continue; }
    }
    log(`${tag} → HTTP ${res.status}, skipped`);
    return null;
  }
}
// Firebase calls: never wait forever
function withTimeout(promise, ms, what) {
  let t; return Promise.race([promise.finally(() => clearTimeout(t)),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} took longer than ${ms / 1000} s (check your internet, Firebase config and Firestore rules)`)), ms); })]);
}

async function checkRobots(opt) {
  const txt = await get(SITE + '/robots.txt', opt) || '';
  const dis = []; let applies = false;
  for (const line of txt.split(/\r?\n/)) {
    const [k, ...rest] = line.split(':'); const v = rest.join(':').trim();
    if (/^user-agent$/i.test(k.trim())) applies = v === '*' || /pfc-food-updater/i.test(v);
    else if (applies && /^disallow$/i.test(k.trim()) && v) dis.push(v);
  }
  return p => dis.some(d => p.startsWith(d));
}

// ---------------------------------------------------------------- state and output
async function readJson(file, dflt) { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return dflt; } }
async function writeAtomic(file, text) { const tmp = file + '.tmp'; await fs.writeFile(tmp, text); await fs.rename(tmp, file); }
const hash = obj => crypto.createHash('sha1').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
const daysOld = iso => iso ? (Date.now() - Date.parse(iso)) / 864e5 : Infinity;
const r1 = v => v == null ? null : Math.round(v * 10) / 10;

// Compact item rows used by both the offline foods.js and Firebase:
// n name, k menu section, s serving text, w serving grams (null if the site gives none), p/f/c/fb grams per serving, cal, u page path
function restaurantRows(r) {
  const rows = [];
  for (const it of Object.values(r.items)) {
    for (const v of it.variants || []) {
      const n = v.nutrition;
      if (n.p == null || n.f == null || n.c == null) continue;
      rows.push({ n: v.title || it.title || it.slug, k: it.section, s: n.s || '1 serving', w: n.w, p: r1(n.p), f: r1(n.f), c: r1(n.c), fb: r1(Math.min(n.fb || 0, n.c)), cal: n.cal, u: v.path });
    }
  }
  rows.sort((a, b) => a.k.localeCompare(b.k) || a.n.localeCompare(b.n));
  return rows;
}

function buildFastFood(state) {
  const restaurants = [];
  for (const [id, r] of Object.entries(state.restaurants).sort()) {
    const items = restaurantRows(r);
    if (!items.length) continue;
    restaurants.push({ id, name: r.name, updated: r.updated, hash: hash(items), items });
  }
  return { source: 'fastfoodnutrition.org', url: SITE, restaurants };
}

const OFF_MARKER = '// ===== OPEN FOOD FACTS: generated by update-foods.mjs --off — do not edit this part =====';
function fastFoodText(ff) {
  return MARKER + '\nwindow.FAST_FOOD = {"source":' + JSON.stringify(ff.source) + ',"url":' + JSON.stringify(ff.url) + ',"restaurants":[\n' +
    ff.restaurants.map(r => '{"id":' + JSON.stringify(r.id) + ',"name":' + JSON.stringify(r.name) + ',"updated":' + JSON.stringify(r.updated) +
      ',"hash":' + JSON.stringify(r.hash) + (r.local ? ',"local":true' : '') + (r.url ? ',"url":' + JSON.stringify(r.url) : '') + ',"items":[\n' + r.items.map(i => JSON.stringify(i)).join(',\n') + ']}').join(',\n') + '\n]};\n';
}
function offText(rows, info) {
  return OFF_MARKER + '\n// Contains data from Open Food Facts (https://world.openfoodfacts.org), available under the Open Database License\n' +
    '// (https://opendatacommons.org/licenses/odbl/1-0/). ' + info + '\n' +
    '// Values per 100 g; w = grams in one serving if known; k = category in this app; id = barcode.\n' +
    'window.OFF_FOODS = [\n' + rows.map(r => JSON.stringify(r)).join(',\n') + '\n];\n\n';
}
// foods.js = [hand-made part: FOOD_DATA] [USDA part] [Open Food Facts part] [fast food part]; only the parts given are replaced
async function writeFoodsJs(file, parts) {
  let old = '';
  try { old = await fs.readFile(file, 'utf8'); } catch { /* new file */ }
  let iU = old.indexOf(USDA_MARKER);
  if (iU < 0) { iU = old.search(/^\/\/ Full USDA list/m); if (iU < 0) iU = old.search(/^window\.USDA_FOODS/m); }   // older foods.js
  const iO = old.indexOf(OFF_MARKER), iF = old.indexOf(MARKER);
  const starts = [iU, iO, iF].filter(i => i >= 0);
  const part = s => s < 0 ? '' : old.slice(s, Math.min(old.length, ...starts.filter(i => i > s)));
  const head = old.slice(0, Math.min(old.length, ...starts)) || 'window.FOOD_DATA = window.FOOD_DATA || [];\n\n';
  const next = head + (parts.usda ?? part(iU)) + (parts.off ?? part(iO)) + (parts.ff ?? part(iF));
  if (next === old) return false;
  await writeAtomic(file, next);
  return true;
}

// ---------------------------------------------------------------- Open Food Facts export
const OFF_CSV = process.env.OFF_CSV || 'https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz';   // env: only for testing
const OFF_DELTA = process.env.OFF_DELTA || 'https://static.openfoodfacts.org/data/delta/';
// category tags (general → specific, e.g. "en:dairies,en:fermented-milk-products,en:yogurts") → this app's categories
const OFF_RULES = [
  [/chocolate|candies|confectioner|sweet-snack|dessert|ice-cream|frozen-dessert|cake|biscuit|cookie|sweet-pastr|pastries|jam|honey|sweet-spread|syrup|sugar|marshmallow|gummies|candy/, 'Sweets'],
  [/meal|pizza|soup|sandwich|prepared|dishes|lasagn|burrito|frozen-food|ready|instant-noodle|salads?-prepared/, 'Mixed dishes'],
  [/beverage|drink|juice|nectar|plant-based-milk|milk-substitute|soda|water|coffee|tea|smoothie/, 'Beverages'],
  [/seafood|fish|shrimp|tuna|salmon|crustacean|mollusc|sardine/, 'Seafood'],
  [/meat|poultry|chicken|beef|pork|sausage|ham|bacon|turkey|jerky|charcuterie/, 'Meats'],
  [/cheese|yogurt|yoghurt|dair|egg|cream|milk|kefir/, 'Dairy food and eggs'],
  [/fats|oil|butter|margarine|ghee|lard/, 'Oils and butters'],
  [/nut|seed|legume|bean|pulse|lentil|chickpea|hummus|tofu|peanut/, 'Nuts and beans'],
  [/fruit|berr|apple|banana|grape|citrus|raisin/, 'Fruits'],
  [/vegetable|salad|tomato|potato|mushroom|pickle|olive/, 'Vegetables'],
  [/condiment|sauce|ketchup|mustard|mayonnaise|dressing|sweetener|spice|seasoning|vinegar|salt|herb/, 'Condiments'],
  [/cereal|bread|pasta|flour|rice|grain|cracker|snack|bakery|breakfast|chip|crisp|noodle|tortilla|bagel/, 'Carbs and flours'],
];
function offCategory(tags) {
  const list = (Array.isArray(tags) ? tags : String(tags || '').split(',')).map(t => t.trim().replace(/^[a-z]{2}:/, '')).filter(Boolean);
  for (let i = list.length - 1; i >= 0; i--)            // most specific tag first
    for (const [re, cat] of OFF_RULES) if (re.test(list[i])) return cat;
  return null;
}
const fnum = v => { if (v == null || v === '') return null; const n = +v; return Number.isFinite(n) ? n : null; };
// one product → pool record, or null if it doesn't pass the filters
function offRecord(x, country) {
  const name = String(x.name || '').replace(/\s+/g, ' ').trim();
  if (!x.code || name.length < 2) return null;
  const countries = Array.isArray(x.countries) ? x.countries.join(',') : String(x.countries || '');
  if (country !== 'all' && !countries.split(',').some(c => c.trim().replace(/^[a-z]{2}:/, '') === country)) return null;
  const p = fnum(x.p), f = fnum(x.f), c = fnum(x.c);
  if (p == null || f == null || c == null || p < 0 || f < 0 || c < 0 || p + f + c > 105 || p + f + c <= 0) return null;   // missing or impossible values
  const k = offCategory(x.categories);
  if (!k) return null;                                   // no usable category: usually an incomplete product
  const fb = Math.min(Math.max(fnum(x.fb) || 0, 0), c);
  const brand = (Array.isArray(x.brands) ? x.brands[0] : String(x.brands || '').split(',')[0] || '').replace(/^[a-z]{2}:/, '').trim();
  const w = fnum(x.sq);
  const r = { id: String(x.code), n: name, k, p: +p.toFixed(2), f: +f.toFixed(2), c: +c.toFixed(2) };
  if (brand) r.b = brand;
  if (fb) r.fb = +fb.toFixed(2);
  if (w && w > 0 && w < 2000) r.w = +w.toFixed(1);
  r.u = fnum(x.scans) || 0;
  return r;
}
// read a gzipped file from the web line by line, as it downloads
async function* gzLines(url) {
  const { Readable } = await import('node:stream');
  const zlib = await import('node:zlib');
  const readline = await import('node:readline');
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const total = +res.headers.get('content-length') || 0;
  let got = 0, lastLog = Date.now();
  const src = Readable.fromWeb(res.body);
  src.on('data', ch => {
    got += ch.length;
    if (Date.now() - lastLog > 15000) { lastLog = Date.now(); log(`  downloaded ${(got / 1e6).toFixed(0)} MB${total ? ` of ${(total / 1e6).toFixed(0)} MB` : ''}`); }
  });
  const rl = readline.createInterface({ input: src.pipe(zlib.createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) yield line;
}
async function offFullImport(opt, pool) {
  log(`Open Food Facts: reading the full export (about 1 GB; this takes a while)… ${OFF_CSV}`);
  let header = null, idx, lines = 0, kept = 0;
  for await (const line of gzLines(OFF_CSV)) {
    if (!header) {
      header = line.split('\t');
      idx = Object.fromEntries(['code', 'product_name', 'brands', 'countries_tags', 'categories_tags', 'serving_quantity', 'unique_scans_n',
        'proteins_100g', 'fat_100g', 'carbohydrates_100g', 'fiber_100g'].map(k => [k, header.indexOf(k)]));
      const missing = ['code', 'product_name', 'proteins_100g', 'fat_100g', 'carbohydrates_100g', 'countries_tags', 'categories_tags'].filter(k => idx[k] < 0);
      if (missing.length) throw new Error('The Open Food Facts export has changed; missing columns: ' + missing.join(', '));
      continue;
    }
    lines++;
    const v = line.split('\t'), g = k => idx[k] >= 0 ? v[idx[k]] : undefined;
    const r = offRecord({ code: g('code'), name: g('product_name'), brands: g('brands'), countries: g('countries_tags'), categories: g('categories_tags'),
      sq: g('serving_quantity'), scans: g('unique_scans_n'), p: g('proteins_100g'), f: g('fat_100g'), c: g('carbohydrates_100g'), fb: g('fiber_100g') }, opt.offCountry);
    if (r) { pool[r.id] = r; kept++; }
    if (lines % 250000 === 0) log(`  ${lines.toLocaleString()} products read, ${kept.toLocaleString()} kept`);
  }
  log(`Open Food Facts: ${lines.toLocaleString()} products read, ${kept.toLocaleString()} kept (country ${opt.offCountry}, complete protein/fat/carbs, known category)`);
}
async function offDeltaFiles(opt) {
  const txt = await get(OFF_DELTA + 'index.txt', { ...opt, quiet: true }) || '';
  // names look like openfoodfacts_products_<from>_<to>.json.gz; oldest first
  return txt.split(/\s+/).filter(n => /\.json\.gz$/.test(n)).map(n => ({ n, to: +(n.match(/_(\d+)\.json\.gz$/) || [])[1] || 0 })).sort((a, b) => a.to - b.to);
}
async function runOFF(opt) {
  const store = await readJson(opt.offPool, null);
  const fresh = !store || opt.offFull || store.country !== opt.offCountry;
  const st = fresh ? { country: opt.offCountry, lastDelta: 0, products: {} } : store;
  const deltas = await offDeltaFiles(opt);
  if (fresh) {
    const newest = deltas.length ? deltas[deltas.length - 1].to : 0;
    await offFullImport(opt, st.products);
    st.lastDelta = newest;                    // changes after the export are picked up by the next run's change files
  } else {
    const todo = deltas.filter(d => d.to > st.lastDelta);
    log(`Open Food Facts: ${todo.length} daily change file${todo.length === 1 ? '' : 's'} to apply`);
    for (const d of todo) {
      let n = 0, kept = 0;
      for await (const line of gzLines(OFF_DELTA + d.n)) {
        if (!line.trim()) continue;
        let x; try { x = JSON.parse(line); } catch { continue; }
        n++;
        const m = x.nutriments || {};
        const r = offRecord({ code: x.code, name: x.product_name || x.product_name_en, brands: x.brands, countries: x.countries_tags, categories: x.categories_tags,
          sq: x.serving_quantity, scans: x.unique_scans_n, p: m.proteins_100g, f: m.fat_100g, c: m.carbohydrates_100g, fb: m.fiber_100g }, opt.offCountry);
        if (r) { if (!r.u && st.products[r.id]) r.u = st.products[r.id].u; st.products[r.id] = r; kept++; }
        else if (x.code) delete st.products[String(x.code)];
      }
      st.lastDelta = d.to;
      log(`  ${d.n}: ${n.toLocaleString()} changed products, ${kept.toLocaleString()} kept`);
    }
  }
  await writeAtomic(opt.offPool, JSON.stringify(st));
  // one row per name + brand (the most scanned), then the opt.offMax most scanned products
  const best = new Map();
  for (const r of Object.values(st.products)) {
    const key = (r.n + '|' + (r.b || '')).toLowerCase();
    const o = best.get(key);
    if (!o || r.u > o.u) best.set(key, r);
  }
  const rows = [...best.values()].sort((a, b) => b.u - a.u || a.n.localeCompare(b.n)).slice(0, opt.offMax)
    .map(({ u, ...r }) => r).sort((a, b) => a.k.localeCompare(b.k) || a.n.localeCompare(b.n) || a.id.localeCompare(b.id));
  log(`Open Food Facts: ${Object.keys(st.products).length.toLocaleString()} products in the pool, ${rows.length.toLocaleString()} go into foods.js`);
  return offText(rows, `Country: ${opt.offCountry}; the ${rows.length} most-scanned products with complete protein, fat and carbs.`);
}

// ---------------------------------------------------------------- USDA FoodData Central (public domain)
// SR Legacy (frozen since 2018, about 7,800 foods) as CSV, plus Foundation Foods (new lab analyses, updated about twice a year) as JSON.
const USDA_PAGE = process.env.USDA_PAGE || 'https://fdc.nal.usda.gov/download-datasets';   // env: only for testing
const USDA_BASE = process.env.USDA_BASE || 'https://fdc.nal.usda.gov/fdc-datasets/';   // env: only for testing
const USDA_SR_FILE = 'FoodData_Central_sr_legacy_food_csv_2018-04.zip';
const USDA_FOUNDATION_FALLBACK = 'FoodData_Central_foundation_food_json_2026-10-29.zip';   // newest when this script was written
const USDA_MARKER = '// ===== USDA: generated by update-foods.mjs --usda — do not edit this part =====';
const USDA_GROUPS = {
  '0100': 'Dairy and Egg Products', '0200': 'Spices and Herbs', '0300': 'Baby Foods', '0400': 'Fats and Oils', '0500': 'Poultry Products',
  '0600': 'Soups, Sauces, and Gravies', '0700': 'Sausages and Luncheon Meats', '0800': 'Breakfast Cereals', '0900': 'Fruits and Fruit Juices',
  '1000': 'Pork Products', '1100': 'Vegetables and Vegetable Products', '1200': 'Nut and Seed Products', '1300': 'Beef Products', '1400': 'Beverages',
  '1500': 'Finfish and Shellfish Products', '1600': 'Legumes and Legume Products', '1700': 'Lamb, Veal, and Game Products', '1800': 'Baked Products',
  '1900': 'Sweets', '2000': 'Cereal Grains and Pasta', '2100': 'Fast Foods', '2200': 'Meals, Entrees, and Side Dishes', '2500': 'Snacks',
  '3500': 'American Indian/Alaska Native Foods', '3600': 'Restaurant Foods' };
const USDA_CODE_BY_NAME = Object.fromEntries(Object.entries(USDA_GROUPS).map(([k, v]) => [v.toLowerCase(), k]));
const USDA_BASE_CAT = { '0100': 'Dairy food and eggs', '0200': 'Condiments', '0400': 'Oils and butters', '0500': 'Meats', '0600': 'Condiments',
  '0700': 'Meats', '0800': 'Carbs and flours', '0900': 'Fruits', '1000': 'Meats', '1100': 'Vegetables', '1200': 'Nuts and beans', '1300': 'Meats',
  '1400': 'Beverages', '1500': 'Seafood', '1600': 'Nuts and beans', '1700': 'Meats', '1800': 'Carbs and flours', '1900': 'Sweets',
  '2000': 'Carbs and flours', '2100': 'Mixed dishes', '2200': 'Mixed dishes', '2500': 'Carbs and flours', '3500': 'Mixed dishes', '3600': 'Mixed dishes' };

// USDA food group + food name -> this app's category (null = leave out)
function usdaCategory(grp, name) {
  const n = name.toLowerCase();
  const has = (...res) => res.some(r => r.test(n));
  const first = n.split(',')[0];
  const juice = () => (first.includes('juice') || first.includes('nectar') || n.includes('juice drink')) && !n.includes('packed in');
  if (grp === '0300') return null;                                  // baby foods: left out
  if (grp === '0900' && juice()) return 'Beverages';
  if (grp === '0100') {
    if (n.startsWith('butter')) return 'Oils and butters';
    if (has(/dried/, /\bdry\b/, /powder/, /condensed/, /evaporated/)) return 'Dairy food and eggs';
    if (has(/^milk\b.*\bfluid\b/, /^milk, (whole|reduced|lowfat|nonfat|buttermilk)/, /^beverage/, /eggnog/, /^milk shakes/, /^milk, chocolate/)) return 'Beverages';
    return 'Dairy food and eggs';
  }
  if (grp === '0400') {
    if (has(/salad dressing/, /mayonnaise/, /sandwich spread/, /^dressing/, /dip\b/)) return 'Condiments';
    return 'Oils and butters';
  }
  if (grp === '0600') {
    if (n.startsWith('soup') || has(/\bsoup\b/, /\bchowder\b/, /\bbroth\b/, /\bstock\b/, /\bbouillon\b/, /bisque/, /tortilla/, /\bchili\b/, /gumbo/, /noodle/, /minestrone/) ||
      (/^(campbell|healthy request|swanson|progresso)/.test(n) && !has(/sauce/, /gravy/, /salsa/))) return 'Mixed dishes';
    return 'Condiments';
  }
  if (grp === '1200' || grp === '1600') {
    if (has(/peanut butter/, /\w+ butter\b/, /tahini/, /\bspread\b/)) return 'Oils and butters';
    if (has(/soymilk/, /\bmilk\b/, /beverage/)) return 'Beverages';
    if (n.startsWith('oil')) return 'Oils and butters';
    return 'Nuts and beans';
  }
  if (grp === '1100') return juice() || has(/smoothie/) ? 'Beverages' : 'Vegetables';
  if (grp === '1900') return 'Sweets';
  if (grp === '2500') {
    if (has(/jerky/, /meat-based/, /\bmeat\b/, /pork skins/, /beef/, /sausage/, /chicken/)) return 'Meats';
    if (has(/trail mix/, /\bnuts?\b/, /seeds?\b/, /almond/, /peanut/)) return 'Nuts and beans';
    if (has(/banana chips/, /dried fruit/, /^snacks, fruit leather/)) return 'Fruits';
    if (has(/fruit roll/, /fruit snack/, /candy/, /yogurt.covered/, /chocolate/)) return 'Sweets';
    return 'Carbs and flours';
  }
  if (grp === '1800') {
    if (has(/\bcake\b/, /\bcookies?\b/, /\bpie\b/, /\bpastry\b/, /doughnut/, /danish/, /brownie/, /frosting/, /cheesecake/, /sweet rolls?/, /eclair/,
      /cream puff/, /strudel/, /turnover/, /toaster pastr/)) return 'Sweets';
    return 'Carbs and flours';
  }
  if (grp === '3500') {
    if (has(/cockles/, /sea cucumber/, /ascidian/, /oopah/, /tunicate/, /herring/, /chiton/, /mussel/, /shrimp/)) return 'Seafood';
    if (has(/buffalo/, /owl/, /sea lion/, /ptarmigan/, /grouse/, /mutton(?!.*stew)/)) return 'Meats';
    if (has(/melon/, /prickly pear/, /cactus fruit/)) return 'Fruits';
    if (has(/agave/, /turnip/, /nettle/, /willow/, /cattail/, /chokecherr.*leaves/)) return 'Vegetables';
    if (has(/nuts/, /pinon/, /seeds?\b/)) return 'Nuts and beans';
    if (has(/\bfish\b/, /salmon/, /whitefish/, /smelt/, /herring/, /seal/, /whale/, /walrus/, /oyster/, /clam/, /octopus/, /\broe\b/, /char\b/, /trout/,
      /sheefish/, /burbot/, /cisco/, /blackfish/))
      return has(/seal/, /whale/, /walrus/) && !has(/oil/) ? 'Meats' : (has(/\boil\b/) ? 'Oils and butters' : 'Seafood');
    if (has(/caribou/, /moose/, /elk/, /deer/, /bison/, /beaver/, /muskrat/, /duck/, /goose/, /squirrel/, /rabbit/, /bear/, /mutton/, /steelhead/, /stew/))
      return has(/stew/, /soup/) ? 'Mixed dishes' : 'Meats';
    if (has(/berr/, /fruit/, /chokecherr/, /plum/, /apple/, /rose hips/)) return 'Fruits';
    if (has(/corn/, /bread/, /tortilla/, /frybread/, /acorn/, /mush/, /blue corn/, /tamale/, /wheat/)) return 'Carbs and flours';
    if (has(/\boil\b/, /fat\b/, /tallow/, /lard/)) return 'Oils and butters';
    if (has(/tea\b/, /juice/)) return 'Beverages';
    if (has(/greens/, /leaves/, /root/, /shoots/, /stalks/, /cattail/, /fireweed/, /sourdock/, /willow/, /squash/, /lambsquarters/,
      /chiton|seaweed|mushroom|wild rice|beans|plant/)) return has(/wild rice/) ? 'Carbs and flours' : 'Vegetables';
    return 'Mixed dishes';
  }
  if (grp === '1400') return 'Beverages';
  if (grp === '0200') return 'Condiments';
  return USDA_BASE_CAT[grp] || null;
}

// --- minimal zip reading (the USDA files are ordinary zip files; no extra packages needed)
async function zipEntries(file) {
  const fh = await fs.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const tl = Math.min(size, 65557), tail = Buffer.alloc(tl);
    await fh.read(tail, 0, tl, size - tl);
    let e = -1;
    for (let i = tl - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new Error(`${path.basename(file)} is not a zip file (delete it and run again)`);
    const cdSize = tail.readUInt32LE(e + 12), cdOff = tail.readUInt32LE(e + 16);
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOff);
    const out = new Map();
    // walk the directory by signature (the count in USDA's zips is not always right)
    for (let p = 0; p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50;) {
      const method = cd.readUInt16LE(p + 10), csize = cd.readUInt32LE(p + 20), nl = cd.readUInt16LE(p + 28), el = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32);
      const lho = cd.readUInt32LE(p + 42), name = cd.toString('utf8', p + 46, p + 46 + nl);
      p += 46 + nl + el + cl;
      if (!csize || name.endsWith('/')) continue;
      if (csize === 0xffffffff || lho === 0xffffffff) throw new Error(`${path.basename(file)}: very large zip files are not supported`);
      const lh = Buffer.alloc(30);
      await fh.read(lh, 0, 30, lho);
      out.set(name.split('/').pop(), { method, start: lho + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28), csize });
    }
    return out;
  } finally { await fh.close(); }
}
function zipStream(file, ent) {
  const s = createReadStream(file, { start: ent.start, end: ent.start + ent.csize - 1 });
  return ent.method === 8 ? s.pipe(zlib.createInflateRaw()) : s;
}
async function zipText(file, ent) {
  const chunks = [];
  for await (const ch of zipStream(file, ent)) chunks.push(ch);
  return Buffer.concat(chunks).toString('utf8');
}
function parseCsvLine(s) {
  const out = [];
  let i = 0;
  while (i <= s.length) {
    if (s[i] === '"') {
      let v = ''; i++;
      for (;;) {
        const j = s.indexOf('"', i);
        if (j < 0) { v += s.slice(i); i = s.length; break; }
        v += s.slice(i, j);
        if (s[j + 1] === '"') { v += '"'; i = j + 2; } else { i = j + 1; break; }
      }
      out.push(v); i++;
    } else {
      const j = s.indexOf(',', i);
      if (j < 0) { out.push(s.slice(i)); break; }
      out.push(s.slice(i, j)); i = j + 1;
    }
  }
  return out;
}
async function* zipCsv(file, ent) {
  const rl = readline.createInterface({ input: zipStream(file, ent), crlfDelay: Infinity });
  let head = null, buf = '';
  for await (const line of rl) {
    buf = buf ? buf + '\n' + line : line;
    if ((buf.split('"').length - 1) % 2) continue;          // a quoted value goes on to the next line
    const v = parseCsvLine(buf); buf = '';
    if (!head) { head = v.map(h => h.replace(/^﻿/, '')); continue; }
    const o = {};
    head.forEach((h, i) => { o[h] = v[i]; });
    yield o;
  }
}
async function exists(file) { try { await fs.access(file); return true; } catch { return false; } }
async function downloadOnce(url, file) {
  if (await exists(file)) { log(`USDA: using ${path.basename(file)} (already downloaded)`); return; }
  log(`USDA: downloading ${url}`);
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15 * 60000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await pipeline(Readable.fromWeb(res.body), createWriteStream(file + '.tmp'));
  await fs.rename(file + '.tmp', file);
}
// newest Foundation Foods release: from the download page, else from the FoodData Central API's newest publication date
async function usdaFoundationName(opt) {
  if (opt.usdaFoundation) return opt.usdaFoundation;
  const pick = names => [...new Set(names)].sort().at(-1);
  try {
    const res = await fetch(USDA_PAGE, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
    const html = res.ok ? await res.text() : '';
    const names = html.match(/FoodData_Central_foundation_food_json_\d{4}-\d{2}-\d{2}\.zip/g);
    if (names) return pick(names);
  } catch { /* try the API */ }
  try {
    const res = await fetch('https://api.nal.usda.gov/fdc/v1/foods/list?dataType=Foundation&pageSize=1&sortBy=publishedDate&sortOrder=desc&api_key=' +
      encodeURIComponent(opt.usdaKey), { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
    const j = res.ok ? await res.json() : [];
    const d = String((j[0] || {}).publicationDate || '');
    const m = d.match(/^(\d{4})-(\d{2})-(\d{2})/) || d.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m) {
      const iso = m[1].length === 4 ? `${m[1]}-${m[2]}-${m[3]}` : `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
      const name = `FoodData_Central_foundation_food_json_${iso}.zip`;
      const head = await fetch(USDA_BASE + name, { method: 'HEAD', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
      if (head.ok) return name;
    }
  } catch { /* fall back */ }
  // newest one already downloaded, else the one this script knows
  try {
    const have = (await fs.readdir(opt.usdaDir)).filter(n => /^FoodData_Central_foundation_food_json_\d{4}-\d{2}-\d{2}\.zip$/.test(n));
    if (have.length) return pick(have.concat(USDA_FOUNDATION_FALLBACK));
  } catch { /* none */ }
  log(`USDA: couldn't find the newest Foundation Foods file; using ${USDA_FOUNDATION_FALLBACK} (override with --usda-foundation NAME)`);
  return USDA_FOUNDATION_FALLBACK;
}
const USDA_NUTRIENTS = { 1003: 'p', 1004: 'f', 1085: 'f2', 1005: 'c', 1050: 'c2', 1079: 'fb' };
function usdaPortionText(amount, unit, modifier, desc) {
  const a = +amount, u = unit && !/^(undetermined|RACC)$/i.test(unit) ? unit : '';
  const what = [u, modifier || desc].filter(Boolean).join(' ').trim();
  if (!what) return '1 serving';
  return (Number.isFinite(a) && a > 0 ? String(+a.toFixed(3)) + ' ' : '') + what;
}
const r2 = v => Math.round(v * 100) / 100;
function usdaRowOf(id, name, grp, nut, portion) {
  const k = grp ? usdaCategory(grp, name) : null;
  if (!k) return null;
  const p = nut.p, f = nut.f ?? nut.f2, c = nut.c ?? nut.c2;
  if (p == null || f == null || c == null) return null;
  const row = { n: name, k, s: portion ? portion.text : '100 g' };
  if (portion) row.w = r2(portion.g);
  Object.assign(row, { p: r2(p), f: r2(f), c: r2(c) });
  const fb = Math.min(nut.fb || 0, c);
  if (fb > 0) row.fb = r2(fb);
  row.id = id;
  return row;
}
async function runUSDA(opt) {
  const common = new Set(((await readFoodsJs(opt.foods).catch(() => ({}))).FOOD_DATA || []).map(d => String(d.name).toLowerCase()));
  const srFile = path.join(opt.usdaDir, USDA_SR_FILE);
  await downloadOnce(USDA_BASE + USDA_SR_FILE, srFile);
  const fName = await usdaFoundationName(opt);
  const fFile = path.join(opt.usdaDir, fName);
  await downloadOnce(USDA_BASE + fName, fFile);

  // SR Legacy (CSV tables)
  log('USDA: reading SR Legacy…');
  const z = await zipEntries(srFile);
  const need = n => { const e = z.get(n); if (!e) throw new Error(`USDA's file has changed: ${n} is missing from ${USDA_SR_FILE}`); return e; };
  const cats = new Map(), ndb = new Map(), units = new Map(), sr = new Map();
  for await (const r of zipCsv(srFile, need('food_category.csv'))) cats.set(r.id, String(r.code).padStart(4, '0'));
  for await (const r of zipCsv(srFile, need('sr_legacy_food.csv'))) ndb.set(r.fdc_id, String(r.NDB_number).padStart(5, '0'));
  for await (const r of zipCsv(srFile, need('measure_unit.csv'))) units.set(r.id, r.name);
  for await (const r of zipCsv(srFile, need('food.csv'))) {
    if (r.data_type === 'sr_legacy_food') sr.set(r.fdc_id, { name: r.description, grp: cats.get(r.food_category_id), nut: {}, portion: null });
  }
  for await (const r of zipCsv(srFile, need('food_nutrient.csv'))) {
    const f = sr.get(r.fdc_id), k = USDA_NUTRIENTS[r.nutrient_id];
    if (f && k && r.amount !== '' && r.amount != null) f.nut[k] = +r.amount;
  }
  for await (const r of zipCsv(srFile, need('food_portion.csv'))) {
    const f = sr.get(r.fdc_id), g = +r.gram_weight, seq = +r.seq_num || 99;
    if (!f || !(g > 0) || (f.portion && f.portion.seq <= seq)) continue;
    f.portion = { seq, g, text: usdaPortionText(r.amount, units.get(r.measure_unit_id), r.modifier, r.portion_description) };
  }

  // Foundation Foods (one JSON file)
  log(`USDA: reading Foundation Foods (${fName})…`);
  const fz = await zipEntries(fFile);
  const jsonEnt = [...fz.entries()].find(([n]) => n.endsWith('.json'));
  if (!jsonEnt) throw new Error(`${fName} has no JSON file inside`);
  const fj = JSON.parse(await zipText(fFile, jsonEnt[1]));
  const foundation = fj.FoundationFoods || Object.values(fj).find(Array.isArray) || [];

  const out = new Map();              // lower-case name -> row
  const byNdb = new Map();            // NDB number -> name key, so a Foundation food replaces the same SR food
  let skipped = 0, dup = 0;
  for (const [fdc, f] of sr) {
    const row = usdaRowOf(ndb.get(fdc) || 'fdc' + fdc, f.name, f.grp, f.nut, f.portion);
    if (!row) { skipped++; continue; }
    if (common.has(row.n.toLowerCase())) { dup++; continue; }
    out.set(row.n.toLowerCase(), row);
    if (ndb.get(fdc)) byNdb.set(ndb.get(fdc), row.n.toLowerCase());
  }
  let fCount = 0;
  for (const x of foundation) {
    const nut = {};
    for (const n of x.foodNutrients || []) { const k = USDA_NUTRIENTS[n.nutrient && n.nutrient.id]; if (k && n.amount != null) nut[k] = +n.amount; }
    let portion = null;
    const ps = (x.foodPortions || []).filter(q => +q.gramWeight > 0)
      .map(q => ({ seq: +q.sequenceNumber || 99, racc: /^RACC$/i.test(q.measureUnit && q.measureUnit.name || ''), g: +q.gramWeight,
        text: usdaPortionText(q.amount ?? q.value, q.measureUnit && q.measureUnit.name, q.modifier, q.portionDescription) }))
      .sort((a, b) => a.racc - b.racc || a.seq - b.seq);
    if (ps.length) portion = ps[0];
    const grp = USDA_CODE_BY_NAME[String(x.foodCategory && x.foodCategory.description || '').toLowerCase()];
    const row = usdaRowOf('fdc' + x.fdcId, String(x.description || '').trim(), grp, nut, portion);
    if (!row) { skipped++; continue; }
    if (common.has(row.n.toLowerCase())) { dup++; continue; }
    const same = x.ndbNumber && byNdb.get(String(x.ndbNumber).padStart(5, '0'));
    if (same) out.delete(same);
    out.set(row.n.toLowerCase(), row);
    fCount++;
  }
  const rows = [...out.values()].sort((a, b) => a.k.localeCompare(b.k) || a.n.localeCompare(b.n));
  log(`USDA: ${rows.length.toLocaleString()} foods (${fCount} from Foundation Foods); ${skipped} left out (baby foods or missing protein/fat/carbs), ${dup} already in the common list`);
  const date = (fName.match(/\d{4}-\d{2}-\d{2}/) || [''])[0];
  return USDA_MARKER + '\n// Full USDA list: SR Legacy (2018) + Foundation Foods (' + date + '), USDA Agricultural Research Service, FoodData Central (public domain).\n' +
    '// Values per 100 g; s/w = a common portion and its grams. k = category in this app (mapped from USDA food groups).\n' +
    'window.USDA_FOODS = [\n' + rows.map(r => JSON.stringify(r)).join(',\n') + '\n];\n\n';
}

// read foods.js the way a browser would (it only assigns window.* variables)
async function readFoodsJs(file) {
  const src = await fs.readFile(file, 'utf8');
  const ctx = { window: {} };
  vm.runInNewContext(src, ctx, { timeout: 60000 });
  return ctx.window;
}

// ---------------------------------------------------------------- Cloudflare (static files on a Workers site)
// The online app asks Cloudflare for small files instead of loading all of foods.js:
//   manifest.json            which data version is current, the restaurant list, counts (cached 5 minutes)
//   v/<version>/s/<key>.json  search pieces: every food with a word starting with <key> ("chi" -> chicken, chili, ...)
//   v/<version>/usda.json     the full USDA list (Settings > Food list > All USDA foods)
//   v/<version>/ff/<id>.json  one restaurant's menu
// Files under v/<version>/ never change (a new version gets a new folder), so browsers and Cloudflare keep them for a year.
// Static files on Cloudflare Workers are free and unlimited, and no code runs on Cloudflare at all.
const CF_SHARD_MAX = 1500;           // a search piece with more foods than this is split by one more letter
const CF_KEEP_VERSIONS = 2;          // keep the previous version too, so pages that are open during an update keep working
const normText = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
// words too common to search by (the app picks another word of the search for the lookup; must match foods_config.js)
const CF_STOP = new Set(['and', 'with', 'without', 'or', 'of', 'in', 'the', 'to', 'from', 'for', 'made', 'added', 'not', 'no', 'oz', 'fl', 'ns', 'nfs']);
const tokensOf = s => normText(s).split(/[^a-z0-9]+/).filter(t => t.length >= 2 && !CF_STOP.has(t));
const CF_HEADERS = `# Made by update-foods.mjs. Lets the PFC app (any web address, also a file opened from disk) read these files.
/*
  Access-Control-Allow-Origin: *
  X-Content-Type-Options: nosniff
/v/*
  ! Cache-Control
  Cache-Control: public, max-age=31536000, immutable
/manifest.json
  ! Cache-Control
  Cache-Control: public, max-age=300, stale-while-revalidate=86400
`;
const CF_WRANGLER = `{
  // Cloudflare settings for the PFC food data. "name" becomes the address: https://<name>.<your-subdomain>.workers.dev
  "name": "pfc-foods",
  "compatibility_date": "2025-11-01",
  // static files only: no Worker code runs, so requests are free and unlimited
  "assets": { "directory": "./public", "not_found_handling": "none" }
}
`;
// search pieces by word start: 2 letters, or more where a piece would be too big (hay[i] = the searchable text of row i)
function makeShards(hay) {
  const byKey = new Map();
  hay.forEach((h, i) => { for (const t of new Set(tokensOf(h))) { const k = t.slice(0, 2); (byKey.get(k) || byKey.set(k, []).get(k)).push([i, t]); } });
  // split: piece key -> the letters of its longer pieces, biggest first ("chi" -> "cplm…" for chic…, chip…, chil…, chim…)
  const shards = new Map(), split = {};
  const place = (key, list) => {
    const ids = new Set(list.map(x => x[0]));
    if (ids.size <= CF_SHARD_MAX || key.length >= 5) { shards.set(key, ids); return; }
    const here = new Set(), sub = new Map();
    for (const [i, t] of list) {
      if (t.length <= key.length) here.add(i);
      else { const k = t.slice(0, key.length + 1); (sub.get(k) || sub.set(k, []).get(k)).push([i, t]); }
    }
    split[key] = [...sub].sort((a, b) => b[1].length - a[1].length).map(([k]) => k.slice(-1)).join('');
    if (here.size) shards.set(key, here);
    for (const [k, l] of sub) place(k, l);
  };
  for (const [k, l] of byKey) place(k, l);
  return { shards, split };
}
const bigShards = shards => Object.fromEntries([...shards].filter(([, ids]) => ids.size > CF_SHARD_MAX).map(([k, ids]) => [k, ids.size]).sort());
// Recipes tab files: r/s/<key>.json search pieces (short rows), r/d/<n>.json full recipes (RX_BUCKET per file, by id), r/picks.json
const RX_BUCKET = 40, RX_PICKS = 240, RX_KETO = 1200;
function recipeFiles(recipes, files) {
  const imgs = recipes.map(r => r.img).filter(Boolean);
  let base = imgs[0] || '';
  for (const u of imgs) { let i = 0; while (i < base.length && base[i] === u[i]) i++; base = base.slice(0, i); if (!base) break; }
  base = base.slice(0, base.lastIndexOf('/') + 1);
  const im = u => u && base && u.startsWith(base) ? u.slice(base.length) : u;
  // recipes whose weights we corrected show the ingredient total: the recipe's own numbers came from the wrong weights
  const nut = r => r.fx ? r.cm : r.st;
  const per = (r, k) => r1(nut(r)[k] / r.sv);
  const words = a => (a || []).join(' ');
  const short = r => ({ i: r.id, n: r.n, s: r.src, im: im(r.img), sv: r.sv, k: Math.round(nut(r).k / r.sv), p: per(r, 'p'), f: per(r, 'f'), c: per(r, 'c'), fb: per(r, 'fb'), v: r.v, ...(r.al ? { al: r.al } : {}), ...(r.kt ? { kt: 1 } : {}),
    h: [words(r.cu), words(r.dt)].join(' ').trim() });   // not meal type: "lunch/dinner" is on most recipes and made one huge search piece
  const rows = recipes.map(short);
  // recipes whose page is gone stay in the r/d files (recipe numbers must not shift) but are left out of search and the lists
  const { shards, split } = makeShards(recipes.map((r, i) => r.dead ? '' : r.n + ' ' + rows[i].h));
  for (const [k, ids] of shards) files.set(`r/s/${k}.json`, '[' + [...ids].sort((a, b) => a - b).map(i => JSON.stringify(rows[i])).join(',\n') + ']');
  for (let b = 0; b * RX_BUCKET < recipes.length; b++)
    files.set(`r/d/${b}.json`, '[' + recipes.slice(b * RX_BUCKET, (b + 1) * RX_BUCKET).map(r => JSON.stringify({ ...r, img: im(r.img) })).join(',\n') + ']');
  // picks for the tab's first screen: verified, low in carbs, with a photo, a real meal; mixed across dish types
  const carbPctOf = x => { const t = x.p * 4 + x.f * 9 + x.c * 4; return t > 0 ? x.c * 4 / t * 100 : 100; };
  const good = rows.filter(x => !recipes[x.i].dead && x.v === 'ok' && x.im && x.k >= 150 && carbPctOf(x) <= 20).sort((a, b) => carbPctOf(a) - carbPctOf(b));
  const byDish = new Map();
  for (const x of good) { const d = (recipes[x.i].dt || [])[0] || 'other'; (byDish.get(d) || byDish.set(d, []).get(d)).push(x); }
  const picks = [], lists = [...byDish.values()];
  for (let i = 0; picks.length < RX_PICKS && lists.some(l => l.length > i); i++) for (const l of lists) if (l[i] && picks.length < RX_PICKS) picks.push(l[i]);
  files.set('r/picks.json', '[' + picks.map(x => JSON.stringify(x)).join(',\n') + ']');
  // keto list for the Keto filter's first screen: Keto-Friendly recipes, confirmed ones with a photo first, mixed across dish types
  const ketoAll = rows.filter(x => x.kt && !recipes[x.i].dead);
  const kRank = x => (x.v === 'ok' ? 0 : 2) + (x.im ? 0 : 1);
  const kByDish = new Map();
  for (const x of [...ketoAll].sort((a, b) => kRank(a) - kRank(b) || carbPctOf(a) - carbPctOf(b))) { const d = kRank(x) + ':' + ((recipes[x.i].dt || [])[0] || 'other'); (kByDish.get(d) || kByDish.set(d, []).get(d)).push(x); }
  const keto = [];
  for (const rk of [0, 1, 2, 3]) {
    const lists = [...kByDish.entries()].filter(e => e[0].startsWith(rk + ':')).map(e => e[1]);
    for (let i = 0; keto.length < RX_KETO && lists.some(l => l.length > i); i++) for (const l of lists) if (l[i] && keto.length < RX_KETO) keto.push(l[i]);
  }
  files.set('r/keto.json', '[' + keto.map(x => JSON.stringify(x)).join(',\n') + ']');
  const count = { ok: 0, check: 0, partial: 0 };
  for (const r of recipes) if (!r.dead) count[r.v] = (count[r.v] || 0) + 1;
  // recipe sources for the Source menu, most recipes first
  const bySrc = new Map();
  for (const r of recipes) if (r.src) bySrc.set(r.src, (bySrc.get(r.src) || 0) + 1);
  const sources = [...bySrc.entries()].sort((a, b) => b[1] - a[1]).slice(0, 60);
  return { count: recipes.length, bucket: RX_BUCKET, imgBase: base, split, big: bigShards(shards), verified: count, picks: picks.length, keto: ketoAll.length, ketoList: keto.length, sources };
}
async function buildCloudflare(opt) {
  const W = await readFoodsJs(opt.foods);
  const usda = W.USDA_FOODS || [], off = W.OFF_FOODS || [], ffR = (W.FAST_FOOD && W.FAST_FOOD.restaurants) || [];
  const rows = [], hay = [];
  for (const r of usda) { rows.push(JSON.stringify({ t: 'u', ...r })); hay.push(r.n); }
  for (const r of off) { rows.push(JSON.stringify({ t: 'o', ...r })); hay.push(r.n + ' ' + (r.b || '')); }
  for (const R of ffR) for (const it of R.items) { rows.push(JSON.stringify({ t: 'f', r: R.id, ...it })); hay.push(R.name + ' ' + it.n); }

  const { shards, split } = makeShards(hay);
  const files = new Map();
  for (const [k, ids] of shards) files.set(`s/${k}.json`, '[' + [...ids].sort((a, b) => a - b).map(i => rows[i]).join(',\n') + ']');
  files.set('usda.json', '[' + usda.map(r => JSON.stringify(r)).join(',\n') + ']');
  for (const R of ffR) files.set(`ff/${R.id}.json`, '[' + R.items.map(r => JSON.stringify(r)).join(',\n') + ']');
  const recipes = await readRecipes(opt);
  const recipeInfo = recipes && recipes.length ? recipeFiles(recipes, files) : null;
  const hsh = crypto.createHash('sha1');
  for (const k of [...files.keys()].sort()) hsh.update(k + '\0' + files.get(k) + '\0');
  const version = hsh.digest('hex').slice(0, 10);

  const pub = path.join(opt.cfDir, 'public');
  const vdir = path.join(pub, 'v', version);
  await fs.mkdir(pub, { recursive: true });
  if (!await exists(path.join(opt.cfDir, 'wrangler.jsonc')) && !await exists(path.join(opt.cfDir, 'wrangler.toml')) && !await exists(path.join(opt.cfDir, 'wrangler.json')))
    await fs.writeFile(path.join(opt.cfDir, 'wrangler.jsonc'), CF_WRANGLER);
  await fs.writeFile(path.join(pub, '_headers'), CF_HEADERS);
  const old = await readJson(path.join(pub, 'manifest.json'), null);
  const changed = !old || old.version !== version || !await exists(vdir);
  if (changed) {
    await fs.rm(vdir, { recursive: true, force: true });
    for (const [rel, text] of files) {
      const f = path.join(vdir, rel);
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, text);
    }
    const manifest = {
      version, path: `v/${version}/`, built: new Date().toISOString(), split,
      // pieces that are still big (a very common word): the app looks up another word of the search instead when it can
      big: bigShards(shards),
      counts: { usda: usda.length, openFoodFacts: off.length, fastFood: ffR.reduce((s, R) => s + R.items.length, 0), recipes: recipes ? recipes.length : 0, files: files.size },
      ...(recipeInfo ? { recipes: recipeInfo } : {}),
      restaurants: ffR.map(R => ({ id: R.id, name: R.name, count: R.items.length, updated: R.updated })),
      previous: old && old.version !== version ? old.version : (old && old.previous) || null,
      credits: [
        'USDA FoodData Central (SR Legacy, Foundation Foods), USDA Agricultural Research Service, public domain: https://fdc.nal.usda.gov',
        'Contains data from Open Food Facts (https://world.openfoodfacts.org), available under the Open Database License (https://opendatacommons.org/licenses/odbl/1-0/)',
        'Restaurant menus: fastfoodnutrition.org',
        ...(recipeInfo ? [RECIPES_CREDIT] : []),
      ],
    };
    await writeAtomic(path.join(pub, 'manifest.json'), JSON.stringify(manifest));
    await fs.writeFile(path.join(pub, 'index.html'), '<!doctype html><meta charset="utf-8"><title>PFC food data</title>' +
      '<p>Food data for the PFC app (version ' + version + ').</p><ul>' + manifest.credits.map(c => '<li>' + c.replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</li>').join('') + '</ul>\n');
  }
  // remove old versions, keeping the newest few
  const keep = new Set([version, old && old.version !== version ? old.version : old && old.previous].filter(Boolean).slice(0, CF_KEEP_VERSIONS));
  for (const d of await fs.readdir(path.join(pub, 'v')).catch(() => [])) if (!keep.has(d)) await fs.rm(path.join(pub, 'v', d), { recursive: true, force: true });
  const big = [...files.entries()].reduce((m, e) => e[1].length > m[1] ? [e[0], e[1].length] : m, ['', 0]);
  log(`Cloudflare: version ${version}${changed ? '' : ' (no change)'}: ${files.size.toLocaleString()} files, ${shards.size.toLocaleString()} search pieces ` +
    `(largest file ${big[0]}, ${(big[1] / 1024).toFixed(0)} KB before compression) in ${pub}`);
  return { version, changed };
}
async function deployCloudflare(opt) {
  const win = process.platform === 'win32';
  log('Cloudflare: uploading with wrangler (only new or changed files are sent)…');
  await new Promise((resolve, reject) => {
    const p = spawn(win ? 'npx.cmd' : 'npx', ['--yes', 'wrangler', 'deploy'], { cwd: opt.cfDir, stdio: 'inherit', shell: win });
    p.on('error', reject);
    p.on('exit', code => code === 0 ? resolve() : reject(new Error(`wrangler deploy failed (exit code ${code}). ` +
      `If it asked you to log in, run "npx wrangler login" once, then run this again.`)));
  });
}

// ---------------------------------------------------------------- your own menus (local-foods/*.csv)
const slugOf = s => normText(s).replace(/^the\s+/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const sameName = s => normText(s).replace(/^the\s+/, '').replace(/[^a-z0-9]/g, '');
async function readLocalFoods(opt) {
  let names;
  try { names = (await fs.readdir(opt.localDir)).filter(n => /\.csv$/i.test(n)).sort(); } catch { return []; }
  const byVendor = new Map();
  for (const n of names) {
    const file = path.join(opt.localDir, n);
    const text = (await fs.readFile(file, 'utf8')).replace(/^﻿/, '');
    const updated = (await fs.stat(file)).mtime.toISOString().slice(0, 10);
    // the same CSV reader as for USDA's files (quoted values may hold commas or line breaks)
    const lines = text.split(/\r?\n/);
    let head = null, buf = '', count = 0, skipped = 0;
    for (const line of lines) {
      buf = buf ? buf + '\n' + line : line;
      if ((buf.split('"').length - 1) % 2) continue;
      const v = parseCsvLine(buf); buf = '';
      if (!head) { head = v.map(h => h.trim().toLowerCase()); continue; }
      if (!v.some(x => String(x).trim())) continue;
      const g = (...keys) => { for (const k of keys) { const i = head.indexOf(k); if (i >= 0 && v[i] != null && String(v[i]).trim() !== '') return String(v[i]).trim(); } return ''; };
      const numv = (...keys) => { const x = g(...keys); if (x === '') return null; const m = x.replace(/,/g, '').match(/-?\d+(\.\d+)?/); return m ? +m[0] : null; };
      const vendor = g('vendor', 'restaurant', 'brand') || path.basename(n, path.extname(n));
      const item = g('item', 'name', 'food', 'flavor');
      const p = numv('protein g', 'protein'), f = numv('fat g', 'fat'), c = numv('carbs g', 'carbs', 'carbohydrates g');
      if (!item || p == null || f == null || c == null) { skipped++; continue; }
      const w = numv('serving g', 'serving grams');
      const row = { n: item, k: g('section', 'category') || 'Menu', s: g('serving') || '1 serving', w: w > 0 ? w : null,
        p: r1(p), f: r1(f), c: r1(c), fb: r1(Math.min(numv('fiber g', 'fiber') || 0, c)) };
      const cal = numv('kcal', 'calories'); if (cal != null) row.cal = cal;
      const link = g('link', 'url', 'source'); if (/^https?:\/\//.test(link)) row.u = link;
      const note = g('note'); if (note) row.note = note;
      const V = byVendor.get(vendor) || byVendor.set(vendor, { id: slugOf(vendor), name: vendor, updated, local: true, url: row.u || null, items: [] }).get(vendor);
      if (updated > V.updated) V.updated = updated;
      V.items.push(row); count++;
    }
    log(`Your menus: ${n}: ${count} items${skipped ? `, ${skipped} rows skipped (no item name or missing protein/fat/carbs)` : ''}`);
  }
  return [...byVendor.values()].map(V => {
    V.items.sort((a, b) => a.k.localeCompare(b.k) || a.n.localeCompare(b.n));
    return { ...V, hash: hash(V.items) };
  });
}
// restaurant list = fastfoodnutrition.org restaurants (minus any with the same name as one of yours) + yours
function withLocal(ff, local) {
  const mine = new Set(local.map(V => sameName(V.name)));
  const ids = new Set(local.map(V => V.id));
  const crawled = (ff.restaurants || []).filter(R => !R.local && !mine.has(sameName(R.name)) && !ids.has(R.id));
  return { ...ff, restaurants: [...crawled, ...local].sort((a, b) => a.name.localeCompare(b.name)) };
}

// ---------------------------------------------------------------- recipes (Hugging Face: datahiveai/recipes-with-nutrition)
// --recipes downloads the dataset once (one CSV file, about 450 MB, kept in recipes-cache/), then for every recipe:
//   * reads its ingredients (each with a weight in grams) and the nutrition the dataset states for the whole recipe;
//   * matches every ingredient to a food in this app (the built-in list first, then USDA) and adds up protein, fat and carbs;
//   * marks the recipe "ok" when the two agree, "check" when they differ notably, "partial" when too little could be matched.
// The result is recipes.json.gz next to this script; --cloudflare turns it into small files for the app's Recipes tab.
// recipes-report.txt lists the ingredient names that matched no food (most common first), to improve RX_ALIASES below.
// Dataset licence: CC BY-NC 4.0 (credit, non-commercial use only). The dataset has no cooking steps or times: the app links to
// each recipe's own page for those.
const RECIPES_URL = process.env.RECIPES_URL || 'https://huggingface.co/datasets/datahiveai/recipes-with-nutrition/resolve/main/recipes-with-nutrition.csv';   // env: only for testing
const RECIPES_CREDIT = 'Recipes: datahiveai/recipes-with-nutrition on Hugging Face (https://huggingface.co/datasets/datahiveai/recipes-with-nutrition), CC BY-NC 4.0; each recipe links to its original page';
const RX_KEEP_S = new Set(['asparagus', 'hummus', 'couscous', 'molasses', 'swiss', 'brussels', 'grits', 'oats', 'citrus', 'lentils', 'chickpeas', 'peas', 'greens', 'sprouts', 'bass', 'grass', 'glass', 'watercress', 'cress', 'anise', 'mascarpone', 'species', 'series', 'its', 'is', 'was', 'gas', 'bus', 'octopus', 'cactus', 'hibiscus', 'oregano']);
function rxSing(w) {
  if (w.length <= 3 || RX_KEEP_S.has(w)) return w === 'oats' ? 'oat' : w === 'lentils' ? 'lentil' : w === 'chickpeas' ? 'chickpea' : w === 'peas' ? 'pea' : w === 'greens' ? 'green' : w === 'sprouts' ? 'sprout' : w;
  if (/ies$/.test(w)) return w.slice(0, -3) + 'y';
  if (/(leaves|loaves|halves)$/.test(w)) return w.slice(0, -3) + 'f';
  if (/(tomato|potato|mango|avocado|echo|hero)es$/.test(w)) return w.slice(0, -2);
  if (/(ch|sh|x|ss|z)es$/.test(w)) return w.slice(0, -2);
  if (/[^su]s$/.test(w)) return w.slice(0, -1);
  return w;
}
const rxWords = s => normText(s).replace(/&/g, ' and ').split(/[^a-z0-9%]+/).filter(Boolean).map(rxSing);

// words in an ingredient name that say how it's cut or bought, not what it is
const RX_FLUFF = new Set(['fresh', 'freshly', 'chopped', 'minced', 'diced', 'sliced', 'shredded', 'grated', 'ground', 'crushed', 'large', 'medium', 'small',
  'extra', 'virgin', 'kosher', 'coarse', 'fine', 'finely', 'thinly', 'thin', 'thick', 'good', 'quality', 'best', 'organic', 'pure', 'plain', 'whole', 'packed', 'lightly', 'firmly',
  'peeled', 'pitted', 'seeded', 'trimmed', 'halved', 'quartered', 'cubed', 'boneless', 'skinless', 'skin', 'on', 'bone', 'in', 'of', 'and', 'or', 'the', 'a', 'to', 'for', 'about',
  'taste', 'cup', 'cups', 'tablespoon', 'teaspoon', 'pound', 'ounce', 'can', 'jar', 'package', 'bunch', 'piece', 'pinch', 'dash', 'sprig', 'handful', 'stick', 'clove', 'head',
  'room', 'temperature', 'cold', 'warm', 'hot', 'softened', 'melted', 'divided', 'optional', 'garnish', 'serving', 'needed', 'more', 'plus', 'such', 'as', 'like', 'store', 'bought',
  'homemade', 'storebought', 'frying', 'deep', 'cooking', 'spray', 'nonstick', 'wedge', 'ripe', 'leaf', 'baby', 'young', 'roughly', 'coarsely', 'torn', 'very',
  'unsalted', 'salted', 'granulated', 'allpurpose', 'all', 'purpose', 'regular', 'natural', 'raw', 'leftover', 'day', 'old', 'stale',
  'floret', 'fillet', 'filet', 'kernel', 'strip', 'chunk', 'cube', 'slice', 'ring', 'half', 'sprig', 'stalk', 'rib', 'clove', 'bulb', 'wedge', 'segment', 'zest']);
// "lemon zest"/"lemon juice" are handled by the alias list before these words are dropped
// words in a food's name that make it a worse pick unless the ingredient says them too
const RX_AVOID = ['canned', 'frozen', 'dehydrated', 'babyfood', 'fast', 'restaurant', 'imitation', 'low', 'reduced', 'nonfat', 'lite', 'light', 'diet', 'sweetened', 'mix',
  'prepared', 'cooked', 'boiled', 'fried', 'roasted', 'braised', 'stewed', 'baked', 'microwaved', 'heated', 'drained', 'pickled', 'concentrate', 'substitute',
  'fortified', 'flavored', 'industrial', 'commercial', 'school', 'lunch', 'snack', 'toddler', 'infant', 'formula', 'syrup', 'candied', 'glazed', 'breaded', 'stuffed',
  'powder', 'juice', 'cereal', 'soup', 'sauce', 'spread', 'dip', 'salad', 'sandwich', 'pie', 'cake', 'bread', 'flour', 'oil', 'butter', 'seed'];
const RX_COOK = new Set(['cooked', 'boiled', 'roasted', 'baked', 'fried', 'grilled', 'steamed', 'braised', 'toasted', 'canned', 'frozen', 'dried', 'dry']);

// common recipe words -> the app food to use. A value can be one name or a list (the first one in foods.js wins); names are compared
// without punctuation, and a missing name falls back to a food that has all its words. Names that still find nothing are reported.
const RX_NONE = 'No protein, fat or carbs (used for colour or aroma)';
const RX_FRESH_HERB = 'Fresh herb (values of fresh basil)';
const RX_ALIASES = {
  'salt': 'Salt, table', 'sea salt': 'Salt, table', 'kosher salt': 'Salt, table', 'table salt': 'Salt, table', 'salt and pepper': 'Salt, table', 'coarse salt': 'Salt, table',
  'water': 'Beverages, water, tap, drinking', 'ice': 'Beverages, water, tap, drinking', 'ice water': 'Beverages, water, tap, drinking', 'boiling water': 'Beverages, water, tap, drinking',
  'sugar': 'Sugars, granulated', 'white sugar': 'Sugars, granulated', 'granulated sugar': 'Sugars, granulated', 'caster sugar': 'Sugars, granulated', 'superfine sugar': 'Sugars, granulated',
  'brown sugar': 'Sugars, brown', 'light brown sugar': 'Sugars, brown', 'dark brown sugar': 'Sugars, brown',
  'powdered sugar': 'Sugars, powdered', 'confectioners sugar': 'Sugars, powdered', "confectioners' sugar": 'Sugars, powdered', 'icing sugar': 'Sugars, powdered',
  'flour': 'Flour, wheat, all-purpose, enriched, bleached', 'all-purpose flour': 'Flour, wheat, all-purpose, enriched, bleached', 'all purpose flour': 'Flour, wheat, all-purpose, enriched, bleached',
  'plain flour': 'Flour, wheat, all-purpose, enriched, bleached', 'bread flour': 'Flour, bread, white, enriched, unbleached', 'whole wheat flour': 'Flour, whole wheat, unenriched',
  'butter': 'Butter, salted', 'unsalted butter': 'Butter, unsalted', 'salted butter': 'Butter, salted',
  'olive oil': 'Oil, olive, extra virgin', 'extra-virgin olive oil': 'Oil, olive, extra virgin', 'extra virgin olive oil': 'Oil, olive, extra virgin',
  'vegetable oil': 'Oil, canola', 'canola oil': 'Oil, canola', 'oil': 'Oil, canola', 'cooking oil': 'Oil, canola', 'neutral oil': 'Oil, canola', 'frying oil': 'Oil, canola',
  'peanut oil': 'Oil, peanut', 'coconut oil': 'Oil, coconut', 'sesame oil': 'Oil, sesame, salad or cooking', 'corn oil': 'Oil, corn', 'sunflower oil': 'Oil, sunflower',
  'egg': 'Eggs, Grade A, Large, egg whole', 'eggs': 'Eggs, Grade A, Large, egg whole', 'large egg': 'Eggs, Grade A, Large, egg whole', 'whole egg': 'Eggs, Grade A, Large, egg whole',
  'egg yolk': 'Eggs, Grade A, Large, egg yolk', 'egg yolks': 'Eggs, Grade A, Large, egg yolk', 'egg white': 'Eggs, Grade A, Large, egg white', 'egg whites': 'Eggs, Grade A, Large, egg white',
  'milk': 'Milk, whole, 3.25% milkfat, with added vitamin D', 'whole milk': 'Milk, whole, 3.25% milkfat, with added vitamin D',
  'skim milk': 'Milk, nonfat, fluid, with added vitamin A and vitamin D (fat free or skim)', '2% milk': 'Milk, reduced fat, fluid, 2% milkfat, with added vitamin A and vitamin D',
  'heavy cream': 'Cream, heavy', 'heavy whipping cream': 'Cream, heavy', 'whipping cream': 'Cream, heavy', 'double cream': 'Cream, heavy', 'cream': 'Cream, heavy',
  'half and half': 'Cream, fluid, half and half', 'half-and-half': 'Cream, fluid, half and half', 'light cream': 'Cream, fluid, light (coffee cream or table cream)',
  'sour cream': 'Cream, sour, full fat', 'cream cheese': 'Cream cheese, full fat, block', 'buttermilk': 'Buttermilk, low fat',
  'black pepper': 'Spices, pepper, black', 'pepper': 'Spices, pepper, black', 'ground pepper': 'Spices, pepper, black', 'peppercorn': 'Spices, pepper, black', 'white pepper': 'Spices, pepper, white',
  'cayenne': 'Spices, pepper, red or cayenne', 'cayenne pepper': 'Spices, pepper, red or cayenne', 'red pepper flakes': 'Spices, pepper, red or cayenne', 'crushed red pepper': 'Spices, pepper, red or cayenne',
  'garlic': 'Garlic, raw', 'garlic clove': 'Garlic, raw', 'onion': 'Onions, yellow, raw', 'yellow onion': 'Onions, yellow, raw', 'white onion': 'Onions, white, raw', 'red onion': 'Onions, red, raw',
  'scallion': 'Onions, spring or scallions (includes tops and bulb), raw', 'green onion': 'Onions, spring or scallions (includes tops and bulb), raw', 'spring onion': 'Onions, spring or scallions (includes tops and bulb), raw',
  'lemon juice': 'Lemon juice, raw', 'lime juice': 'Lime juice, raw', 'baking powder': 'Leavening agents, baking powder, double-acting, sodium aluminum sulfate',
  'baking soda': 'Leavening agents, baking soda', 'bicarbonate of soda': 'Leavening agents, baking soda', 'yeast': "Leavening agents, yeast, baker's, active dry", 'active dry yeast': "Leavening agents, yeast, baker's, active dry",
  'creme fraiche': ['Cream, sour, cultured', 'Cream, sour, full fat'], 'creme fraiche or sour cream': ['Cream, sour, cultured', 'Cream, sour, full fat'],
  'food coloring': RX_NONE, 'food colouring': RX_NONE, 'red food coloring': RX_NONE, 'gel food coloring': RX_NONE, 'green food coloring': RX_NONE, 'yellow food coloring': RX_NONE, 'blue food coloring': RX_NONE,
  'curry leaves': RX_NONE, 'curry leaf': RX_NONE, 'fresh curry leaves': RX_NONE, 'kaffir lime leaves': RX_NONE, 'kaffir lime leaf': RX_NONE, 'makrut lime leaves': RX_NONE, 'lime leaves': RX_NONE,
  'rose petals': RX_NONE, 'dried rose petals': RX_NONE, 'edible flowers': RX_NONE, 'pandan leaves': RX_NONE, 'banana leaves': RX_NONE, 'banana leaf': RX_NONE, 'bay leaves': RX_NONE, 'bay leaf': RX_NONE,
  'green chilli': ['Peppers, hot chili, green, raw', 'Peppers, hot chili, green, canned, pods, excluding seeds, solids and liquids'], 'green chillies': ['Peppers, hot chili, green, raw', 'Peppers, hot chili, green, canned, pods, excluding seeds, solids and liquids'],
  'green chili': ['Peppers, hot chili, green, raw', 'Peppers, hot chili, green, canned, pods, excluding seeds, solids and liquids'], 'green chilies': ['Peppers, hot chili, green, raw', 'Peppers, hot chili, green, canned, pods, excluding seeds, solids and liquids'],
  'blue curacao': ['Alcoholic beverage, liqueur, coffee, 53 proof'], 'curacao': ['Alcoholic beverage, liqueur, coffee, 53 proof'], 'triple sec': ['Alcoholic beverage, liqueur, coffee, 53 proof'], 'cointreau': ['Alcoholic beverage, liqueur, coffee, 53 proof'], 'grand marnier': ['Alcoholic beverage, liqueur, coffee, 53 proof'],
  'baby back ribs': ['Pork, fresh, backribs, separable lean and fat, raw', 'Pork, fresh, spareribs, separable lean and fat, raw'], 'pork ribs': ['Pork, fresh, spareribs, separable lean and fat, raw'], 'spareribs': ['Pork, fresh, spareribs, separable lean and fat, raw'], 'pork spareribs': ['Pork, fresh, spareribs, separable lean and fat, raw'],
  'coconut aminos': ['Soy sauce made from soy (tamari)', 'Soy sauce made from hydrolyzed vegetable protein'],
  'salad leaves': ['Lettuce, green leaf, raw'], 'mixed salad leaves': ['Lettuce, green leaf, raw'], 'mixed salad greens': ['Lettuce, green leaf, raw'], 'salad greens': ['Lettuce, green leaf, raw'], 'mixed greens': ['Lettuce, green leaf, raw'], 'spring mix': ['Lettuce, green leaf, raw'],
  'pineapple juice': ['Pineapple juice, canned or bottled, unsweetened, without added ascorbic acid'], 'cranberry juice': ['Cranberry juice, unsweetened', 'Cranberry juice cocktail, bottled'], 'pomegranate juice': ['Pomegranate juice, bottled'],
  'grapefruit juice': ['Grapefruit juice, white, raw', 'Grapefruit juice, pink, raw'], 'grape juice': ['Grape juice, canned or bottled, unsweetened, without added ascorbic acid'], 'apple juice': ['Apple juice, canned or bottled, unsweetened, without added ascorbic acid'],
  'unsweetened shredded coconut': ['Nuts, coconut meat, dried (desiccated), not sweetened'], 'shredded unsweetened coconut': ['Nuts, coconut meat, dried (desiccated), not sweetened'],
  'unsweetened coconut': ['Nuts, coconut meat, dried (desiccated), not sweetened'], 'desiccated coconut': ['Nuts, coconut meat, dried (desiccated), not sweetened'], 'unsweetened coconut flakes': ['Nuts, coconut meat, dried (desiccated), not sweetened'],
  'coconut flakes': ['Nuts, coconut meat, dried (desiccated), not sweetened'], 'flaked coconut': ['Nuts, coconut meat, dried (desiccated), sweetened, flaked, packaged'], 'sweetened shredded coconut': ['Nuts, coconut meat, dried (desiccated), sweetened, flaked, packaged'], 'sweetened flaked coconut': ['Nuts, coconut meat, dried (desiccated), sweetened, flaked, packaged'],
  'ground mustard': 'Spices, mustard seed, ground', 'mustard seed': 'Spices, mustard seed, ground', 'mustard seeds': 'Spices, mustard seed, ground',
  'rice vinegar': 'Vinegar, cider', 'rice wine vinegar': 'Vinegar, cider', 'unseasoned rice vinegar': 'Vinegar, cider',
  'fruit juice': ['Apple juice, canned or bottled, unsweetened, without added ascorbic acid'], 'mango chutney': ['Jams and preserves'], 'chutney': ['Jams and preserves'],
  'cherry juice': ['Cherry juice, tart', 'Apple juice, canned or bottled, unsweetened, without added ascorbic acid'], 'tart cherry juice': ['Cherry juice, tart', 'Apple juice, canned or bottled, unsweetened, without added ascorbic acid'],
  'vanilla essence': 'Vanilla extract', 'peppermint extract': 'Vanilla extract', 'coconut extract': 'Vanilla extract', 'almond extract': 'Vanilla extract', 'lemon extract': 'Vanilla extract', 'orange extract': 'Vanilla extract',
  'freshly squeezed orange juice': ['Orange juice, raw'], 'fresh orange juice': ['Orange juice, raw'], 'blood orange juice': ['Orange juice, raw'], 'key lime juice': ['Lime juice, raw'], 'fresh lime juice': ['Lime juice, raw'],
  'unsweetened apple juice': ['Apple juice, canned or bottled, unsweetened, without added ascorbic acid'], 'unsweetened pineapple juice': ['Pineapple juice, canned or bottled, unsweetened, without added ascorbic acid'],
  'fresh grapefruit juice': ['Grapefruit juice, white, raw', 'Grapefruit juice, pink, raw'], 'mango juice': ['Mango nectar, canned'], 'mango nectar': ['Mango nectar, canned'],
  'fresh sage': RX_FRESH_HERB, 'fresh sage leaves': RX_FRESH_HERB, 'sage leaves': RX_FRESH_HERB, 'sage sprigs': RX_FRESH_HERB, 'chopped fresh sage': RX_FRESH_HERB, 'fresh chopped sage': RX_FRESH_HERB, 'fresh tarragon': RX_FRESH_HERB, 'fresh tarragon leaves': RX_FRESH_HERB, 'tarragon leaves': RX_FRESH_HERB, 'tarragon sprigs': RX_FRESH_HERB, 'chopped fresh tarragon': RX_FRESH_HERB, 'fresh chopped tarragon': RX_FRESH_HERB, 'fresh marjoram': RX_FRESH_HERB, 'fresh marjoram leaves': RX_FRESH_HERB, 'marjoram leaves': RX_FRESH_HERB, 'marjoram sprigs': RX_FRESH_HERB, 'chopped fresh marjoram': RX_FRESH_HERB, 'fresh chopped marjoram': RX_FRESH_HERB, 'fresh lovage': RX_FRESH_HERB, 'fresh lovage leaves': RX_FRESH_HERB, 'lovage leaves': RX_FRESH_HERB, 'lovage sprigs': RX_FRESH_HERB, 'chopped fresh lovage': RX_FRESH_HERB, 'fresh chopped lovage': RX_FRESH_HERB, 'fresh sorrel': RX_FRESH_HERB, 'fresh sorrel leaves': RX_FRESH_HERB, 'sorrel leaves': RX_FRESH_HERB, 'sorrel sprigs': RX_FRESH_HERB, 'chopped fresh sorrel': RX_FRESH_HERB, 'fresh chopped sorrel': RX_FRESH_HERB, 'fresh chervil': RX_FRESH_HERB, 'fresh chervil leaves': RX_FRESH_HERB, 'chervil leaves': RX_FRESH_HERB, 'chervil sprigs': RX_FRESH_HERB, 'chopped fresh chervil': RX_FRESH_HERB, 'fresh chopped chervil': RX_FRESH_HERB, 'fresh savory': RX_FRESH_HERB, 'fresh savory leaves': RX_FRESH_HERB, 'savory leaves': RX_FRESH_HERB, 'savory sprigs': RX_FRESH_HERB, 'chopped fresh savory': RX_FRESH_HERB, 'fresh chopped savory': RX_FRESH_HERB, 'fresh thai basil': RX_FRESH_HERB, 'fresh thai basil leaves': RX_FRESH_HERB, 'thai basil leaves': RX_FRESH_HERB, 'thai basil sprigs': RX_FRESH_HERB, 'chopped fresh thai basil': RX_FRESH_HERB, 'fresh chopped thai basil': RX_FRESH_HERB, 'fresh holy basil': RX_FRESH_HERB, 'fresh holy basil leaves': RX_FRESH_HERB, 'holy basil leaves': RX_FRESH_HERB, 'holy basil sprigs': RX_FRESH_HERB, 'chopped fresh holy basil': RX_FRESH_HERB, 'fresh chopped holy basil': RX_FRESH_HERB, 'fresh lemon balm': RX_FRESH_HERB, 'fresh lemon balm leaves': RX_FRESH_HERB, 'lemon balm leaves': RX_FRESH_HERB, 'lemon balm sprigs': RX_FRESH_HERB, 'chopped fresh lemon balm': RX_FRESH_HERB, 'fresh chopped lemon balm': RX_FRESH_HERB, 'fresh shiso': RX_FRESH_HERB, 'fresh shiso leaves': RX_FRESH_HERB, 'shiso leaves': RX_FRESH_HERB, 'shiso sprigs': RX_FRESH_HERB, 'chopped fresh shiso': RX_FRESH_HERB, 'fresh chopped shiso': RX_FRESH_HERB, 'fresh perilla': RX_FRESH_HERB, 'fresh perilla leaves': RX_FRESH_HERB, 'perilla leaves': RX_FRESH_HERB, 'perilla sprigs': RX_FRESH_HERB, 'chopped fresh perilla': RX_FRESH_HERB, 'fresh chopped perilla': RX_FRESH_HERB,
  'vanilla bean': 'Vanilla extract', 'vanilla beans': 'Vanilla extract', 'vanilla pod': 'Vanilla extract', 'vanilla bean paste': 'Vanilla extract',
  'vanilla': 'Vanilla extract', 'vanilla extract': 'Vanilla extract', 'pure vanilla extract': 'Vanilla extract',
  'parmesan': 'Cheese, parmesan, grated', 'parmesan cheese': 'Cheese, parmesan, grated', 'parmigiano-reggiano': 'Cheese, parmesan, grated', 'parmigiano reggiano': 'Cheese, parmesan, grated',
  'soy sauce': 'Soy sauce made from soy and wheat (shoyu)', 'tamari': 'Soy sauce made from soy (tamari)', 'mayonnaise': 'Mayonnaise, regular', 'mayo': 'Mayonnaise, regular',
  'ketchup': 'Catsup', 'dijon mustard': 'Mustard, prepared, yellow', 'mustard': 'Mustard, prepared, yellow', 'dry mustard': 'Spices, mustard seed, ground', 'mustard powder': 'Spices, mustard seed, ground',
  'chicken broth': 'Soup, chicken broth, ready-to-serve', 'chicken stock': 'Soup, chicken broth, ready-to-serve', 'low-sodium chicken broth': 'Soup, chicken broth, less/reduced sodium, ready to serve',
  'vegetable broth': 'Soup, vegetable broth, ready to serve', 'vegetable stock': 'Soup, vegetable broth, ready to serve', 'beef broth': 'Soup, beef broth or bouillon canned, ready-to-serve', 'beef stock': 'Soup, beef broth or bouillon canned, ready-to-serve',
  'honey': 'Honey', 'maple syrup': 'Syrups, maple', 'cornstarch': 'Cornstarch', 'corn starch': 'Cornstarch',
  'rice': 'Rice, white, long grain, unenriched, raw', 'white rice': 'Rice, white, long grain, unenriched, raw', 'long-grain rice': 'Rice, white, long grain, unenriched, raw', 'brown rice': 'Rice, brown, long grain, unenriched, raw',
  'pasta': 'Pasta, dry, enriched', 'spaghetti': 'Spaghetti, dry', 'penne': 'Penne pasta, dry', 'macaroni': 'Elbow pasta, dry', 'elbow macaroni': 'Elbow pasta, dry',
  'apple cider vinegar': 'Vinegar, cider', 'cider vinegar': 'Vinegar, cider', 'vinegar': 'Vinegar, distilled', 'white vinegar': 'Vinegar, distilled', 'distilled white vinegar': 'Vinegar, distilled', 'red wine vinegar': 'Vinegar, red wine', 'balsamic vinegar': 'Vinegar, balsamic',
  'avocado': 'Avocados', 'tomato': 'Tomatoes, red, ripe, raw, year round average', 'tomatoes': 'Tomatoes, red, ripe, raw, year round average', 'tomato paste': 'Tomato, paste, canned, without salt added', 'tomato sauce': 'Tomato, sauce, canned, with salt added',
  'canned tomatoes': 'Tomatoes, whole, canned, solids and liquids, with salt added', 'diced tomatoes': 'Tomatoes, canned, red, ripe, diced', 'crushed tomatoes': 'Tomatoes, crushed, canned',
  'carrot': 'Carrots, mature, raw', 'carrots': 'Carrots, mature, raw', 'celery': 'Celery, raw', 'potato': 'Potatoes, russet, without skin, raw', 'potatoes': 'Potatoes, russet, without skin, raw',
  'cabbage': 'Cabbage, green, raw', 'green cabbage': 'Cabbage, green, raw', 'red cabbage': 'Cabbage, red, raw', 'spinach': 'Spinach, mature', 'baby spinach': 'Spinach, baby',
  'mushroom': 'Mushrooms, white button', 'mushrooms': 'Mushrooms, white button', 'button mushrooms': 'Mushrooms, white button', 'cremini mushrooms': 'Mushroom, crimini',
  'bell pepper': 'Peppers, bell, red, raw', 'red bell pepper': 'Peppers, bell, red, raw', 'green bell pepper': 'Peppers, bell, green, raw', 'yellow bell pepper': 'Peppers, bell, yellow, raw',
  'chicken breast': 'Chicken, breast, boneless, skinless, raw', 'chicken breasts': 'Chicken, breast, boneless, skinless, raw', 'chicken thigh': 'Chicken, thigh, boneless, skinless, raw', 'chicken thighs': 'Chicken, thigh, boneless, skinless, raw',
  'ground beef': 'Beef, ground, 80% lean meat / 20% fat, raw', 'ground pork': 'Pork, ground, raw', 'ground turkey': 'Turkey, ground, 93% lean/ 7% fat, raw', 'bacon': 'Pork, cured, bacon, unprepared',
  'shrimp': 'Crustaceans, shrimp, farm raised, raw', 'scallops': 'Mollusks, scallop, mixed species, raw', 'sea scallops': 'Mollusks, scallop, mixed species, raw', 'salmon': 'Fish, salmon, Atlantic, farm raised, raw', 'cod': 'Fish, cod, Atlantic, wild caught, raw',
  'cheddar': 'Cheese, cheddar', 'cheddar cheese': 'Cheese, cheddar', 'sharp cheddar': 'Cheese, cheddar', 'mozzarella': 'Cheese, mozzarella, low moisture, part-skim', 'feta': 'Cheese, feta, whole milk, crumbled', 'ricotta': 'Cheese, ricotta, whole milk',
  'greek yogurt': 'Yogurt, Greek, plain, whole milk', 'yogurt': 'Yogurt, plain, whole milk', 'plain yogurt': 'Yogurt, plain, whole milk',
  'peanut butter': 'Peanut butter, creamy', 'almonds': 'Nuts, almonds, whole, raw', 'walnuts': 'Nuts, walnuts, English, halves, raw', 'pecans': 'Nuts, pecans, halves, raw',
  'cinnamon': 'Spices, cinnamon, ground', 'ground cinnamon': 'Spices, cinnamon, ground', 'ground cumin': 'Spices, cumin seed', 'ground nutmeg': 'Spices, nutmeg, ground', 'cumin': 'Spices, cumin seed', 'paprika': 'Spices, paprika', 'smoked paprika': 'Spices, paprika', 'oregano': 'Spices, oregano, dried',
  'nutmeg': 'Spices, nutmeg, ground', 'ginger': 'Ginger root, raw', 'fresh ginger': 'Ginger root, raw', 'ground ginger': 'Spices, ginger, ground', 'chili powder': 'Spices, chili powder', 'curry powder': 'Spices, curry powder',
  'parsley': 'Parsley, fresh', 'cilantro': 'Coriander (cilantro) leaves, raw', 'basil': 'Basil, fresh', 'mint': 'Spearmint, fresh', 'dill': 'Dill weed, fresh', 'bay leaf': 'Spices, bay leaf', 'bay leaves': 'Spices, bay leaf',
  'garlic powder': 'Spices, garlic powder', 'onion powder': 'Spices, onion powder',
  'lemon': 'Lemons, raw, without peel', 'lime': 'Limes, raw', 'lemon zest': 'Lemon peel, raw', 'orange zest': 'Orange peel, raw', 'banana': 'Bananas, ripe and slightly ripe, raw', 'bananas': 'Bananas, ripe and slightly ripe, raw',
  'cocoa powder': 'Cocoa, dry powder, unsweetened', 'unsweetened cocoa powder': 'Cocoa, dry powder, unsweetened', 'chocolate chips': 'Candies, semisweet chocolate', 'semisweet chocolate': 'Candies, semisweet chocolate',
  'dark chocolate': 'Chocolate, dark, 70-85% cacao solids', 'bittersweet chocolate': 'Chocolate, dark, 70-85% cacao solids',
  'white wine': 'Alcoholic beverage, wine, table, white', 'dry white wine': 'Alcoholic beverage, wine, table, white', 'red wine': 'Alcoholic beverage, wine, table, red', 'dry red wine': 'Alcoholic beverage, wine, table, red',
  'coconut milk': 'Milk, coconut, raw (liquid expressed from grated meat and water)', 'worcestershire sauce': 'Sauce, worcestershire', 'hot sauce': 'Sauce, hot chile, sriracha', 'fish sauce': 'Sauce, fish, ready-to-serve',
  'breadcrumbs': 'Bread crumbs, dry, grated, plain', 'bread crumbs': 'Bread crumbs, dry, grated, plain', 'panko': 'Bread crumbs, dry, grated, plain', 'panko breadcrumbs': 'Bread crumbs, dry, grated, plain',
  'bread': 'Bread, white, commercially prepared', 'white bread': 'Bread, white, commercially prepared', 'whole wheat bread': 'Bread, whole-wheat, commercially prepared', 'baguette': 'Bread, french or vienna (includes sourdough)', 'french bread': 'Bread, french or vienna (includes sourdough)', 'sourdough bread': 'Bread, french or vienna (includes sourdough)',
  'chocolate chips': 'Candies, semisweet chocolate', 'semisweet chocolate chips': 'Candies, semisweet chocolate', 'semi-sweet chocolate chips': 'Candies, semisweet chocolate', 'milk chocolate': 'Candies, milk chocolate',
  'quinoa': 'Quinoa, uncooked', 'basmati rice': 'Rice, white, long grain, unenriched, raw', 'jasmine rice': 'Rice, white, long grain, unenriched, raw', 'arborio rice': 'Rice, white, medium-grain, raw, unenriched', 'short-grain rice': 'Rice, white, short-grain, raw, unenriched',
  'chickpeas': 'Chickpeas (garbanzo beans, bengal gram), canned, sodium added, drained and rinsed', 'garbanzo beans': 'Chickpeas (garbanzo beans, bengal gram), canned, sodium added, drained and rinsed',
  'black beans': 'Beans, black, canned, sodium added, drained and rinsed', 'cannellini beans': 'Beans, cannellini, canned, sodium added, drained and rinsed', 'kidney beans': 'Beans, kidney, dark red, canned, sodium added, sugar added, drained and rinsed', 'pinto beans': 'Beans, pinto, canned, sodium added, drained and rinsed',
  'whole chicken': 'Chicken, broilers or fryers, meat and skin, raw', 'chicken': 'Chicken, broilers or fryers, meat and skin, raw', 'turkey': 'Turkey, whole, meat and skin, raw',
  'tofu': 'Tofu, raw, firm, prepared with calcium sulfate', 'firm tofu': 'Tofu, raw, firm, prepared with calcium sulfate', 'extra-firm tofu': 'Tofu, raw, firm, prepared with calcium sulfate',
  'tahini': 'Sesame butter, creamy', 'sriracha': 'Sauce, hot chile, sriracha', 'egg noodles': 'Noodles, egg, dry, enriched', 'ham': 'Ham, sliced, regular (approximately 11% fat)',
  'thyme': 'Thyme, fresh', 'fresh thyme': 'Thyme, fresh', 'dried thyme': 'Spices, thyme, dried', 'fresh rosemary': 'Rosemary, fresh', 'dried rosemary': 'Spices, rosemary, dried',
  'corn tortillas': 'Tortillas, ready-to-bake or -fry, corn', 'corn tortilla': 'Tortillas, ready-to-bake or -fry, corn', 'flour tortillas': 'Tortillas, ready-to-bake or -fry, flour, refrigerated', 'flour tortilla': 'Tortillas, ready-to-bake or -fry, flour, refrigerated',
  'orange juice': 'Orange juice, raw', 'fresh orange juice': 'Orange juice, raw', 'cooking spray': 'Oil, canola', 'nonstick cooking spray': 'Oil, canola', 'vegetable oil spray': 'Oil, canola',
  'apple': 'Apples, gala, with skin, raw', 'apples': 'Apples, gala, with skin, raw', 'jalapeno': 'Peppers, jalapeno, raw', 'jalapenos': 'Peppers, jalapeno, raw', 'serrano chile': 'Peppers, serrano, raw', 'chile pepper': 'Peppers, hot chili, red, raw', 'oats': 'Oats, whole grain, rolled, old fashioned', 'rolled oats': 'Oats, whole grain, rolled, old fashioned',
  'shallot': 'Shallots, raw', 'shallots': 'Shallots, raw', 'leek': 'Leeks, (bulb and lower leaf-portion), raw', 'leeks': 'Leeks, (bulb and lower leaf-portion), raw', 'zucchini': 'Squash, summer, zucchini, includes skin, raw',
  'cucumber': 'Cucumber, with peel, raw', 'broccoli': 'Broccoli, raw', 'cauliflower': 'Cauliflower, raw', 'kale': 'Kale, raw', 'corn': 'Corn, sweet, yellow, raw', 'peas': 'Peas, green, raw', 'green beans': 'Beans, snap, green, raw',
  // Dec 14: round 3 left these unmatched or matched to the wrong food
  'pumpkin puree': ['Pumpkin, canned, without salt'], 'pumpkin purée': ['Pumpkin, canned, without salt'], 'canned pumpkin': ['Pumpkin, canned, without salt'], 'pure pumpkin puree': ['Pumpkin, canned, without salt'],
  'simple syrup': ['Syrups, table blends, cane and 15% maple', 'Sugars, granulated'], 'sugar syrup': ['Syrups, table blends, cane and 15% maple', 'Sugars, granulated'],
  'turmeric powder': 'Spices, turmeric, ground', 'cumin powder': 'Spices, cumin seed', 'coriander powder': 'Spices, coriander seed', 'chile powder': 'Spices, chili powder', 'chilli powder': 'Spices, chili powder', 'red chili powder': 'Spices, chili powder', 'red chilli powder': 'Spices, chili powder', 'kashmiri chili powder': 'Spices, chili powder', 'ginger powder': 'Spices, ginger, ground', 'garlic paste': 'Garlic, raw', 'ginger paste': 'Ginger root, raw', 'ginger garlic paste': 'Garlic, raw', 'ginger-garlic paste': 'Garlic, raw',
  'sherry vinegar': ['Vinegar, red wine'], 'champagne vinegar': ['Vinegar, red wine'], 'white wine vinegar': ['Vinegar, red wine'], 'malt vinegar': ['Vinegar, distilled'],
  'cane sugar': 'Sugars, granulated', 'organic cane sugar': 'Sugars, granulated', 'raw cane sugar': 'Sugars, granulated', 'evaporated cane sugar': 'Sugars, granulated', 'pure cane sugar': 'Sugars, granulated', 'coconut sugar': ['Sugars, brown'],
  'almond meal': ['Flour, almond', 'Nuts, almonds, whole, raw'], 'almond flour': ['Flour, almond', 'Nuts, almonds, whole, raw'],
  'filtered water': 'Beverages, water, tap, drinking', 'cold water': 'Beverages, water, tap, drinking', 'warm water': 'Beverages, water, tap, drinking', 'hot water': 'Beverages, water, tap, drinking',
  'pomegranate seeds': ['Pomegranates, raw'], 'pomegranate arils': ['Pomegranates, raw'],
  'rice paper': ['Rice noodles, dry'], 'rice paper wrappers': ['Rice noodles, dry'], 'rice paper sheets': ['Rice noodles, dry'], 'spring roll wrappers': ['Rice noodles, dry'],
  'egg replacer': 'Cornstarch', 'egg replacer powder': 'Cornstarch',
  'bacon drippings': ['Meat drippings (lard, beef tallow, mutton tallow)', 'Lard'], 'bacon fat': ['Meat drippings (lard, beef tallow, mutton tallow)', 'Lard'], 'bacon grease': ['Meat drippings (lard, beef tallow, mutton tallow)', 'Lard'],
  'short ribs': ['Beef, chuck, short ribs, boneless, separable lean and fat, trimmed to 0" fat, all grades, raw'], 'beef short ribs': ['Beef, chuck, short ribs, boneless, separable lean and fat, trimmed to 0" fat, all grades, raw'], 'bone-in short ribs': ['Beef, chuck, short ribs, boneless, separable lean and fat, trimmed to 0" fat, all grades, raw'],
  'pork baby back ribs': ['Pork, fresh, spareribs, separable lean and fat, raw'], 'pork back ribs': ['Pork, fresh, spareribs, separable lean and fat, raw'], 'spare ribs': ['Pork, fresh, spareribs, separable lean and fat, raw'],
  'green chilie': ['Peppers, hot chili, green, raw'], 'green chiles': ['Peppers, hot chili, green, raw'], 'green chile': ['Peppers, hot chili, green, raw'], 'diced green chiles': ['Peppers, hot chili, green, canned, pods, excluding seeds, solids and liquids'],
  'polenta': ['Cornmeal, degermed, enriched, yellow', 'Cornmeal, degermed, unenriched, yellow'], 'instant polenta': ['Cornmeal, degermed, enriched, yellow', 'Cornmeal, degermed, unenriched, yellow'], 'quick-cooking polenta': ['Cornmeal, degermed, enriched, yellow', 'Cornmeal, degermed, unenriched, yellow'],
  'cooked quinoa': 'Quinoa, cooked', 'quinoa, cooked': 'Quinoa, cooked',
  'creme de cassis': ['Alcoholic beverage, liqueur, coffee, 53 proof'], 'crème de cassis': ['Alcoholic beverage, liqueur, coffee, 53 proof'], 'cassis': ['Alcoholic beverage, liqueur, coffee, 53 proof'], 'chartreuse': ['Alcoholic beverage, liqueur, coffee, 53 proof'], 'yellow chartreuse': ['Alcoholic beverage, liqueur, coffee, 53 proof'], 'green chartreuse': ['Alcoholic beverage, liqueur, coffee, 53 proof'],
  'tomato passata': ['Tomato products, canned, puree, without salt added'], 'passata': ['Tomato products, canned, puree, without salt added'],
  'dried porcini': ['Mushrooms, shiitake, dried'], 'dried porcini mushrooms': ['Mushrooms, shiitake, dried'], 'porcini mushrooms': ['Mushrooms, shiitake, dried'], 'dried mushrooms': ['Mushrooms, shiitake, dried'],
  'lemon sorbet': ['Sherbet, orange'], 'sorbet': ['Sherbet, orange'], 'raspberry sorbet': ['Sherbet, orange'], 'mango sorbet': ['Sherbet, orange'],
  'lemon balm': RX_FRESH_HERB, 'shiso': RX_FRESH_HERB, 'perilla': RX_FRESH_HERB, 'lovage': RX_FRESH_HERB, 'sorrel': RX_FRESH_HERB, 'chervil': RX_FRESH_HERB, 'thai basil': RX_FRESH_HERB, 'holy basil': RX_FRESH_HERB, 'fresh herb': RX_FRESH_HERB, 'fresh herbs': RX_FRESH_HERB, 'mixed fresh herbs': RX_FRESH_HERB, 'chopped fresh herbs': RX_FRESH_HERB, 'herbs': RX_FRESH_HERB, 'fresh mixed herbs': RX_FRESH_HERB,
  'butterscotch chips': ["Candies, confectioner's coating, butterscotch"], 'butterscotch morsels': ["Candies, confectioner's coating, butterscotch"],
  'unsweetened flaked coconut': ['Nuts, coconut meat, dried (desiccated), not sweetened'],
  'apple cider': ['Apple juice, canned or bottled, unsweetened, without added ascorbic acid', 'Apple juice, canned or bottled, unsweetened'], 'fresh apple cider': ['Apple juice, canned or bottled, unsweetened, without added ascorbic acid', 'Apple juice, canned or bottled, unsweetened'],
  'tangerine juice': ['Tangerine juice, raw', 'Orange juice, raw'], 'mandarin juice': ['Tangerine juice, raw', 'Orange juice, raw'], 'clementine juice': ['Tangerine juice, raw', 'Orange juice, raw'],
};

// more names, from the unmatched list of the first full run (Dec 2026). A value can be a list: the first name found in foods.js is used.
const BREADCRUMBS = ['Bread crumbs, dry, grated, plain', 'Bread, crumbs, dry, grated, plain'];
const SPIRIT = 'Alcoholic beverage, distilled, all (gin, rum, vodka, whiskey) 80 proof';
const LIQUEUR = 'Alcoholic beverage, liqueur, coffee, 53 proof';
const FORTIFIED = 'Alcoholic beverage, wine, dessert, dry';
const WHITE_WINE = 'Alcoholic beverage, wine, table, white';
const PASTA = 'Pasta, dry, enriched';
const CHILI_FLAKES = 'Spices, pepper, red or cayenne';
const GREEN_CHILI = 'Peppers, hot chili, green, raw';
const RED_CHILI = 'Peppers, hot chili, red, raw';
const STOCK = 'Soup, chicken broth, ready-to-serve';
const LOW_STOCK = ['Soup, chicken broth, less/reduced sodium, ready to serve', 'Soup, chicken broth, low sodium, canned', 'Soup, chicken broth, ready-to-serve'];
const SWEETENER = ['Sweetener, herbal extract powder from Stevia leaf', 'Sweeteners, tabletop, sucralose, SPLENDA packets'];
Object.assign(RX_ALIASES, {
  'breadcrumbs': BREADCRUMBS, 'bread crumbs': BREADCRUMBS, 'panko': BREADCRUMBS, 'panko breadcrumbs': BREADCRUMBS, 'panko bread crumbs': BREADCRUMBS,
  'fresh breadcrumbs': ['Bread, white, commercially prepared (includes soft bread crumbs)', 'Bread, white, commercially prepared'], 'dry breadcrumbs': BREADCRUMBS, 'dried breadcrumbs': BREADCRUMBS,
  'seasoned breadcrumbs': ['Bread crumbs, dry, grated, seasoned', 'Bread, crumbs, dry, grated, seasoned', ...BREADCRUMBS], 'italian breadcrumbs': ['Bread crumbs, dry, grated, seasoned', 'Bread, crumbs, dry, grated, seasoned', ...BREADCRUMBS],
  'cracker crumbs': 'Crackers, standard snack-type, regular', 'crackers': 'Crackers, standard snack-type, regular',
  'corn tortillas': ['Tortillas, ready-to-bake or -fry, corn', 'Tortillas, ready-to-bake or -fry, corn, without added salt'], 'corn tortilla': ['Tortillas, ready-to-bake or -fry, corn', 'Tortillas, ready-to-bake or -fry, corn, without added salt'],
  'orange juice': ['Orange juice, raw', 'Orange juice, chilled, includes from concentrate', 'Orange juice, canned, unsweetened'], 'fresh orange juice': ['Orange juice, raw', 'Orange juice, chilled, includes from concentrate'],
  'masala': 'Spices, curry powder', 'garam masala': 'Spices, curry powder', 'red curry paste': 'Spices, curry powder', 'green curry paste': 'Spices, curry powder', 'curry paste': 'Spices, curry powder',
  'black peppercorns': 'Spices, pepper, black', 'black peppercorn': 'Spices, pepper, black', 'peppercorns': 'Spices, pepper, black', 'whole black peppercorns': 'Spices, pepper, black',
  'prosciutto': ['Ham, sliced, regular (approximately 11% fat)', 'Ham, sliced, restaurant'], 'pancetta': ['Pork, cured, bacon, unprepared', 'Pork, cured, bacon, cooked, restaurant'],
  'bourbon': SPIRIT, 'brandy': SPIRIT, 'cognac': SPIRIT, 'whisky': SPIRIT, 'whiskey': SPIRIT, 'scotch': SPIRIT, 'rum': SPIRIT, 'dark rum': SPIRIT, 'vodka': SPIRIT, 'gin': SPIRIT, 'tequila': SPIRIT,
  'triple sec': LIQUEUR, 'cointreau': LIQUEUR, 'grand marnier': LIQUEUR, 'kahlua': LIQUEUR, 'amaretto': LIQUEUR, 'liqueur': LIQUEUR,
  'sherry': FORTIFIED, 'dry sherry': FORTIFIED, 'marsala': FORTIFIED, 'marsala wine': FORTIFIED, 'madeira': FORTIFIED, 'port': FORTIFIED, 'mirin': ['Alcoholic beverage, rice (sake)', FORTIFIED], 'sake': 'Alcoholic beverage, rice (sake)', 'shaoxing wine': 'Alcoholic beverage, rice (sake)',
  'champagne': WHITE_WINE, 'prosecco': WHITE_WINE, 'sparkling wine': WHITE_WINE, 'beer': 'Alcoholic beverage, beer, regular, all',
  'agave nectar': 'Sweetener, syrup, agave', 'agave syrup': 'Sweetener, syrup, agave', 'agave': 'Sweetener, syrup, agave',
  'stevia': SWEETENER, 'splenda': SWEETENER, 'truvia': SWEETENER, 'erythritol': SWEETENER, 'sweetener': SWEETENER,
  'green chilies': GREEN_CHILI, 'green chiles': GREEN_CHILI, 'green chili': GREEN_CHILI, 'green chillies': GREEN_CHILI, 'chilli': RED_CHILI, 'chili': RED_CHILI, 'chillies': RED_CHILI, 'chilies': RED_CHILI, 'chiles': RED_CHILI, 'red chilli': RED_CHILI, 'red chili': RED_CHILI, 'red chillies': RED_CHILI,
  'chilli flakes': CHILI_FLAKES, 'chile flakes': CHILI_FLAKES, 'chili flakes': CHILI_FLAKES, 'red chili flakes': CHILI_FLAKES, 'red chilli flakes': CHILI_FLAKES, 'red pepper flake': CHILI_FLAKES, 'crushed red pepper flakes': CHILI_FLAKES, 'chilli powder': 'Spices, chili powder',
  'star anise': 'Spices, anise seed', 'anise': 'Spices, anise seed',
  'coconut flakes': 'Nuts, coconut meat, dried (desiccated), sweetened, flaked, packaged', 'shredded coconut': 'Nuts, coconut meat, dried (desiccated), sweetened, flaked, packaged',
  'unsweetened coconut flakes': 'Nuts, coconut meat, dried (desiccated), not sweetened', 'desiccated coconut': 'Nuts, coconut meat, dried (desiccated), not sweetened', 'unsweetened shredded coconut': 'Nuts, coconut meat, dried (desiccated), not sweetened',
  'espresso': 'Beverages, coffee, brewed, espresso, restaurant-prepared', 'coffee': 'Beverages, coffee, brewed, prepared with tap water', 'brewed coffee': 'Beverages, coffee, brewed, prepared with tap water',
  'capsicum': 'Peppers, sweet, red, raw', 'red capsicum': 'Peppers, sweet, red, raw', 'green capsicum': 'Peppers, sweet, green, raw',
  'ghee': 'Butter oil, anhydrous', 'clarified butter': 'Butter oil, anhydrous', 'lemongrass': 'Lemon grass (citronella), raw', 'lemon grass': 'Lemon grass (citronella), raw',
  'crabmeat': ['Crustaceans, crab, blue, canned', 'Crustaceans, crab, blue, raw'], 'crab meat': ['Crustaceans, crab, blue, canned', 'Crustaceans, crab, blue, raw'], 'lump crabmeat': ['Crustaceans, crab, blue, canned', 'Crustaceans, crab, blue, raw'],
  'prawns': ['Crustaceans, shrimp, farm raised, raw', 'Crustaceans, shrimp, mixed species, raw (may have been previously frozen)'], 'prawn': ['Crustaceans, shrimp, farm raised, raw', 'Crustaceans, shrimp, mixed species, raw (may have been previously frozen)'],
  'linguine': PASTA, 'fettuccine': PASTA, 'fettucine': PASTA, 'orzo': PASTA, 'rigatoni': PASTA, 'fusilli': PASTA, 'farfalle': PASTA, 'tagliatelle': PASTA, 'pappardelle': PASTA, 'rotini': PASTA, 'angel hair pasta': PASTA, 'lasagna noodles': PASTA, 'lasagne sheets': PASTA, 'bucatini': PASTA, 'orecchiette': PASTA, 'ziti': PASTA, 'spaghettini': PASTA,
  'stock': STOCK, 'low-sodium chicken stock': LOW_STOCK, 'low-sodium chicken broth': LOW_STOCK, 'low sodium chicken broth': LOW_STOCK, 'reduced-sodium chicken broth': LOW_STOCK,
  'yoghurt': 'Yogurt, plain, whole milk', 'natural yoghurt': 'Yogurt, plain, whole milk', 'greek yoghurt': 'Yogurt, Greek, plain, whole milk',
  'rocket': 'Arugula, raw', 'arugula': 'Arugula, raw', 'courgette': 'Squash, summer, zucchini, includes skin, raw', 'courgettes': 'Squash, summer, zucchini, includes skin, raw',
  'aubergine': 'Eggplant, raw', 'eggplant': 'Eggplant, raw', 'beetroot': 'Beets, raw', 'beets': 'Beets, raw', 'cantaloupe': 'Melons, cantaloupe, raw', 'daikon': 'Radishes, oriental, raw', 'daikon radish': 'Radishes, oriental, raw',
  'parmigiano-reggiano cheese': 'Cheese, parmesan, grated', 'parmigiano reggiano cheese': 'Cheese, parmesan, grated', 'pecorino': 'Cheese, romano', 'pecorino romano': 'Cheese, romano', 'pecorino cheese': 'Cheese, romano', 'romano cheese': 'Cheese, romano',
  'gorgonzola': 'Cheese, blue', 'blue cheese': 'Cheese, blue', 'mascarpone': 'Cream cheese, full fat, block', 'mascarpone cheese': 'Cream cheese, full fat, block',
  'cornflour': 'Cornstarch', 'polenta': ['Cornmeal, degermed, enriched, yellow', 'Cornmeal, degermed, enriched, white'], 'cornmeal': ['Cornmeal, degermed, enriched, yellow', 'Cornmeal, degermed, enriched, white'],
  'gingerroot': 'Ginger root, raw', 'ginger root': 'Ginger root, raw', 'tumeric': 'Spices, turmeric, ground', 'turmeric': 'Spices, turmeric, ground', 'cardamon': 'Spices, cardamom', 'cardamom': 'Spices, cardamom', 'cardamom pods': 'Spices, cardamom',
  'parsely': 'Parsley, fresh', 'corriander': 'Coriander (cilantro) leaves, raw', 'coriander': 'Coriander (cilantro) leaves, raw', 'fresh coriander': 'Coriander (cilantro) leaves, raw', 'coriander seeds': 'Spices, coriander seed', 'ground coriander': 'Spices, coriander seed',
  'herbes de provence': 'Spices, thyme, dried', 'italian seasoning': 'Spices, oregano, dried', 'saffron': 'Spices, saffron',
  'sultanas': ['Raisins, golden seedless', 'Raisins, seedless'], 'raisins': 'Raisins, seedless', 'golden raisins': ['Raisins, golden seedless', 'Raisins, seedless'], 'pinenuts': 'Nuts, pine nuts, dried', 'pine nuts': 'Nuts, pine nuts, dried',
  "confectioner's sugar": 'Sugars, powdered', 'mayonaise': 'Mayonnaise, regular', 'dijon': 'Mustard, prepared, yellow', 'whole grain mustard': 'Mustard, prepared, yellow', 'wholegrain mustard': 'Mustard, prepared, yellow',
  'pork mince': 'Pork, ground, raw', 'beef mince': 'Beef, ground, 80% lean meat / 20% fat, raw', 'minced beef': 'Beef, ground, 80% lean meat / 20% fat, raw', 'minced pork': 'Pork, ground, raw', 'lean ground beef': 'Beef, ground, 85% lean meat / 15% fat, raw',
  'evoo': 'Oil, olive, extra virgin', 'fleur de sel': 'Salt, table', 'flaky sea salt': 'Salt, table', 'maldon salt': 'Salt, table',
  'tabasco': 'Sauce, ready-to-serve, pepper, TABASCO', 'tabasco sauce': 'Sauce, ready-to-serve, pepper, TABASCO', 'vinaigrette': 'Salad dressing, italian dressing, commercial, regular', 'italian dressing': 'Salad dressing, italian dressing, commercial, regular',
  'black-eyed peas': 'Cowpeas, common (blackeyes, crowder, southern), mature seeds, raw', 'black eyed peas': 'Cowpeas, common (blackeyes, crowder, southern), mature seeds, raw',
  'urad dal': 'Mungo beans, mature seeds, raw', 'nutella': 'Chocolate-flavored hazelnut spread', 'cool whip': 'Dessert topping, semi solid, frozen', 'whipped topping': 'Dessert topping, semi solid, frozen',
  'cacao': 'Cocoa, dry powder, unsweetened', 'cacao powder': 'Cocoa, dry powder, unsweetened', 'cacao nibs': 'Cocoa, dry powder, unsweetened',
  'bisquick': ["MARTHA WHITE FOODS, Martha White's Buttermilk Biscuit Mix, dry", 'Pancakes, plain, dry mix, complete (includes buttermilk)'], 'baking mix': ["MARTHA WHITE FOODS, Martha White's Buttermilk Biscuit Mix, dry", 'Pancakes, plain, dry mix, complete (includes buttermilk)'],
  'fingerling': 'Potatoes, gold, without skin, raw', 'fingerling potatoes': 'Potatoes, gold, without skin, raw', 'new potatoes': 'Potatoes, red, without skin, raw', 'baby potatoes': 'Potatoes, red, without skin, raw', 'red potatoes': 'Potatoes, red, without skin, raw', 'yukon gold potatoes': 'Potatoes, gold, without skin, raw',
  'lentils': 'Lentils, dry', 'red lentils': ['Lentils, pink or red, raw', 'Lentils, dry'],
  'instant noodles': 'Soup, ramen noodle, any flavor, dry', 'instant noodle': 'Soup, ramen noodle, any flavor, dry', 'instant ramen': 'Soup, ramen noodle, any flavor, dry',
  'ramen noodles': 'Soup, ramen noodle, any flavor, dry', 'ramen': 'Soup, ramen noodle, any flavor, dry', 'cup noodles': 'Soup, ramen noodle, any flavor, dry', 'packaged ramen noodles': 'Soup, ramen noodle, any flavor, dry',
  'long grain rice': 'Rice, white, long grain, unenriched, raw', 'long grain white rice': 'Rice, white, long grain, unenriched, raw', 'long-grain white rice': 'Rice, white, long grain, unenriched, raw',
  'chow mein noodles': 'Noodles, chinese, chow mein', 'soba noodles': 'Noodles, japanese, soba, dry', 'soba': 'Noodles, japanese, soba, dry',
  // second batch
  'breadcrumb': BREADCRUMBS, 'chipotle': RED_CHILI, 'chipotle peppers in adobo': RED_CHILI, 'chipotle chiles in adobo': RED_CHILI, 'chipotles in adobo': RED_CHILI, 'chipotle chile in adobo': RED_CHILI, 'chipotle pepper in adobo': RED_CHILI, 'chipotle in adobo': RED_CHILI,
  'red chilies': RED_CHILI, 'dried red chilies': RED_CHILI, 'dried red chiles': RED_CHILI, 'crushed red chile flakes': CHILI_FLAKES, 'ancho chile powder': 'Spices, chili powder', 'chipotle chile powder': 'Spices, chili powder', 'pimenton': 'Spices, paprika',
  'harissa': 'Sauce, hot chile, sriracha', 'sambal': 'Sauce, hot chile, sriracha', 'sambal oelek': 'Sauce, hot chile, sriracha', 'gochujang': 'Sauce, hot chile, sriracha',
  'thai red curry paste': 'Spices, curry powder', 'thai green curry paste': 'Spices, curry powder', 'jeera': 'Spices, cumin seed', 'white peppercorns': 'Spices, pepper, white', 'dried mint': ['Spearmint, dried', 'Spices, spearmint, dried'],
  'galangal': 'Ginger root, raw', 'orange rind': 'Orange peel, raw', 'lemon rind': 'Lemon peel, raw', 'orange twist': 'Orange peel, raw', 'lemon twist': 'Lemon peel, raw',
  'campari': LIQUEUR, 'aperol': LIQUEUR, 'creme de cacao': LIQUEUR, 'absinthe': SPIRIT, 'mezcal': SPIRIT, 'calvados': SPIRIT, 'kirsch': SPIRIT, 'vermouth': FORTIFIED, 'dry vermouth': FORTIFIED, 'sweet vermouth': FORTIFIED,
  'chardonnay': WHITE_WINE, 'sauvignon blanc': WHITE_WINE, 'cabernet sauvignon': 'Alcoholic beverage, wine, table, red', 'guinness': 'Alcoholic beverage, beer, regular, all', 'stout': 'Alcoholic beverage, beer, regular, all', 'lager': 'Alcoholic beverage, beer, regular, all',
  'nori': 'Seaweed, laver, raw', 'kombu': 'Seaweed, kelp, raw', 'escarole': 'Endive, raw', 'frisee': 'Endive, raw', 'broccolini': 'Broccoli, raw', 'sweetcorn': 'Corn, sweet, yellow, raw', 'haricots verts': 'Beans, snap, green, raw',
  'coleslaw': 'Fast foods, coleslaw', 'chicken bouillon granules': ['Soup, chicken broth or bouillon, dry', 'Soup, bouillon cubes and granules, low sodium, dry'], 'chicken bouillon': ['Soup, chicken broth or bouillon, dry', 'Soup, bouillon cubes and granules, low sodium, dry'],
  'beef bouillon': ['Soup, beef broth or bouillon, powder, dry', 'Soup, beef broth, cubed, dry'], 'beef bouillon cubes': 'Soup, beef broth, cubed, dry', 'beef bouillon cube': 'Soup, beef broth, cubed, dry',
  'beef bouillon granules': ['Soup, beef broth or bouillon, powder, dry', 'Soup, bouillon cubes and granules, low sodium, dry'], 'fine grain sea salt': 'Salt, table', 'chicken cutlets': 'Chicken, breast, boneless, skinless, raw',
  'san marzano tomatoes': 'Tomatoes, whole, canned, solids and liquids, with salt added', 'passata': ['Tomato, puree, canned', 'Tomato products, canned, puree, without salt added'], 'rotel': 'Tomatoes, canned, red, ripe, diced',
  'ground flax': ['Flaxseed, ground', 'Seeds, flaxseed'], 'flaxseed': ['Flaxseed, ground', 'Seeds, flaxseed'], 'ground flaxseed': ['Flaxseed, ground', 'Seeds, flaxseed'], 'seltzer': 'Beverages, water, tap, drinking', 'liquid smoke': 'Beverages, water, tap, drinking',
  'brioche': 'Bread, egg', 'challah': 'Bread, egg', 'ciabatta': 'Bread, french or vienna (includes sourdough)', 'flatbread': 'Bread, pita, white, enriched', 'masa harina': ['Corn flour, masa, enriched, white', 'Corn flour, yellow, masa, enriched'],
  'bacon grease': 'Animal fat, bacon grease', 'bacon fat': 'Animal fat, bacon grease', 'lard': 'Lard', 'hamburger': 'Beef, ground, 80% lean meat / 20% fat, raw', 'gelatine': 'Gelatins, dry powder, unsweetened', 'gelatin': 'Gelatins, dry powder, unsweetened',
  'lobster tails': 'Crustaceans, lobster, northern, raw', 'lobster': 'Crustaceans, lobster, northern, raw', 'craisins': 'Cranberries, dried, sweetened', 'dried cranberries': 'Cranberries, dried, sweetened',
  'bocconcini': 'Cheese, mozzarella, whole milk', 'fresh mozzarella': 'Cheese, mozzarella, whole milk', 'chevre': 'Cheese, goat, soft type', 'goat cheese': 'Cheese, goat, soft type', 'velveeta': 'Cheese, pasteurized process, American, vitamin D fortified',
  'channa dal': ['Chickpeas (garbanzo beans, bengal gram), mature seeds, raw', 'Chickpeas, (garbanzo beans, bengal gram), dry'], 'chana dal': ['Chickpeas (garbanzo beans, bengal gram), mature seeds, raw', 'Chickpeas, (garbanzo beans, bengal gram), dry'],
  'bow tie pasta': PASTA, 'cocoa nibs': 'Cocoa, dry powder, unsweetened', 'speck': 'Ham, sliced, regular (approximately 11% fat)', 'ham hock': 'Ham, sliced, regular (approximately 11% fat)', 'ham hocks': 'Ham, sliced, regular (approximately 11% fat)',
  'coconut palm sugar': 'Sugars, brown', 'coconut sugar': 'Sugars, brown', 'brown rice syrup': 'Syrups, corn, light', 'popped popcorn': 'Snacks, popcorn, air-popped', 'popcorn': 'Snacks, popcorn, air-popped',
  'cornflakes': "Cereals ready-to-eat, KELLOGG, KELLOGG'S Corn Flakes", 'corn flakes': "Cereals ready-to-eat, KELLOGG, KELLOGG'S Corn Flakes", 'sprinkles': 'Sugars, granulated', 'sprinkle': 'Sugars, granulated', 'quark': 'Cottage cheese, full fat, large or small curd',
});

function rxIndex(common, usda) {
  const rows = [];
  common.forEach(r => rows.push({ ref: 'common:' + r.name, n: r.name, p: r.p, f: r.f, c: r.c, fb: r.fbr || 0, w: r.pw || null, s: r.portion || null, common: true }));
  usda.forEach(r => rows.push({ ref: 'usda:' + r.id, n: r.n, p: r.p, f: r.f, c: r.c, fb: r.fb || 0, w: r.w || null, s: r.s || null }));
  const byName = new Map();
  for (const r of rows) {
    const k = normText(r.n);
    if (!byName.has(k) || r.common) byName.set(k, r);
    const segs = normText(r.n).split(',').map(s => s.trim());
    // "Spices, pepper, black": the food is "pepper"; "Nuts, almonds": "almonds"
    const lead = /^(spices|nuts|seeds|fish|crustaceans|mollusks|beverages|alcoholic beverage|leavening agents|sauce|soup|candies|cheese|oil|vinegar|flour|mushroom|mushrooms|peppers|beans|lettuce|squash|cabbage|tomatoes|tomato|onions|potatoes|pork|beef|chicken|turkey|lamb|veal|syrups|sugars|sausage|noodles|rice|pasta|bread|cereals|cookies|crackers|game meat|cream|milk|yogurt|cereals ready-to-eat)$/.test(segs[0]) && segs[1] ? 1 : 0;
    r.head = new Set(rxWords(segs.slice(0, lead ? 3 : 1).join(' ')));
    r.toks = new Set(rxWords(r.n));
    r.first = rxWords(r.n)[0];
    r.nt = rxWords(segs.slice(0, 3).join(' ')).length;
    r.caps = /[A-Z]{3,}/.test(r.n.replace(/^[^,]*,/, '')) && !/\b(USDA|NFS)\b/.test(r.n);
  }
  const byTok = new Map();
  for (const r of rows) for (const t of r.toks) (byTok.get(t) || byTok.set(t, []).get(t)).push(r);
  // aliases can point at RX_NONE: things used for colour or aroma that add no protein, fat or carbs (never found by word matching)
  byName.set(normText(RX_NONE), { ref: 'none', n: RX_NONE, p: 0, f: 0, c: 0, fb: 0, w: null, s: null, toks: new Set(), head: new Set() });
  // fresh herbs the food list only has dried (sage, tarragon, marjoram…): fresh basil's values are much closer than the dried spice's
  const basil = byName.get(normText('Basil, fresh'));
  if (basil) byName.set(normText(RX_FRESH_HERB), { ...basil, ref: basil.ref, n: RX_FRESH_HERB, toks: new Set(), head: new Set() });
  // each alias -> the first of its names that is in this foods.js. Names are compared without punctuation, so
  // "Bread crumbs, dry" and "Bread, crumbs, dry" are the same; if none is there, a food whose name has all the words of the first one
  const bySquash = new Map();
  for (const r of rows) { const k = rxSquash(r.n); if (!bySquash.has(k) || r.common) bySquash.set(k, r); }
  bySquash.set(rxSquash(RX_NONE), byName.get(normText(RX_NONE)));
  if (byName.get(normText(RX_FRESH_HERB))) bySquash.set(rxSquash(RX_FRESH_HERB), byName.get(normText(RX_FRESH_HERB)));
  const aliasRow = new Map(), missing = [], seen = new Map();
  const resolve = names => {
    for (const n of names) { const r = byName.get(normText(n)) || bySquash.get(rxSquash(n)); if (r) return r; }
    const want = rxWords(names[0]);
    let best = null;
    for (const r of byTok.get(want[0]) || []) if (want.every(w => r.toks.has(w)) && (!best || r.n.length < best.n.length || (r.common && !best.common))) best = r;
    return best;
  };
  for (const [a, v] of Object.entries(RX_ALIASES)) {
    const names = [].concat(v), key = names.join('|');
    if (!seen.has(key)) seen.set(key, resolve(names));
    const r = seen.get(key);
    if (r) aliasRow.set(a, r); else missing.push(`${a} -> ${names[0]}`);
  }
  return { rows, byName, byTok, aliasRow, missing };
}

function rxSquash(name) { return normText(name).replace(/[^a-z0-9%]+/g, ''); }

function rxClean(food) {
  let s = normText(food).replace(/[\u2018\u2019`]/g, "'").replace(/\([^)]*\)/g, ' ').replace(/[*"]/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^(a |an |some )/, '');
  return s;
}

// a flavour is not the food: "instant noodles, chicken flavoured with flavour sachets" is noodles, "vanilla-flavored yogurt" is yogurt
function rxStripFlavour(s) {
  const t = s
    // the container is not the food: "packets instant noodles", "2 cans of tuna", "a jar of salsa"
    .replace(/^((\d+|a|an|one|two|three|four)\s+)?(packets?|packages?|pkgs?|packs?|cans?|jars?|bags?|box(es)?|bottles?|sachets?|pouch(es)?|cartons?|tins?|tubs?|containers?|envelopes?)\s+(of\s+)?/, '')
    .replace(/\b(with |and )?(the |its )?(flavou?r(ing)?|seasoning|sauce|soup) (sachets?|packets?|packs?|pouch(es)?)\b/g, ' ')
    .replace(/\bflavou?r(ed|s)? with [a-z' -]+?(?=,|$)/g, ' ')
    .replace(/\b([a-z']+)[- ]flavou?r(ed|s)? (bouillon|broth|stock|base|soup)\b/g, '$1 $3')
    .replace(/\b([a-z']+ )?[a-z']+[- ]flavou?r(ed|s)?\b/g, m => /^(any|natural|artificial|no|un)\b/.test(m) ? ' ' : ' ')
    .replace(/\b(any|natural|artificial|added|no) flavou?rs?\b/g, ' ')
    .replace(/\s*,\s*(,\s*)*/g, ', ').replace(/^[ ,]+|[ ,]+$/g, '').replace(/\s+/g, ' ').trim();
  return /[a-z]{3}/.test(t) ? t : s;
}
function rxMatch(idx, food) {
  const raw = rxStripFlavour(rxClean(food));
  if (!raw) return null;
  const al = idx.aliasRow.get(raw) || idx.aliasRow.get(raw.replace(/s$/, '')) || idx.aliasRow.get(raw.replace(/-/g, ' '));
  if (al) return { r: al, how: 'alias' };
  const all = rxWords(raw);
  let core = all.filter(w => !RX_FLUFF.has(w) && !/^\d/.test(w));
  if (!core.length) core = all.filter(w => !/^\d/.test(w));
  if (!core.length) return null;
  // the alias list also works on the cleaned-up name: "freshly ground black pepper" -> "black pepper"
  const coreName = core.join(' ');
  const al2 = idx.aliasRow.get(coreName) || idx.aliasRow.get(coreName.replace(/s$/, ''));
  if (al2) return { r: al2, how: 'alias' };
  // the food is usually the last word ("cheddar cheese" -> cheese); if no food has that word, try the one before
  let hi = core.length - 1;
  while (hi > 0 && !idx.byTok.has(core[hi])) hi--;
  const m = rxMatchHead(idx, core, all, core[hi]);
  if (m || !RX_FORM_SET.has(core[hi])) return m;
  // a form word that no food with the other words has: "turmeric powder" is ground turmeric, "garlic paste" is garlic
  let h2 = hi - 1;
  while (h2 >= 0 && !idx.byTok.has(core[h2])) h2--;
  const ok = RX_FORM_FALLBACK[core[hi]];
  if (!ok || h2 < 0) return null;
  const m2 = rxMatchHead(idx, core.filter(w => w !== core[hi]), all, core[h2]);
  return m2 && ok.test(m2.r.n) ? { ...m2, how: 'form' } : null;
}
// "X powder" can be the ground spice, "X paste/puree" the raw food, "X meal" the ground nut or seed; other forms (oil, milk, sugar…) can't
const RX_FORM_FALLBACK = { powder: /^Spices,/, paste: /^(Garlic|Ginger|Spices|Peppers|Onions|Shallots|Lemongrass)\b/, puree: /^(Pumpkin|Squash|Apples?|Pears?|Peaches|Apricots|Mangos?|Bananas?|Strawberries|Raspberries|Blueberries|Sweet potato|Carrots|Peas|Plums|Prunes|Avocados?|Cauliflower|Butternut)\b/i, meal: /^(Nuts|Seeds),/ };
function rxMatchHead(idx, core, all, head) {
  const cands = idx.byTok.get(head) || [];
  const wants = new Set(all);
  const cookedQ = all.some(w => RX_COOK.has(w));
  let best = null, bestScore = -Infinity;
  for (const r of cands) {
    // at least half of the ingredient's words must be in the food's name ("mystery paste" is not "almond paste")
    if (core.filter(w => r.toks.has(w)).length * 2 < core.length) continue;
    // "clam juice" is not "lemon juice": a form word (juice, oil, paste…) alone is not enough
    if (RX_FORM_SET.has(head) && core.length > 1 && !core.some(w => w !== head && r.toks.has(w))) continue;
    let s = 0;
    if (r.head.has(head)) s += 8; else s -= 2;
    if (r.first === head) s += 2;
    for (const w of core) if (r.toks.has(w)) s += 4; else s -= 3;
    s -= 0.7 * Math.max(0, r.nt - core.length);
    if (r.toks.has('raw') && !cookedQ) s += 2.5;
    for (const a of RX_AVOID) if (r.toks.has(a) && !wants.has(a)) s -= 2.5;
    if (r.caps) s -= 4;
    if (r.common) s += 1.5;
    if (s > bestScore) { bestScore = s; best = r; }
  }
  if (!best || bestScore < 6) return null;
  return { r: best, how: 'words', score: +bestScore.toFixed(1) };
}

// ---------------------------------------------------------------- recipe quality control
// The dataset's own nutrition was worked out from the same ingredient weights we read, so a wrong weight ("2 cups rice" = 0.4 g)
// makes both sides wrong together and the recipe would still "add up". So every weight is checked against the amount written in
// the ingredient's text (cups, spoons, ounces, grams…), and every word match is checked to name the ingredient's main food.
const RX_VOL_ML = { cup: 236.6, tbsp: 14.79, tsp: 4.93, floz: 29.57, ml: 1, l: 1000, pint: 473.2, quart: 946.4, gallon: 3785 };
const RX_MASS_G = { g: 1, kg: 1000, mg: 0.001, oz: 28.35, lb: 453.6 };
const RX_UNITS = [
  [/^(cups?|c\.)(?![a-z])/i, 'cup'], [/^c\b/, 'cup'], [/^(tablespoons?|tbsps?|tbls?|tbl)(?![a-z])/i, 'tbsp'], [/^T\b/, 'tbsp'], [/^(teaspoons?|tsps?)(?![a-z])/i, 'tsp'], [/^t\b/, 'tsp'],
  [/^(fluid ounces?|fl\.? ?oz)(?![a-z])/i, 'floz'], [/^(milliliters?|millilitres?|ml)(?![a-z])/i, 'ml'], [/^(liters?|litres?|l)(?![a-z])/i, 'l'],
  [/^(pints?|pt)(?![a-z])/i, 'pint'], [/^(quarts?|qt)(?![a-z])/i, 'quart'], [/^(gallons?|gal)(?![a-z])/i, 'gallon'],
  [/^(grams?|gr?)(?![a-z])/i, 'g'], [/^(kilograms?|kilos?|kg)(?![a-z])/i, 'kg'], [/^(milligrams?|mg)(?![a-z])/i, 'mg'],
  [/^(ounces?|oz)(?![a-z])/i, 'oz'], [/^(pounds?|lbs?)(?![a-z])/i, 'lb'],
];
const RX_FRAC = { '½': 0.5, '⅓': 1 / 3, '⅔': 2 / 3, '¼': 0.25, '¾': 0.75, '⅛': 0.125, '⅜': 0.375, '⅝': 0.625, '⅞': 0.875, '⅕': 0.2 };
// "2 cups rice", "1 1/2 tbsp oil", "½ cup sugar", "2-3 tablespoons butter", "1 (14 oz) can" (the can's size is not used) → { q, unit }
function rxAmount(text) {
  let s = String(text || '').trim().replace(/^[*•·\-–—+>\s]+/, '').replace(/^(\d+)\s*[-–]\s*(?=\d+\/\d+|[½⅓⅔¼¾⅛⅜⅝⅞⅕])/, '$1 ').replace(/[½⅓⅔¼¾⅛⅜⅝⅞⅕]/g, m => ' ' + RX_FRAC[m]).replace(/^\s+/, '').replace(/(\d)\s+(0\.\d+)/, (m, a, b) => String(+a + +b));
  const num = '(\\d+\\s+\\d+/\\d+|\\d+/\\d+|\\d+(?:\\.\\d+)?)';
  const m = s.match(new RegExp('^' + num + '(?:\\s*(?:-|to|or)\\s*' + num + ')?\\s*'));
  if (!m) return null;
  const val = t => t.includes('/') ? t.split(/\s+/).reduce((a, x) => a + (x.includes('/') ? +x.split('/')[0] / +x.split('/')[1] : +x), 0) : +t;
  const q = m[2] ? (val(m[1]) + val(m[2])) / 2 : val(m[1]);
  if (!(q > 0) || q > 10000) return null;
  const rest = s.slice(m[0].length).replace(/^(heaping|heaped|level|scant|generous|large|small|medium)\s+/i, '');
  if (/^\(/.test(rest)) return { q, unit: null };      // "1 (14 oz) can": a count of packages
  for (const [re, unit] of RX_UNITS) {
    const um = rest.match(re);
    if (!um) continue;
    // "1 cup plus 2 tablespoons flour": add the second amount (the dataset keeps only one of them)
    const more = rest.slice(um[0].length).match(/^\.?\s*(?:plus|\+|and)\s+(.*)$/i);
    const b = more && rxAmount(more[1]);
    const toMl = (n, u) => RX_VOL_ML[u] ? n * RX_VOL_ML[u] : null, toG = (n, u) => RX_MASS_G[u] ? n * RX_MASS_G[u] : null;
    if (b && b.unit) {
      if (toMl(1, unit) && toMl(1, b.unit)) return { q: q + toMl(b.q, b.unit) / RX_VOL_ML[unit], unit };
      if (toG(1, unit) && toG(1, b.unit)) return { q: q + toG(b.q, b.unit) / RX_MASS_G[unit], unit };
    }
    return { q, unit };
  }
  return { q, unit: null };
}
const rxQ = q => String(Math.round(q * 100) / 100);
// grams per ml for a food, from its serving line ("1 cup" = 240 g, "1 tbsp" = 14 g); null when the serving is not a volume
function rxDensity(r) {
  if (!r || !r.w || !r.s) return null;
  const a = rxAmount(r.s);
  if (!a || !RX_VOL_ML[a.unit]) return null;
  const d = r.w / (a.q * RX_VOL_ML[a.unit]);
  return d > 0.03 && d < 2.5 ? d : null;
}
// checks one ingredient's weight; returns null when it looks right (or can't be checked), else { exp (grams, or null), why }
function rxWeightCheck(text, g, r, sure = true) {
  const a = rxAmount(text);
  if (!a || !a.unit) return null;
  // an amount in brackets that fits the weight settles it: "6.25 cup (8 fl oz) water" = 237 g, "1 cup (170 grams) blueberries"
  for (const pm of String(text).matchAll(/\(([^)]*)\)/g)) {
    for (const part of pm[1].split(/\bor\b|\/|;|,/)) {
      const b = rxAmount(part.trim());
      if (!b || !b.unit) continue;
      const bg = RX_MASS_G[b.unit] ? b.q * RX_MASS_G[b.unit] : RX_VOL_ML[b.unit] ? b.q * RX_VOL_ML[b.unit] * (rxDensity(r) || 1) : null;
      if (bg && g > 0 && g / bg > 0.6 && g / bg < 1.7) return null;
    }
  }
  if (RX_MASS_G[a.unit]) {
    const exp = a.q * RX_MASS_G[a.unit];
    if (a.unit === 'oz') { const d = rxDensity(r); if (d && Math.abs(Math.log(g / (a.q * RX_VOL_ML.floz * d))) < Math.log(1.5)) return null; }  // "8 oz milk" may mean fluid ounces
    if (exp < 1 && g < 2) return null;
    return g > 0 && g / exp > 0.6 && g / exp < 1.7 ? null : { exp: r1(exp), why: `${rxQ(a.q)} ${a.q === 1 || !/^(cup|pint|quart|gallon)$/.test(a.unit) ? a.unit : a.unit + 's'} is ${r1(exp)} g` };
  }
  const ml = a.q * RX_VOL_ML[a.unit];
  const d = sure ? rxDensity(r) : null;
  // impossible for any food: lighter than dried herb flakes or heavier than honey
  const impossible = g < ml * 0.03 || g > ml * 1.8;
  if (d) {
    const exp = ml * d;
    if (exp < 2 && g < 4) return null;
    // light foods (greens, herbs) vary a lot with how they're packed; dense ones (oil, sugar, rice, flour) don't
    // (and serving sizes of light foods in the food list are often for a different cut), so those are only checked for impossible weights
    if (d < 0.5 && !impossible) return null;
    return !impossible && g > 0 && g / exp > 0.4 && g / exp < 2.5 ? null : { exp: r1(exp), why: `${rxQ(a.q)} ${a.q === 1 || !/^(cup|pint|quart|gallon)$/.test(a.unit) ? a.unit : a.unit + 's'} of ${r.n} is about ${r1(exp)} g` };
  }
  // no density for this food (or the match isn't sure): only flag weights no food could have
  if (ml * 1.8 < 2) return null;   // leafy herbs are about 16 g a cup, dried flakes even less
  return !impossible ? null : { exp: null, why: `${rxQ(a.q)} ${a.q === 1 || !/^(cup|pint|quart|gallon)$/.test(a.unit) ? a.unit : a.unit + 's'} can't weigh ${r1(g)} g` };
}
// recipe lines that add no protein, fat or carbs: leaving them out of the data doesn't change the numbers
const RX_NO_MACROS = /^(water|salt|pepper|black pepper|white pepper|salt pepper|salt black pepper|cooking spray|nonstick spray|nonstick cooking spray|cubes|ice cubes|baking soda|cream of tartar)?$/;
// the dataset's food name sometimes drops the form the text gives: "pineapple" for "1 cup pineapple juice", "coconut" for "coconut milk"
const RX_FORMS = 'juice|leaves|leaf|paste|powder|extract|zest|peel|seeds|oil|sauce|aminos|flakes|petals|kernels|chips|syrup|milk|cream|water|butter|flour|vinegar|wine|liqueur|nectar|concentrate|jam|jelly|puree|stock|broth|sugar|meal|bran|germ';
const RX_JUICE_FRUIT = /^(lemon|lime|orange|grapefruit|pineapple|key lime|blood orange|mandarin|clementine|tangerine)$/;
const RX_DRIED_ONLY_HERBS = /^(fresh )?(sage|tarragon|marjoram|savory|chervil|lovage|sorrel)( leaves)?$/;
const RX_FORM_SET = new Set(RX_FORMS.split('|').map(w => rxSing(w)));
function rxFoodFromText(food, text) {
  if (!food || !text) return food;
  const f = normText(food), t = normText(text);
  if (new RegExp('\\b(' + RX_FORMS + ')$').test(f)) return food;
  // "coconut" for "1 cup sweetened flaked coconut"
  if (f === 'coconut') { const c = t.match(/\b((?:un)?sweetened )?(?:\w+ )?(flaked|shredded|desiccated|grated)\b/); if (c) return (c[1] || '') + c[2] + ' coconut'; }
  const fs = [f, f.replace(/s$/, ''), f.replace(/es$/, '')].find(v => RX_JUICE_FRUIT.test(v)) || '';
  if (fs
    && /\b(juice|juiced|squeezed)\b/.test(t) && !/\b(zest|peel|wedges?|slices?|sliced|segments?|chopped|diced)\b/.test(t)) return fs + ' juice';
  if (RX_DRIED_ONLY_HERBS.test(f) && /\b(fresh|sprigs?|bunch|leaves|leaf|handful)\b/.test(t) && !/\bdried\b/.test(t)) return 'fresh ' + f.replace(/^fresh /, '');
  // the food as the text spells it: "oranges" → "orange juice", "cherries" → "cherry juice"
  const forms = [...new Set([f, f.replace(/ies$/, 'y'), f.replace(/es$/, ''), f.replace(/s$/, '')])].filter(Boolean)
    .map(v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const m = t.match(new RegExp('\\b(' + forms.join('|') + ')(es|s)?\\s+(' + RX_FORMS + ')\\b'));
  return m ? m[1] + ' ' + m[3] : food;
}
// a word match must name the ingredient's main food (its last word before any comma): "long grain rice" → "rice"
const RX_HEAD_SKIP = new Set(['leaf', 'sprig', 'fillet', 'filet', 'floret', 'stalk', 'stem', 'piece', 'raw', 'fresh', 'dried', 'chopped', 'sliced', 'diced', 'minced', 'cooked', 'large', 'small', 'medium', 'whole', 'ground', 'optional', 'taste', 'divided', 'packed', 'peeled', 'grated', 'shredded', 'frozen', 'canned', 'organic', 'plain', 'unsalted', 'salted', 'to', 'for', 'and', 'or', 'of', 'the', 'a']);
function rxMatchDoubt(food, m) {
  if (!m || m.how !== 'words') return null;
  const words = rxWords(rxStripFlavour(rxClean(food)).split(',')[0]).filter(w => !RX_HEAD_SKIP.has(w) && !/^\d/.test(w));
  const head = words[words.length - 1];
  if (!head) return null;
  const toks = m.r.toks || new Set(rxWords(m.r.n));
  return toks.has(head) ? null : `“${food}” matched “${m.r.n}”, which doesn't name ${head}`;
}

// how far the ingredients' total may be from the recipe's own numbers, per serving: the larger of 3 g and 25 %
const RX_TOL_G = 3, RX_TOL_PCT = 0.25, RX_MIN_COVER = 0.85;
function rxJson(s) {
  if (s == null || s === '') return null;
  if (typeof s !== 'string') return s;
  try { return JSON.parse(s); } catch { /* maybe Python-style quotes */ }
  try { return JSON.parse(s.replace(/\bNone\b/g, 'null').replace(/\bTrue\b/g, 'true').replace(/\bFalse\b/g, 'false').replace(/'/g, '"')); } catch { return null; }
}
const rxNum = v => { const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : null; };
// a nutrient from Edamam-style data: {"PROCNT": {"label": "Protein", "quantity": 12.3, "unit": "g"}, ...}, or a list of
// {"tag"/"label", "quantity"/"total"} objects (the dataset card doesn't say which, so both are read)
function rxNutrient(data, tags, labels) {
  if (!data) return null;
  const list = Array.isArray(data) ? data : Object.entries(data).map(([k, v]) => (v && typeof v === 'object' ? { tag: k, ...v } : { tag: k, quantity: v }));
  for (const x of list) {
    if (!x) continue;
    const tag = String(x.tag || x.code || '').toUpperCase(), label = String(x.label || x.name || '').toLowerCase().trim();
    if (tags.includes(tag) || labels.includes(label)) {
      const q = rxNum(x.quantity ?? x.total ?? x.value ?? x.amount);
      if (q != null) return q;
    }
    if (Array.isArray(x.sub)) { const q = rxNutrient(x.sub, tags, labels); if (q != null) return q; }
  }
  return null;
}
const rxList = s => { const v = rxJson(s); return Array.isArray(v) ? v.map(String).filter(Boolean) : []; };
const r2x = v => v == null ? null : Math.round(v * 100) / 100;

// alcohol in a recipe (Jeff: alcohol is contraindicated in citrin deficiency); same word list as foods_config.js — keep the two in step
const ALC_RE = /\b(alcohol|alcoholic|wines?|beers?|ale|lager|stout|porter|hard cider|sake|mirin|shaoxing|sherry|port wine|marsala|madeira|vermouth|champagne|prosecco|cava|rum|vodka|gin|tequila|mezcal|whiske?y|bourbon|scotch|brandy|cognac|armagnac|calvados|kirsch|grappa|liqueurs?|schnapps|absinthe|amaretto|kahlua|baileys|cointreau|grand marnier|triple sec|campari|aperol|limoncello|frangelico|chambord|ouzo|sambuca|pernod|chartreuse|creme de (cacao|menthe|cassis|violette|banane)|cachaca|pisco|drambuie|soju|shochu|curacao|midori|malibu rum|jagermeister|galliano|tia maria|irish cream|st[- ]germain|guinness|merlot|chardonnay|cabernet|pinot|riesling|sauvignon|shiraz|zinfandel|margaritas?|mojitos?|martinis?|daiquiris?|sangria|mimosas?|spiked|cordials?|bitters|\d+ proof)\b/;
// never alcohol: vinegar, soft drinks, mixes, foods only named after a drink
const ALC_NOT = /vinegar|root beer|ginger beer|ginger ale|birch beer|sugar alcohol|wine gums?|virgin|mocktail|margarita (mix|pizza)|mojito (mix|lime)|beer[- ]battered|beer bread|beer cheese|beerwurst|beer salami|sour mix|cocktail mix|scotch bonnet|scotch egg|kale, scotch|scotch kale|no alcohol|without alcohol|alcohol extraction/;
// only a trace (Jeff, Dec 10: still flagged, but say it's a trace): flavour extracts by the teaspoon, "non-alcoholic" drinks (up to 0.5%), kombucha
const ALC_EXTRACT = /\b(vanilla|almond|lemon|orange|lime|peppermint|mint|spearmint|rum|brandy|bourbon|coffee|anise|maple|coconut|banana|cherry|raspberry|strawberry|hazelnut|butter|pure)\s+(flavou?ring\s+)?extracts?\b/;
const ALC_TRACE = /non-?alcoholic|alcohol[- ]free|de-?alcoholi[sz]ed|\b(kombucha|malt beverage)\b/;
const ALC_NOTE = 'Alcohol is contraindicated in citrin deficiency.';
const ALC_COOK = 'Cooking reduces the alcohol content but doesn’t remove all of it.';
const normAlc = text => String(text || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
// {w: the word found, trace: true when only a trace} or null
function alcoholInfo(text) {
  const t = normAlc(text);
  if (!t || ALC_NOT.test(t)) return null;
  const ex = t.match(ALC_EXTRACT);
  if (ex) return { w: ex[1] + ' extract', trace: true };
  const tr = t.match(ALC_TRACE);
  if (tr) return { w: tr[1] || 'non-alcoholic drink', trace: true };
  const m = t.match(ALC_RE);
  return m ? { w: m[1], trace: false } : null;
}
function alcoholWord(text) { const a = alcoholInfo(text); return a ? a.w : null; }
function rxRecipe(row, idx, unmatched) {
  const name = String(row.recipe_name || '').trim();
  const ingRaw = rxJson(row.ingredients);
  if (!name || !Array.isArray(ingRaw) || !ingRaw.length) return null;
  const tn = rxJson(row.total_nutrients), dg = rxJson(row.digest);
  const stated = {
    k: rxNum(row.calories) ?? rxNutrient(tn, ['ENERC_KCAL'], ['energy', 'calories']),
    p: rxNutrient(tn, ['PROCNT'], ['protein']) ?? rxNutrient(dg, ['PROCNT'], ['protein']),
    f: rxNutrient(tn, ['FAT'], ['fat', 'total lipid (fat)']) ?? rxNutrient(dg, ['FAT'], ['fat']),
    c: rxNutrient(tn, ['CHOCDF'], ['carbs', 'carbohydrates', 'carbohydrate, by difference']) ?? rxNutrient(dg, ['CHOCDF'], ['carbs']),
    fb: rxNutrient(tn, ['FIBTG'], ['fiber', 'fiber, total dietary']) ?? rxNutrient(dg, ['FIBTG'], ['fiber']) ?? 0,
  };
  if (stated.p == null || stated.f == null || stated.c == null) return null;
  const sv = Math.max(1, rxNum(row.servings) || 1);
  const ing = [], cm = { p: 0, f: 0, c: 0, fb: 0 };
  let wAll = 0, wHit = 0, qcW = 0, qcM = 0;
  const qc = rxRecipe.qc || (rxRecipe.qc = { w: [], m: [], recipes: 0, wRecipes: 0, mRecipes: 0 });
  for (const x of ingRaw) {
    if (!x || typeof x !== 'object') continue;
    let g = Math.max(0, rxNum(x.weight) || 0);
    const text = String(x.text || x.food || '').trim(), food = rxFoodFromText(String(x.food || '').trim(), text);
    const m = food ? rxMatch(idx, food) : null;
    // quality control: the match against the ingredient's main food, and the weight against the written amount
    // (a weight is only replaced when the match is sure, else a wrong match would give a wrong "fix")
    const mq = rxMatchDoubt(food, m);
    const wq = rxWeightCheck(text, g, m && m.r, !!m && !mq);
    const it = { t: text, g: r1(g) };
    if (wq) {
      qc.w.push({ t: text, g: r1(g), exp: wq.exp, why: wq.why, rec: name });
      it.wq = wq.why;
      if (wq.exp != null) { it.g0 = r1(g); g = wq.exp; it.g = r1(g); }      // use the weight the written amount gives
    }
    if (mq) { qc.m.push({ food, m: m.r.n, rec: name }); it.mq = 1; }
    wAll += g;
    if (wq) qcW += g || 0;
    if (mq) qcM += g;
    if (food && food.toLowerCase() !== text.toLowerCase()) it.fd = food;
    if (m) {
      const r = m.r, k = g / 100;
      wHit += g;
      cm.p += r.p * k; cm.f += r.f * k; cm.c += r.c * k; cm.fb += Math.min(r.fb || 0, r.c) * k;
      Object.assign(it, { m: r.n, r: r.ref, p: r.p, f: r.f, c: r.c, fb: r.fb || 0 });
      if (r.w) { it.w = r.w; it.s = r.s; }
    } else if (food && g > 0) {
      const key = normText(food);
      unmatched.set(key, (unmatched.get(key) || 0) + 1);
    }
    ing.push(it);
  }
  const cover = wAll > 0 ? wHit / wAll : 0;
  const off = ['p', 'f', 'c'].filter(k => Math.abs(cm[k] - stated[k]) / sv > Math.max(RX_TOL_G, RX_TOL_PCT * stated[k] / sv));
  // a recipe with a wrong weight is not confirmed: its own nutrition was worked out from that wrong weight too.
  // (Weights we could correct are used in the ingredient total, so the comparison shows how far off the recipe's numbers are.)
  // lines of the recipe that have no ingredient in the data (the dataset sometimes drops a line it couldn't read, e.g. the flour)
  const norm = t => normText(t).replace(/[^a-z0-9]+/g, ' ').trim();
  const have = new Set(ing.map(it => norm(it.t)));
  const miss = rxList(row.ingredient_lines).map(l => String(l).trim()).filter(l => {
    const n = norm(l);
    return n && /[a-z]{3}/.test(n) && !/:\s*$/.test(l) && !have.has(n) && !/^(for the|optional|garnish|to serve|serving|equipment|special equipment)\b/.test(n) && !/\b(recipe follows|see recipe|for serving|to serve|for garnish|parchment|skewers?|foil|toothpicks?|kitchen twine|cheesecloth)\b/.test(n) && !/^(serves|makes|yield|ingredient info|alternatively)\b|\bunavailable\b|^(dressing|citrus|sauce|marinade|topping|filling|crust|glaze|garnish|for the \w+)$/.test(n)
      && !RX_NO_MACROS.test(n.replace(/^[\d\s]+/, '').replace(/\b(cups?|tablespoons?|teaspoons?|tbsp|tsp|pinch|dash|a|of|cold|warm|hot|boiling|ice|filtered|fine|coarse|freshly|ground|kosher|sea|to taste|as needed|plus more|for|the|and)\b/g, ' ').replace(/\s+/g, ' ').trim());
  });
  const wBad = ing.some(it => it.wq), mBad = wAll > 0 && qcM / wAll > 0.1;
  if (miss.length) { qc.missRecipes = (qc.missRecipes || 0) + 1; for (const l of miss) (qc.miss || (qc.miss = [])).push({ t: l, rec: name }); }
  qc.recipes++; if (wBad) qc.wRecipes++; if (mBad) qc.mRecipes++;
  const qcWhy = [...(wBad ? ['amounts'] : []), ...(mBad ? ['matches'] : []), ...(miss.length ? ['missing'] : [])];
  const v = cover < RX_MIN_COVER ? 'partial' : off.length || qcWhy.length ? 'check' : 'ok';
  const out = {
    n: name, src: String(row.source || '').trim(), u: /^https?:\/\//.test(row.url || '') ? row.url.trim() : '',
    img: /^https?:\/\//.test(row.image_url || '') ? row.image_url.trim() : '', sv, tw: r1(rxNum(row.total_weight_g)),
    st: { k: r1(stated.k), p: r1(stated.p), f: r1(stated.f), c: r1(stated.c), fb: r1(stated.fb) },
    cm: { k: r1(cm.p * 4 + cm.f * 9 + cm.c * 4), p: r1(cm.p), f: r1(cm.f), c: r1(cm.c), fb: r1(cm.fb) },
    v, cov: r2x(cover), ...(off.length ? { off } : {}), ...(qcWhy.length ? { qc: qcWhy } : {}), ...(miss.length ? { miss } : {}),
    cu: rxList(row.cuisine_type), mt: rxList(row.meal_type), dt: rxList(row.dish_type), dl: rxList(row.diet_labels), hl: rxList(row.health_labels),
    lines: rxList(row.ingredient_lines), ing,
  };
  // alcohol: 1 = a drink (dish type drinks/cocktail), 2 = made with alcohol (often cooked), 3 = only a trace (extracts, "non-alcoholic" drinks, kombucha)
  const alc = [name, ...ing.flatMap(it => [it.t, it.m])].map(t => t && alcoholInfo(t)).filter(Boolean);
  if (alc.length) out.al = alc.every(a => a.trace) ? 3 : /drink|cocktail|beverage/i.test(out.dt.join(' ')) ? 1 : 2;
  if (ing.some(it => it.g0 != null) && cover >= RX_MIN_COVER) out.fx = 1;   // weights corrected: show the ingredient total
  // keto: the dataset's own "Keto-Friendly" health label (Edamam: at most 7 g net carbs per serving)
  if (out.hl.some(l => /^keto/i.test(l))) out.kt = 1;
  return out;
}

// read a CSV file whose quoted values may span lines; yields one object per row
async function* csvRows(file) {
  const rl = readline.createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  let head = null, buf = '', quotes = 0;
  for await (const line of rl) {
    buf = buf ? buf + '\n' + line : line;
    quotes += line.split('"').length - 1;
    if (quotes % 2) continue;                       // a quoted value goes on to the next line
    const v = parseCsvLine(buf); buf = ''; quotes = 0;
    if (!head) { head = v.map(h => h.replace(/^﻿/, '').trim()); continue; }
    if (v.length === 1 && v[0] === '') continue;
    const o = {};
    head.forEach((h, i) => { o[h] = v[i]; });
    yield o;
  }
}
async function downloadBig(url, file, what) {
  if (await exists(file)) { log(`${what}: using ${path.relative(HERE, file)} (already downloaded)`); return; }
  log(`${what}: downloading ${url}`);
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60 * 60000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const total = +res.headers.get('content-length') || 0;
  let got = 0, shown = 0;
  const counter = new Transform({ transform(ch, _e, cb) {
    got += ch.length;
    if (got - shown > 25e6) { shown = got; log(`${what}: ${(got / 1e6).toFixed(0)} MB${total ? ` of ${(total / 1e6).toFixed(0)} MB` : ''}`); }
    cb(null, ch);
  } });
  await fs.mkdir(path.dirname(file), { recursive: true });
  await pipeline(Readable.fromWeb(res.body), counter, createWriteStream(file + '.tmp'));
  await fs.rename(file + '.tmp', file);
  log(`${what}: downloaded ${(got / 1e6).toFixed(0)} MB`);
}
async function runRecipes(opt) {
  const file = opt.recipesFile || path.join(opt.recipesDir, 'recipes-with-nutrition.csv');
  if (!opt.recipesFile) await downloadBig(RECIPES_URL, file, 'Recipes');
  const W = await readFoodsJs(opt.foods);
  const idx = rxIndex(W.FOOD_DATA || [], W.USDA_FOODS || []);
  if (idx.missing.length) log(`Recipes: ${idx.missing.length} names in RX_ALIASES are not in foods.js (those words fall back to word matching): ${idx.missing.slice(0, 8).join('; ')}`);
  const unmatched = new Map(), out = [], seen = new Set();
  let rows = 0, skipped = 0, dupes = 0;
  const count = { ok: 0, check: 0, partial: 0 };
  for await (const row of csvRows(file)) {
    rows++;
    if (rows % 5000 === 0) log(`Recipes: ${rows.toLocaleString()} read…`);
    const r = rxRecipe(row, idx, unmatched);
    if (!r) { skipped++; continue; }
    const key = r.u || r.n.toLowerCase();
    if (seen.has(key)) { dupes++; continue; }
    seen.add(key);
    r.id = out.length;
    out.push(r); count[r.v]++;
    if (out.length >= opt.recipesMax) break;
  }
  if (opt.linkCheck && !opt.dryRun) {
    const dead = await rxCheckLinks(out, opt);
    for (const r of out) if (dead.has(r.u)) { r.dead = dead.get(r.u); count[r.v]--; }
    count.dead = out.filter(r => r.dead).length;
  }
  log(`Recipes: ${out.length.toLocaleString()} recipes (${rows.toLocaleString()} rows read, ${skipped} without ingredients or nutrition, ${dupes} duplicates). ` +
    `Ingredients add up: ${count.ok.toLocaleString()} ok, ${count.check.toLocaleString()} differ (check), ${count.partial.toLocaleString()} partly matched` +
    (count.dead ? `; ${count.dead.toLocaleString()} hidden because their page is gone.` : '.'));
  const report = [...unmatched].sort((a, b) => b[1] - a[1]);
  const rep = path.join(HERE, 'recipes-report.txt');
  if (!opt.dryRun) {
    await writeAtomic(rep, `Ingredient names that matched no food in the app (${report.length.toLocaleString()} different names), most common first.\n` +
      `Add the common ones to RX_ALIASES in update-foods.mjs (ingredient name -> exact food name), then run npm run recipes again.\n\n` +
      report.map(([n, c]) => `${String(c).padStart(6)}  ${n}`).join('\n') + '\n');
    await writeAtomic(path.join(HERE, 'recipes-qc.txt'), rxQcReport(rxRecipe.qc, out));
    const json = '[\n' + out.map(r => JSON.stringify(r)).join(',\n') + '\n]\n';
    await writeAtomic(opt.recipesOut, zlib.gzipSync(json));
    log(`Recipes: wrote ${path.basename(opt.recipesOut)} (${(json.length / 1e6).toFixed(1)} MB before compression) and ${path.basename(rep)}`);
    const q = rxRecipe.qc;
    if (q) log(`Recipes check: ${q.wRecipes.toLocaleString()} recipes have an ingredient weight that doesn't fit its written amount, ${q.mRecipes.toLocaleString()} have doubtful matches, ${(q.missRecipes || 0).toLocaleString()} leave out a line of the recipe; these are no longer "PFC confirmed". Details: recipes-qc.txt`);
  }
  return out.length;
}
// Recipe link check: a recipe whose page is gone (404/410, the site no longer exists, or it now sends you to the home page or a
// "not found" page) is hidden from the app; its file entry stays so recipe numbers (and their likes) don't shift.
// Results are kept in recipes-links.json: working links are checked again after 90 days, gone ones after 30.
// Each site gets one page at a time (about one a second), many sites at once. The first run takes a while; later runs only
// check new or old entries. Pages that refuse automated visits (403, 429, timeouts) count as working and are tried again next time.
async function rxCheckLinks(out, opt) {
  const cache = await readJson(opt.linkCache, {});
  const now = Date.now(), DAY = 864e5;
  const fresh = e => e && now - e.at < (e.s === 'dead' ? 30 : 90) * DAY;
  const todo = [...new Set(out.map(r => r.u).filter(u => u && !fresh(cache[u])))];
  const byHost = new Map();
  for (const u of todo) { let h; try { h = new URL(u).host; } catch { cache[u] = { s: 'dead', why: 'bad address', at: now }; continue; } (byHost.get(h) || byHost.set(h, []).get(h)).push(u); }
  if (todo.length) log(`Recipe links: checking ${todo.length.toLocaleString()} pages on ${byHost.size.toLocaleString()} sites (${(out.length - todo.length).toLocaleString()} checked recently). The first run can take an hour or more; you can stop it with Ctrl+C and run again later, finished checks are kept.`);
  let done = 0, dead = 0, lastSave = Date.now();
  const save = () => writeAtomic(opt.linkCache, JSON.stringify(cache));
  const one = async u => {
    const res = await rxLinkStatus(u);
    if (res) cache[u] = { ...res, at: Date.now() };
    if (res && res.s === 'dead') dead++;
    if (++done % 500 === 0) log(`Recipe links: ${done.toLocaleString()} of ${todo.length.toLocaleString()} checked, ${dead.toLocaleString()} gone so far`);
    if (Date.now() - lastSave > 60000) { lastSave = Date.now(); await save(); }
  };
  const hosts = [...byHost.values()].sort((a, b) => b.length - a.length);   // the biggest sites first: they take longest
  let next = 0;
  const worker = async () => { while (next < hosts.length) { const list = hosts[next++]; for (const u of list) { await one(u); await sleep(1000); } } };
  await Promise.all(Array.from({ length: Math.min(16, hosts.length) }, worker));
  if (todo.length) { await save(); log(`Recipe links: done, ${dead.toLocaleString()} newly found gone`); }
  return new Map(Object.entries(cache).filter(([u, e]) => e.s === 'dead').map(([u, e]) => [u, e.why]));
}
// one page: { s: 'ok' | 'dead', why } or null when it couldn't be decided (refused, timed out: try again next run)
async function rxLinkStatus(u) {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 20000);
  const drop = res => { try { res.body?.cancel().catch(() => {}); } catch (_) {} };
  try {
    const res = await fetch(u, { redirect: 'follow', signal: ctl.signal, headers: { 'user-agent': 'Mozilla/5.0 (compatible; ' + UA + ')', accept: 'text/html,*/*' } });
    if (res.status === 404 || res.status === 410) { drop(res); return { s: 'dead', why: 'page not found (' + res.status + ')' }; }
    if (!res.ok) { drop(res); return null; }
    const from = new URL(u), to = new URL(res.url || u);
    const home = p => p.replace(/\/+$/, '') === '' || /^\/(index\.html?|home)?$/i.test(p);
    if (!home(from.pathname) && home(to.pathname)) { drop(res); return { s: 'dead', why: 'now goes to the home page' }; }
    if (to.pathname !== from.pathname && /(^|[/_-])(404|not-?found|page-not-found|error)([/._-]|$)/i.test(to.pathname)) { drop(res); return { s: 'dead', why: 'now goes to a not-found page' }; }
    // read the start of the page for a "not found" title
    let html = '';
    const reader = res.body?.getReader();
    if (reader) { const dec = new TextDecoder(); while (html.length < 150000) { const { value, done } = await reader.read(); if (done) break; html += dec.decode(value, { stream: true }); if (/<\/title>/i.test(html)) break; } reader.cancel().catch(() => {}); }
    const title = (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '';
    if (/\b(404|page not found|not found|no longer available|page doesn.t exist|page cannot be found)\b/i.test(title)) return { s: 'dead', why: 'page says not found' };
    return { s: 'ok' };
  } catch (err) {
    const code = (err.cause && err.cause.code) || '';
    if (/ENOTFOUND/.test(code)) {
      // only if the internet itself works: a dropped connection must not mark every site as gone
      const online = await import('node:dns').then(d => d.promises.lookup('www.wikipedia.org')).then(() => true, () => false);
      return online ? { s: 'dead', why: 'site no longer exists' } : null;
    }
    return null;
  } finally { clearTimeout(timer); }
}
// recipes-qc.txt: wrong-looking weights and doubtful matches, grouped, most common first
function rxQcReport(q, out = []) {
  if (!q) return 'No recipes checked.\n';
  const group = (list, key) => { const m = new Map(); for (const x of list) { const k = key(x); const e = m.get(k) || m.set(k, { n: 0, ex: x, recs: new Set() }).get(k); e.n++; if (e.recs.size < 3) e.recs.add(x.rec); } return [...m.entries()].sort((a, b) => b[1].n - a[1].n); };
  const w = group(q.w, x => normText(x.t).replace(/^[\d\s./½⅓⅔¼¾⅛-]+/, '').slice(0, 60));
  const m = group(q.m, x => normText(x.food) + ' => ' + x.m);
  return `Recipe quality check (${q.recipes.toLocaleString()} recipes)\n\n` +
    `${q.wRecipes.toLocaleString()} recipes have at least one ingredient whose weight doesn't fit its written amount (${q.w.length.toLocaleString()} ingredients).\n` +
    `Where the food's own serving size gives a weight (e.g. 1 cup of rice = 185 g), that weight is used instead; either way the recipe is not "PFC confirmed".\n` +
    `${q.mRecipes.toLocaleString()} recipes have doubtful matches (the matched food doesn't name the ingredient's main food) for more than 10% of their weight.\n` +
    `Fix those with RX_ALIASES in update-foods.mjs.\n\n` +
    `== Weights that don't fit the written amount (${w.length.toLocaleString()} kinds), most common first ==\n` +
    w.slice(0, 300).map(([k, e]) => `${String(e.n).padStart(6)}  ${e.ex.t}  |  ${e.ex.g} g in the data${e.ex.exp != null ? `, ${e.ex.exp} g expected (used)` : ''}  |  ${e.ex.why}  |  e.g. ${[...e.recs].join('; ')}`).join('\n') +
    `\n\n== Doubtful matches (${m.length.toLocaleString()} kinds), most common first ==\n` +
    m.slice(0, 400).map(([k, e]) => `${String(e.n).padStart(6)}  ${e.ex.food}  =>  ${e.ex.m}  |  e.g. ${[...e.recs].join('; ')}`).join('\n') +
    `\n\n== Recipe lines with no ingredient in the data (${(q.missRecipes || 0).toLocaleString()} recipes; they are not "PFC confirmed") ==\n` +
    (q.miss || []).slice(0, 300).map(x => `  ${x.rec}: ${x.t}`).join('\n') +
    `\n\n== Recipes hidden because their page is gone (${out.filter(r => r.dead).length.toLocaleString()}) ==\n` +
    out.filter(r => r.dead).slice(0, 2000).map(r => `  ${r.n}  ${r.u}  (${r.dead})`).join('\n') + '\n';
}
async function readRecipes(opt) {
  try { return JSON.parse(zlib.gunzipSync(await fs.readFile(opt.recipesOut)).toString('utf8')); } catch { return null; }
}

// ---------------------------------------------------------------- Firebase (optional)
async function syncFirebase(configFile, ff) {
  let fb;
  try {
    fb = { app: await import('firebase/app'), auth: await import('firebase/auth'), fs: await import('firebase/firestore') };
  } catch {
    throw new Error('The Firebase package is missing. Run "npm install firebase" in this folder, then try again.');
  }
  const src = await fs.readFile(configFile, 'utf8');
  const m = src.match(/FIREBASE_CONFIG\s*=\s*(\{[\s\S]*?\})\s*;/);
  if (!m) throw new Error('Could not find FIREBASE_CONFIG in ' + configFile);
  const config = Function('"use strict"; return (' + m[1] + ');')();
  const app = fb.app.initializeApp(config);
  log('Firebase: signing in…');
  await withTimeout(fb.auth.signInAnonymously(fb.auth.getAuth(app)), 30000, 'Firebase sign-in');
  // long polling instead of gRPC under Node (gRPC can fail with "Write stream exhausted" on many writes)
  let db;
  try { db = fb.fs.initializeFirestore(app, { experimentalForceLongPolling: true, useFetchStreams: false }); } catch { db = fb.fs.getFirestore(app); }
  const col = fb.fs.collection(db, 'artifacts', config.appId, 'public', 'data', 'pfc', 'app', 'fastfood');   // same place as PFC_PATH in foods_config.js
  let written = 0, same = 0;
  for (const r of ff.restaurants) {
    const ref = fb.fs.doc(col, r.id);
    const cur = await withTimeout(fb.fs.getDoc(ref), 60000, `Reading ${r.id} from Firestore`);
    if (cur.exists() && cur.data().hash === r.hash) { same++; continue; }
    log(`Firebase: writing ${r.name} (${r.items.length} items)`);
    await withTimeout(fb.fs.setDoc(ref, { name: r.name, updated: r.updated, hash: r.hash, source: ff.source, items: r.items }), 60000, `Writing ${r.id} to Firestore`);
    written++;
  }
  // a small index document so the app can list restaurants with one read
  const index = ff.restaurants.map(r => ({ id: r.id, name: r.name, count: r.items.length, hash: r.hash }));
  const idxRef = fb.fs.doc(col, '_index');
  const curIdx = await withTimeout(fb.fs.getDoc(idxRef), 60000, 'Reading the restaurant index');
  const idxHash = hash(index);
  if (!curIdx.exists() || curIdx.data().hash !== idxHash) await withTimeout(fb.fs.setDoc(idxRef, { hash: idxHash, source: ff.source, restaurants: index }), 60000, 'Writing the restaurant index');
  await withTimeout(fb.fs.terminate(db), 15000, 'Closing Firestore').catch(() => {});
  return { written, same };
}

// ---------------------------------------------------------------- main
async function runFastFood(opt) {
  const state = await readJson(opt.state, { restaurants: {} });
  const saveState = () => writeAtomic(opt.state, JSON.stringify(state));
  log(`Fast food: state file ${opt.state}`);
  log('Checking robots.txt…');
  const blocked = await checkRobots(opt);
  const stats = { newItems: 0, changed: 0, unchanged: 0, removed: 0, pages: 0 };
  let stopReason = null;

  try {
    let ids = opt.only;
    if (!ids) {
      log('Getting the list of restaurants…');
      const html = await get(SITE + '/fast-food-restaurants', opt);
      ids = parseRestaurantList(html || '');
      log(`Found ${ids.length} restaurant links.`);
      if (opt.list) { console.log(ids.join('\n')); console.log(`\n${ids.length} links (a few may not be restaurants; those are skipped)`); return 'listed'; }
    }
    for (const [ri, rid] of ids.entries()) {
      if (blocked('/' + rid)) continue;
      where = `[${ri + 1}/${ids.length} ${rid}]`;
      const html = await get(`${SITE}/${rid}`, opt);
      if (!html) { console.log(`- ${rid}: not found`); continue; }
      const menu = parseRestaurantPage(html, rid);
      if (!menu.items.length) { log(`${where} no menu on this page, skipped`); continue; }   // not a restaurant page
      const r = state.restaurants[rid] ||= { name: menu.name, items: {}, updated: null };
      r.name = menu.name || r.name;
      const before = hash(restaurantRows(r));
      const onMenu = new Set(menu.items.map(i => i.slug));
      for (const slug of Object.keys(r.items)) if (!onMenu.has(slug)) { delete r.items[slug]; stats.removed++; }
      let fetched = 0;
      const todo = menu.items.filter(it => { const o = r.items[it.slug]; return !(o && o.cal === it.cal && daysOld(o.fetchedAt) < opt.maxAge && (o.variants || []).length); }).length;
      log(`[${ri + 1}/${ids.length}] ${r.name}: ${menu.items.length} items on the menu, ${todo} to download` +
        (todo ? ` (about ${Math.ceil(todo * 1.6 * (opt.delay + 250) / 60000)} min or more if items come in sizes)` : ''));
      let n = 0;
      for (const it of menu.items) {
        const old = r.items[it.slug];
        const fresh = old && old.cal === it.cal && daysOld(old.fetchedAt) < opt.maxAge && (old.variants || []).length;
        if (fresh) { old.section = it.section; stats.unchanged++; continue; }
        const p = `/${rid}/${it.slug}`;
        if (blocked(p)) continue;
        where = `[${ri + 1}/${ids.length} ${r.name} ${++n}/${todo}]`;
        const page = await get(SITE + p, opt); stats.pages++; fetched++;
        if (!page) continue;
        const info = parseItemPage(page, rid, it.slug, r.name);
        const variants = [];
        if (info.nutrition) variants.push({ title: info.title, path: p, nutrition: info.nutrition });
        else for (const size of info.sizes || []) {
          const sp = `${p}/${size}`;
          if (blocked(sp)) continue;
          const sPage = await get(SITE + sp, opt); stats.pages++;
          if (!sPage) continue;
          const s = parseItemPage(sPage, rid, it.slug, r.name);
          if (s.nutrition) variants.push({ title: s.title, path: sp, nutrition: s.nutrition });
        }
        const rec = { title: info.title, section: it.section, cal: it.cal, fetchedAt: new Date().toISOString(), variants };
        if (!old) stats.newItems++;
        else if (hash(old.variants) !== hash(variants)) stats.changed++;
        else stats.unchanged++;
        r.items[it.slug] = rec;
        if (stats.pages % 25 === 0) await saveState();
      }
      const after = hash(restaurantRows(r));
      if (after !== before || !r.updated) r.updated = new Date().toISOString().slice(0, 10);
      where = '';
      log(`✓ ${r.name}: ${Object.keys(r.items).length} items${fetched ? `, ${fetched} pages downloaded` : ', nothing new'} (${requests} requests so far)`);
      await saveState();
    }
  } catch (e) {
    if (!(e instanceof StopRun)) { await saveState(); throw e; }
    stopReason = e.message;
  }
  await saveState();

  console.log(`\nItems: ${stats.newItems} new, ${stats.changed} changed, ${stats.unchanged} unchanged, ${stats.removed} removed (${requests} requests)`);
  if (stopReason) console.log(`Stopped early: ${stopReason}. Run again to continue.`);
  return buildFastFood(state);
}

async function main() {
  if (typeof fetch !== 'function' || typeof AbortSignal.timeout !== 'function') throw new Error(`Node ${process.version} is too old; please install Node 18 or newer.`);
  const opt = parseArgs(process.argv.slice(2));
  log('Starting.');
  const parts = {};
  let ff = null;
  if (opt.usda) parts.usda = await runUSDA(opt);
  if (opt.off) parts.off = await runOFF(opt);
  if (opt.recipes) await runRecipes(opt);
  if (opt.fastfood) {
    ff = await runFastFood(opt);
    if (ff === 'listed') return;
  }
  // your own menus (local-foods/*.csv) are added on every run
  const local = await readLocalFoods(opt);
  if (!ff) {
    const W = await readFoodsJs(opt.foods).catch(() => ({}));
    const had = W.FAST_FOOD && W.FAST_FOOD.restaurants || [];
    if (local.length || had.some(R => R.local)) ff = { source: 'fastfoodnutrition.org', url: SITE, ...(W.FAST_FOOD || {}), restaurants: had };
  }
  if (ff) { ff = withLocal(ff, local); parts.ff = fastFoodText(ff); }
  if (opt.dryRun) { console.log('Dry run: foods.js, Cloudflare and Firebase not touched.'); return; }
  if (Object.keys(parts).length) {
    const changed = await writeFoodsJs(opt.foods, parts);
    console.log(changed ? `Updated ${opt.foods}` : `${path.basename(opt.foods)} already up to date`);
  }
  if (opt.cloudflare) {
    const { changed } = await buildCloudflare(opt);
    if (!opt.deploy) console.log(`Cloudflare files are ready in ${path.join(opt.cfDir, 'public')} (not uploaded: --no-deploy).`);
    else {
      await deployCloudflare(opt);
      console.log(changed ? 'Cloudflare: uploaded.' : 'Cloudflare: data unchanged; wrangler checked and sent only what was missing.');
    }
  }
  if (opt.firebase && ff) {
    const { written, same } = await syncFirebase(opt.firebase, ff);
    console.log(`Firebase: ${written} restaurants written, ${same} unchanged`);
  }
}

main().then(() => process.exit(0), e => { console.error(`${stamp()} Error: ${e.message}`); process.exit(1); });
