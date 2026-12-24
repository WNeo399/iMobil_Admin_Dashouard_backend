// Spare Parts Purchase → New Products (user ask 2026-10-06): the device
// models we want parts for, and whether Zoho Inventory already has each of
// the part types a brand needs — with the missing ones created from here.
//
// Models live in imb_spp_new_products (one record per model; the first
// batch is Skyline Mobile Parts' 107 Motorola models, seeded 2026-10-06).
// What a brand needs per model (Motorola: Screen, Battery, Charging Port)
// is the BRANDS table below — a new brand is a new entry there plus its
// models.
//
// "Have" is read from the stock register (imb_stock_items — Zoho's own
// Classification / Sub Classification / Device Brand / Compatible Model
// custom fields): an active Zoho item of the right classification whose
// Compatible Model names the model (or one of its aliases — Skyline's
// wording, China-market names), compared with brand words, 4G/5G, model
// codes and punctuation ignored. An item filed in the register's Archive
// bucket still exists in Zoho, so it still counts (shown as archived).
// One item can fit several models (the Compatible Model field holds a
// "; "-separated list): it is created once and counted for every model
// picked. Items created from this page are kept on
// the model (`created`) so they count straight away; the nightly register
// refresh picks them up from Zoho.
//
//   GET  /new-products                      brands + models with coverage (every brand, or ?brand=)
//   GET  /new-products/models/:id/items     one model's items, every classification
//   GET  /new-products/catalog              every Device Brand › Series › Compatible Model the register's parts carry (the page's browse list)
//   GET  /new-products/catalog/items        one of those models' items (?brand=&model=&listingId=)
//   GET  /new-products/search?q=            parts by name, Compatible Model or SKU
//   GET  /new-products/model-options        Add Model's Model list: models Zoho has parts for in a brand + series, not on the page yet
//   POST /new-products/models               add a model (categoryId? = its store category)
//   PUT  /new-products/models/:id           edit a model (or hide it: active false; categoryId links its store category)
//   GET  /new-products/next-sku             the next free parts SKU (22xxx) — asks Zoho
//   GET  /new-products/categories           the store categories to file a new item under (Zoho Commerce)
//   POST /new-products/items                create one Zoho item for a model + part (+ photos, price lists; or from a draft);
//                                           without a model: brand / deviceBrand + categoryId + compatibleModels (2026-12-23)
//                                           — or, given `variants`, one product with variants (a Zoho item group)
//   GET  /new-products/items/:itemId        an existing item as Zoho has it (the Edit item dialog)
//   PUT  /new-products/items/:itemId        change it: name, quality, classification, category, Compatible Models, selling price (Zoho + register)
//   POST /new-products/items/:itemId/photos its photos: new ones added, all put in order (the first = main image)
//   POST /new-products/items/:itemId/variants more variants for its product (a single product becomes one with variants)
//   POST /new-products/drafts               save the create dialog as a draft (not in Zoho)
//   GET  /new-products/drafts/:id           one draft
//   PUT  /new-products/drafts/:id           change a draft (fields, photos and their order)
//   DELETE /new-products/drafts/:id         delete a draft (marked deleted, kept in the DB)
//
// Permissions (2026-10-16, the page moved under iMobile Listing):
// listing:product:view / listing:product:create — Admin, iMobile Warehouse,
// iMobile Purchase (listing:*:*). /next-sku also answers spp:product:create:
// the Purchase Order page's "Create in Zoho" dialog asks it for a SKU.

const express = require("express");
const router = express.Router();
// any change made on this page drops the cached brands-and-models list (GET /catalog)
router.use((req, res, next) => {
  if (req.method !== "GET") res.on("finish", () => dropCatalog());
  next();
});
const { ObjectId } = require("mongodb");
const { requirePermission } = require("../../middleware/auth");
const { hasPermission } = require("../../constants/roles");
const { connectToDatabase } = require("../../utils/mongodb");
// an item ticked "TE" in Zoho (SQT use only) is no product of this page
const { TE_SCOPE } = require("../../utils/stockItems");
const { addCreatedItem } = require("../../utils/stockItemsSync");
const { refreshToken, handleZohoInventoryRequest, handleZohoInventoryPutRequest } = require("../../utils/zohoRequest");
const { commerce, renameStoreProduct, uploadProductImages } = require("../../utils/zohoCommerce");
const { imageUrlFromId, imageIdOf } = require("../../utils/productImage");
const { fetchItemDetails } = require("../../utils/zohoStock");
const { storeImage, removeImage } = require("../../utils/sppImages");
// creating the Zoho item (shared with the Purchase Order page's New Product lines)
const {
  ORG, ZOHO, PLACEHOLDER_RATE, PRICE_LISTS, MAX_IMAGES, MAX_REQUEST_IMAGES, acceptPhotos, acceptManyPhotos, parsePriceLists, qualityOptions, classificationOptions, cleanQuality,
  skuTaken, baseSkuTaken, nextFreeSku, createZohoItem, createZohoGroup, addZohoGroupItem, setItemCategory, setPriceLists, uploadItemPhotos, reorderItemPhotos, readImagesFromUrls, readCost,
} = require("../../utils/zohoNewItem");
// the pricing formula (the dialog prices a typed cost with it) and the store categories
const { PRICE_FORMULAS, priceRuleFamily } = require("../../utils/priceRules");
const { loadCategories, findCategory } = require("../websiteRoutes/categories");
const { qualitiesByClassification, ZOHO_CLASSIFICATIONS } = require("../../utils/listingQualities");

const MODELS = "imb_spp_new_products";
const ITEMS = "imb_stock_items";

const VIEW = requirePermission("listing:product:view");
const CREATE = requirePermission("listing:product:create");
// the next free SKU: this page, or "Create in Zoho" on a Purchase Order line
const SKU = (req, res, next) => {
  const have = (req.user && req.user.permissions) || [];
  if (["listing:product:create", "spp:product:create"].some((p) => hasPermission(have, p))) return next();
  return res.status(403).json({ success: false, message: "You do not have permission for this action" });
};

// The parts a brand needs for every model, and how each is written up in
// Zoho — the register's Classification / Sub Classification, and the item
// name the team's recent Motorola items follow ("MOTO G86 / G86 Power 5G
// (XT2527) Compatible LCD Touch Digitizer Screen", "MOTO Razr 40 Ultra
// Compatible Charging Port"). `compatibleModel` is the Compatible Model
// value for a new item; `short` is the model without the brand's own
// prefix ("Moto G96" → "G96").
const BRANDS = {
  Motorola: {
    label: "Motorola",
    deviceBrand: "Motorola",
    parts: [
      { key: "screen", label: "Screen", classification: "Screen", subClassification: "", name: (m) => `MOTO ${withCodes(m)} Compatible LCD Touch Digitizer Screen` },
      { key: "battery", label: "Battery", classification: "Battery", subClassification: "", name: (m) => `MOTO ${withCodes(m)} Compatible Battery` },
      { key: "chargingPort", label: "Charging Port", classification: "Small Parts", subClassification: "Charging Port", name: (m) => `MOTO ${withCodes(m)} Compatible Charging Port` },
    ],
    compatibleModel: (m) => `Motorola ${m.model}`,
    short: (m) => String(m.model).replace(/^Moto\s+/i, ""),
    // how any other product's name starts (the rest is typed)
    namePrefix: (m) => `MOTO ${withCodes(m)} Compatible`,
    // Device Series from a Compatible Model — the product line's own name +
    // " Series" (user 2026-10-07; the 163 existing items were set the same way)
    series: (compatibleModel) => {
      const m = String(compatibleModel || "").replace(/^Motorola\s+/i, "").trim();
      if (/^Razr\b/i.test(m)) return "Razr Series";
      if (/^Edge\b/i.test(m)) return "Edge Series";
      if (/^Moto G/i.test(m)) return "Moto G Series";
      if (/^Moto E/i.test(m)) return "Moto E Series";
      if (/^Moto X/i.test(m)) return "Moto X Series";
      if (/^Moto Z/i.test(m)) return "Moto Z Series";
      if (/^Moto S/i.test(m)) return "Moto S Series";
      if (/^One\b/i.test(m)) return "One Series";
      if (/^ThinkPhone/i.test(m)) return "ThinkPhone";
      return "";
    },
    // the Add Model dialog's hints, and a new store category's name start
    // (the page keeps Motorola's own rule: "MOTO G96", "Edge 70 Pro")
    modelHint: "e.g. Moto G96",
    codesHint: "XT…",
    categoryPrefix: "MOTO ",
    words: ["motorola", "moto"],
  },
};

// The other brands (user ask 2026-10-19, "more brands"): the same three
// needed parts, named the way the register's own items of the brand are —
// "Samsung Galaxy A52 (A525) Compatible …" (Compatible Model "Galaxy A52
// (A525)"), "Google Pixel 11 Compatible …", "iPhone 17 Pro Compatible …",
// "OPPO Reno 13 5G Compatible …". No series rule: an item's Device Series is
// its models' own series on this page, picked from the brand's Zoho Device
// Series ("S Series", "Fold Series", "Pixel", "iPhone").
// the model without the brand's own words in front ("Samsung Galaxy S26" → "S26")
const stripWords = (model, words) => {
  let s = String(model || "").trim();
  for (let again = true; again;) {
    again = false;
    for (const w of words) {
      const rx = new RegExp(`^${w}\\s+`, "i");
      if (rx.test(s)) { s = s.replace(rx, ""); again = true; }
    }
  }
  return s;
};
function otherBrand({ label, deviceBrand = label, onlySeries = null, words, display, cm, categoryPrefix, modelHint, codesHint = "" }) {
  const cfg = {
    label,
    deviceBrand,
    // a brand Zoho files under another Device Brand as a series (ASUS = "Other" › "Asus"):
    // only those Device Series are its own
    onlySeries,
    words,
    short: (m) => stripWords(m.model, words),
    compatibleModel: (m) => cm(m, cfg.short(m)),
    namePrefix: (m) => `${display(m, cfg.short(m))} Compatible`,
    series: null,
    stripModel: true,
    categoryPrefix,
    modelHint,
    codesHint,
  };
  // Motorola's three, as "<display> Compatible …"
  cfg.parts = [
    { key: "screen", label: "Screen", classification: "Screen", subClassification: "", name: (m) => `${cfg.namePrefix(m)} LCD Touch Digitizer Screen` },
    { key: "battery", label: "Battery", classification: "Battery", subClassification: "", name: (m) => `${cfg.namePrefix(m)} Battery` },
    { key: "chargingPort", label: "Charging Port", classification: "Small Parts", subClassification: "Charging Port", name: (m) => `${cfg.namePrefix(m)} Charging Port` },
  ];
  return cfg;
}
// Realme / OnePlus phones are filed under OPPO in Zoho (brand rules 2026-09) but keep their own name
const oppoName = (s) => (/^(realme|oneplus)\b/i.test(s) ? s : `OPPO ${s}`);
Object.assign(BRANDS, {
  Samsung: otherBrand({ label: "Samsung", words: ["samsung", "galaxy"], display: (m) => `Samsung Galaxy ${withCodes(m)}`, cm: (m) => `Galaxy ${withCodes(m)}`, categoryPrefix: "Galaxy ", modelHint: "e.g. S26 Ultra, Z Fold 8, A57", codesHint: "e.g. S948" }),
  Google: otherBrand({ label: "Google", words: ["google"], display: (m) => `Google ${withCodes(m)}`, cm: (m, s) => `Google ${s}`, categoryPrefix: "Google ", modelHint: "e.g. Pixel 11 Pro" }),
  Apple: otherBrand({ label: "Apple", words: ["apple"], display: (m) => withCodes(m), cm: (m, s) => s, categoryPrefix: "", modelHint: "e.g. iPhone 17 Pro", codesHint: "e.g. A3256" }),
  OPPO: otherBrand({ label: "OPPO", words: ["oppo"], display: (m) => oppoName(withCodes(m)), cm: (m, s) => oppoName(s), categoryPrefix: "OPPO ", modelHint: "e.g. Reno 14 5G, Find X9 Pro", codesHint: "e.g. CPH2689" }),
  Xiaomi: otherBrand({ label: "Xiaomi", words: ["xiaomi"], display: (m) => `Xiaomi ${withCodes(m)}`, cm: (m, s) => `Xiaomi ${s}`, categoryPrefix: "Xiaomi ", modelHint: "e.g. Redmi Note 14 Pro" }),
  Huawei: otherBrand({ label: "Huawei", words: ["huawei"], display: (m) => `Huawei ${withCodes(m)}`, cm: (m, s) => `Huawei ${s}`, categoryPrefix: "Huawei ", modelHint: "e.g. P60 Pro" }),
  Sony: otherBrand({ label: "Sony", words: ["sony"], display: (m) => `Sony ${withCodes(m)}`, cm: (m, s) => `Sony ${s}`, categoryPrefix: "Sony ", modelHint: "e.g. Xperia 1 VII" }),
  Nokia: otherBrand({ label: "Nokia", words: ["nokia"], display: (m) => `Nokia ${withCodes(m)}`, cm: (m, s) => `Nokia ${s}`, categoryPrefix: "Nokia ", modelHint: "e.g. G42" }),
  // ASUS (user 2026-10-26, "I need ASUS models first"): Zoho has no ASUS Device
  // Brand — its parts are Device Brand "Other", Device Series "Asus" ("Asus
  // Zenfone 3 Max (ZC520TL) Compatible …", Compatible Model "Asus Zenfone 3 Max")
  ASUS: otherBrand({ label: "ASUS", deviceBrand: "Other", onlySeries: ["Asus"], words: ["asus"], display: (m) => `Asus ${withCodes(m)}`, cm: (m, s) => `Asus ${s}`, categoryPrefix: "Asus ", modelHint: "e.g. Zenfone 11 Ultra, ROG Phone 9" }),
});
// Every other brand the register has (user 2026-12-24, "the brand option need
// to have all the brand in our system"): HTC, LG and Microsoft are Device
// Brands of their own; Honor, Nintendo, Nothing, Optus, TCL, Telstra, Vivo and
// ZTE are Device Brand "Other" with the brand as the Device Series, like ASUS.
// Their parts' Compatible Models all read "<Brand> <model>" ("HTC One M9",
// "LG G6", "Microsoft Surface Pro 4", "Vivo Y20s", "Nintendo Switch Lite"), and
// so do their names.
const plainBrand = (label, extra) => otherBrand({
  label, words: [label.toLowerCase()], display: (m) => `${label} ${withCodes(m)}`, cm: (m, s) => `${label} ${s}`, categoryPrefix: `${label} `, ...extra,
});
Object.assign(BRANDS, {
  HTC: plainBrand("HTC", { modelHint: "e.g. One M9, Desire 820" }),
  LG: plainBrand("LG", { modelHint: "e.g. G6, K51" }),
  Microsoft: plainBrand("Microsoft", { modelHint: "e.g. Surface Pro 9, Surface Go 3" }),
  Honor: plainBrand("Honor", { deviceBrand: "Other", onlySeries: ["Honor"], modelHint: "e.g. Magic 8 Pro 5G, X9D 5G" }),
  Nintendo: plainBrand("Nintendo", { deviceBrand: "Other", onlySeries: ["Nintendo"], modelHint: "e.g. Switch 2, Switch OLED" }),
  Nothing: plainBrand("Nothing", { deviceBrand: "Other", onlySeries: ["Nothing"], modelHint: "e.g. Phone 3A" }),
  Optus: plainBrand("Optus", { deviceBrand: "Other", onlySeries: ["Optus"], modelHint: "e.g. X Pro" }),
  TCL: plainBrand("TCL", { deviceBrand: "Other", onlySeries: ["TCL"], modelHint: "e.g. 20 Pro 5G" }),
  Telstra: plainBrand("Telstra", { deviceBrand: "Other", onlySeries: ["Telstra"], modelHint: "e.g. Evoke Plus 2" }),
  Vivo: plainBrand("Vivo", { deviceBrand: "Other", onlySeries: ["Vivo"], modelHint: "e.g. Y20s, V11" }),
  ZTE: plainBrand("ZTE", { deviceBrand: "Other", onlySeries: ["ZTE"], modelHint: "e.g. Blade A7s (2020), T86" }),
});
// The Device Series for a set of Compatible Models ("; "-joined, like the
// other brands' items); "" when the brand has no series rule.
function seriesFor(cfg, models) {
  if (!cfg || !cfg.series) return "";
  return [...new Set((models || []).map(cfg.series).filter(Boolean))].join("; ");
}
// A new item's Device Series: the brand's rule (Motorola), else the series of
// every model of the brand it is given for — this one's, and those whose
// Compatible Model was picked too ("; "-joined).
async function deviceSeriesFor(db, model, compatibleModels) {
  const cfg = BRANDS[model.brand];
  if (cfg.series) return seriesFor(cfg, compatibleModels);
  const others = await db.collection(MODELS).find({ brand: model.brand, active: { $ne: false }, compatibleModel: { $in: compatibleModels } }, { projection: { series: 1 } }).toArray();
  return [...new Set([model.series, ...others.map((o) => o.series)].map(str).filter(Boolean))].join("; ");
}
function withCodes(m) {
  const short = BRANDS[m.brand].short(m);
  const codes = (m.codes || []).filter(Boolean);
  return codes.length ? `${short} (${codes.join(" / ")})` : short;
}

// Any other product for a model (user ask 2026-10-16) — not one of the
// brand's needed parts: its Zoho classification and sub classification are
// picked in the dialog and its name typed (no template). Part key "other".
const OTHER = "other";
// The part a request means: a needed part by key, or "other" with its
// classification. { part } or { error }.
function partFor(cfg, b) {
  const key = str(b.part);
  if (key === OTHER) {
    const classification = str(b.classification);
    if (!ZOHO_CLASSIFICATIONS.includes(classification)) return { error: "Pick the classification" };
    const subClassification = str(b.subClassification).replace(/\s+/g, " ").slice(0, 60);
    if (/[[\]]/.test(subClassification)) return { error: "Sub classification can't contain [ or ]" };
    return { part: { key: OTHER, label: classification, classification, subClassification, name: () => "" } };
  }
  const part = cfg && cfg.parts.find((p) => p.key === key);
  return part ? { part } : { error: "Unknown part type for this brand" };
}


const str = (v) => String(v == null ? "" : v).trim();
const oid = (v) => { try { return new ObjectId(String(v)); } catch (e) { return null; } };
const bad = (res, message) => res.status(400).json({ success: false, message });
const actor = (req) => (req.user && (req.user.username || req.user.email)) || null;
const list = (v) => (Array.isArray(v) ? v : String(v == null ? "" : v).split(/[,;\n]/)).map((x) => str(x)).filter(Boolean);

