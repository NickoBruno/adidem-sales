// Adidem Sales scheduler (Nicko, 14 Dec 2026). Runs every 15 minutes on GitHub Actions (NickoBruno/adidem-sales,
// .github/workflows/sales-schedule.yml). Starts and ends sales on time, like Disco, with nobody keeping a page open.
//
// What it reads (saved by the Adidem Sales page as app data on the store, namespace $app):
//   reviews      {"box-2026": {styleId: {price|null, off}}, "camp-<id>": {...}}  agreed prices per sale event
//   campaigns    [{id, name, start, end, startTime, endTime, ...}]                your own campaigns
//   oneoff_sales [{id: styleId, pct|price, sizes, start, end, startTime, endTime}] everyday sales
// Style id = "<productId>-<colour slug>"; each size of that colour gets the price.
//
// What it does:
//   START: saves every size's current price and compare-at (backup, its own app-data value per sale), then sets
//          the sale price with the regular price as compare-at.  END: puts every size back exactly from the backup.
//   Sale windows (Toronto time): yearly 100-hour sales start 12:00 am on the start date and end 100 hours later
//   (Black Friday: 96 hours); campaigns and everyday sales use their own start/end date and time (default 12:00 am
//   start, 11:59 pm end).
//
// TEST ONLY: if the app's Settings > Schedule names one sale ($app.settings.liveOnly = "camp-<id>" etc.), live mode touches
// only that sale; every other sale is left alone (not started, not ended) until the picker is set back to "Everything".
// PRACTICE unless the repo variable SALES_LIVE is "true": it works out what it would do and writes only a status
// note ($app.schedule_status) that the page shows. Going live needs write_products on the app and Nicko's OK.
// Secrets: SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET (Adidem Sales, Dev Dashboard). Never printed.

const STORE = process.env.SHOPIFY_STORE || 'adidem.myshopify.com';
const API = '2026-10';
const LIVE = process.env.SALES_LIVE === 'true';
const NOW = process.env.SALES_NOW ? new Date(process.env.SALES_NOW) : new Date(); // SALES_NOW only for tests
const R = {minMargin: 35, maxOff: 70, round: 5};
const YEARLY = {aug: 'August 100-hour sale', bf: 'Black Friday archive sale', box: 'Boxing Day 100-hour sale'};
const log = [];
const say = (t) => { log.push(t); console.log(t); };
const problems = []; const problem = (t) => { problems.push(t); say('  PROBLEM: ' + t); }; // a new problem makes the run fail, so GitHub emails Nicko

