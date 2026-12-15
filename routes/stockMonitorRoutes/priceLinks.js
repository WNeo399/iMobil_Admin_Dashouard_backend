// Shared price links — staff side (2026-12-15). Price Monitoring → Shared
// price links: private links a colleague's AI assistant searches for our
// prices on the four price lists (public side: GET /parts-prices/:token,
// routes/partsPricePublicRoutes; search in utils/partsPriceLinks.js).
//
//   GET    /stock-monitor/price-links                 the links + their use
//   POST   /stock-monitor/price-links                 { name, note, enabled }
//   PUT    /stock-monitor/price-links/:id             same fields
//   POST   /stock-monitor/price-links/:id/new-link    new token (the old link dies)
//   DELETE /stock-monitor/price-links/:id
//
// All of it needs zoho:stock:edit (whoever may change the prices).

var express = require("express");
var router = express.Router();
const { ObjectId } = require("mongodb");
const { connectToDatabase } = require("../../utils/mongodb");
const { requirePermission } = require("../../middleware/auth");
const P = require("../../utils/partsPriceLinks");

const EDIT = requirePermission("zoho:stock:edit");
const actor = (req) => (req.user && req.user.username) || null;
const badId = (id) => !ObjectId.isValid(String(id || ""));
const clean = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();

// The link points at the backend's public address (it serves the search).
const BASE = () =>
  String(process.env.PRICE_LINK_BASE_URL || process.env.STOCK_FEED_BASE_URL || "https://imbadmin-back.up.railway.app").replace(/\/+$/, "");
const withUrl = (l) => {
  const { recent, ...rest } = l;
  return { ...rest, url: `${BASE()}/parts-prices/${l.token}`, recent: (recent || []).slice().reverse() };
};

let indexed = false;
async function db() {
  const d = await connectToDatabase();
  if (!indexed) {
    await d.collection(P.LINKS).createIndex({ token: 1 }, { unique: true });
    indexed = true;
  }
  return d;
}

function fields(body) {
  const b = body || {};
  const out = {};
  if (b.name !== undefined) out.name = clean(b.name).slice(0, 80);
  if (b.note !== undefined) out.note = clean(b.note).slice(0, 300);
  if (b.enabled !== undefined) out.enabled = b.enabled === true || b.enabled === "true";
  return out;
}

const doc = (r) => (r && r.value !== undefined ? r.value : r);

router.get("/", EDIT, async (req, res) => {
  try {
    const d = await db();
    const links = await d.collection(P.LINKS).find({}).sort({ createdAt: -1 }).toArray();
    return res.json({ success: true, links: links.map(withUrl) });
  } catch (e) {
    console.error("Price links error:", e);
    return res.status(500).json({ success: false, message: "Failed to load the links" });
  }
});

router.post("/", EDIT, async (req, res) => {
  try {
    const f = fields(req.body);
    if (!f.name) return res.status(400).json({ success: false, message: "Enter who the link is for" });
    const d = await db();
    const now = new Date();
    const link = {
      name: f.name,
      note: f.note || "",
      enabled: f.enabled !== false,
      token: P.newToken(),
      tokenAt: now,
      uses: 0,
      lastUsedAt: null,
      lastQuery: "",
      recent: [],
      createdAt: now,
      createdBy: actor(req),
      updatedAt: now,
      updatedBy: actor(req),
    };
    const r = await d.collection(P.LINKS).insertOne(link);
    return res.json({ success: true, link: withUrl({ ...link, _id: r.insertedId }) });
  } catch (e) {
    console.error("Price links add error:", e);
    return res.status(500).json({ success: false, message: "Failed to make the link" });
  }
});

router.put("/:id", EDIT, async (req, res) => {
  try {
    if (badId(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const f = fields(req.body);
    if (f.name !== undefined && !f.name) return res.status(400).json({ success: false, message: "Enter who the link is for" });
    const d = await db();
    const r = await d
      .collection(P.LINKS)
      .findOneAndUpdate({ _id: new ObjectId(req.params.id) }, { $set: { ...f, updatedAt: new Date(), updatedBy: actor(req) } }, { returnDocument: "after" });
    const l = doc(r);
    if (!l) return res.status(404).json({ success: false, message: "Link not found" });
    return res.json({ success: true, link: withUrl(l) });
  } catch (e) {
    console.error("Price links edit error:", e);
    return res.status(500).json({ success: false, message: "Failed to save the link" });
  }
});

router.post("/:id/new-link", EDIT, async (req, res) => {
  try {
    if (badId(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const d = await db();
    const now = new Date();
    const r = await d
      .collection(P.LINKS)
      .findOneAndUpdate({ _id: new ObjectId(req.params.id) }, { $set: { token: P.newToken(), tokenAt: now, updatedAt: now, updatedBy: actor(req) } }, { returnDocument: "after" });
    const l = doc(r);
    if (!l) return res.status(404).json({ success: false, message: "Link not found" });
    return res.json({ success: true, link: withUrl(l) });
  } catch (e) {
    console.error("Price links new link error:", e);
    return res.status(500).json({ success: false, message: "Failed to make a new link" });
  }
});

router.delete("/:id", EDIT, async (req, res) => {
  try {
    if (badId(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const d = await db();
    const r = await d.collection(P.LINKS).deleteOne({ _id: new ObjectId(req.params.id) });
    if (!r.deletedCount) return res.status(404).json({ success: false, message: "Link not found" });
    return res.json({ success: true });
  } catch (e) {
    console.error("Price links delete error:", e);
    return res.status(500).json({ success: false, message: "Failed to remove the link" });
  }
});

module.exports = router;