// A model name reduced to what identifies the phone: brand words, 4G/5G,
// model codes (XT2527-1, PB8F0000AU) and punctuation dropped, lower case.
function modelKey(s) {
  return String(s || "").toLowerCase()
    .replace(/\b(xt|pb|pa)[-\w]*\d[\w-]*/g, " ")
    .replace(/\b(motorola|moto|samsung|galaxy|google|apple|oppo|xiaomi|huawei|sony|nokia|5g|4g|us)\b/g, " ")
    .replace(/[^a-z0-9()]+/g, "");
}

// The network a model name says it is ("4g", "5g", "4g,5g"), or "" when it
// names none. Two names that each say one and differ are two phones, even
// when their modelKey is the same (user 2026-12-08: "OPPO A3X 5G" was
// refused as "OPPO A3X 4G is already listed").
function networkOf(s) {
  const m = String(s || "").toLowerCase().match(/\b[45]g\b/g);
  return m ? [...new Set(m)].sort().join(",") : "";
}
const otherNetwork = (a, b) => { const x = networkOf(a), y = networkOf(b); return !!x && !!y && x !== y; };

// The keys a model is matched by: its name, Compatible Model and aliases.
function modelKeysOf(m) {
  return [...new Set([m.model, m.compatibleModel, ...(m.aliases || [])].map(modelKey).filter(Boolean))];
}

// Which of the brand's needed parts an item is, if any.
function partOf(cfg, it) {
  return cfg.parts.find((p) => p.classification === it.classification && (!p.subClassification || p.subClassification === it.subClassification)) || null;
}
// …and of one created from this page
function createdPart(cfg, c) {
  return c.part === OTHER ? partOf(cfg, c) : cfg.parts.find((p) => p.key === c.part) || null;
}

// The register's live items for a brand (archived ones included — they
// still exist in Zoho).
function brandItems(db, brand) {
  const cfg = BRANDS[brand];
  return db.collection(ITEMS).find(
    { deviceBrand: new RegExp(`^${cfg.deviceBrand}$`, "i"), active: { $ne: false }, scope: { $ne: TE_SCOPE } },
    { projection: { _id: 0, itemId: 1, sku: 1, name: 1, classification: 1, subClassification: 1, quality: 1, compatibleModels: 1, archived: 1, imageId: 1, scope: 1, "metrics.available": 1 } },
  ).toArray();
}

// Several brands' items in ONE query, by brand (2026-10-20: with 616 models
// over six brands a query per brand took ~3.7 s, one ~0.7 s).
async function brandsItems(db, brands) {
  const out = new Map(brands.map((b) => [b, []]));
  if (!brands.length) return out;
  const byDevice = new Map();
  for (const b of brands) {
    const k = BRANDS[b].deviceBrand.toLowerCase();
    byDevice.set(k, [...(byDevice.get(k) || []), b]);
  }
  const items = await db.collection(ITEMS).find(
    { deviceBrand: { $in: brands.map((b) => new RegExp(`^${BRANDS[b].deviceBrand}$`, "i")) }, active: { $ne: false }, scope: { $ne: TE_SCOPE } },
    { projection: { _id: 0, itemId: 1, sku: 1, name: 1, classification: 1, subClassification: 1, quality: 1, compatibleModels: 1, archived: 1, imageId: 1, scope: 1, deviceBrand: 1, "metrics.available": 1 } },
  ).toArray();
  for (const it of items) {
    for (const b of byDevice.get(String(it.deviceBrand || "").toLowerCase()) || []) out.get(b).push(it);
  }
  return out;
}

// The register's items for a brand, by model key, then the part they are
// (`items`: the brand's, when already read).
async function registerIndex(db, brand, items) {
  const cfg = BRANDS[brand];
  if (!items) items = await brandItems(db, brand);
  const index = new Map(); // modelKey → partKey → [items]
  for (const it of items) {
    const part = partOf(cfg, it);
    if (!part) continue;
    for (const m of it.compatibleModels || []) {
      const k = modelKey(m);
      if (!k) continue;
      if (!index.has(k)) index.set(k, {});
      const byPart = index.get(k);
      (byPart[part.key] = byPart[part.key] || []).push({ itemId: it.itemId, sku: it.sku, name: it.name, quality: it.quality || "", archived: !!it.archived });
    }
  }
  return index;
}

function coverage(model, index) {
  const cfg = BRANDS[model.brand];
  const keys = modelKeysOf(model);
  const out = {};
  for (const p of cfg.parts) {
    const seen = new Map();
    for (const k of keys) for (const it of ((index.get(k) || {})[p.key] || [])) seen.set(String(it.itemId), it);
    // (any other product counts when its classification is a needed part's, as the register will)
    for (const c of model.created || []) if (createdPart(cfg, c) === p) seen.set(String(c.itemId), { itemId: c.itemId, sku: c.sku, name: c.name, quality: c.quality || "", createdHere: true });
    out[p.key] = [...seen.values()];
  }
  return out;
}

// A product with variants is one row on the page (user 2026-11-02): one of its
// items stands for it, with the base SKU and the product's name — the row's
// Edit lists the variants. Only variants made or added from this page are
// known: the register doesn't record an item's group, so the ones made in Zoho
// stay separate rows. `seen`: itemId → row.
function oneRowPerProduct(created, seen) {
  const groups = new Map();
  for (const c of created) {
    if (!c.groupId || !seen.has(String(c.itemId))) continue;
    if (!groups.has(c.groupId)) groups.set(c.groupId, []);
    groups.get(c.groupId).push(c);
  }
  const suffixed = (c) => str(c.sku).endsWith(`-${c.variant}`);
  for (const entries of groups.values()) {
    const plain = entries.find((c) => !suffixed(c));
    // the item given variants from Edit has no entry of its own
    const addedTo = entries.map((c) => String(c.addedTo || "")).find((id) => seen.has(id) && !entries.some((c) => String(c.itemId) === id));
    const keep = plain ? String(plain.itemId) : addedTo || String(entries[0].itemId);
    for (const c of entries) if (String(c.itemId) !== keep) seen.delete(String(c.itemId));
    const row = seen.get(keep);
    row.name = str(row.name).replace(/ \[[^\]]*\]$/, "");
    const named = entries.find(suffixed);
    if (named) row.sku = variantBaseSku(named.sku, named.variant);
  }
}

// ── The page's brands and models, like the Listing Widget ────────────
// User 2026-12-23: "show all available brand, models like the listing
// widget". Every Device Brand › Device Series › Compatible Model the
// register's parts carry (active, not TE — hidden from the store and archived
// ones too: the team works on those here), each model's part count, and the
// models on the Listing's own list (imb_spp_new_products) attached by name —
// their store category link, codes, Edit model. A listed model no part names
// yet is still shown, in the series its listed siblings sit in. A model's
// series is the one most of its single-series parts carry (as the widget).
// Kept two minutes; any change made on this page drops it.
const CATALOG_TTL = 2 * 60 * 1000;
const OTHER_MODELS = "Other models";
let catalogCache = null;
let catalogBuilding = null;
function dropCatalog() { catalogCache = null; }
// the BRANDS key a Device Brand (+ its series) is created as: ASUS = Other › Asus
function brandKeyOf(deviceBrand, series) {
  const d = str(deviceBrand).toLowerCase();
  const keys = Object.keys(BRANDS).filter((k) => BRANDS[k].deviceBrand.toLowerCase() === d);
  return keys.find((k) => BRANDS[k].onlySeries && BRANDS[k].onlySeries.includes(series)) || keys.find((k) => !BRANDS[k].onlySeries) || "";
}
// Items shown on their own, never under a model (user 2026-12-23: the
// special-order SKUs 90000-N … 90007-N — "Special Order Managed by Office in
// China-1-…", "Samsung Middle Frame Special Order-…" and the like, "all items
// in such format is for 阿姨" — got Sub Classification "阿姨" in Zoho, and sit
// behind an "阿姨" button on All brands). An item is in a group by its Sub
// Classification, or by its SKU (one made in Zoho without the sub yet).
const SIDE_GROUPS = [{ key: "ayi", name: "阿姨", subClassification: "阿姨", sku: "^9000[0-9](?![0-9])" }];
const groupMatch = (g) => [{ subClassification: g.subClassification }, { sku: { $regex: g.sku } }];
const NOT_IN_GROUPS = { $nor: SIDE_GROUPS.flatMap(groupMatch) };
const sideGroupOf = (it) => SIDE_GROUPS.find((g) => str(it.subClassification) === g.subClassification || new RegExp(g.sku).test(str(it.sku))) || null;
const bump = (map, k, by = 1) => map.set(k, (map.get(k) || 0) + by);
const mostOf = (counts) => { let best = "", n = -1; for (const [k, v] of counts) if (v > n) { best = k; n = v; } return best; };

async function buildCatalog(db) {
  const rows = await db.collection(ITEMS).find(
    { active: { $ne: false }, scope: { $ne: TE_SCOPE }, deviceBrand: { $nin: [null, ""] }, "compatibleModels.0": { $exists: true }, ...NOT_IN_GROUPS },
    { projection: { _id: 0, itemId: 1, deviceBrand: 1, deviceSeries: 1, compatibleModels: 1, zohoCategoryId: 1 } },
  ).toArray();
  const groups = [];
  for (const g of SIDE_GROUPS) {
    const parts = await db.collection(ITEMS).countDocuments({ active: { $ne: false }, scope: { $ne: TE_SCOPE }, $or: groupMatch(g) });
    groups.push({ key: g.key, name: g.name, parts });
  }
  // by brand and model, case set aside (the spelling most parts use is shown)
  const brands = new Map();
  for (const r of rows) {
    const bl = str(r.deviceBrand).toLowerCase();
    if (!brands.has(bl)) brands.set(bl, { spell: new Map(), items: new Set(), models: new Map() });
    const b = brands.get(bl);
    bump(b.spell, str(r.deviceBrand));
    b.items.add(String(r.itemId));
    const series = String(r.deviceSeries || "").split(";").map((x) => x.trim()).filter(Boolean);
    for (const raw of new Set((r.compatibleModels || []).map(str).filter(Boolean))) {
      const ml = raw.toLowerCase();
      if (!b.models.has(ml)) b.models.set(ml, { spell: new Map(), items: new Set(), votes: new Map(), cats: new Map() });
      const m = b.models.get(ml);
      bump(m.spell, raw);
      m.items.add(String(r.itemId));
      if (series.length === 1) bump(m.votes, series[0]);
      if (r.zohoCategoryId) bump(m.cats, String(r.zohoCategoryId));
    }
  }
  const out = [...brands].map(([lower, b]) => ({
    name: mostOf(b.spell), lower, items: b.items,
    models: [...b.models].map(([ml, m]) => ({ name: mostOf(m.spell), lower: ml, series: m.votes.size ? mostOf(m.votes) : "", items: m.items, cat: m.cats.size ? mostOf(m.cats) : "", listingId: null })),
  }));
  // the Listing's own models: attached to the register's by name (as the
  // page's coverage matched them), the ones no part names yet added
  const docs = await db.collection(MODELS).find({ active: { $ne: false } }, { projection: { brand: 1, series: 1, model: 1, compatibleModel: 1, aliases: 1, codes: 1 } }).toArray();
  const hitSeries = new Map();
  const unplaced = [];
  for (const d of docs) {
    const cfg = BRANDS[d.brand];
    if (!cfg) continue;
    const be = out.find((x) => x.lower === cfg.deviceBrand.toLowerCase());
    const keys = modelKeysOf(d);
    const own = d.compatibleModel || d.model;
    const hits = be ? be.models.filter((m) => (!cfg.onlySeries || cfg.onlySeries.includes(m.series)) && keys.includes(modelKey(m.name)) && !otherNetwork(m.name, own)) : [];
    for (const m of hits) if (!m.listingId) m.listingId = String(d._id);
    hitSeries.set(String(d._id), hits.map((m) => m.series).filter(Boolean));
    if (!hits.length) unplaced.push(d);
  }
  for (const d of unplaced) {
    const cfg = BRANDS[d.brand];
    let be = out.find((x) => x.lower === cfg.deviceBrand.toLowerCase());
    if (!be) { be = { name: cfg.deviceBrand, lower: cfg.deviceBrand.toLowerCase(), items: new Set(), models: [] }; out.push(be); }
    // the series its listed siblings (the same page series) sit in, else one named like the page's, else the page's own
    const votes = new Map();
    for (const o of docs) if (o !== d && o.brand === d.brand && str(o.series) === str(d.series)) for (const x of hitSeries.get(String(o._id)) || []) bump(votes, x);
    const named = be.models.map((m) => m.series).find((x) => x && x.toLowerCase() === str(d.series).toLowerCase());
    const series = cfg.onlySeries ? cfg.onlySeries[0] : votes.size ? mostOf(votes) : named || str(d.series);
    const name = str(d.compatibleModel) || cfg.compatibleModel(d);
    be.models.push({ name, lower: name.toLowerCase(), series, items: new Set(), cat: "", listingId: String(d._id) });
  }
  const seriesIndex = new Map(); // "brand|model" (lower) → series
  const brandsOut = out.map((be) => {
    const bySeries = new Map();
    for (const m of be.models) {
      const x = m.series || OTHER_MODELS;
      seriesIndex.set(`${be.lower}|${m.lower}`, m.series);
      if (!bySeries.has(x)) bySeries.set(x, []);
      bySeries.get(x).push(m);
    }
    const series = [...bySeries].map(([name, models]) => {
      const items = new Set();
      models.forEach((m) => m.items.forEach((i) => items.add(i)));
      return {
        name, key: brandKeyOf(be.name, name), parts: items.size,
        models: models.map((m) => ({ name: m.name, parts: m.items.size, ...(m.cat ? { cat: m.cat } : {}), ...(m.listingId ? { listingId: m.listingId } : {}) })),
      };
    }).sort((a, b) => (a.name === OTHER_MODELS) - (b.name === OTHER_MODELS) || b.parts - a.parts || b.models.length - a.models.length || a.name.localeCompare(b.name));
    return { name: be.name, key: brandKeyOf(be.name, ""), parts: be.items.size, models: be.models.length, series };
  }).sort((a, b) => (a.name.toLowerCase() === "other") - (b.name.toLowerCase() === "other") || b.parts - a.parts);
  return {
    at: Date.now(), brands: brandsOut, groups, seriesIndex, brandSet: new Map(out.map((b) => [b.lower, b.name])),
    counts: { brands: brandsOut.length, models: brandsOut.reduce((t, b) => t + b.models, 0), parts: new Set(rows.map((r) => String(r.itemId))).size },
  };
}
async function getCatalog(db) {
  if (catalogCache && Date.now() - catalogCache.at < CATALOG_TTL) return catalogCache;
  if (!catalogBuilding) {
    catalogBuilding = buildCatalog(db).then((c) => { catalogCache = c; return c; }).finally(() => { catalogBuilding = null; });
  }
  return catalogBuilding;
}

// ── GET /new-products/catalog ────────────────────────────────────────
router.get("/catalog", VIEW, async (req, res, next) => {
  try {
    // ?fresh=1 (the page's Refresh): read the register again
    if (req.query.fresh && catalogCache && Date.now() - catalogCache.at > 5000) dropCatalog();
    const cat = await getCatalog(await connectToDatabase());
    return res.json({ success: true, brands: cat.brands, groups: cat.groups, counts: cat.counts, at: new Date(cat.at) });
  } catch (error) {
    next(error);
  }
});

// ── GET /new-products/catalog/items?brand=&model=&listingId= | ?group= ─
// One of the catalogue's models: the register's parts naming it as a
// Compatible Model (case set aside), any classification — and, for a model
// on the Listing's list, what was created for it that the register hasn't
// picked up yet. A product with variants made here is one card. The items of
// a side group (阿姨) are never a model's — ?group=<key> lists them instead.
const CARD_FIELDS = { _id: 0, itemId: 1, sku: 1, name: 1, classification: 1, subClassification: 1, quality: 1, compatibleModels: 1, archived: 1, imageId: 1, scope: 1, "metrics.available": 1 };
const cardOf = (it) => ({
  itemId: it.itemId, sku: it.sku || "", name: it.name || "",
  classification: it.classification || "", subClassification: it.subClassification || "", quality: it.quality || "",
  archived: !!it.archived, scope: it.scope || "", available: it.metrics ? it.metrics.available : null,
  imageUrl: imageUrlFromId(it.imageId), compatibleModels: it.compatibleModels || [], part: null,
});
router.get("/catalog/items", VIEW, async (req, res, next) => {
  try {
    if (req.query.group !== undefined) {
      const g = SIDE_GROUPS.find((x) => x.key === str(req.query.group));
      if (!g) return bad(res, "No such group");
      const db = await connectToDatabase();
      const rows = await db.collection(ITEMS).find({ active: { $ne: false }, scope: { $ne: TE_SCOPE }, $or: groupMatch(g) }, { projection: CARD_FIELDS }).toArray();
      return res.json({ success: true, items: rows.map(cardOf) });
    }
    const brand = str(req.query.brand);
    const model = str(req.query.model);
    if (!brand || !model) return bad(res, "Pick a brand and a model");
    const db = await connectToDatabase();
    const rows = await db.collection(ITEMS).find(
      { deviceBrand: new RegExp(`^${escapeRx(brand)}$`, "i"), compatibleModels: new RegExp(`^\\s*${escapeRx(model)}\\s*$`, "i"), active: { $ne: false }, scope: { $ne: TE_SCOPE }, ...NOT_IN_GROUPS },
      { projection: CARD_FIELDS },
    ).toArray();
    const seen = new Map(rows.map((it) => [String(it.itemId), cardOf(it)]));
    // what this page made, for the brand: "created here", and a listed model's not yet in the register
    const keys = Object.keys(BRANDS).filter((k) => BRANDS[k].deviceBrand.toLowerCase() === brand.toLowerCase());
    const docs = keys.length ? await db.collection(MODELS).find({ brand: { $in: keys }, "created.0": { $exists: true } }, { projection: { created: 1 } }).toArray() : [];
    const lid = str(req.query.listingId);
    for (const d of docs) {
      for (const c of d.created || []) {
        const row = seen.get(String(c.itemId));
        if (row) { row.createdHere = true; continue; }
        if (String(d._id) !== lid || sideGroupOf(c)) continue;
        seen.set(String(c.itemId), {
          itemId: c.itemId, sku: c.sku, name: c.name, quality: c.quality || "",
          classification: c.classification || "", subClassification: c.subClassification || "",
          archived: false, scope: "parts", available: null, imageUrl: imageUrlFromId(c.imageId),
          compatibleModels: c.compatibleModels || [c.compatibleModel].filter(Boolean), part: null, createdHere: true,
        });
      }
    }
    oneRowPerProduct(docs.flatMap((d) => d.created || []), seen);
    return res.json({ success: true, items: [...seen.values()] });
  } catch (error) {
    next(error);
  }
});