// ---------- Shopify ----------
let token = process.env.SHOPIFY_TOKEN || ''; // tests only
async function getToken() {
  if (token) return token;
  const r = await fetch(`https://${STORE}/admin/oauth/access_token`, {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({client_id: process.env.SHOPIFY_CLIENT_ID, client_secret: process.env.SHOPIFY_CLIENT_SECRET, grant_type: 'client_credentials'})});
  if (!r.ok) throw new Error(`Couldn't get a Shopify token (HTTP ${r.status}). Check the SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET secrets.`);
  token = (await r.json()).access_token; return token;
}
export let gql = async (query, variables = {}) => {
  const r = await fetch(`https://${STORE}/admin/api/${API}/graphql.json`, {method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-Shopify-Access-Token': await getToken()}, body: JSON.stringify({query, variables})});
  const d = await r.json();
  if (d.errors) throw new Error(JSON.stringify(d.errors).slice(0, 300));
  return d.data;
};
export function setGql(fn) { gql = fn; } // tests

const READ = `{ currentAppInstallation { id accessScopes { handle }
  reviews: metafield(namespace: "$app", key: "reviews") { value }
  camps: metafield(namespace: "$app", key: "campaigns") { value }
  oneoff: metafield(namespace: "$app", key: "oneoff_sales") { value }
  state: metafield(namespace: "$app", key: "sale_state") { value }
  settings: metafield(namespace: "$app", key: "settings") { value } } }`;
const PRODUCTS = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { id title
  variants(first: 100) { nodes { id price compareAtPrice inventoryQuantity selectedOptions { name value } inventoryItem { unitCost { amount } } } } } } }`;
const BULK = `mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $productId, variants: $variants) { userErrors { field message } } }`;
const SET = `mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { field message } } }`;
const GETMF = `query($k: String!) { currentAppInstallation { metafield(namespace: "$app", key: $k) { value } } }`;
const COLL = `query($h: String!) { collectionByIdentifier(identifier: {handle: $h}) { id title ruleSet { appliedDisjunctively } } }`;
const CADD = `mutation($id: ID!, $p: [ID!]!) { collectionAddProducts(id: $id, productIds: $p) { userErrors { field message } } }`;
const CREM = `mutation($id: ID!, $p: [ID!]!) { collectionRemoveProducts(id: $id, productIds: $p) { userErrors { field message } } }`;
const DEL = `mutation($m: [MetafieldIdentifierInput!]!) { metafieldsDelete(metafields: $m) { userErrors { field message } } }`;

// ---------- Time (Toronto) ----------
function torontoToUtc(date, time) {
  const [y, mo, d] = date.split('-').map(Number), [h, mi] = (time || '00:00').split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Toronto', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'})
    .formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
  const asTor = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  return new Date(guess + (guess - asTor));
}
const fmt = (d) => d.toLocaleString('en-CA', {timeZone: 'America/Toronto', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});
function saleDate(k, y) {
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  let d;
  if (k === 'aug') { d = new Date(y, 7, 1, 12); d.setDate(1 + ((6 - d.getDay() + 7) % 7) - 1); return ymd(d); }
  if (k === 'bf') { d = new Date(y, 10, 1, 12); d.setDate(1 + ((4 - d.getDay() + 7) % 7) + 22); return ymd(d); }
  return `${y}-12-26`;
}

// ---------- Which sales exist, and when ----------
export function windows(data) {
  const out = [];
  for (const [key, items] of Object.entries(data.reviews || {})) {
    const agreed = Object.entries(items || {}).filter(([, a]) => a && !a.off && a.price != null);
    if (!agreed.length) continue;
    let name, start, end;
    const m = key.match(/^(aug|bf|box)-(\d{4})$/);
    if (m) { name = `${YEARLY[m[1]]} ${m[2]}`; start = torontoToUtc(saleDate(m[1], +m[2]), '00:00'); const own = ((data.settings || {}).saleEnds || {})[key]; // your own end date, if set in the app
      end = own ? torontoToUtc(own.slice(0, 10), own.slice(11, 16) || '00:00') : new Date(start.getTime() + (m[1] === 'bf' ? 96 : 100) * 3600e3); }
    else { const c = (data.camps || []).find((x) => 'camp-' + x.id === key); if (!c) continue;
      name = c.name; start = torontoToUtc(c.start, c.startTime || '00:00'); end = c.end ? torontoToUtc(c.end, c.endTime || '23:59') : null; }
    out.push({key, name, start, end, kind: 'event', styles: agreed.map(([id, a]) => ({id, price: a.price, sizes: a.sizes || null}))});
  }
  for (const o of data.oneoff || []) {
    if (!o.start) continue;
    out.push({key: 'every-' + o.id, name: 'Everyday sale', start: torontoToUtc(o.start, o.startTime || '00:00'), end: o.end ? torontoToUtc(o.end, o.endTime || '23:59') : null, kind: 'every', styles: [{id: o.id, o}]});
  }
  return out.sort((a, b) => a.start - b.start);
}

// ---------- Prices (same rules as the page) ----------
const slug = (c) => String(c || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
const colourOf = (v) => { const o = (v.selectedOptions || []).find((x) => /^colou?r$/i.test(x.name)); return o ? o.value : ''; };
const regOf = (v) => Math.max(Number(v.price) || 0, Number(v.compareAtPrice) || 0);
function oneOffPrice(price, cost, o) {
  if ((o.price == null || o.price === '') && !Number(o.pct)) return {sale: price, none: true};
  let sale = o.price != null && o.price !== '' ? Number(o.price) : Math.floor(price * (1 - Math.max(0, Math.min(R.maxOff, Number(o.pct) || 0)) / 100) / R.round + 1e-9) * R.round;
  if (cost) { const floor = cost / (1 - R.minMargin / 100); if (sale < floor) sale = Math.ceil(floor / R.round) * R.round; }
  return {sale};
}
// Target {variantId: {price, compareAtPrice}} for one style in one sale.
export function targets(style, product) {
  const col = style.id.slice(style.id.indexOf('-') + 1);
  const vs = product.variants.nodes.filter((v) => slug(colourOf(v)) === col);
  if (!vs.length) return {};
  const out = {};
  const costs = vs.map((v) => Number(v.inventoryItem && v.inventoryItem.unitCost && v.inventoryItem.unitCost.amount) || 0).filter(Boolean);
  const cost = costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : 0;
  const stylePrice = regOf(vs[0]);
  for (const v of vs) {
    const reg = regOf(v); let p;
    if (style.price != null) p = Math.min(Number(style.sizes && style.sizes[v.id] != null ? style.sizes[v.id] : style.price), reg); // a size priced on its own wins (Nicko, 23 Dec 2026)
    else {
      const o = style.o, base = oneOffPrice(stylePrice, cost, o);
      if (o.sizes && o.sizes[v.id] != null) { p = Number(o.sizes[v.id]); if (cost && p < reg) { const f = cost / (1 - R.minMargin / 100); if (p < f) p = Math.ceil(f / R.round) * R.round; } }
      else p = base.none ? reg : base.sale;
      p = Math.min(p, reg);
    }
    if (p >= (Number(v.price) || 0)) continue; // never raise a price: sizes already this low (or lower) are left as they are
    out[v.id] = {price: p.toFixed(2), compareAtPrice: reg.toFixed(2)};
  }
  return out;
}

// ---------- Run ----------
export async function run() {
  const d = (await gql(READ)).currentAppInstallation;
  const parse = (m, def) => { try { return m ? JSON.parse(m.value) : def; } catch (_) { return def; } };
  const data = {reviews: parse(d.reviews, {}), camps: parse(d.camps, []), oneoff: parse(d.oneoff, []), settings: parse(d.settings, {})};
  const stateKey = LIVE ? 'sale_state' : 'sale_state_practice';
  let state = LIVE ? parse(d.state, {}) : parse((await gql(GETMF, {k: stateKey})).currentAppInstallation.metafield, {});
  state.active = state.active || {}; state.done = state.done || {};
  const canWrite = (d.accessScopes || []).some((s) => s.handle === 'write_products');
  if (LIVE && !canWrite) throw new Error('SALES_LIVE is on but the app has no write_products permission yet. Nothing changed.');
  const only = (parse(d.settings, {}) || {}).liveOnly || '';
  // Only sales added to Active campaigns in the app run (settings.on). Taking one off while it's on ends it now (Nicko, 24 Dec 2026).
  const on = (data.settings || {}).on || {};
  // Protect the last units (Nicko, 24 Dec 2026): a size with this many left or fewer stays at (or goes back to) full price. 0 = off.
  // Shop All during sales (Nicko, 24 Dec 2026): styles that go on sale are added to the Shop All collection; the ones added are taken back out when the sale ends.
  const shopAll = (data.settings || {}).shopAll || {};
  let shopColl;
  async function shopAllColl() {
    if (shopColl !== undefined) return shopColl;
    shopColl = null; if (!shopAll.on) return null;
    const c = (await gql(COLL, {h: shopAll.handle || 'shop-all'})).collectionByIdentifier;
    if (!c) problem(`No collection with the handle "${shopAll.handle || 'shop-all'}" for Shop All, so sale styles weren't added. Check the handle in the Sales app's Settings.`);
    else if (c.ruleSet) problem(`"${c.title}" is an automated collection, so styles can't be added to it by hand. Sale styles weren't added.`);
    else shopColl = c;
    return shopColl;
  }
  async function missingFrom(cid, pids) { // product ids (numbers) not yet in the collection
    const out = [];
    for (let i = 0; i < pids.length; i += 40) {
      const part = pids.slice(i, i + 40), q = `query { c: collection(id: "${cid}") { ${part.map((p, j) => `p${j}: hasProduct(id: "gid://shopify/Product/${p}")`).join(' ')} } }`;
      const r = (await gql(q)).c; part.forEach((p, j) => { if (!r['p' + j]) out.push(p); });
    }
    return out;
  }
  const keepLast = Math.max(0, Math.floor(Number((data.settings || {}).keepLast) || 0));
  const all = windows(data), held = {}; // variant id -> sale key holding it
  // Test only (live): just the chosen sale. Practice still works out everything.
  const ws = LIVE && only ? all.filter((w) => w.key === only) : all;
  if (LIVE && only) say(`Test only: live for ${ws[0] ? ws[0].name : 'a sale that no longer exists'}; every other sale is left alone.`);
  const num = (gid) => String(gid).split('/').pop(), vgid = (n) => 'gid://shopify/ProductVariant/' + n, pgid = (n) => 'gid://shopify/Product/' + n;
  const vidsOf = (a) => Object.values(a.byProduct || {}).flat();
  for (const [k, a] of Object.entries(state.active)) for (const v of vidsOf(a)) held[vgid(v)] = k;
  const productCache = {};
  async function products(ids) {
    const need = [...new Set(ids)].filter((id) => !productCache[id]);
    for (let i = 0; i < need.length; i += 50) { const r = await gql(PRODUCTS, {ids: need.slice(i, i + 50)}); for (const p of r.nodes) if (p) productCache[p.id] = p; }
    return productCache;
  }
  const bkKey = (k) => ('bk_' + k).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);

  // 1. End what's over (before starting anything, so sizes are free again)
  for (const w of ws) {
    const a = state.active[w.key];
    const off = !on[w.key];
    if (!a || (!off && (!w.end || NOW < w.end))) continue;
    say(`${LIVE ? 'Ending' : 'Practice: would end'} ${w.name}${off ? ' (taken out of Active campaigns)' : ''}: ${vidsOf(a).length} sizes back to their regular price.`);
    if (LIVE) {
      const bk = parse((await gql(GETMF, {k: bkKey(w.key)})).currentAppInstallation.metafield, null);
      if (!bk) { problem(`No backup found for ${w.name}; its prices were left as they are. Check them in Shopify.`); }
      else {
        let bad = 0;
        for (const [pid, vids] of Object.entries(a.byProduct || {})) {
          const variants = vids.filter((v) => bk[v]).map((v) => ({id: vgid(v), price: bk[v][0], compareAtPrice: bk[v][1]}));
          if (!variants.length) continue;
          const r = await gql(BULK, {productId: pgid(pid), variants}); if (r.productVariantsBulkUpdate.userErrors.length) { bad++; problem(`${w.name}: product ${pid} didn't go back to full price (${r.productVariantsBulkUpdate.userErrors[0].message}).`); }
        }
        if (bad) { say(`  ${bad} products didn't go back; will try again next run.`); continue; }
        await gql(DEL, {m: [{ownerId: d.id, namespace: '$app', key: bkKey(w.key)}]});
      }
    }
    if (a.shopAll && a.shopAll.added && a.shopAll.added.length) {
      const others = new Set(Object.entries(state.active).filter(([k2]) => k2 !== w.key).flatMap(([, b]) => (b.shopAll && b.shopAll.added) || []));
      const out = a.shopAll.added.filter((p) => !others.has(p));
      if (out.length) {
        say(`${LIVE ? 'Taking' : 'Practice: would take'} ${out.length} style${out.length === 1 ? '' : 's'} back out of Shop All.`);
        if (LIVE) for (let i = 0; i < out.length; i += 250) { const r = await gql(CREM, {id: a.shopAll.id, p: out.slice(i, i + 250).map(pgid)}); if (r.collectionRemoveProducts.userErrors.length) problem(`${w.name}: couldn't take styles back out of Shop All (${r.collectionRemoveProducts.userErrors[0].message}).`); }
      }
    }
    for (const v of vidsOf(a)) delete held[vgid(v)];
    delete state.active[w.key]; if (!off) state.done[w.key] = NOW.toISOString(); // taken off early: add it back and it can run again
  }
  // A finished sale counts as finished only for the dates it ran with: move it to a later start and it runs again (Nicko, 24 Dec 2026).
  const isDone = (w) => !!state.done[w.key] && new Date(state.done[w.key]) >= w.start;
  // Sales whose end passed before they could start: mark done so they never start late.
  for (const w of ws) if (on[w.key] && !state.active[w.key] && !isDone(w) && w.end && NOW >= w.end) { state.done[w.key] = NOW.toISOString(); say(`${w.name} ended before it started; skipped.`); }

  // 2. Start what's due
  for (const w of ws) {
    if (!on[w.key] || state.active[w.key] || isDone(w) || NOW < w.start || (w.end && NOW >= w.end)) continue;
    const pids = w.styles.map((s) => 'gid://shopify/Product/' + s.id.split('-')[0]);
    const cache = await products(pids);
    const plan = {}, byProduct = {}, backup = {}; let skipped = 0, low = 0;
    for (const s of w.styles) {
      const p = cache['gid://shopify/Product/' + s.id.split('-')[0]]; if (!p) { skipped++; continue; }
      for (const [vid, t] of Object.entries(targets(s, p))) {
        if (held[vid]) { skipped++; continue; } // already in another running sale
        const v = p.variants.nodes.find((x) => x.id === vid);
        if (keepLast && v.inventoryQuantity != null && v.inventoryQuantity <= keepLast) { low++; continue; }
        backup[num(vid)] = [v.price, v.compareAtPrice]; (byProduct[num(p.id)] = byProduct[num(p.id)] || []).push(num(vid)); (plan[p.id] = plan[p.id] || []).push({id: vid, ...t});
      }
    }
    const n = Object.keys(backup).length;
    say(`${LIVE ? 'Starting' : 'Practice: would start'} ${w.name}: ${w.styles.length} styles, ${n} sizes${skipped ? `, ${skipped} skipped (already in another sale or not found)` : ''}${low ? `, ${low} kept at full price (${keepLast} or fewer left)` : ''}.`);
    if (LIVE) {
      const s1 = await gql(SET, {m: [{ownerId: d.id, namespace: '$app', key: bkKey(w.key), type: 'json', value: JSON.stringify(backup)}]}); // backup first
      if (s1.metafieldsSet.userErrors.length) { problem(`${w.name} didn't start: couldn't save the price backup (${s1.metafieldsSet.userErrors[0].message}).`); continue; }
      for (const [pid, variants] of Object.entries(plan)) { const r = await gql(BULK, {productId: pid, variants}); if (r.productVariantsBulkUpdate.userErrors.length) problem(`${w.name}: product ${pid} didn't go on sale (${r.productVariantsBulkUpdate.userErrors[0].message}).`); }
    }
    state.active[w.key] = {startedAt: NOW.toISOString(), byProduct};
    if (shopAll.on && Object.keys(byProduct).length) {
      const c = await shopAllColl();
      if (c) {
        const add = await missingFrom(c.id, Object.keys(byProduct));
        if (add.length) {
          say(`${LIVE ? 'Adding' : 'Practice: would add'} ${add.length} style${add.length === 1 ? '' : 's'} to ${c.title}.`);
          let ok = true;
          if (LIVE) for (let i = 0; i < add.length; i += 250) { const r = await gql(CADD, {id: c.id, p: add.slice(i, i + 250).map(pgid)}); if (r.collectionAddProducts.userErrors.length) { ok = false; problem(`${w.name}: couldn't add styles to ${c.title} (${r.collectionAddProducts.userErrors[0].message}).`); } }
          if (ok) state.active[w.key].shopAll = {id: c.id, added: add};
        }
      }
    }
    for (const v of Object.keys(backup)) held[vgid(v)] = w.key;
  }

  // 2b. Protect the last units in running sales: sizes down to keepLast go back to full price
  if (keepLast) for (const [k, a] of Object.entries(state.active)) {
    const w = ws.find((x) => x.key === k); const pids = Object.keys(a.byProduct || {}); if (!pids.length) continue;
    const cache = await products(pids.map(pgid)); let bk = null, back = 0;
    for (const pid of pids) {
      const p = cache[pgid(pid)]; if (!p) continue;
      const lowV = (a.byProduct[pid] || []).filter((v) => { const x = p.variants.nodes.find((n) => n.id === vgid(v)); return x && x.inventoryQuantity != null && x.inventoryQuantity <= keepLast; });
      if (!lowV.length) continue;
      if (LIVE) {
        if (!bk) bk = parse((await gql(GETMF, {k: bkKey(k)})).currentAppInstallation.metafield, {});
        const variants = lowV.filter((v) => bk[v]).map((v) => ({id: vgid(v), price: bk[v][0], compareAtPrice: bk[v][1]}));
        if (variants.length) { const r = await gql(BULK, {productId: pgid(pid), variants}); if (r.productVariantsBulkUpdate.userErrors.length) { problem(`${p.title}: last units didn't go back to full price (${r.productVariantsBulkUpdate.userErrors[0].message}).`); continue; } }
      }
      a.byProduct[pid] = a.byProduct[pid].filter((v) => lowV.indexOf(v) < 0); if (!a.byProduct[pid].length) delete a.byProduct[pid];
      for (const v of lowV) delete held[vgid(v)]; back += lowV.length;
      say(`${LIVE ? '' : 'Practice: would put '}${p.title}: ${lowV.length} size${lowV.length === 1 ? '' : 's'} ${LIVE ? 'back' : ''} at full price (${keepLast} or fewer left).`.replace('  ', ' '));
    }
    void w; void back;
  }

  // 2c. Ready? A sale added to Active campaigns that starts within 12 hours with nothing agreed
  for (const key of Object.keys(on)) {
    if (ws.find((x) => x.key === key)) continue;
    let start = null, name = key; const m = key.match(/^(aug|bf|box)-(\d{4})$/);
    if (m) { start = torontoToUtc(saleDate(m[1], +m[2]), '00:00'); name = `${YEARLY[m[1]]} ${m[2]}`; }
    else { const c = (data.camps || []).find((x) => 'camp-' + x.id === key); if (c) { start = torontoToUtc(c.start, c.startTime || '00:00'); name = c.name; } }
    if (start && start > NOW && start - NOW < 12 * 3600e3) problem(`${name} starts ${fmt(start)} but has no agreed prices, so nothing will go on sale. Agree prices in the Sales app.`);
  }

  // 3. Status for the page
  const next = [];
  for (const w of ws) {
    if (!on[w.key]) continue;
    if (!state.active[w.key] && !isDone(w) && NOW < w.start) next.push({name: w.name, what: 'start', at: w.start.toISOString(), styles: w.styles.length});
    if (w.end && !isDone(w) && NOW < w.end) next.push({name: w.name, what: 'end', at: w.end.toISOString(), styles: w.styles.length});
  }
  next.sort((a, b) => a.at.localeCompare(b.at));
  const sig = problems.join(' | '), alert = !!problems.length && sig !== (state.lastProblem || ''); state.lastProblem = sig; // email once per new problem, not every 5 minutes
  const status = {lastRun: NOW.toISOString(), live: LIVE, canWrite, keepLast, problems: problems.slice(0, 10), alert, only: LIVE && only ? (ws[0] ? ws[0].name : only) : '', running: Object.keys(state.active), next: next.slice(0, 8), log: log.slice(-20)};
  // Keep only small things in state (128KB limit): drop done entries older than a year.
  for (const [k, t] of Object.entries(state.done)) if (NOW - new Date(t) > 366 * 864e5) delete state.done[k];
  await gql(SET, {m: [
    {ownerId: d.id, namespace: '$app', key: stateKey, type: 'json', value: JSON.stringify(state)},
    {ownerId: d.id, namespace: '$app', key: 'schedule_status', type: 'json', value: JSON.stringify(status)}]});
  say(`Checked ${fmt(NOW)} (Toronto). ${LIVE ? 'LIVE' : 'Practice'}. Next: ${next[0] ? `${next[0].name} ${next[0].what}s ${fmt(new Date(next[0].at))}` : 'nothing scheduled'}.`);
  return status;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!process.env.SHOPIFY_TOKEN && !(process.env.SHOPIFY_CLIENT_ID && process.env.SHOPIFY_CLIENT_SECRET)) { console.log('Not set up yet: add the SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET secrets. Nothing done.'); process.exit(0); }
  run().then((st) => { if (st.alert) { console.error('Needs a look:\n- ' + st.problems.join('\n- ')); process.exit(1); } }).catch((e) => { console.error(e.message); process.exit(1); });
}
