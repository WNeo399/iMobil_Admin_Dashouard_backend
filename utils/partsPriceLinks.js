// Shared price links (2026-12-15): a private link a colleague's AI assistant
// searches for our items' prices on the four Zoho price lists — Wholesale,
// SVIP, VIP and Platinum. Prices only: no cost, no stock.
//
// The token in the link is the key (made and turned off on Price Monitoring →
// Shared price links). The search runs here, so a question sends back only
// the items that match it, never the catalogue.
//
// Prices come from the stock register (imb_stock_items): filled in from Zoho
// by the nightly refresh, and straight away when someone changes a price on
// Price Monitoring / Browse Items. A price changed directly in Zoho shows up
// here the next morning. A placeholder price (9999.99 and the like), zero or
// none at all reads as "no price" — the assistant is told to ask, not guess.
//
// Searchable: active items with a SKU that aren't SQT-only TE items and that
// the name rules don't archive (bookkeeping lines, graded devices,
// special-order buckets and the like). Items archived by hand are in when
// they have a price — see catalogue().

const crypto = require("crypto");
const { connectToDatabase } = require("./mongodb");
const { PRICE_PLACEHOLDERS } = require("./priceRules");

const ITEMS = "imb_stock_items";
const LINKS = "imb_price_links";

// Cheapest list first.
const LISTS = [
  { key: "wholesale", field: "priceWholesale", label: "Wholesale" },
  { key: "svip", field: "priceSvip", label: "SVIP" },
  { key: "vip", field: "priceVip", label: "VIP" },
  { key: "platinum", field: "pricePlatinum", label: "Platinum" },
];

const DEFAULT_LIMIT = 40;
const MAX_LIMIT = 100;
const CACHE_MS = 5 * 60 * 1000;

function newToken() {
  return crypto.randomBytes(18).toString("base64url"); // 24 URL-safe chars
}

function price(v) {
  const n = Number(v);
  if (v == null || v === "" || !Number.isFinite(n) || n <= 0 || PRICE_PLACEHOLDERS.has(n)) return null;
  return Math.round(n * 100) / 100;
}

// "Galaxy S24+ (S926) LCD [IMB]" → ["galaxy", "s24", "plus", "s926", "lcd", "imb"]
function words(s) {
  return String(s == null ? "" : s)
    .toLowerCase()
    .replace(/\+/g, " plus ")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

// One search word → a test on a name's words. A word with a digit in it, or
// of 3 letters or fewer, must match a whole word ("13" never matches "130",
// "a5" never "a55", "pro" never "protector"); a longer word may be the start
// of one ("batter" → "battery"), and a plain plural still matches
// ("screens" → "screen", "batteries" → "battery").
function wordTest(raw) {
  let t = raw;
  if (/\d/.test(t) || t.length <= 3) return (w) => w === t;
  if (t.length > 4 && t.endsWith("ies")) t = t.slice(0, -3) + "y";
  else if (t.length > 4 && t.endsWith("s") && !t.endsWith("ss")) t = t.slice(0, -1);
  return (w) => w.startsWith(t);
}

// q → { include: [test], exclude: [test], words } ; "-word" excludes.
function parseQuery(q) {
  const include = [];
  const exclude = [];
  const shown = [];
  for (const part of String(q || "").trim().split(/\s+/).filter(Boolean)) {
    const neg = part.length > 1 && part.startsWith("-");
    for (const w of words(neg ? part.slice(1) : part)) {
      (neg ? exclude : include).push(wordTest(w));
      shown.push(neg ? "-" + w : w);
    }
  }
  return { include, exclude, words: shown };
}

let cache = null; // { at, rows }
async function catalogue({ fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.rows;
  const db = await connectToDatabase();
  const projection = { sku: 1, name: 1 };
  for (const l of LISTS) projection[l.field] = 1;
  projection.archived = 1;
  projection.archivedReason = 1;
  // The name-rule archive (graded devices, test items, special-order buckets,
  // bookkeeping lines) stays out. An item archived BY HAND on Stock Monitoring
  // only stopped being watched for restock — it is still sold (2026-12-15:
  // SKU 20668, S23 Ultra Aftermarket-BOE, 24 in stock) — so it is searchable
  // as long as it has a price on at least one list (that leaves out the
  // hand-archived Surcharger / Parcel / Shipping fee lines).
  const docs = await db
    .collection(ITEMS)
    .find(
      {
        active: { $ne: false },
        te: { $ne: true },
        scope: { $ne: "te" },
        sku: { $nin: [null, ""] },
        $or: [{ archived: { $ne: true } }, { archivedReason: "manual" }],
      },
      { projection },
    )
    .toArray();
  const rows = [];
  for (const d of docs) {
    const prices = {};
    for (const l of LISTS) prices[l.label] = price(d[l.field]);
    if (d.archived === true && !Object.values(prices).some((p) => p != null)) continue;
    const sku = String(d.sku).trim();
    rows.push({ sku, skuKey: sku.toLowerCase(), name: String(d.name || "").replace(/\s+/g, " ").trim(), words: words(d.name), prices });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" }));
  cache = { at: Date.now(), rows };
  return rows;
}

const out = (r) => ({ sku: r.sku, name: r.name, prices: r.prices });

// search({ q, sku, limit }) → { query, words, total, items, truncated }
//   sku: exact SKU(s), comma-separated (case doesn't matter)
//   q: words that must all be in the name (or the whole q is a SKU);
//      "-word" leaves out names with that word
async function search({ q, sku, limit } = {}) {
  const rows = await catalogue();
  const lim = Math.min(Math.max(parseInt(limit, 10) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  let hits = [];
  const skus = String(sku || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, MAX_LIMIT);
  if (skus.length) {
    const want = new Set(skus);
    hits = rows.filter((r) => want.has(r.skuKey));
  }
  const query = String(q || "").trim().slice(0, 200);
  let parsed = { words: [] };
  if (query) {
    const whole = query.toLowerCase();
    const bySku = rows.filter((r) => r.skuKey === whole);
    parsed = parseQuery(query);
    const byName = parsed.include.length
      ? rows.filter((r) => parsed.include.every((t) => r.words.some(t)) && !parsed.exclude.some((t) => r.words.some(t)))
      : [];
    const seen = new Set(hits.map((r) => r.skuKey));
    for (const r of bySku.concat(byName)) if (!seen.has(r.skuKey)) (seen.add(r.skuKey), hits.push(r));
  }
  return {
    query,
    words: parsed.words,
    skus,
    total: hits.length,
    truncated: hits.length > lim,
    items: hits.slice(0, lim).map(out),
  };
}

module.exports = { LINKS, LISTS, DEFAULT_LIMIT, MAX_LIMIT, newToken, price, words, parseQuery, catalogue, search };