// ── Rename a model in Zoho ───────────────────────────────────────────
// User 2026-12-23: "build the rename model that updates the parts in Zoho".
// A catalogue model's name is the Compatible Model its parts carry, so a
// rename rewrites that value on every active part of the Device Brand that
// lists it — the 阿姨 items too (the name is the phone's), SQT's TE items
// never — each read live from Zoho first, one at a time (the org's API limit
// is shared with the shop). The register, this page's own record of the
// model (its Compatible Model), what was created for it and the open drafts
// follow. Item names are left as they are.
// A run is a job in imb_spp_model_renames, one at a time: each part's from /
// to is kept, so it is also the log. Running the same rename again finishes
// one that stopped (a redeploy): parts already renamed are skipped.
const RENAMES = "imb_spp_model_renames";
const RENAME_MAX = 600;
const RENAME_GAP_MS = 1500;
let renameRunning = null; // the running job's id
// replaced in tests
const renameZoho = {
  read: (itemId) => readZohoItem(itemId),
  put: (itemId, body) => handleZohoInventoryPutRequest(`${ZOHO}/items/${encodeURIComponent(itemId)}?organization_id=${ORG}`, body),
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
};
const modelText = (v) => str(v).replace(/\s+/g, " ");
const sameModel = (a, b) => modelText(a).toLowerCase() === modelText(b).toLowerCase();
// a Compatible Model list with one model renamed (a model listed twice once renamed is kept once)
function renameInList(models, from, to) {
  const out = [];
  for (const m of models) {
    const v = sameModel(m, from) ? to : m;
    if (!out.some((x) => sameModel(x, v))) out.push(v);
  }
  return out;
}
function renameName(v) {
  const to = modelText(v);
  if (!to) return { error: "Type the new name" };
  if (to.includes(";")) return { error: "A model name cannot contain ;" };
  if (to.length > 80) return { error: "The name is too long (80 characters at most)" };
  return { to };
}
const brandKeysOf = (deviceBrand) => Object.keys(BRANDS).filter((k) => BRANDS[k].deviceBrand.toLowerCase() === str(deviceBrand).toLowerCase());
// the parts a rename changes (and the ones it leaves: TE, inactive)
async function renameTargets(db, brand, model) {
  const rows = await db.collection(ITEMS).find(
    { deviceBrand: new RegExp(`^${escapeRx(brand)}$`, "i"), compatibleModels: new RegExp(`^\\s*${escapeRx(model)}\\s*$`, "i") },
    { projection: { _id: 0, itemId: 1, sku: 1, name: 1, active: 1, scope: 1, subClassification: 1, compatibleModels: 1 } },
  ).toArray();
  const items = rows.filter((r) => r.active !== false && r.scope !== TE_SCOPE)
    .map((r) => ({ itemId: String(r.itemId), sku: r.sku || "", name: r.name || "", compatibleModels: r.compatibleModels || [], group: (sideGroupOf(r) || {}).key || "" }))
    .sort((a, b) => String(a.sku).localeCompare(String(b.sku), "en", { numeric: true }));
  return { items, te: rows.filter((r) => r.active !== false && r.scope === TE_SCOPE).length, inactive: rows.filter((r) => r.active === false).length };
}
// a job the server is no longer running (a restart) is "stopped"
async function renameJobOf(db, id) {
  const job = await db.collection(RENAMES).findOne({ _id: id });
  if (job && job.status === "running" && renameRunning !== String(job._id)) {
    await db.collection(RENAMES).updateOne({ _id: job._id, status: "running" }, { $set: { status: "stopped", finishedAt: new Date() } });
    job.status = "stopped";
  }
  return job;
}
async function runningRename(db) {
  const job = await db.collection(RENAMES).find({ status: "running" }).sort({ startedAt: -1 }).limit(1).next();
  return job ? renameJobOf(db, job._id) : null;
}
const jobBrief = (j) => j && ({
  id: String(j._id), brand: j.brand, from: j.from, to: j.to, status: j.status, total: j.total,
  done: j.done || 0, failed: j.failed || 0, skipped: j.skipped || 0, startedAt: j.startedAt, finishedAt: j.finishedAt || null, by: j.by || null,
  followed: j.followed || null,
  items: (j.items || []).map((i) => ({ sku: i.sku, name: i.name, state: i.state, why: i.why || "" })),
});

// ── GET /new-products/catalog/rename?brand=&model=&to= ───────────────
// What a rename would change: the parts (SKU, name, their models), the ones
// left alone, a model the new name already is (the two become one), this
// page's record of it, the open drafts — and a rename running now.
router.get("/catalog/rename", CREATE, async (req, res, next) => {
  try {
    const brand = str(req.query.brand);
    const model = modelText(req.query.model);
    if (!brand || !model) return bad(res, "Pick a brand and a model");
    const db = await connectToDatabase();
    const { items, te, inactive } = await renameTargets(db, brand, model);
    let merge = null;
    const to = req.query.to !== undefined ? renameName(req.query.to) : null;
    if (to && to.to && !sameModel(to.to, model)) {
      const cat = await getCatalog(db);
      const b = cat.brands.find((x) => x.name.toLowerCase() === brand.toLowerCase());
      const hit = b && b.series.flatMap((s) => s.models).find((m) => sameModel(m.name, to.to));
      if (hit) merge = { name: hit.name, parts: hit.parts };
    }
    const keys = brandKeysOf(brand);
    const listed = keys.length ? await db.collection(MODELS).find({ brand: { $in: keys }, active: { $ne: false } }, { projection: { compatibleModel: 1, model: 1 } }).toArray() : [];
    const listing = listed.filter((d) => sameModel(d.compatibleModel, model)).map((d) => String(d._id));
    const drafts = await db.collection(DRAFTS).countDocuments({ status: "draft", compatibleModels: new RegExp(`^\\s*${escapeRx(model)}\\s*$`, "i") });
    return res.json({
      success: true, brand, model, error: to && to.error ? to.error : "", merge,
      items: items.slice(0, RENAME_MAX), total: items.length, max: RENAME_MAX, te, inactive, listing, drafts,
      running: jobBrief(await runningRename(db)),
    });
  } catch (error) {
    next(error);
  }
});

// ── POST /new-products/catalog/rename { brand, model, to } ───────────
router.post("/catalog/rename", CREATE, async (req, res, next) => {
  try {
    const b = req.body || {};
    const brand = str(b.brand);
    const from = modelText(b.model);
    if (!brand || !from) return bad(res, "Pick a brand and a model");
    const { to, error } = renameName(b.to);
    if (error) return bad(res, error);
    if (to === from) return bad(res, "That is the name it has");
    const db = await connectToDatabase();
    const busy = await runningRename(db);
    if (busy || renameRunning) return res.status(409).json({ success: false, message: `A rename is running (${busy ? `${busy.from} → ${busy.to}` : "another model"}) — wait for it to finish`, running: jobBrief(busy) });
    const { items } = await renameTargets(db, brand, from);
    if (items.length > RENAME_MAX) return bad(res, `${items.length} parts — more than ${RENAME_MAX} at once`);
    const job = {
      brand, from, to, status: "running", total: items.length, done: 0, failed: 0, skipped: 0,
      items: items.map((i) => ({ itemId: i.itemId, sku: i.sku, name: i.name, state: "waiting" })),
      startedAt: new Date(), by: actor(req),
    };
    const { insertedId } = await db.collection(RENAMES).insertOne(job);
    job._id = insertedId;
    renameRunning = String(insertedId);
    runRename(db, job).catch((e) => console.error("model rename", String(insertedId), e && e.message));
    return res.json({ success: true, job: jobBrief(job) });
  } catch (error) {
    renameRunning = null;
    next(error);
  }
});

// ── GET /new-products/catalog/rename/:id ─────────────────────────────
router.get("/catalog/rename/:id", CREATE, async (req, res, next) => {
  try {
    const id = oid(req.params.id);
    if (!id) return bad(res, "No such rename");
    const job = await renameJobOf(await connectToDatabase(), id);
    if (!job) return res.status(404).json({ success: false, message: "No such rename" });
    return res.json({ success: true, job: jobBrief(job) });
  } catch (error) {
    next(error);
  }
});

async function runRename(db, job) {
  const col = db.collection(RENAMES);
  const { brand, from, to } = job;
  const field = "cf_compatible_model";
  try {
    for (let i = 0; i < job.items.length; i++) {
      const it = job.items[i];
      let state = "done";
      let why = "";
      let set = {};
      try {
        const z = await renameZoho.read(it.itemId);
        if (!z) { state = "failed"; why = "Not in Zoho"; } else {
          const now = splitList(cfOf(z).get(field));
          if (!now.some((m) => sameModel(m, from))) {
            state = "skipped";
            why = now.some((m) => sameModel(m, to)) ? "Already renamed" : "Zoho no longer lists this model on it";
          } else {
            const next = renameInList(now, from, to);
            const value = next.join("; ");
            let r = await renameZoho.put(it.itemId, { custom_fields: [{ api_name: field, value }] });
            const msgOf = (x) => (x && (x.message || (x.error && (x.error.message || x.error)))) || "";
            // Zoho's per-minute limit: wait and try once more
            if (!(r && r.code === 0) && /too many|rate limit|exceed/i.test(String(msgOf(r)))) { await renameZoho.wait(60000); r = await renameZoho.put(it.itemId, { custom_fields: [{ api_name: field, value }] }); }
            if (!r || r.code !== 0 || !r.item) { state = "failed"; why = `Zoho: ${msgOf(r) || "did not update the item"}`; } else if (str(cfOf(r.item).get(field)) !== value) {
              state = "failed"; why = "Zoho did not keep the new name";
            } else {
              await db.collection(ITEMS).updateOne({ itemId: it.itemId }, { $set: { compatibleModels: next } });
              set = { from: now.join("; "), to: value };
            }
          }
        }
      } catch (e) {
        state = "failed";
        why = (e && e.message) || "Failed";
      }
      const inc = state === "done" ? { done: 1 } : state === "skipped" ? { skipped: 1 } : { failed: 1 };
      await col.updateOne({ _id: job._id }, { $set: { [`items.${i}.state`]: state, [`items.${i}.why`]: why, ...Object.fromEntries(Object.entries(set).map(([k, v]) => [`items.${i}.${k}`, v])) }, $inc: inc });
      if (i < job.items.length - 1) await renameZoho.wait(RENAME_GAP_MS);
    }
    // this page's own records follow: the model's record, what was made for it, open drafts
    const keys = brandKeysOf(brand);
    const followed = { listing: 0, created: 0, drafts: 0 };
    const docs = keys.length ? await db.collection(MODELS).find({ brand: { $in: keys } }, { projection: { compatibleModel: 1, created: 1 } }).toArray() : [];
    for (const d of docs) {
      const set = {};
      if (sameModel(d.compatibleModel, from)) { set.compatibleModel = to; followed.listing++; }
      let touched = false;
      const created = (d.created || []).map((c) => {
        const list = c.compatibleModels || (c.compatibleModel ? [c.compatibleModel] : []);
        if (!list.some((m) => sameModel(m, from))) return c;
        touched = true;
        followed.created++;
        const next = renameInList(list, from, to);
        return { ...c, compatibleModels: next, ...(c.compatibleModel !== undefined ? { compatibleModel: next.join("; ") } : {}) };
      });
      if (touched) set.created = created;
      if (Object.keys(set).length) await db.collection(MODELS).updateOne({ _id: d._id }, { $set: { ...set, updatedAt: new Date() } });
    }
    const rx = new RegExp(`^\\s*${escapeRx(from)}\\s*$`, "i");
    for (const d of await db.collection(DRAFTS).find({ status: "draft", compatibleModels: rx }, { projection: { compatibleModels: 1 } }).toArray()) {
      await db.collection(DRAFTS).updateOne({ _id: d._id }, { $set: { compatibleModels: renameInList(d.compatibleModels || [], from, to), updatedAt: new Date() } });
      followed.drafts++;
    }
    await col.updateOne({ _id: job._id }, { $set: { status: "done", finishedAt: new Date(), followed } });
  } catch (e) {
    await col.updateOne({ _id: job._id }, { $set: { status: "stopped", error: (e && e.message) || "Failed", finishedAt: new Date() } }).catch(() => {});
  } finally {
    renameRunning = null;
    dropCatalog();
  }
}

// ── GET /new-products ────────────────────────────────────────────────
// Every configured brand's models (the page's Brand › Series › Model tree),
// or one brand with ?brand=. Each row: the items found per needed part
// (`have`) and the needed parts with none (`missing`).
router.get("/", VIEW, async (req, res, next) => {
  try {
    const db = await connectToDatabase();
    const asked = str(req.query.brand);
    const brandList = BRANDS[asked] ? [asked] : Object.keys(BRANDS);
    const rows = [];
    // the series to pick from per brand (Add Model): the page's own, then —
    // for a brand without a series rule — Zoho's Device Series of its parts
    // (one query each — the database is a round trip away; 2026-10-19)
    const seriesOptions = Object.fromEntries(Object.keys(BRANDS).map((b) => [b, []]));
    const own = await db.collection(MODELS).aggregate([
      { $match: { active: { $ne: false }, series: { $nin: [null, ""] } } },
      { $group: { _id: { b: "$brand", s: "$series" }, o: { $min: "$seriesOrder" } } },
      { $sort: { o: 1, "_id.s": 1 } },
    ]).toArray();
    for (const x of own) if (seriesOptions[x._id.b]) seriesOptions[x._id.b].push(x._id.s);
    const zohoSeries = await db.collection(ITEMS).aggregate([
      { $match: { active: { $ne: false }, scope: "parts", deviceSeries: { $nin: [null, ""] } } },
      { $group: { _id: { b: "$deviceBrand", s: "$deviceSeries" }, n: { $sum: 1 } } },
    ]).toArray();
    for (const brand of Object.keys(BRANDS).filter((b) => !BRANDS[b].series)) {
      const counts = new Map();
      for (const x of zohoSeries) {
        if (String(x._id.b).toLowerCase() !== BRANDS[brand].deviceBrand.toLowerCase()) continue;
        // an item filed under several ("S Series; Note Series") counts for each
        for (const s of String(x._id.s).split(";").map((y) => y.trim()).filter(Boolean)) {
          if (BRANDS[brand].onlySeries && !BRANDS[brand].onlySeries.includes(s)) continue;
          counts.set(s, (counts.get(s) || 0) + x.n);
        }
      }
      const zoho = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([s]) => s);
      seriesOptions[brand] = [...new Set([...seriesOptions[brand], ...zoho])];
    }
    const allModels = await db.collection(MODELS).find({ brand: { $in: brandList }, active: { $ne: false } }).sort({ seriesOrder: 1, series: 1, sortKey: 1, model: 1 }).toArray();
    // the register's items of every brand with models, in one query (a brand
    // with no models yet has nothing to read)
    const itemsOf = await brandsItems(db, brandList.filter((b) => allModels.some((m) => m.brand === b)));
    for (const brand of brandList) {
      const models = allModels.filter((m) => m.brand === brand);
      if (!models.length) continue;
      const index = await registerIndex(db, brand, itemsOf.get(brand));
      const cfg = BRANDS[brand];
      for (const m of models) {
        const have = coverage(m, index);
        const missing = cfg.parts.filter((p) => !(have[p.key] || []).length).map((p) => p.key);
        // the create dialog's default item name per part (no Zoho call — the
        // dialog opens straight away; only the SKU is fetched separately)
        const defaultNames = Object.fromEntries(cfg.parts.map((p) => [p.key, p.name(m)]));
        // any other product: the name's start, the rest typed
        defaultNames[OTHER] = `${cfg.namePrefix(m)} `;
        // a brand with a series rule (Motorola) works it out; the others use the model's own series
        const deviceSeries = cfg.series ? seriesFor(cfg, [m.compatibleModel || cfg.compatibleModel(m)]) : str(m.series);
        // the model in an item name — first in the name ("Samsung Galaxy S24
        // (S921)") and after a " / " ("S24 Plus (S926)"): the dialogs put the
        // Compatible Model list into the name with these (2026-10-20)
        const nameModel = { full: cfg.namePrefix(m).replace(/\s*Compatible$/i, "").trim(), short: withCodes(m) };
        rows.push({ ...m, _id: String(m._id), have, missing, defaultNames, deviceSeries, nameModel });
      }
    }
    return res.json({
      success: true,
      brand: brandList.length === 1 ? brandList[0] : "",
      brands: Object.keys(BRANDS).map((b) => ({
        value: b,
        label: BRANDS[b].label,
        deviceBrand: BRANDS[b].deviceBrand,
        onlySeries: BRANDS[b].onlySeries || null,
        // the Add Model dialog: the series to pick from, field hints, the
        // brand's own words (dropped from a model name) and how a new store
        // category's name starts
        series: seriesOptions[b] || [],
        modelHint: BRANDS[b].modelHint || "",
        codesHint: BRANDS[b].codesHint || "",
        words: BRANDS[b].words || [],
        categoryPrefix: BRANDS[b].categoryPrefix || "",
        // how an item name starts before a model not on the page ("MOTO", "Samsung Galaxy", "" for Apple)
        nameLead: BRANDS[b].namePrefix({ brand: b, model: "", codes: [] }).replace(/\s*Compatible$/i, "").trim(),
        parts: BRANDS[b].parts.map((p) => ({
          key: p.key, label: p.label, classification: p.classification, subClassification: p.subClassification,
          // which formula prices it (a "Service Pack" quality switches the dialog to that one)
          priceFamily: priceRuleFamily({ classification: p.classification, subClassification: p.subClassification }),
        })),
      })),
      qualities: await qualityOptions(db),
      // the qualities each classification comes in (iMobile Listing → Qualities); none = every one
      qualitiesByClass: await qualitiesByClassification(db),
      // any other product: Zoho's classifications with their subs, and which price formula each takes
      classifications: await classificationOptions(db),
      priceFamilies: Object.fromEntries(ZOHO_CLASSIFICATIONS.map((c) => [c, priceRuleFamily({ classification: c })])),
      placeholderRate: PLACEHOLDER_RATE,
      priceFormulas: PRICE_FORMULAS,
      rows,
      // the open drafts, newest first (each opens in the create dialog)
      drafts: (await db.collection(DRAFTS).find({ status: "draft", $or: [{ brand: { $in: brandList } }, { modelId: null }] }).sort({ updatedAt: -1 }).toArray()).map(draftBrief),
      summary: { models: rows.length, complete: rows.filter((r) => !r.missing.length).length, missingCells: rows.reduce((t, r) => t + r.missing.length, 0) },
    });
  } catch (error) {
    next(error);
  }
});

// ── GET /new-products/edit-context?brand= ────────────────────────────
// What the product dialog needs around an item, without the whole page
// (Listing → New Products opens it, 2026-10-21; GET / takes seconds — it
// works out every model's parts): the brands' naming facts, the brand's
// models (their names in an item name, Compatible Model, other names, store
// category), the qualities, classifications and price formulas. `brand` = a
// page brand or a Device Brand ("Motorola"); none / unknown → no models.
router.get("/edit-context", CREATE, async (req, res, next) => {
  try {
    const asked = str(req.query.brand).toLowerCase();
    const exact = Object.keys(BRANDS).find((b) => b.toLowerCase() === asked);
    // a Device Brand several brands share (Other: ASUS, Vivo, …) reads all their models
    const keys = exact ? [exact] : brandKeysOf(asked);
    const brand = keys[0] || "";
    const db = await connectToDatabase();
    const [models, qualities, byClass, classifications] = await Promise.all([
      keys.length
        ? db.collection(MODELS).find(
          { brand: { $in: keys }, active: { $ne: false } },
          { projection: { brand: 1, series: 1, model: 1, compatibleModel: 1, codes: 1, aliases: 1, categoryId: 1, categoryName: 1, categoryPath: 1 } },
        ).sort({ seriesOrder: 1, series: 1, sortKey: 1, model: 1 }).toArray()
        : [],
      qualityOptions(db),
      qualitiesByClassification(db),
      classificationOptions(db),
    ]);
    return res.json({
      success: true,
      brand,
      brands: Object.keys(BRANDS).map((b) => ({
        value: b,
        deviceBrand: BRANDS[b].deviceBrand,
        onlySeries: BRANDS[b].onlySeries || null,
        words: BRANDS[b].words || [],
        nameLead: BRANDS[b].namePrefix({ brand: b, model: "", codes: [] }).replace(/\s*Compatible$/i, "").trim(),
      })),
      // as GET / sends them (nameModel = the model in an item name)
      rows: models.map((m) => ({ ...m, _id: String(m._id), nameModel: { full: BRANDS[m.brand].namePrefix(m).replace(/\s*Compatible$/i, "").trim(), short: withCodes(m) } })),
      qualities,
      qualitiesByClass: byClass,
      classifications,
      priceFamilies: Object.fromEntries(ZOHO_CLASSIFICATIONS.map((c) => [c, priceRuleFamily({ classification: c })])),
      priceFormulas: PRICE_FORMULAS,
    });
  } catch (error) {
    next(error);
  }
});

// ── GET /new-products/models/:id/items ───────────────────────────────
// Every register item filed under the model (its name, Compatible Model or
// an alias — any classification), plus the ones created from this page that
// the register hasn't picked up yet. `part` marks the brand's needed parts
// (Screen / Battery / Charging Port); `missing` lists the needed parts with
// no item at all.
router.get("/models/:id/items", VIEW, async (req, res, next) => {
  try {
    const _id = oid(req.params.id);
    if (!_id) return bad(res, "invalid id");
    const db = await connectToDatabase();
    const model = await db.collection(MODELS).findOne({ _id });
    if (!model) return res.status(404).json({ success: false, message: "Model not found" });
    const cfg = BRANDS[model.brand];
    if (!cfg) return bad(res, "Unknown brand");
    const keys = new Set(modelKeysOf(model));
    const seen = new Map();
    for (const it of await brandItems(db, model.brand)) {
      if (!(it.compatibleModels || []).some((m) => keys.has(modelKey(m)))) continue;
      const part = partOf(cfg, it);
      seen.set(String(it.itemId), {
        itemId: it.itemId,
        sku: it.sku || "",
        name: it.name || "",
        classification: it.classification || "",
        subClassification: it.subClassification || "",
        quality: it.quality || "",
        archived: !!it.archived,
        scope: it.scope || "",
        available: it.metrics ? it.metrics.available : null,
        imageUrl: imageUrlFromId(it.imageId),
        compatibleModels: it.compatibleModels || [],
        part: part ? part.key : null,
      });
    }
    for (const c of model.created || []) {
      if (seen.has(String(c.itemId))) { seen.get(String(c.itemId)).createdHere = true; continue; }
      const part = createdPart(cfg, c);
      const other = c.part === OTHER;
      seen.set(String(c.itemId), {
        itemId: c.itemId, sku: c.sku, name: c.name, quality: c.quality || "",
        // a needed part's, or the one picked for any other product
        classification: other || !part ? c.classification || "" : part.classification,
        subClassification: other || !part ? c.subClassification || "" : part.subClassification,
        archived: false, scope: "parts", available: null, imageUrl: imageUrlFromId(c.imageId),
        compatibleModels: c.compatibleModels || [c.compatibleModel].filter(Boolean),
        part: part ? part.key : null, createdHere: true,
      });
    }
    const withVariants = await db.collection(MODELS).find({ brand: model.brand, "created.groupId": { $exists: true } }, { projection: { created: 1 } }).toArray();
    oneRowPerProduct(withVariants.flatMap((m) => m.created || []), seen);
    const items = [...seen.values()];
    const missing = cfg.parts.filter((p) => !items.some((i) => i.part === p.key)).map((p) => p.key);
    return res.json({ success: true, model: { ...model, _id: String(model._id) }, items, missing });
  } catch (error) {
    next(error);
  }
});

// ── GET /new-products/search?q= ──────────────────────────────────────
// The Listing page's search box (user 2026-12-23: the page laid out like the
// Listing Widget, "Search part, SKU or model"): the register items the page
// shows (every Device Brand since 2026-12-23, active, not TE) whose name or Compatible Models hold
// every word at a word's start — one with a number not running on into more
// digits, so "13" is not "130" and "a18" not "A1893" — or, for a single word,
// whose SKU starts with it. Exact SKU first, then SKU starts, then by name;
// up to 60. The models are found on the page itself.
const escapeRx = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordRx = (w) => new RegExp(`(^|[^a-z0-9])${escapeRx(w)}${/\d/.test(w) ? "(?![0-9])" : ""}`, "i");
const SEARCH_MAX = 60;
router.get("/search", VIEW, async (req, res, next) => {
  try {
    const q = str(req.query.q).replace(/\s+/g, " ").slice(0, 100);
    if (q.length < 2) return res.json({ success: true, q, items: [], more: false });
    const words = q.split(" ").filter(Boolean).slice(0, 8);
    const base = { deviceBrand: { $nin: [null, ""] }, active: { $ne: false }, scope: { $ne: TE_SCOPE } };
    const or = [{ $and: words.map((w) => ({ $or: [{ name: wordRx(w) }, { compatibleModels: wordRx(w) }] })) }];
    if (words.length === 1) or.push({ sku: new RegExp(`^${escapeRx(q)}`, "i") });
    const db = await connectToDatabase();
    const rows = await db.collection(ITEMS).find({ ...base, $or: or }, {
      projection: { _id: 0, itemId: 1, sku: 1, name: 1, classification: 1, subClassification: 1, quality: 1, compatibleModels: 1, archived: 1, imageId: 1, deviceBrand: 1, "metrics.available": 1 },
    }).limit(400).toArray();
    const lq = q.toLowerCase();
    const rank = (r) => (String(r.sku).toLowerCase() === lq ? 0 : String(r.sku).toLowerCase().startsWith(lq) ? 1 : 2);
    rows.sort((a, b) => rank(a) - rank(b) || String(a.name).localeCompare(String(b.name), "en", { numeric: true }));
    const items = rows.slice(0, SEARCH_MAX).map((it) => {
      // the Device Brand as the catalogue has it (the page links the part to its models)
      return {
        itemId: it.itemId, sku: it.sku || "", name: it.name || "", brand: str(it.deviceBrand),
        classification: it.classification || "", subClassification: it.subClassification || "", quality: it.quality || "",
        archived: !!it.archived, available: it.metrics ? it.metrics.available : null, imageUrl: imageUrlFromId(it.imageId),
        compatibleModels: it.compatibleModels || [], part: null, group: (sideGroupOf(it) || {}).key || "",
      };
    });
    return res.json({ success: true, q, items, more: rows.length > SEARCH_MAX });
  } catch (error) {
    next(error);
  }
});

// A model from a request body — brand must be configured.
function modelFromBody(b, existing) {
  const brand = str(b.brand) || (existing && existing.brand);
  if (!BRANDS[brand]) return { error: "Unknown brand" };
  let model = str(b.model !== undefined ? b.model : existing && existing.model);
  // the other brands keep the model without their own words ("Samsung Galaxy Z Fold 8" → "Z Fold 8"); Motorola's are "Moto G96"
  if (BRANDS[brand].stripModel) model = stripWords(model, BRANDS[brand].words);
  if (!model) return { error: "Model is required" };
  const doc = {
    brand,
    series: str(b.series !== undefined ? b.series : existing && existing.series),
    model,
    codes: b.codes !== undefined ? list(b.codes) : (existing && existing.codes) || [],
    aliases: b.aliases !== undefined ? list(b.aliases) : (existing && existing.aliases) || [],
    note: str(b.note !== undefined ? b.note : existing && existing.note),
  };
  // The Compatible Model is no longer typed (Add Model, 2026-10-19): it is the
  // brand's rule — worked out again when the model or its codes change, unless
  // the record carries one of its own (Skyline's seeded wording).
  const auto = existing && existing.compatibleModel === BRANDS[brand].compatibleModel(existing);
  const kept = b.compatibleModel !== undefined ? b.compatibleModel : existing && !auto ? existing.compatibleModel : "";
  doc.compatibleModel = str(kept) || BRANDS[brand].compatibleModel(doc);
  return { doc };
}

// ── POST /new-products/models ────────────────────────────────────────
router.post("/models", CREATE, async (req, res, next) => {
  try {
    const { doc, error } = modelFromBody(req.body || {});
    if (error) return bad(res, error);
    const db = await connectToDatabase();
    // already listed: the same name once brand words, 4G/5G, case and punctuation
    // are set aside — unless both carry model codes and none are shared: the
    // A15 4G (A155) and A15 5G (A156) are two phones with their own parts
    // (2026-10-20, Samsung's selling models brought in) — or the two names
    // each say a different network: "A3X 5G" next to "A3X 4G" (2026-12-08).
    // "A15" against "A15 5G" is still the same phone.
    const key = modelKey(doc.model);
    const codesOf = (m) => (m.codes || []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
    const mine = codesOf(doc);
    const listed = await db.collection(MODELS).find({ brand: doc.brand, active: { $ne: false } }, { projection: { model: 1, codes: 1 } }).toArray();
    const dup = listed.find((m) => {
      if (modelKey(m.model) !== key) return false;
      if (otherNetwork(m.model, doc.model)) return false;
      const theirs = codesOf(m);
      return !mine.length || !theirs.length || theirs.some((c) => mine.includes(c));
    });
    if (dup) return bad(res, `${doc.brand} ${dup.model} is already listed`);
    // its store category, when one is picked already
    let link = {};
    if (req.body && req.body.categoryId !== undefined) {
      const c = await categoryLink(req.body.categoryId);
      if (c.error) return res.status(c.status).json({ success: false, message: c.error });
      link = c.link;
    }
    const now = new Date();
    const full = { ...doc, ...link, source: "added on the page", active: true, created: [], createdAt: now, createdBy: actor(req), updatedAt: now };
    const r = await db.collection(MODELS).insertOne(full);
    return res.json({ success: true, model: { ...full, _id: String(r.insertedId) } });
  } catch (error) {
    next(error);
  }
});

// ── GET /new-products/model-options?brand=&series= ───────────────────
// The Add Model dialog's Model list (user ask 2026-10-19): the models Zoho
// already has parts for in the brand + series — each Compatible Model value
// of the register's parts — less the ones on this page already. Each comes
// with the model name and codes the page keeps ("Galaxy Z Fold 8 (F971)" →
// "Z Fold 8" + F971), the Compatible Model itself (sent back on add, so the
// existing parts count at once), how many parts it has, which of the needed
// ones, and the store category most of them are filed under in Zoho (the
// dialog links the model there by default — linking never moves a part).
const MODEL_CODE = /\s*\(([A-Z]{1,3}\d{3,4}[A-Z]?)\)\s*$/i; // "(F971)", "(G850)" — not "(2022)" or "(44mm)"
// a brand's parts from the register (what the Model list reads), kept a minute
const PARTS_TTL = 60 * 1000;
const partsCache = new Map(); // deviceBrand → { at, items }
async function brandParts(db, cfg) {
  const hit = partsCache.get(cfg.deviceBrand);
  if (hit && Date.now() - hit.at < PARTS_TTL) return hit.items;
  const items = await db.collection(ITEMS).find(
    { deviceBrand: new RegExp(`^${cfg.deviceBrand}$`, "i"), active: { $ne: false }, scope: "parts" },
    { projection: { _id: 0, classification: 1, subClassification: 1, compatibleModels: 1, deviceSeries: 1, zohoCategoryId: 1, zohoCategory: 1 } },
  ).toArray();
  partsCache.set(cfg.deviceBrand, { at: Date.now(), items });
  return items;
}
function optionFromCompatibleModel(cfg, cm) {
  if (!cfg.stripModel) return { model: str(cm).replace(new RegExp(`^${cfg.deviceBrand}\\s+`, "i"), ""), codes: [] };
  const s = stripWords(cm, cfg.words);
  const code = s.match(MODEL_CODE);
  return code ? { model: s.replace(MODEL_CODE, "").trim(), codes: [code[1].toUpperCase()] } : { model: s, codes: [] };
}
router.get("/model-options", CREATE, async (req, res, next) => {
  try {
    const brand = str(req.query.brand);
    const series = str(req.query.series);
    const cfg = BRANDS[brand];
    if (!cfg) return bad(res, "Unknown brand");
    if (!series) return res.json({ success: true, options: [] });
    const db = await connectToDatabase();
    const onPage = await db.collection(MODELS).find({ brand, active: { $ne: false } }, { projection: { model: 1, compatibleModel: 1, aliases: 1 } }).toArray();
    // key → the names on the page with it; a phone is on the page already
    // unless every one of them says another network than it does (4G / 5G)
    const listedNames = new Map();
    for (const m of onPage) {
      for (const n of [m.model, m.compatibleModel, ...(m.aliases || [])]) {
        const k = modelKey(n);
        if (k) listedNames.set(k, [...(listedNames.get(k) || []), n]);
      }
    }
    const isListed = (name, key) => (listedNames.get(key) || []).some((n) => !otherNetwork(n, name));
    // the Zoho Device Series the page's series stands for: itself, or
    // (Motorola) the rule's series of the page's models in it ("G" → "Moto G Series")
    let zohoSeries = [series];
    if (cfg.series) {
      const mine = await db.collection(MODELS).find({ brand, series, active: { $ne: false } }, { projection: { model: 1, compatibleModel: 1 } }).toArray();
      zohoSeries = [...new Set(mine.map((m) => cfg.series(m.compatibleModel || cfg.compatibleModel(m))).filter(Boolean))];
      if (!zohoSeries.length) zohoSeries = [cfg.series(`${cfg.deviceBrand} ${series}`) || series];
    }
    // every part of the brand: a part that fits several phones carries one
    // Device Series, so a phone's own series is the one most of its parts
    // carry (an "A72" on an "S Series" part is still an A Series phone).
    // Kept a minute, for picking one series after another in the dialog.
    const items = await brandParts(db, cfg);
    // one option per phone: Zoho's spellings of the same model ("Pixel 10a" /
    // "Pixel 10A", "Moto G57" / "Moto G57 5G") are one, as the page counts
    // them — shown with the spelling most of its parts use
    const byKey = new Map();
    for (const it of items) {
      const itemSeries = String(it.deviceSeries || "").split(";").map((x) => x.trim()).filter(Boolean);
      const part = partOf(cfg, it);
      for (const cm of it.compatibleModels || []) {
        const name = str(cm);
        const key = modelKey(name);
        if (!name || !key || isListed(name, key)) continue;
        const o = byKey.get(key) || { spellings: new Map(), series: new Map(), categories: new Map(), items: 0, have: [] };
        o.spellings.set(name, (o.spellings.get(name) || 0) + 1);
        for (const s of itemSeries) o.series.set(s, (o.series.get(s) || 0) + 1);
        // the store category its parts are filed under in Zoho
        if (it.zohoCategoryId) {
          const c = o.categories.get(String(it.zohoCategoryId)) || { id: String(it.zohoCategoryId), name: it.zohoCategory || "", n: 0 };
          c.n++;
          o.categories.set(c.id, c);
        }
        o.items++;
        if (part && !o.have.includes(part.key)) o.have.push(part.key);
        byKey.set(key, o);
      }
    }
    const wanted = new Set(zohoSeries.map((s) => s.toLowerCase()));
    // the brand's series by the name they start ("A Series" → "A95 5G", "Reno Series" → "Reno 13", "Tab Series" → "Tab S9"), longest first
    const stems = [...new Set(items.flatMap((it) => String(it.deviceSeries || "").split(";").map((x) => x.trim())).filter(Boolean))]
      .map((s) => ({ series: s, stem: s.replace(/\s*series$/i, "").trim().toLowerCase() }))
      .filter((x) => x.stem)
      .sort((a, b) => b.stem.length - a.stem.length);
    const byName = (model) => {
      const m = String(model || "").toLowerCase();
      const hit = stems.find((x) => m.startsWith(x.stem) && /^[\s\d]/.test(m.slice(x.stem.length)));
      return hit ? hit.series : "";
    };
    const inSeries = (o, name) => {
      // Motorola: the model's own series by the rule
      if (cfg.series) return zohoSeries.includes(cfg.series(name));
      // the name says it ("A95 5G" is an A Series phone, whatever one stray part carries)
      const named = byName(optionFromCompatibleModel(cfg, name).model);
      if (named) return wanted.has(named.toLowerCase());
      // else the series most of its parts carry — a tie ("S Series; Note Series" parts only) lists it under each
      const most = Math.max(0, ...o.series.values());
      return most > 0 && [...o.series.entries()].some(([s, n]) => n === most && wanted.has(s.toLowerCase()));
    };
    const options = [...byKey.values()].filter((o) => inSeries(o, [...o.spellings.keys()][0])).map((o) => {
      const compatibleModel = [...o.spellings.entries()].sort((a, b) => b[1] - a[1])[0][0];
      // the store category most of its parts are in (the dialog links the model there by default)
      const top = [...o.categories.values()].sort((a, b) => b.n - a.n)[0] || null;
      const category = top ? { id: top.id, name: top.name, parts: top.n } : null;
      return { compatibleModel, ...optionFromCompatibleModel(cfg, compatibleModel), items: o.items, have: o.have, category };
    });
    // newest first: by the model's number ("S26 Ultra" 26, "iPhone SE 3 (2022)" 3; none — "iPhone XS" — last), then by name
    const numberOf = (m) => { const x = String(m).replace(/\([^)]*\)/g, " ").match(/\d+(\.\d+)?/); return x ? Number(x[0]) : -1; };
    options.sort((a, b) => numberOf(b.model) - numberOf(a.model) || b.model.localeCompare(a.model, undefined, { numeric: true, sensitivity: "base" }));
    return res.json({ success: true, options });
  } catch (error) {
    next(error);
  }
});

// ── PUT /new-products/models/:id ─────────────────────────────────────
router.put("/models/:id", CREATE, async (req, res, next) => {
  try {
    const _id = oid(req.params.id);
    if (!_id) return bad(res, "invalid id");
    const db = await connectToDatabase();
    const existing = await db.collection(MODELS).findOne({ _id });
    if (!existing) return res.status(404).json({ success: false, message: "Model not found" });
    const b = req.body || {};
    const set = { updatedAt: new Date(), updatedBy: actor(req) };
    if (b.active !== undefined) set.active = !!b.active;
    if (["model", "series", "codes", "aliases", "note", "compatibleModel"].some((k) => b[k] !== undefined)) {
      const { doc, error } = modelFromBody(b, existing);
      if (error) return bad(res, error);
      Object.assign(set, doc);
    }
    // link the model to a store category ("" unlinks it)
    if (b.categoryId !== undefined) {
      const c = await categoryLink(b.categoryId);
      if (c.error) return res.status(c.status).json({ success: false, message: c.error });
      Object.assign(set, c.link);
    }
    await db.collection(MODELS).updateOne({ _id }, { $set: set });
    return res.json({ success: true, model: { _id: String(_id), ...set } });
  } catch (error) {
    next(error);
  }
});

// ── the next free parts SKU (utils/zohoNewItem nextFreeSku) ──────────

router.get("/next-sku", SKU, async (req, res, next) => {
  try {
    const db = await connectToDatabase();
    await refreshToken();
    return res.json({ success: true, sku: await nextFreeSku(db) });
  } catch (error) {
    next(error);
  }
});

// The store categories (Zoho Commerce — the same tree Inventory files items
// under), for the create dialog's Category picker. The Categories page's
// minute cache.
router.get("/categories", CREATE, async (req, res) => {
  try {
    const categories = await loadCategories(req.query.refresh === "1");
    return res.json({ success: true, categories });
  } catch (e) {
    console.error("New Products categories error:", e.message);
    return res.status(502).json({ success: false, message: "Could not read the categories from Zoho Commerce" });
  }
});

// A model's store category (user ask 2026-10-16: linked, not matched by
// name) — every item created for the model is filed there. The name and the
// path are kept with the link so the page shows them without asking Zoho.
// { link } ({ categoryId, categoryName, categoryPath }; all null = unlinked)
// or { error, status }.
async function categoryLink(id) {
  const categoryId = str(id);
  if (!categoryId) return { link: { categoryId: null, categoryName: null, categoryPath: null } };
  if (!/^\d{1,30}$/.test(categoryId)) return { error: "Bad category", status: 400 };
  const { category, error, status } = await findCategory(categoryId);
  if (error) return { error, status };
  const byId = new Map((await loadCategories()).map((c) => [c.id, c]));
  const names = [];
  for (let c = category, n = 0; c && n < 12; c = byId.get(c.parentId), n++) names.unshift(c.name);
  return { link: { categoryId: category.id, categoryName: category.name, categoryPath: names.join(" › ") } };
}

// ── An existing item: read it, change it (user 2026-10-20) ──────────
// "a dialog like Create in Zoho Inventory that shows the product detail and
// can update the item". Opened from a model's part cards. Read live from
// Zoho (one call); a save sends Zoho only the fields that differ from what
// Zoho has, in ONE item update, then mirrors them into the register (and the
// page's own `created` records) so the page shows them at once. The selling
// price needs the Price Monitoring right (zoho:stock:edit) — the price lists
// and the cost go through Price Monitoring's own route from the dialog. SKU,
// Device Brand and the photos already on the item are shown, not changed;
// new photos can be added. Every save is logged (imb_spp_item_edits).
const ITEM_EDITS = "imb_spp_item_edits";
const PRICE_EDIT = "zoho:stock:edit";
const canPrice = (req) => hasPermission((req.user && req.user.permissions) || [], PRICE_EDIT);
const cfOf = (item) => new Map((item.custom_fields || []).map((c) => [c.api_name, str(c.value)]));
const splitList = (v) => str(v).split(/\s*;\s*/).filter(Boolean);
// The item from Zoho: the item, null when Zoho says there is none, or a
// thrown "unreachable" (no token, network) — told apart so a Zoho outage
// doesn't read as a missing item.
async function readZohoItem(itemId) {
  const r = await handleZohoInventoryRequest(`${ZOHO}/items/${encodeURIComponent(itemId)}?organization_id=${ORG}`);
  if (r && r.item) return r.item;
  if (r && r.code !== undefined && r.code !== 0) return null;
  throw Object.assign(new Error("Zoho can't be reached right now — try again in a minute"), { unreachable: true });
}
const unreachable = (res, e) => res.status(502).json({ success: false, message: e.message });
// The Compatible Model list as sent: trimmed, single spaces, no repeats
// (any case), no ";" (the field's separator). { models } or { error }.
function cleanModels(raw) {
  if (!Array.isArray(raw)) return { error: "compatibleModels must be a list" };
  const models = [];
  const seen = new Set();
  for (const x of raw) {
    const m = str(x).replace(/\s+/g, " ");
    if (!m) continue;
    if (m.includes(";")) return { error: `"${m}" can't contain ;` };
    if (m.length > 80) return { error: `"${m.slice(0, 30)}…" is too long (80 characters at most)` };
    if (!seen.has(m.toLowerCase())) { seen.add(m.toLowerCase()); models.push(m); }
  }
  if (models.length > 40) return { error: "Up to 40 models" };
  return { models };
}
// The item's Device Series for a new Compatible Model list. Motorola: the
// brand's rule. The others: the page's own series of the models listed, in
// the list's order — when one isn't on the page its series isn't known, so
// the current ones are kept and the page's added. The same series in another
// order keep Zoho's text.
async function seriesForList(db, deviceBrand, models, current) {
  let out = current;
  const keys = brandKeysOf(deviceBrand);
  if (!keys.length || !models.length) return current;
  const cfg = BRANDS[keys[0]];
  if (cfg.series) {
    out = seriesFor(cfg, models) || current;
  } else {
    // Other's brands (ASUS, Vivo, …) share the Device Brand: all their models
    const onPage = await db.collection(MODELS).find({ brand: { $in: keys }, active: { $ne: false } }, { projection: { model: 1, compatibleModel: 1, aliases: 1, series: 1 } }).toArray();
    const seriesOf = models.map((x) => { const k = modelKey(x); const m = onPage.find((p) => modelKeysOf(p).includes(k)); return m ? str(m.series) : null; });
    const known = seriesOf.filter(Boolean);
    const keep = seriesOf.includes(null) ? splitList(current) : [];
    if (known.length) out = [...new Set([...keep, ...known])].join("; ");
  }
  const set = (v) => [...new Set(splitList(v))].sort().join("|");
  return set(out) === set(current) ? current : out;
}

// ── GET /new-products/items/:itemId ──────────────────────────────────
// The item as Zoho has it now: name, SKU, classification, quality, store
// category, Device Brand / Series, Compatible Models, its photos (main one
// first) and — with the Price Monitoring right — its selling price.
router.get("/items/:itemId", CREATE, async (req, res, next) => {
  try {
    const itemId = str(req.params.itemId);
    if (!/^\d{6,25}$/.test(itemId)) return bad(res, "Bad item");
    let item;
    try { item = await readZohoItem(itemId); } catch (e) { if (e.unreachable) return unreachable(res, e); throw e; }
    if (!item) return res.status(404).json({ success: false, message: "Zoho has no such item" });
    const cf = cfOf(item);
    // the photos in Zoho's order — the first is the item's image (Zoho's
    // image_name follows it; the dialog reorders them, 2026-10-20)
    const photos = (item.documents || [])
      .filter((d) => d && d.document_id)
      .map((d) => ({ id: String(d.document_id), name: d.file_name || "", url: imageUrlFromId(String(d.document_id)), order: Number(d.attachment_order) || 0 }))
      .sort((a, b) => a.order - b.order)
      .map((p, i) => ({ ...p, main: i === 0 }));
    const out = {
      itemId,
      name: item.name || "",
      sku: item.sku || "",
      status: item.status || "",
      classification: cf.get("cf_tags") || "",
      subClassification: cf.get("cf_sub_classification") || "",
      quality: cf.get("cf_quality") || "",
      deviceBrand: cf.get("cf_device_brand") || "",
      deviceSeries: cf.get("cf_device_series") || "",
      compatibleModels: splitList(cf.get("cf_compatible_model")),
      categoryId: item.category_id ? String(item.category_id) : "",
      categoryName: item.category_name || "",
      photos,
      // its product's variants (Add variant, 2026-10-30) — null when Zoho can't say
      variants: await variantsOf(item).catch(() => null),
    };
    if (canPrice(req)) out.rate = item.rate == null ? null : Number(item.rate);
    return res.json({ success: true, item: out, canPrice: canPrice(req) });
  } catch (error) {
    next(error);
  }
});

// ── an existing product's variants (user 2026-10-30) ─────────────────
// Every Zoho item sits in a group — its store product; a single item's
// group has no attribute yet (tested on VARTEST2, 2026-10-30: the group then
// takes the attribute, the item an option, and new items join it — the item
// keeps its id, SKU, stock and store page). The attribute is "Option", as
// for a product made with variants (createZohoGroup).
const VARIANT_ATTRIBUTE = "Option";
// the Zoho fields a new variant copies from the item it is added from
const VARIANT_FIELDS = ["cf_tags", "cf_sub_classification", "cf_device_brand", "cf_device_series", "cf_compatible_model", "cf_quality"];
// The SKU a product's variants build on: the item's own, less its "-<variant>".
const variantBaseSku = (sku, variant) => (variant && str(sku).endsWith(`-${variant}`) ? str(sku).slice(0, -(variant.length + 1)) : str(sku));
// The name they build on: the item's own, less its " [<variant>]".
const variantBaseName = (name, variant) => (variant && str(name).endsWith(` [${variant}]`) ? str(name).slice(0, -(variant.length + 3)) : str(name));
async function readGroup(groupId) {
  const r = await handleZohoInventoryRequest(`${ZOHO}/itemgroups/${encodeURIComponent(groupId)}?organization_id=${ORG}`);
  return (r && r.item_group) || null;
}

// ── a product with variants renamed (user 2026-12-22, SKU 22683) ─────
// "when updating the item name, need to apply to all variants under this
// product". The name typed is the PRODUCT's: every variant takes it with its
// own ending — " [Black]" (made here) or "-Black" (Zoho's own, e.g. after the
// product was renamed in Zoho). A variant with neither takes the ending most
// of its siblings have, else " [<variant>]".
const variantSuffixOf = (name, variant) => {
  const n = str(name);
  const v = str(variant);
  if (!v) return "";
  if (n.endsWith(` [${v}]`)) return ` [${v}]`;
  if (n.endsWith(`-${v}`)) return `-${v}`;
  return null;
};
// items: [{ itemId, sku, name, variant }] → the same with `to`, the new name
function variantNamesFor(productName, items) {
  const own = items.map((i) => variantSuffixOf(i.name, i.variant));
  const dash = own.filter((s) => s && s.startsWith("-")).length;
  const bracket = own.filter((s) => s && s.startsWith(" [")).length;
  return items.map((i, k) => {
    const v = str(i.variant);
    const suffix = own[k] != null ? own[k] : dash > bracket ? `-${v}` : ` [${v}]`;
    return { ...i, to: `${productName}${suffix}` };
  });
}
// plan: { groupId, from, to, items: [{ itemId, sku, name, to }] } — the product
// first (its store product = the item group: one partial Commerce PUT, as
// renameStoreProduct; read back from Inventory), then each variant that
// isn't named so yet (re-read: Zoho may rename them after the product), and
// our copies: the register rows and the page's `created` entries.
// → { product: { renamed } | { error } | null, items: [{ itemId, sku, from, to, renamed, error }] }
async function renameProductVariants(db, plan) {
  const out = { product: null, items: [] };
  let current = new Map(plan.items.map((i) => [i.itemId, i.name]));
  if (plan.from !== plan.to) {
    try {
      const r = await commerce("put", `/products/${encodeURIComponent(plan.groupId)}`, { data: { name: plan.to } });
      if (!r || r.code !== 0) throw new Error(`Zoho Commerce: ${(r && r.message) || "the rename failed"}`);
      const g = await readGroup(plan.groupId);
      if (!g || str(g.group_name) !== plan.to) throw new Error("Zoho took the rename but the product kept its old name");
      out.product = { renamed: true };
      current = new Map((g.items || []).map((i) => [String(i.item_id), i.name || ""]));
      await db.collection(MODELS).updateMany(
        { "created.groupId": plan.groupId },
        { $set: { "created.$[c].groupName": plan.to } },
        { arrayFilters: [{ "c.groupId": plan.groupId }] },
      );
    } catch (e) {
      out.product = { error: e.message || "Zoho did not rename the product" };
    }
  }
  for (const p of plan.items) {
    const from = current.has(p.itemId) ? current.get(p.itemId) : p.name;
    if (from === p.to) { out.items.push({ itemId: p.itemId, sku: p.sku, from, to: p.to, renamed: false }); continue; }
    const r = await handleZohoInventoryPutRequest(`${ZOHO}/items/${encodeURIComponent(p.itemId)}?organization_id=${ORG}`, { name: p.to });
    if (!r || r.code !== 0) {
      out.items.push({ itemId: p.itemId, sku: p.sku, from, to: p.to, renamed: false, error: (r && (r.message || (r.error && r.error.message))) || "Zoho did not rename it" });
      continue;
    }
    await db.collection(ITEMS).updateOne({ itemId: p.itemId }, { $set: { name: p.to } });
    await db.collection(MODELS).updateMany({ "created.itemId": p.itemId }, { $set: { "created.$[c].name": p.to } }, { arrayFilters: [{ "c.itemId": p.itemId }] });
    out.items.push({ itemId: p.itemId, sku: p.sku, from, to: p.to, renamed: true });
  }
  return out;
}
// → { groupId, productName, attribute ("" = a single product), baseSku, items: [{ itemId, sku, name, variant, status, imageUrl }] } or null
async function variantsOf(item) {
  if (!item || !item.group_id) return null;
  const g = await readGroup(String(item.group_id));
  if (!g) return null;
  // the variant's own photo: without one, Zoho answers the product's first
  // (read 2026-11-02 on 22598, 8597, VARTEST2) — that one is no variant image
  const productDocs = new Set((g.documents || []).map((d) => String(d.document_id)));
  const ownImage = (i) => {
    const id = str(i.image_document_id);
    return id && !productDocs.has(id) ? imageUrlFromId(id) : "";
  };
  const items = (g.items || []).map((i) => ({ itemId: String(i.item_id), sku: i.sku || "", name: i.name || "", variant: str(i.attribute_option_name1), status: i.status || "", imageUrl: ownImage(i) }));
  const productName = g.group_name || item.name || "";
  const attribute = str(g.attribute_name1);
  return {
    groupId: String(item.group_id),
    productName,
    attribute,
    baseSku: variantBaseSku(item.sku, str(item.attribute_option_name1)),
    items,
    // variants not named "<product name><their ending>" (2026-12-22) — the
    // Edit dialog says so; saving the product name renames them
    misnamed: attribute ? variantNamesFor(productName, items).filter((p) => p.to !== p.name).map((p) => ({ itemId: p.itemId, sku: p.sku, name: p.name, to: p.to })) : [],
  };
}

// The item's SKU changed in Zoho: our own copies follow — the register row, its
// `created` entries (Listing / New Products), its Spare Parts Purchase lines and
// the InFlow SKU map rows pointing to it. → { register, models, purchaseLines, skuMap }
async function followSkuRename(db, itemId, from, to) {
  const n = (r) => (r && r.modifiedCount) || 0;
  return {
    register: n(await db.collection(ITEMS).updateOne({ itemId }, { $set: { sku: to } })),
    models: n(await db.collection(MODELS).updateMany({ "created.itemId": itemId }, { $set: { "created.$[e].sku": to } }, { arrayFilters: [{ "e.itemId": itemId }] })),
    purchaseLines: n(await db.collection("imb_spp_orders").updateMany({ itemId, sku: from }, { $set: { sku: to } })),
    skuMap: n(await db.collection("inflow_sku_map").updateMany({ imbSku: from }, { $set: { imbSku: to } })),
  };
}

// POST /new-products/items/:itemId/variants — more variants for the product
// of this item. Body (multipart): variants (JSON [{ name }]), itemVariant (the
// item's own title — needed while its product has no variants: the group
// gets the attribute, the item that option, " [title]" on its name and
// "-<title>" on its SKU — every variant is suffixed, the first too: user
// 2026-11-09, as Create since 2026-11-02), photoVariants (one per file: the
// variant it is of — the item's own title puts it on this item) + images.
// Each new variant: the item's base name + [title], SKU <base>-<title>, the
// item's selling / cost price, category, accounts and Zoho fields; then its
// photos, the item's price lists (from the register), a register row and a
// `created` entry on the models the item counts for (New Products lists it).
router.post("/items/:itemId/variants", CREATE, acceptManyPhotos, async (req, res, next) => {
  try {
    const itemId = str(req.params.itemId);
    if (!/^\d{6,25}$/.test(itemId)) return bad(res, "Bad item");
    const b = req.body || {};
    const { variants, error: variantError } = readVariants(b.variants);
    if (variantError) return bad(res, variantError);
    if (!variants.length) return bad(res, "Add a variant first");
    const files = req.files || [];
    const tags = photoTagsOf(b.photoVariants, files.length);
    if (!tags) return bad(res, "Bad photo list");
    // the item's own title (a single product's first row) — its photos go on the item
    const ownName = (readVariants([{ name: b.itemVariant }], { loose: true }).variants || [{}])[0];
    const ownTitle = ownName ? ownName.name : "";
    const photos = photosByVariant(files.map((file, i) => ({ file, variant: tags[i] })), ownTitle ? [...variants, { name: ownTitle }] : variants);
    if (photos.product.length) return bad(res, "A photo here belongs to a variant — name it first");
    const tooMany = variants.find((v) => (photos.byVariant.get(v.name.toLowerCase()) || []).length > MAX_IMAGES);
    if (tooMany) return bad(res, `Up to ${MAX_IMAGES} photos for ${tooMany.name}`);

    await refreshToken();
    let item;
    try { item = await readZohoItem(itemId); } catch (e) { if (e.unreachable) return unreachable(res, e); throw e; }
    if (!item) return res.status(404).json({ success: false, message: "Zoho has no such item" });
    if (!item.group_id) return res.status(409).json({ success: false, message: "Zoho keeps this item outside a product — it can't take variants" });
    const groupId = String(item.group_id);
    const group = await readGroup(groupId);
    if (!group) return res.status(502).json({ success: false, message: "Zoho did not return the item's product — try again" });
    let attribute = str(group.attribute_name1);
    const siblings = group.items || [];
    if (!attribute && siblings.length > 1) return bad(res, "This product has several items but no variant names in Zoho — name them in Zoho first");
    // the item's own title: its option, or the one typed for a single product
    let itemVariant = str(item.attribute_option_name1);
    if (!attribute) {
      const own = readVariants([{ name: b.itemVariant }]);
      if (own.error) return bad(res, own.error === "Every variant needs a name" ? "Fill in the first variant — it is this item (e.g. Black)" : own.error);
      itemVariant = own.variants[0].name;
    }
    const taken = new Set([...siblings.map((i) => str(i.attribute_option_name1).toLowerCase()), itemVariant.toLowerCase()].filter(Boolean));
    const clash = variants.find((v) => taken.has(v.name.toLowerCase()));
    if (clash) return bad(res, `${clash.name} is already a variant of this product`);
    const baseSku = variantBaseSku(item.sku, itemVariant);
    const baseName = variantBaseName(item.name, itemVariant);
    // a single product's own item takes its suffix too: 22460 → 22460-Black
    const wasSingle = !attribute;
    const ownSku = wasSingle ? `${baseSku}-${itemVariant}` : str(item.sku);
    if (wasSingle && ownSku !== str(item.sku) && (await skuTaken(ownSku))) return bad(res, `SKU ${ownSku} is already used in Zoho`);
    const long = variants.find((v) => `${baseName} [${v.name}]`.length > 200);
    if (long) return bad(res, `"${baseName} [${long.name}]" is too long (200 characters at most)`);
    for (const v of variants) {
      if (await skuTaken(`${baseSku}-${v.name}`)) return bad(res, `SKU ${baseSku}-${v.name} is already used in Zoho`);
    }

    const db = await connectToDatabase();
    const problems = [];
    let renamedTo = null;
    let skuRenamed = null; // { from, to, followed } when this item's SKU took its suffix
    // a single product: the attribute and the item's own option first
    if (!attribute) {
      const u = await handleZohoInventoryPutRequest(`${ZOHO}/itemgroups/${encodeURIComponent(groupId)}?organization_id=${ORG}`, {
        group_name: group.group_name || item.name,
        unit: group.unit || item.unit || "qty",
        attribute_name1: VARIANT_ATTRIBUTE,
        attributes: [{ name: VARIANT_ATTRIBUTE, options: [{ name: itemVariant }] }],
        items: [{ item_id: itemId, name: item.name, sku: item.sku, rate: item.rate, purchase_rate: item.purchase_rate, attribute_option_name1: itemVariant }],
      });
      const after = await readZohoItem(itemId).catch(() => null);
      if (!u || u.code !== 0 || !after || str(after.attribute_option_name1) !== itemVariant) {
        const why = (u && (u.message || (u.error && u.error.message))) || "the item did not take its variant";
        return res.status(502).json({ success: false, message: `Zoho: ${why} — nothing was added` });
      }
      attribute = VARIANT_ATTRIBUTE;
      // its name gets its title and its SKU the suffix; its stock and store page stay
      const want = `${item.name} [${itemVariant}]`;
      const body = {};
      if (want.length <= 200) body.name = want;
      if (ownSku !== str(item.sku)) body.sku = ownSku;
      if (Object.keys(body).length) {
        const r = await handleZohoInventoryPutRequest(`${ZOHO}/items/${encodeURIComponent(itemId)}?organization_id=${ORG}`, body);
        if (r && r.code === 0) {
          if (body.name) {
            renamedTo = want;
            await db.collection(ITEMS).updateOne({ itemId }, { $set: { name: want } });
          }
          if (body.sku) {
            skuRenamed = { from: str(item.sku), to: ownSku, followed: await followSkuRename(db, itemId, str(item.sku), ownSku) };
          }
        } else {
          problems.push(`${item.sku}: the name and SKU did not change (${(r && r.message) || "no answer"})`);
        }
      }
    }

    // the photos given for this item itself — the main image only when it has none
    const ownFiles = ownTitle ? photos.byVariant.get(ownTitle.toLowerCase()) || [] : [];
    if (ownFiles.length) {
      const hadImage = !!item.image_document_id || (item.documents || []).some((d) => d && d.document_id);
      const p = await uploadItemPhotos(itemId, ownFiles, { sku: skuRenamed ? skuRenamed.to : item.sku, inventoryOnly: true, primary: !hadImage });
      if (p.error) problems.push(`${item.sku} photos: ${p.error}`);
      else if (!hadImage && p.imageId) await db.collection(ITEMS).updateOne({ itemId }, { $set: { imageId: p.imageId } });
    }

    // the new variants, set up like this item
    const cf = cfOf(item);
    const customFields = VARIANT_FIELDS.filter((k) => cf.get(k)).map((api_name) => ({ api_name, value: cf.get(api_name) }));
    const row = await db.collection(ITEMS).findOne({ itemId });
    const listRates = {};
    if (row) {
      for (const [list, field] of [["platinum", "pricePlatinum"], ["vip", "priceVip"], ["svip", "priceSvip"], ["wholesale", "priceWholesale"]]) {
        if (row[field] != null && Number.isFinite(Number(row[field]))) listRates[list] = Number(row[field]);
      }
    }
    // the models it counts for: the ones whose `created` has it, else by its Compatible Models
    const compatibleModels = splitList(cf.get("cf_compatible_model"));
    let models = await db.collection(MODELS).find({ "created.itemId": itemId }, { projection: { created: 1 } }).toArray();
    if (!models.length && compatibleModels.length) {
      const keys = compatibleModels.map(modelKey);
      const all = await db.collection(MODELS).find({}, { projection: { compatibleModel: 1, model: 1, aliases: 1 } }).toArray();
      models = all.filter((o) => [o.compatibleModel, o.model, ...(o.aliases || [])].map(modelKey).some((k) => k && keys.includes(k)));
    }
    const fromCreated = models.flatMap((m) => m.created || []).find((c) => String(c.itemId) === itemId) || {};

    const added = [];
    const now = new Date();
    for (const v of variants) {
      const sku = `${baseSku}-${v.name}`;
      const name = `${baseName} [${v.name}]`;
      const z = await addZohoGroupItem({ groupId, attribute, variant: v.name, name, sku, from: item, customFields });
      if (z.error) {
        problems.push(`${v.name}: ${z.error}`);
        continue;
      }
      const newId = String(z.item.item_id);
      if (z.fieldsError) problems.push(`${sku}: Zoho fields — ${z.fieldsError}`);
      const f = photos.byVariant.get(v.name.toLowerCase()) || [];
      let imageId = null;
      if (f.length) {
        const p = await uploadItemPhotos(newId, f, { sku, inventoryOnly: true });
        if (p.error) problems.push(`${v.name} photos: ${p.error}`);
        else imageId = p.imageId || null;
      }
      let prices = {};
      if (Object.keys(listRates).length) {
        const p = await setPriceLists(newId, listRates);
        prices = p.set || {};
        for (const [k, e] of Object.entries(p.errors || {})) problems.push(`${sku} ${PRICE_LISTS[k] ? PRICE_LISTS[k].label : k}: ${e}`);
      }
      added.push({ itemId: newId, sku, name, variant: v.name, imageId, prices });
    }

    // the register and New Products, for the ones Zoho made
    const base = row || {};
    for (const a of added) {
      await addCreatedItem(db, {
        itemId: a.itemId, sku: a.sku, name: a.name, quality: base.quality || cf.get("cf_quality") || "", purchasePrice: Number(item.purchase_rate) || 0,
        classification: base.classification || cf.get("cf_tags") || "", subClassification: base.subClassification || cf.get("cf_sub_classification") || "",
        deviceBrand: base.deviceBrand || cf.get("cf_device_brand") || "", deviceSeries: base.deviceSeries || cf.get("cf_device_series") || "",
        compatibleModels: base.compatibleModels || compatibleModels, imageId: a.imageId,
        zohoCategoryId: String(item.category_id || ""), zohoCategory: item.category_name || "", prices: a.prices,
      });
    }
    if (added.length && models.length) {
      const entries = added.map((a) => ({
        part: fromCreated.part || OTHER,
        classification: fromCreated.classification || cf.get("cf_tags") || "",
        subClassification: fromCreated.subClassification || cf.get("cf_sub_classification") || "",
        itemId: a.itemId, imageId: a.imageId, prices: a.prices, sku: a.sku, name: a.name,
        quality: cf.get("cf_quality") || "", rate: item.rate, cost: Number(item.purchase_rate) || null,
        categoryId: String(item.category_id || "") || null, categoryName: item.category_name || null,
        compatibleModel: compatibleModels.join("; "), compatibleModels,
        groupId, groupName: group.group_name || "", variant: a.variant, addedTo: itemId,
        at: now, by: actor(req),
      }));
      await db.collection(MODELS).updateMany({ _id: { $in: models.map((m) => m._id) } }, { $push: { created: { $each: entries } }, $set: { updatedAt: now } });
    }
    await db.collection(ITEM_EDITS).insertOne({
      itemId, sku: item.sku, action: "variants", itemVariant, renamedTo, skuRenamed,
      added: added.map((a) => ({ itemId: a.itemId, sku: a.sku, variant: a.variant })), problems, at: now, by: actor(req),
    });
    if (!added.length) return res.status(502).json({ success: false, message: `Zoho added no variant: ${problems.join("; ")}`, itemVariant, renamedTo, skuRenamed });
    return res.json({ success: true, product: { groupId, name: group.group_name || "" }, itemVariant, renamedTo, skuRenamed, added, problems });
  } catch (error) {
    next(error);
  }
});

// ── PUT /new-products/items/:itemId ──────────────────────────────────
// Body: any of { name, productName, quality, classification,
// subClassification, categoryId, compatibleModels, rate } — only those sent
// are looked at, and only those that differ from Zoho's go out. A new
// Compatible Model list also sets the Device Series (seriesForList); an item
// made here for a model no longer listed stops counting for it. productName
// (2026-12-22): the item is a variant — its PRODUCT and every variant are
// renamed (renameProductVariants). Reply { item, changed: [fields] } (+
// `product` for productName).
router.put("/items/:itemId", CREATE, async (req, res, next) => {
  try {
    const itemId = str(req.params.itemId);
    if (!/^\d{6,25}$/.test(itemId)) return bad(res, "Bad item");
    const b = req.body || {};
    const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
    // what was asked, checked before anything is read
    const ask = {};
    if (has("name")) {
      ask.name = str(b.name).replace(/[\r\n]+/g, " ").replace(/\s+/g, " ");
      if (ask.name.length < 5) return bad(res, "Item name is too short");
      if (ask.name.length > 200) return bad(res, "Item name is too long (200 characters at most)");
    }
    if (has("productName")) {
      if (has("name")) return bad(res, "Send the item name or the product name, not both");
      ask.productName = str(b.productName).replace(/[\r\n]+/g, " ").replace(/\s+/g, " ");
      if (ask.productName.length < 5) return bad(res, "Product name is too short");
      if (ask.productName.length > 200) return bad(res, "Product name is too long (200 characters at most)");
    }
    if (has("quality")) {
      const { quality, error } = cleanQuality(b.quality);
      if (error) return bad(res, error);
      ask.quality = quality;
    }
    if (has("classification")) {
      ask.classification = str(b.classification);
      if (!ZOHO_CLASSIFICATIONS.includes(ask.classification)) return bad(res, "Pick the classification");
    }
    if (has("subClassification")) {
      ask.subClassification = str(b.subClassification).replace(/\s+/g, " ").slice(0, 60);
      if (/[[\]]/.test(ask.subClassification)) return bad(res, "Sub classification can't contain [ or ]");
    }
    if (has("compatibleModels")) {
      const { models, error } = cleanModels(b.compatibleModels);
      if (error) return bad(res, error);
      ask.compatibleModels = models;
    }
    if (has("categoryId")) {
      ask.categoryId = str(b.categoryId);
      if (!/^\d{6,25}$/.test(ask.categoryId)) return bad(res, "Pick the store category");
    }
    if (has("rate")) {
      if (!canPrice(req)) return res.status(403).json({ success: false, message: "Changing the selling price needs the Price Monitoring right" });
      const n = Number(b.rate);
      if (b.rate === null || b.rate === "" || !Number.isFinite(n) || n < 0 || n > 1000000) return bad(res, "Selling price must be 0 or more");
      ask.rate = Math.round(n * 100) / 100;
    }
    if (!Object.keys(ask).length) return bad(res, "Nothing to change");

    await refreshToken();
    let item;
    try { item = await readZohoItem(itemId); } catch (e) { if (e.unreachable) return unreachable(res, e); throw e; }
    if (!item) return res.status(404).json({ success: false, message: "Zoho has no such item" });
    const cf = cfOf(item);
    const now = {
      name: item.name || "",
      quality: cf.get("cf_quality") || "",
      classification: cf.get("cf_tags") || "",
      subClassification: cf.get("cf_sub_classification") || "",
      compatibleModels: splitList(cf.get("cf_compatible_model")),
      deviceSeries: cf.get("cf_device_series") || "",
      categoryId: item.category_id ? String(item.category_id) : "",
      categoryName: item.category_name || "",
      rate: item.rate == null ? null : Number(item.rate),
    };
    const db = await connectToDatabase();

    // the item update: only what differs
    const body = {};
    const custom = {};
    const changes = {};
    const note = (field, from, to) => { changes[field] = { from, to }; };
    if (ask.name !== undefined && ask.name !== now.name) { body.name = ask.name; note("name", now.name, ask.name); }
    if (ask.rate !== undefined && ask.rate !== now.rate) { body.rate = ask.rate; note("rate", now.rate, ask.rate); }
    if (ask.quality !== undefined && ask.quality !== now.quality) { custom.cf_quality = ask.quality; note("quality", now.quality, ask.quality); }
    if (ask.classification !== undefined && ask.classification !== now.classification) { custom.cf_tags = ask.classification; note("classification", now.classification, ask.classification); }
    if (ask.subClassification !== undefined && ask.subClassification !== now.subClassification) { custom.cf_sub_classification = ask.subClassification; note("subClassification", now.subClassification, ask.subClassification); }
    let deviceSeries = now.deviceSeries;
    if (ask.compatibleModels !== undefined && ask.compatibleModels.join("; ") !== now.compatibleModels.join("; ")) {
      custom.cf_compatible_model = ask.compatibleModels.join("; ");
      note("compatibleModels", now.compatibleModels, ask.compatibleModels);
      deviceSeries = await seriesForList(db, cf.get("cf_device_brand"), ask.compatibleModels, now.deviceSeries);
      if (deviceSeries !== now.deviceSeries) { custom.cf_device_series = deviceSeries; note("deviceSeries", now.deviceSeries, deviceSeries); }
    }
    let category = null;
    if (ask.categoryId !== undefined && ask.categoryId !== now.categoryId) {
      const found = await findCategory(ask.categoryId);
      if (found.error) return res.status(found.status || 400).json({ success: false, message: found.status === 400 ? "That store category no longer exists" : found.error });
      category = found.category;
      body.category_id = category.id;
      note("category", now.categoryName || now.categoryId, category.name);
    }
    // the product's name, for all its variants (2026-12-22)
    let renamePlan = null;
    if (ask.productName !== undefined) {
      const group = item.group_id ? await readGroup(String(item.group_id)) : null;
      if (!group || !str(group.attribute_name1)) {
        return res.status(409).json({ success: false, message: "This item is not a variant of a product — change its own name" });
      }
      const variants = (group.items || []).map((i) => ({ itemId: String(i.item_id), sku: i.sku || "", name: i.name || "", variant: str(i.attribute_option_name1) }));
      const planned = variantNamesFor(ask.productName, variants);
      const long = planned.find((p) => p.to.length > 200);
      if (long) return bad(res, `${long.sku} would be "${long.to}" — too long for Zoho (200 characters at most)`);
      const from = str(group.group_name);
      if (from !== ask.productName || planned.some((p) => p.to !== p.name)) {
        renamePlan = { groupId: String(item.group_id), from, to: ask.productName, items: planned };
        note("productName", from, ask.productName);
      }
    }
    if (!Object.keys(changes).length) return res.json({ success: true, changed: [], item: { itemId } });
    if (Object.keys(custom).length) body.custom_fields = Object.entries(custom).map(([api_name, value]) => ({ api_name, value }));

    // the item's own fields (none when only the product name changed)
    let zItem = item;
    if (Object.keys(body).length) {
      const r = await handleZohoInventoryPutRequest(`${ZOHO}/items/${encodeURIComponent(itemId)}?organization_id=${ORG}`, body);
      if (!r || r.code !== 0 || !r.item) {
        return res.status(502).json({ success: false, message: `Zoho: ${(r && (r.message || (r.error && r.error.message))) || "did not update the item"}` });
      }
      zItem = r.item;
    }
    const r = { item: zItem };
    // what Zoho kept (a value it dropped is said so, not mirrored)
    const after = cfOf(r.item);
    const lost = Object.entries(custom).filter(([k, v]) => v && after.get(k) !== v).map(([k]) => k);
    if (body.category_id && String(r.item.category_id || "") !== body.category_id) lost.push("category");
    if (lost.length) return res.status(502).json({ success: false, message: `Zoho did not keep ${lost.join(", ")}` });

    // the register (the page, the Listing Widget, Stock Monitoring read it)
    const set = {};
    if (body.name) set.name = r.item.name || body.name;
    if (custom.cf_quality !== undefined) set.quality = custom.cf_quality;
    if (custom.cf_tags !== undefined) set.classification = custom.cf_tags;
    if (custom.cf_sub_classification !== undefined) set.subClassification = custom.cf_sub_classification;
    if (custom.cf_compatible_model !== undefined) { set.compatibleModels = ask.compatibleModels; set.deviceSeries = deviceSeries; }
    if (category) { set.zohoCategoryId = category.id; set.zohoCategory = r.item.category_name || category.name; }
    if (Object.keys(set).length) await db.collection(ITEMS).updateOne({ itemId }, { $set: set });

    // the page's own records of items made here: the same name / quality /
    // classification; one moved to another classification is no longer the
    // needed part it was made as
    const cset = {};
    if (set.name) cset["created.$[c].name"] = set.name;
    if (set.quality !== undefined) cset["created.$[c].quality"] = set.quality;
    if (set.classification !== undefined || set.subClassification !== undefined) {
      cset["created.$[c].part"] = OTHER;
      cset["created.$[c].classification"] = custom.cf_tags !== undefined ? custom.cf_tags : now.classification;
      cset["created.$[c].subClassification"] = custom.cf_sub_classification !== undefined ? custom.cf_sub_classification : now.subClassification;
    }
    if (set.compatibleModels) { cset["created.$[c].compatibleModels"] = set.compatibleModels; cset["created.$[c].compatibleModel"] = set.compatibleModels.join("; "); }
    if (category) { cset["created.$[c].categoryId"] = category.id; cset["created.$[c].categoryName"] = set.zohoCategory; }
    if (Object.keys(cset).length) {
      await db.collection(MODELS).updateMany({ "created.itemId": itemId }, { $set: cset }, { arrayFilters: [{ "c.itemId": itemId }] });
    }
    // …and it stops counting for a model no longer on its list
    let dropped = [];
    if (set.compatibleModels) {
      const keys = new Set(set.compatibleModels.map(modelKey));
      const makers = await db.collection(MODELS).find({ "created.itemId": itemId }, { projection: { model: 1, compatibleModel: 1, aliases: 1, created: 1 } }).toArray();
      dropped = makers.filter((m) => !modelKeysOf(m).some((k) => keys.has(k)));
      if (dropped.length) await db.collection(MODELS).updateMany({ _id: { $in: dropped.map((m) => m._id) } }, { $pull: { created: { itemId } } });
    }
    // the store product's own name — the item update renames only its
    // variant (renameStoreProduct); a failure keeps the item's new name
    let store = null;
    if (set.name) {
      try { store = await renameStoreProduct(itemId, r.item.sku || item.sku, set.name); } catch (e) { store = { error: e.message || "Zoho Commerce did not rename the product" }; }
    }
    // a product with variants: the product, then every variant
    const product = renamePlan ? await renameProductVariants(db, renamePlan) : null;
    await db.collection(ITEM_EDITS).insertOne({
      itemId, sku: r.item.sku || item.sku || "", name: r.item.name || now.name,
      changes, at: new Date(), by: actor(req),
      // the page models it no longer counts for, with what they had kept
      droppedFrom: dropped.map((m) => ({ modelId: m._id, model: m.model, created: (m.created || []).filter((c) => String(c.itemId) === itemId) })),
      ...(store ? { store } : {}),
      ...(product ? { product: { groupId: renamePlan.groupId, from: renamePlan.from, to: renamePlan.to, ...product } } : {}),
    });
    return res.json({ success: true, changed: Object.keys(changes), item: { itemId, ...set }, ...(store ? { store } : {}), ...(product ? { product } : {}) });
  } catch (error) {
    next(error);
  }
});

// ── POST /new-products/items/:itemId/photos ──────────────────────────
// The item's photos in a new order, new ones added (user 2026-10-20: "allow
// rearrange the order"). Multipart: "images" (new files, up to 10) and
// `order` — JSON list of "d:<document id>" (a photo the item has) and
// "n:<i>" (the i-th new file). Every photo the item has must be in it:
// removing one needs Zoho's items DELETE right, which we don't hold. New
// files go up first, then the whole list is put in order; the first is the
// main image (Zoho's item image follows the first).
router.post("/items/:itemId/photos", CREATE, acceptPhotos, async (req, res, next) => {
  try {
    const itemId = str(req.params.itemId);
    if (!/^\d{6,25}$/.test(itemId)) return bad(res, "Bad item");
    const files = req.files || [];
    let order;
    try { order = JSON.parse(str(req.body && req.body.order) || "[]"); } catch (e) { return bad(res, "Bad photo order"); }
    const tokens = Array.isArray(order) ? order.map(String) : [];
    if (!tokens.length || tokens.some((t) => !/^(d:\d{6,25}|n:\d{1,2})$/.test(t)) || new Set(tokens).size !== tokens.length) return bad(res, "Bad photo order");
    const newAt = tokens.filter((t) => t.startsWith("n:")).map((t) => Number(t.slice(2)));
    if (newAt.length !== files.length || newAt.some((i) => i >= files.length)) return bad(res, "The photo order doesn't match the new photos");

    await refreshToken();
    let item;
    try { item = await readZohoItem(itemId); } catch (e) { if (e.unreachable) return unreachable(res, e); throw e; }
    if (!item) return res.status(404).json({ success: false, message: "Zoho has no such item" });
    const docsOf = (it) => ((it && it.documents) || []).filter((d) => d && d.document_id);
    const had = docsOf(item).map((d) => String(d.document_id));
    const listed = tokens.filter((t) => t.startsWith("d:")).map((t) => t.slice(2));
    if (listed.some((id) => !had.includes(id)) || had.some((id) => !listed.includes(id))) {
      return res.status(409).json({ success: false, message: "The photos changed in Zoho since the item was opened — open it again" });
    }

    // the new files: up first (the item's main image stays until the
    // reorder — unless it had none), each under a name the item doesn't
    // have yet, so its new document is told apart from the rest
    const newIds = [];
    if (files.length) {
      const taken = new Set(docsOf(item).map((d) => String(d.file_name || "").toLowerCase()));
      const named = files.map((f, i) => {
        const orig = String(f.originalname || `photo-${i + 1}.jpg`);
        const dot = orig.lastIndexOf(".");
        const [base, ext] = dot > 0 ? [orig.slice(0, dot), orig.slice(dot)] : [orig, ""];
        let name = orig;
        for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} (${n})${ext}`;
        taken.add(name.toLowerCase());
        return { ...f, originalname: name };
      });
      const up = await uploadItemPhotos(itemId, named, { primary: !had.length, sku: item.sku });
      if (up.error) return res.status(502).json({ success: false, message: `Zoho: ${up.error}` });
      const fresh = docsOf(await readZohoItem(itemId)).filter((d) => !had.includes(String(d.document_id)));
      for (const [i, f] of named.entries()) {
        const d = fresh.find((x) => x.file_name === f.originalname) || fresh[i];
        if (!d) return res.status(502).json({ success: false, message: "Zoho took the new photos but didn't list them — open the item again" });
        newIds.push(String(d.document_id));
      }
    }

    // then the order (only when it isn't Zoho's already: the old ones, then the new)
    const ids = tokens.map((t) => (t.startsWith("d:") ? t.slice(2) : newIds[Number(t.slice(2))]));
    if (ids.join(",") !== [...had, ...newIds].join(",")) {
      const ro = await reorderItemPhotos(itemId, ids);
      if (ro.error) return res.status(502).json({ success: false, message: `Zoho: ${ro.error}${files.length ? " (the new photos were added)" : ""}` });
    }
    // the main image is the first — the register's thumbnail too. Zoho's
    // bulk record (what the refresh reads) keeps its old main image, so the
    // pick is kept beside it (utils/productImage mainImageId).
    const db = await connectToDatabase();
    const imageId = ids[0];
    const [detail] = await fetchItemDetails([itemId]).catch(() => []);
    const zohoId = imageIdOf(detail);
    await db.collection(ITEMS).updateOne({ itemId }, zohoId === imageId
      ? { $set: { imageId }, $unset: { imagePick: "" } }
      : { $set: { imageId, imagePick: { id: imageId, zohoId, at: new Date() } } });
    await db.collection(MODELS).updateMany({ "created.itemId": itemId }, { $set: { "created.$[c].imageId": imageId } }, { arrayFilters: [{ "c.itemId": itemId }] });
    await db.collection(ITEM_EDITS).insertOne({
      itemId, sku: item.sku || "", name: item.name || "",
      changes: { photos: { from: had, to: ids, added: newIds } }, at: new Date(), by: actor(req),
    });
    return res.json({ success: true, added: newIds.length, order: ids, imageId });
  } catch (error) {
    next(error);
  }
});

// ── POST /new-products/items ─────────────────────────────────────────
// Create one Zoho Inventory item for a model + part. Body: { modelId, part,
// cost, name?, sku?, quality?, rate?, prices?, compatibleModels? } — the
// defaults are what the page shows. The cost price (the dialog prices the
// four lists from it, required) goes to Zoho as the purchase rate, and the
// item is filed under the store category the model is linked to (2026-10-16:
// a model without a link creates nothing until it is linked). Sent as
// multipart/form-data it may carry photos under "images" (compatibleModels
// then as a JSON array string).
// ── a product with variants (user 2026-10-30) ──────────────────────────
// The create dialog's Variants: [{ name }] (JSON in a multipart form) — one
// Zoho item each under one item group, the store's picker. A variant is its
// title and its photos only (user 2026-10-30: "no need price") — every one
// takes the product's prices. Names trimmed, told apart without case, no [ ]
// (each goes into its item's name as a [tag]). `loose` (a draft): unnamed
// rows are dropped instead of refused. { variants } or { error }.
const MAX_VARIANTS = 20;
function readVariants(v, { loose = false } = {}) {
  let x = v;
  if (x === undefined || x === null || x === "") return { variants: [] };
  if (typeof x === "string") {
    try { x = JSON.parse(x); } catch (e) { return { error: "Bad variants" }; }
  }
  if (!Array.isArray(x)) return { error: "Bad variants" };
  if (x.length > MAX_VARIANTS) return { error: `Up to ${MAX_VARIANTS} variants` };
  const variants = [];
  const seen = new Set();
  for (const c of x) {
    const name = str(c && c.name).replace(/\s+/g, " ");
    if (!name) {
      if (loose) continue;
      return { error: "Every variant needs a name" };
    }
    if (name.length > 30) return { error: `${name}: a variant takes 30 characters at most` };
    if (/[[\]]/.test(name)) return { error: `${name}: a variant can't contain [ or ]` };
    if (seen.has(name.toLowerCase())) return { error: `${name} is in the list twice` };
    seen.add(name.toLowerCase());
    variants.push({ name });
  }
  return { variants };
}
// Whose each photo sent is: `photoVariants` (JSON) has one entry per file —
// "" the product's own, else a variant's name. → [tag per file] or null (bad).
function photoTagsOf(v, n) {
  if (v === undefined || v === null || v === "") return new Array(n).fill("");
  let x = v;
  if (typeof x === "string") {
    try { x = JSON.parse(x); } catch (e) { return null; }
  }
  if (!Array.isArray(x) || x.length !== n) return null;
  return x.map((t) => str(t).replace(/\s+/g, " "));
}
// The photos by whose they are: { product: [files], byVariant: Map(lower name → [files]) };
// a tag naming no variant (renamed / removed meanwhile) is the product's.
function photosByVariant(entries, variants) {
  const names = new Map(variants.map((c) => [c.name.toLowerCase(), c.name]));
  const out = { product: [], byVariant: new Map() };
  for (const { file, variant } of entries) {
    const k = String(variant || "").toLowerCase();
    if (k && names.has(k)) {
      if (!out.byVariant.has(k)) out.byVariant.set(k, []);
      out.byVariant.get(k).push(file);
    } else {
      out.product.push(file);
    }
  }
  return out;
}

// POST /items given `variants`, once the checks every item has are done: the
// Zoho group (SKU = the base number, each variant "<base>-<variant>"), then as
// for one item — the category, the photos, the price lists, the model's
// `created` (one entry per variant, with groupId / variant) and the register
// rows. Photos: the product's own go on the store product (what listings and
// search show — the first variant's first photo when none were given), each
// variant's on its own item. The store product starts hidden, like every new
// item (New Items → Approve shows it, every variant with it).
// ── A product made outside a model (user 2026-12-23: "add a add product
// button as well when is not under a specific model") ──
// The brand: a BRANDS key, or a Device Brand the register has (LG, HTC,
// Microsoft, Other …) — those take no naming rule, the name is typed.
function looseBrand(b) {
  const key = str(b.brand);
  if (BRANDS[key]) return { key, cfg: BRANDS[key], deviceBrand: BRANDS[key].deviceBrand };
  const deviceBrand = str(b.deviceBrand);
  if (!deviceBrand) return { error: "Pick the brand" };
  const known = brandKeyOf(deviceBrand, "");
  if (known) return { key: known, cfg: BRANDS[known], deviceBrand: BRANDS[known].deviceBrand };
  return { key: "", deviceBrand, cfg: { label: deviceBrand, deviceBrand, parts: [], series: null } };
}
// the models on the Listing's list an item counts for (their `created`): the
// brand's whose name, Compatible Model or other name is one given
async function listingIdsFor(db, brandKeys, compatibleModels, exceptId) {
  const keys = compatibleModels.map(modelKey).filter(Boolean);
  if (!brandKeys.length || !keys.length) return [];
  const docs = await db.collection(MODELS).find(
    { brand: { $in: brandKeys }, ...(exceptId ? { _id: { $ne: exceptId } } : {}) },
    { projection: { compatibleModel: 1, model: 1, aliases: 1 } },
  ).toArray();
  return docs.filter((o) => [o.compatibleModel, o.model, ...(o.aliases || [])].map(modelKey).some((k) => k && keys.includes(k))).map((o) => o._id);
}
// its Device Series: the brand's rule (Motorola), else the catalogue's series
// of each model given — for a brand that is a series of another (ASUS = Other ›
// Asus) that series when none is known
async function looseSeries(db, cfg, deviceBrand, compatibleModels) {
  if (cfg.series) return seriesFor(cfg, compatibleModels);
  const cat = await getCatalog(db);
  const bl = str(deviceBrand).toLowerCase();
  const found = [...new Set(compatibleModels.map((m) => cat.seriesIndex.get(`${bl}|${str(m).toLowerCase()}`)).filter(Boolean))];
  if (cfg.onlySeries) return (found.filter((x) => cfg.onlySeries.includes(x)).length ? found.filter((x) => cfg.onlySeries.includes(x)) : [cfg.onlySeries[0]]).join("; ");
  return found.join("; ");
}

async function createInVariants(req, res, ctx) {
  const { db, cfg, part, name, quality, rate, listRates, cost, category, compatibleModels, compatibleModel, deviceSeries, targetIds, draft, files, tags, variants } = ctx;
  const b = req.body || {};
  // a draft's saved photos (each knows its variant), then the ones sent now
  const entries = [];
  const unread = [];
  for (const im of (draft && draft.images) || []) {
    const r = await readImagesFromUrls([im]);
    if (r.files[0]) entries.push({ file: r.files[0], variant: im.variant || "" });
    else unread.push(im.id);
  }
  files.forEach((file, i) => entries.push({ file, variant: tags[i] }));
  const photos = photosByVariant(entries, variants);
  if (photos.product.length > MAX_IMAGES) return bad(res, `Up to ${MAX_IMAGES} photos for the product`);
  const tooMany = variants.find((c) => (photos.byVariant.get(c.name.toLowerCase()) || []).length > MAX_IMAGES);
  if (tooMany) return bad(res, `Up to ${MAX_IMAGES} photos for ${tooMany.name}`);

  await refreshToken();
  let base = str(b.sku);
  if (base) {
    if (!/^\d{4,6}$/.test(base)) return bad(res, "SKU must be a number");
    if (await baseSkuTaken(base)) return bad(res, `SKU ${base} is already used in Zoho`);
  } else {
    base = await nextFreeSku(db);
  }
  const z = await createZohoGroup({
    name, quality,
    purchaseRate: cost,
    categoryId: category.id,
    classification: part.classification,
    subClassification: part.subClassification,
    deviceBrand: cfg.deviceBrand,
    deviceSeries,
    compatibleModel,
    variants: variants.map((c) => ({ name: c.name, sku: `${base}-${c.name}`, rate })),
  });
  if (z.error) return res.status(502).json({ success: false, message: `Zoho: ${z.error}` });
  const made = z.items.filter((it) => it.itemId);
  // what didn't make it (the product exists either way)
  const problems = Object.entries(z.fieldErrors).map(([sku, e]) => `${sku}: ${e}`);
  // the category, on any variant that didn't keep it
  const filed = { id: category.id, name: category.name };
  for (const it of made) {
    if (it.categoryId === category.id) continue;
    const c = await setItemCategory(it.itemId, category.id);
    if (c.error) filed.error = c.error;
  }
  const photoErrors = [];
  const firstVariantPhoto = () => {
    for (const c of variants) {
      const f = photos.byVariant.get(c.name.toLowerCase());
      if (f && f.length) return [f[0]];
    }
    return [];
  };
  const productFiles = photos.product.length ? photos.product : firstVariantPhoto();
  if (productFiles.length) {
    const r = await uploadProductImages(z.groupId, productFiles).catch((e) => ({ message: e.message }));
    if (!r || r.code !== 0) photoErrors.push(`the product: ${(r && r.message) || "not taken"}`);
  }
  const imageIds = {};
  for (const it of made) {
    const f = photos.byVariant.get(it.variant.toLowerCase()) || [];
    if (!f.length) continue;
    const r = await uploadItemPhotos(it.itemId, f, { sku: it.sku, inventoryOnly: true });
    if (r.error) photoErrors.push(`${it.variant}: ${r.error}`);
    else imageIds[it.itemId] = r.imageId || null;
  }
  if (unread.length) photoErrors.push(`${unread.length} saved photo(s) could not be read`);
  // the price lists, the same on every variant
  const prices = { set: {}, errors: {} };
  if (Object.keys(listRates).length) {
    for (const it of made) {
      const p = await setPriceLists(it.itemId, listRates);
      Object.assign(prices.set, p.set || {});
      for (const [k, e] of Object.entries(p.errors || {})) if (!prices.errors[k]) prices.errors[k] = `${it.variant}: ${e}`;
    }
  }

  const now = new Date();
  const created = made.map((it) => ({
    part: part.key,
    classification: part.classification,
    subClassification: part.subClassification || "",
    itemId: it.itemId,
    imageId: imageIds[it.itemId] || null,
    prices: prices.set,
    sku: it.sku,
    name: it.name,
    quality,
    rate: it.rate,
    cost,
    categoryId: filed.error ? null : filed.id,
    categoryName: filed.error ? null : filed.name,
    compatibleModel,
    compatibleModels,
    groupId: z.groupId,
    groupName: z.groupName,
    variant: it.variant,
    at: now,
    by: actor(req),
  }));
  // every variant counts for this model and every other listed model it was given
  if (created.length && targetIds.length) {
    await db.collection(MODELS).updateMany({ _id: { $in: targetIds } }, { $push: { created: { $each: created } }, $set: { updatedAt: now } });
  }
  for (const c of created) {
    await addCreatedItem(db, {
      itemId: c.itemId, sku: c.sku, name: c.name, quality, purchasePrice: cost,
      classification: part.classification, subClassification: part.subClassification || "",
      deviceBrand: cfg.deviceBrand, deviceSeries, compatibleModels, imageId: c.imageId,
      zohoCategoryId: c.categoryId || "", zohoCategory: c.categoryName || "", prices: c.prices,
    });
  }
  if (draft) {
    await db.collection(DRAFTS).updateOne(
      { _id: draft._id },
      { $set: { status: "submitted", submittedAt: now, submittedBy: actor(req), itemId: made[0] ? made[0].itemId : null, submittedSku: base, groupId: z.groupId } },
    );
  }
  return res.json({
    success: true,
    item: { sku: base, name: z.groupName, itemId: made[0] ? made[0].itemId : null, variants: made.length },
    group: { groupId: z.groupId, name: z.groupName, items: made.map((it) => ({ itemId: it.itemId, sku: it.sku, variant: it.variant, rate: it.rate })) },
    countedFor: targetIds.length,
    photos: photoErrors.length ? { error: photoErrors.join("; ") } : { uploaded: entries.length },
    prices,
    category: filed,
    problems,
    draftId: draft ? String(draft._id) : null,
  });
}

router.post("/items", CREATE, acceptManyPhotos, async (req, res, next) => {
  try {
    const b = req.body || {};
    if (typeof b.compatibleModels === "string" && b.compatibleModels.trim().startsWith("[")) {
      try { b.compatibleModels = JSON.parse(b.compatibleModels); } catch (e) { return bad(res, "Bad compatible models"); }
    }
    const files = req.files || [];
    const { variants, error: variantError } = readVariants(b.variants);
    if (variantError) return bad(res, variantError);
    if (variants.length === 1) return bad(res, "A product with variants needs two at least — or turn Variants off");
    const tags = photoTagsOf(b.photoVariants, files.length);
    if (!tags) return bad(res, "Bad photo list");
    if (!variants.length && files.length > MAX_IMAGES) return bad(res, `Up to ${MAX_IMAGES} photos`);
    // a model on the Listing's list, or none (2026-12-23): then the brand, the store category and the models come with the request
    const _id = str(b.modelId) ? oid(b.modelId) : null;
    if (str(b.modelId) && !_id) return bad(res, "invalid model id");
    const db = await connectToDatabase();
    let model = null;
    let cfg;
    let brandKeys;
    if (_id) {
      model = await db.collection(MODELS).findOne({ _id });
      if (!model) return res.status(404).json({ success: false, message: "Model not found" });
      cfg = BRANDS[model.brand];
      if (!cfg) return bad(res, "Unknown part type for this brand");
      brandKeys = [model.brand];
    } else {
      const lb = looseBrand(b);
      if (lb.error) return bad(res, lb.error);
      if (!lb.key) {
        // a Device Brand of the register's, spelt as its parts have it
        const known = (await getCatalog(db)).brandSet.get(lb.deviceBrand.toLowerCase());
        if (!known) return bad(res, `No parts in Zoho have the Device Brand "${lb.deviceBrand}"`);
        lb.cfg = { ...lb.cfg, label: known, deviceBrand: known };
      }
      cfg = lb.cfg;
      brandKeys = lb.key ? [lb.key] : [];
      if (str(b.part) !== OTHER) return bad(res, "Pick the classification");
    }
    const { part, error: partError } = partFor(cfg, b);
    if (partError) return bad(res, partError);
    // submitted from a draft: its saved photos go with the item
    let draft = null;
    if (b.draftId) {
      const did = oid(b.draftId);
      draft = did ? await db.collection(DRAFTS).findOne({ _id: did, status: "draft" }) : null;
      if (!draft) return res.status(404).json({ success: false, message: "This draft was already submitted or deleted" });
      if (String(draft.modelId || "") !== String(_id || "")) return bad(res, "The draft belongs to another model");
    }
    const name = (str(b.name) || (model ? part.name(model) : "")).replace(/[\r\n]+/g, " ");
    if (name.length < 5) return bad(res, "Item name is too short");
    if (name.length > 200) return bad(res, "Item name is too long (200 characters at most)");
    if (model && part.key === OTHER && name.toLowerCase() === cfg.namePrefix(model).toLowerCase()) return bad(res, "Type what the product is after the model");
    const { quality, error: qualityError } = cleanQuality(b.quality);
    if (qualityError) return bad(res, qualityError);
    const rate = b.rate === undefined || b.rate === null || b.rate === "" ? PLACEHOLDER_RATE : Number(b.rate);
    if (!Number.isFinite(rate) || rate < 0) return bad(res, "Selling price must be 0 or more");
    // the price lists given (blank = left unset), checked before creating
    const { rates: listRates, error: priceError } = parsePriceLists(b.prices);
    if (priceError) return bad(res, priceError);
    // the cost price — optional since 2026-10-20 ("we might not have the
    // cost price yet"): blank leaves Zoho's purchase price at 0, set later
    // on the Edit dialog or Price Monitoring
    const { cost, error: costError } = readCost(b.cost);
    if (costError) return bad(res, costError);
    // the store category: a listed model's own link (2026-10-16); without a model, the one picked in the dialog
    const categoryId = model ? str(model.categoryId) : str(b.categoryId);
    if (!categoryId) return bad(res, model ? `Link ${model.model} to a store category first` : "Pick the store category");
    const { category, error: categoryError, status: categoryStatus } = await findCategory(categoryId);
    if (categoryError) {
      const gone = model ? `The store category linked to ${model.model} no longer exists — link it again` : "That store category no longer exists — pick another";
      return res.status(categoryStatus).json({ success: false, message: categoryStatus === 400 ? gone : categoryError });
    }
    // every model the part fits — the brand's models from the page, this
    // one by default; written to Zoho as one "; "-separated value, the way
    // the register reads it back
    const compatibleModels = [...new Set(list(b.compatibleModels !== undefined ? b.compatibleModels : b.compatibleModel))];
    if (!compatibleModels.length && model) compatibleModels.push(model.compatibleModel || cfg.compatibleModel(model));
    if (!compatibleModels.length) return bad(res, "Pick every model this part fits");
    const compatibleModel = compatibleModels.join("; ");
    // its Device Series, and the listed models it counts for (this one first)
    const deviceSeries = model ? await deviceSeriesFor(db, model, compatibleModels) : await looseSeries(db, cfg, cfg.deviceBrand, compatibleModels);
    const targetIds = model ? [_id, ...(await listingIdsFor(db, brandKeys, compatibleModels, _id))] : await listingIdsFor(db, brandKeys, compatibleModels);
    if (variants.length) {
      const long = variants.find((c) => `${name} [${c.name}]`.length > 200);
      if (long) return bad(res, `"${name} [${long.name}]" is too long (200 characters at most)`);
      return await createInVariants(req, res, { db, cfg, part, name, quality, rate, listRates, cost, category, compatibleModels, compatibleModel, deviceSeries, targetIds, draft, files, tags, variants });
    }

    await refreshToken();
    let sku = str(b.sku);
    if (sku) {
      if (!/^\d{4,6}$/.test(sku)) return bad(res, "SKU must be a number");
      if (await skuTaken(sku)) return bad(res, `SKU ${sku} is already used in Zoho`);
    } else {
      sku = await nextFreeSku(db);
    }

    const z = await createZohoItem({
      name, sku, rate, quality,
      purchaseRate: cost,
      categoryId: category.id,
      classification: part.classification,
      subClassification: part.subClassification,
      deviceBrand: cfg.deviceBrand,
      deviceSeries,
      compatibleModel,
    });
    if (z.error) return res.status(502).json({ success: false, message: `Zoho: ${z.error}` });
    // the category: set on the item itself when the create call didn't keep it
    const filed = { id: category.id, name: category.name };
    if (String(z.item.category_id || "") !== category.id) {
      const c = await setItemCategory(String(z.item.item_id), category.id);
      if (c.error) filed.error = c.error;
    }
    // the photos go onto the new item; a failure there leaves the item made
    const fromDraft = draft ? await readImagesFromUrls(draft.images || []) : { files: [], errors: [] };
    const allFiles = [...fromDraft.files, ...files];
    const photos = allFiles.length ? await uploadItemPhotos(String(z.item.item_id), allFiles, { sku: String(z.item.sku || sku) }) : null;
    if (fromDraft.errors.length) {
      const note = `${fromDraft.errors.length} saved photo(s) could not be read`;
      if (photos) photos.error = photos.error ? `${photos.error}; ${note}` : note;
    }
    // then its price lists
    const prices = Object.keys(listRates).length ? await setPriceLists(String(z.item.item_id), listRates) : null;
    const created = {
      part: part.key,
      classification: part.classification,
      subClassification: part.subClassification || "",
      itemId: String(z.item.item_id),
      imageId: (photos && photos.imageId) || null,
      prices: prices ? prices.set : {},
      sku: String(z.item.sku || sku),
      name: z.item.name || name,
      quality,
      rate,
      cost,
      categoryId: filed.error ? null : filed.id,
      categoryName: filed.error ? null : filed.name,
      compatibleModel,
      compatibleModels,
      at: new Date(),
      by: actor(req),
    };
    // the item counts for this model and for every other listed model it was
    // given — the register will file it under each when it refreshes
    if (targetIds.length) await db.collection(MODELS).updateMany({ _id: { $in: targetIds } }, { $push: { created }, $set: { updatedAt: new Date() } });
    // into the register at once — Add Item's search and the pages read it (2026-10-20)
    await addCreatedItem(db, {
      itemId: created.itemId, sku: created.sku, name: created.name, quality, purchasePrice: cost,
      classification: part.classification, subClassification: part.subClassification || "",
      deviceBrand: cfg.deviceBrand, deviceSeries, compatibleModels, imageId: created.imageId,
      zohoCategoryId: created.categoryId || "", zohoCategory: created.categoryName || "", prices: created.prices,
    });
    if (draft) {
      await db.collection(DRAFTS).updateOne(
        { _id: draft._id },
        { $set: { status: "submitted", submittedAt: new Date(), submittedBy: actor(req), itemId: created.itemId, submittedSku: created.sku } },
      );
    }
    return res.json({ success: true, item: created, countedFor: targetIds.length, photos, prices, category: filed, draftId: draft ? String(draft._id) : null });
  } catch (error) {
    next(error);
  }
});

// ── Drafts ───────────────────────────────────────────────────────────
// The create dialog kept for later. Loosely checked (a draft may be
// unfinished) — the real checks run when it is submitted.
const DRAFTS = "imb_spp_new_product_drafts";
const jsonField = (v, fallback) => {
  if (typeof v !== "string") return v === undefined ? fallback : v;
  if (!v.trim()) return fallback;
  try { return JSON.parse(v); } catch (e) { return Symbol.for("bad"); }
};

function draftFields(b, cfg) {
  // any other product may be kept before its classification is picked
  const other = str(b.part) === OTHER;
  const { part, error: partError } = other && !str(b.classification) ? { part: { key: OTHER, classification: "", subClassification: "" } } : partFor(cfg, b);
  if (partError) return { error: partError };
  const name = str(b.name).replace(/[\r\n]+/g, " ").slice(0, 200);
  const sku = str(b.sku);
  if (sku && !/^\d{4,6}$/.test(sku)) return { error: "SKU must be a number" };
  const { quality, error: qualityError } = cleanQuality(b.quality);
  if (qualityError) return { error: qualityError };
  const rate = b.rate === undefined || b.rate === null || b.rate === "" ? null : Number(b.rate);
  if (rate !== null && (!Number.isFinite(rate) || rate < 0)) return { error: "Selling price must be 0 or more" };
  const askedPrices = jsonField(b.prices, {});
  if (askedPrices === Symbol.for("bad") || typeof askedPrices !== "object" || Array.isArray(askedPrices)) return { error: "Bad price lists" };
  const prices = {};
  for (const [k, v] of Object.entries(askedPrices || {})) {
    if (!PRICE_LISTS[k]) return { error: `Unknown price list "${k}"` };
    if (v === null || v === undefined || v === "") continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 1000000) return { error: `${PRICE_LISTS[k].label}: the price must be 0 or more` };
    prices[k] = Math.round(n * 100) / 100;
  }
  const { cost, error: costError } = readCost(b.cost);
  if (costError) return { error: costError };
  const models = jsonField(b.compatibleModels, []);
  if (models === Symbol.for("bad")) return { error: "Bad compatible models" };
  // a product with variants: the variants so far (unnamed rows dropped)
  const { variants, error: variantError } = readVariants(b.variants, { loose: true });
  if (variantError) return { error: variantError };
  const fields = { part: part.key, name, sku, quality, rate, cost, prices, compatibleModels: [...new Set(list(models))], variants };
  if (other) Object.assign(fields, { classification: part.classification, subClassification: part.subClassification || "" });
  return { fields };
}

function draftBrief(d) {
  return {
    _id: String(d._id), modelId: d.modelId ? String(d.modelId) : null, brand: d.brand || "", part: d.part, name: d.name || "", sku: d.sku || "",
    // one made outside a model: its Device Brand, models and store category
    deviceBrand: d.deviceBrand || (BRANDS[d.brand] ? BRANDS[d.brand].deviceBrand : ""), compatibleModels: d.compatibleModels || [], categoryId: d.categoryId || null,
    classification: d.classification || "", subClassification: d.subClassification || "",
    imageCount: (d.images || []).length, thumb: ((d.images || [])[0] || {}).url || null,
    updatedAt: d.updatedAt, updatedBy: d.updatedBy || d.createdBy || null,
  };
}
function draftFull(d) {
  return {
    ...draftBrief(d),
    quality: d.quality || "", rate: d.rate, cost: d.cost == null ? null : d.cost,
    prices: d.prices || {}, compatibleModels: d.compatibleModels || [],
    variants: d.variants || [],
    // variant = the variant the photo is of ("" = the product's own)
    images: (d.images || []).map((im) => ({ id: im.id, url: im.url, name: im.name || "", width: im.width || null, height: im.height || null, variant: im.variant || "" })),
    createdAt: d.createdAt, createdBy: d.createdBy || null,
  };
}


async function draftModel(db, modelId) {
  const _id = oid(modelId);
  const model = _id ? await db.collection(MODELS).findOne({ _id }) : null;
  return model && BRANDS[model.brand] ? model : null;
}

// A draft's photos from the dialog's `order` (JSON): [{ id }] for a photo
// saved already, [{ new: n }] for the n-th file sent now; each may carry
// `variant` — whose photo it is in a product with variants ("" = the product's
// own). 10 for the product and for each variant. { images } or { error };
// the caller removes the saved ones left out.
async function draftImagesFrom(b, old, files, draftId) {
  let order = jsonField(b.order, null);
  if (order === Symbol.for("bad")) return { error: "Bad photo order" };
  if (!Array.isArray(order)) order = [...old.map((im) => ({ id: im.id, variant: im.variant || "" })), ...files.map((x, i) => ({ new: i }))];
  if (order.length > MAX_REQUEST_IMAGES) return { error: `Up to ${MAX_REQUEST_IMAGES} photos` };
  const variantOf = (o) => str(o && o.variant).replace(/\s+/g, " ");
  const counts = new Map();
  for (const o of order) {
    const k = variantOf(o).toLowerCase();
    const n = (counts.get(k) || 0) + 1;
    counts.set(k, n);
    if (n > MAX_IMAGES) return { error: k ? `Up to ${MAX_IMAGES} photos for ${variantOf(o)}` : `Up to ${MAX_IMAGES} photos` };
  }
  const images = [];
  const used = new Set();
  for (const o of order) {
    const tag = variantOf(o) ? { variant: variantOf(o) } : {};
    if (o && o.id) {
      const im = old.find((x) => x.id === o.id);
      if (im && !images.some((x) => x.id === im.id)) {
        const kept = { ...im };
        delete kept.variant;
        images.push({ ...kept, ...tag });
      }
    } else if (o && Number.isInteger(o.new) && files[o.new] && !used.has(o.new)) {
      used.add(o.new);
      images.push({ ...(await storeImage(files[o.new], `np-draft-${draftId}`)), ...tag });
    }
  }
  return { images };
}

router.post("/drafts", CREATE, acceptManyPhotos, async (req, res, next) => {
  try {
    const b = req.body || {};
    const db = await connectToDatabase();
    // for a listed model, or none (2026-12-23): then the brand and store category it was picked with
    let cfg;
    let owner;
    if (str(b.modelId)) {
      const model = await draftModel(db, b.modelId);
      if (!model) return res.status(404).json({ success: false, message: "Model not found" });
      cfg = BRANDS[model.brand];
      owner = { modelId: model._id, brand: model.brand };
    } else {
      const lb = looseBrand(b);
      if (lb.error) return bad(res, lb.error);
      cfg = lb.cfg;
      owner = { modelId: null, brand: lb.key || null, deviceBrand: lb.deviceBrand, categoryId: str(b.categoryId) || null };
    }
    const { fields, error } = draftFields(b, cfg);
    if (error) return bad(res, error);
    const _id = new ObjectId();
    const { images, error: photoError } = await draftImagesFrom(b, [], req.files || [], _id);
    if (photoError) return bad(res, photoError);
    const now = new Date();
    const doc = { _id, ...owner, ...fields, images, status: "draft", createdAt: now, createdBy: actor(req), updatedAt: now, updatedBy: actor(req) };
    await db.collection(DRAFTS).insertOne(doc);
    return res.json({ success: true, draft: draftFull(doc) });
  } catch (error) {
    if (error && error.status) return res.status(error.status).json({ success: false, message: error.message });
    next(error);
  }
});

router.get("/drafts/:id", CREATE, async (req, res, next) => {
  try {
    const _id = oid(req.params.id);
    const db = await connectToDatabase();
    const d = _id ? await db.collection(DRAFTS).findOne({ _id, status: "draft" }) : null;
    if (!d) return res.status(404).json({ success: false, message: "Draft not found" });
    return res.json({ success: true, draft: draftFull(d) });
  } catch (error) {
    next(error);
  }
});

// Change a draft. `order` (JSON) is the photo list as the dialog has it:
// [{ id }] for a photo already saved, [{ new: n }] for the n-th file sent
// now (each may name its variant — draftImagesFrom). A saved photo left out
// is removed (from S3 too).
router.put("/drafts/:id", CREATE, acceptManyPhotos, async (req, res, next) => {
  try {
    const _id = oid(req.params.id);
    const db = await connectToDatabase();
    const d = _id ? await db.collection(DRAFTS).findOne({ _id, status: "draft" }) : null;
    if (!d) return res.status(404).json({ success: false, message: "This draft was already submitted or deleted" });
    const b = req.body || {};
    let cfg;
    let owner = {};
    if (d.modelId) {
      const model = await draftModel(db, d.modelId);
      if (!model) return res.status(404).json({ success: false, message: "Model not found" });
      cfg = BRANDS[model.brand];
    } else {
      // made outside a model: the brand and category may change with it
      const lb = looseBrand(str(b.deviceBrand) || str(b.brand) ? b : { brand: d.brand, deviceBrand: d.deviceBrand });
      if (lb.error) return bad(res, lb.error);
      cfg = lb.cfg;
      owner = { brand: lb.key || null, deviceBrand: lb.deviceBrand, categoryId: b.categoryId !== undefined ? str(b.categoryId) || null : d.categoryId || null };
    }
    const { fields, error } = draftFields(b, cfg);
    if (error) return bad(res, error);

    const old = d.images || [];
    const { images, error: photoError } = await draftImagesFrom(b, old, req.files || [], _id);
    if (photoError) return bad(res, photoError);
    for (const im of old) if (!images.some((x) => x.id === im.id)) await removeImage(im.key);

    const now = new Date();
    const set = { ...owner, ...fields, images, updatedAt: now, updatedBy: actor(req) };
    await db.collection(DRAFTS).updateOne({ _id }, { $set: set });
    return res.json({ success: true, draft: draftFull({ ...d, ...set }) });
  } catch (error) {
    if (error && error.status) return res.status(error.status).json({ success: false, message: error.message });
    next(error);
  }
});

// Delete = marked deleted (kept, photos too); gone from the page.
router.delete("/drafts/:id", CREATE, async (req, res, next) => {
  try {
    const _id = oid(req.params.id);
    const db = await connectToDatabase();
    const r = _id ? await db.collection(DRAFTS).updateOne({ _id, status: "draft" }, { $set: { status: "deleted", deletedAt: new Date(), deletedBy: actor(req) } }) : { matchedCount: 0 };
    if (!r.matchedCount) return res.status(404).json({ success: false, message: "Draft not found" });
    return res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
module.exports.BRANDS = BRANDS;
module.exports.modelKey = modelKey;
