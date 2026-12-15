// Shared price links — public side (2026-12-15).
//
// A staff-made private link (Price Monitoring → Shared price links) that a
// colleague's AI assistant searches for our prices. The token is the key; the
// link dies when staff turn it off or make a new one. Prices only — no cost,
// no stock (utils/partsPriceLinks.js).
//
//   GET /parts-prices/:token                      how to use the link
//   GET /parts-prices/:token?q=s24 plus screen imb      search by name words
//   GET /parts-prices/:token?q=s24 screen -plus -ultra  "-word" leaves names out
//   GET /parts-prices/:token?sku=15291,8691       exact SKUs
//   &limit=1..100 (default 40) · &format=json (default) | text
//
// Each answer carries every item's price on the four lists (Wholesale, SVIP,
// VIP, Platinum); null = no price on that list.

var express = require("express");
var router = express.Router();
var rateLimit = require("express-rate-limit");
const { connectToDatabase } = require("../../utils/mongodb");
const P = require("../../utils/partsPriceLinks");

const TOKEN_RE = /^[A-Za-z0-9_-]{20,40}$/;
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  keyGenerator: (req) => String(req.params.token || ""),
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  message: { success: false, message: "Too many requests — please wait a minute." },
});

const LIST_LABELS = P.LISTS.map((l) => l.label);
const NOTE =
  "iMobile (Melbourne) price lists for parts and accessories: Wholesale, SVIP, VIP and Platinum. " +
  "Prices are in AUD and exclude GST (10% GST is added on the invoice). " +
  "null / \"-\" = no price on that list: ask iMobile, don't work one out. " +
  "Prices only — no stock levels.";
const HOW =
  "Search with ?q= and a few words from the product name, e.g. ?q=s24 plus screen imb. Every word must be in the name; " +
  "the quality is a word too (imb, service pack, aftermarket, boe, ivolta, jk, oled...). " +
  "Put - in front of a word to leave names with it out, e.g. ?q=s24 screen -plus -ultra -fe. " +
  "Look up exact SKUs with ?sku=15291,8691. Add &format=text for a plain table. " +
  "When more items match than are shown (truncated true), add words to narrow the search.";

const melTime = (d) =>
  new Date(d).toLocaleString("en-AU", { timeZone: "Australia/Melbourne", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const money = (v) => (v == null ? "-" : v.toFixed(2));

router.get("/:token", limiter, async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("X-Robots-Tag", "noindex, nofollow");
  try {
    const token = String(req.params.token || "");
    if (!TOKEN_RE.test(token)) return res.status(404).json({ success: false, message: "This link isn't active." });
    const db = await connectToDatabase();
    const link = await db.collection(P.LINKS).findOne({ token, enabled: true });
    if (!link) return res.status(404).json({ success: false, message: "This link isn't active." });

    const q = String(req.query.q || "").trim();
    const sku = String(req.query.sku || "").trim();
    const format = String(req.query.format || "json").toLowerCase();
    const asText = format === "text" || format === "txt" || format === "md";
    const r = q || sku ? await P.search({ q, sku, limit: req.query.limit }) : null;

    const now = new Date();
    const set = { lastUsedAt: now };
    const upd = { $set: set, $inc: { uses: 1 } };
    if (r) {
      set.lastQuery = (q || "sku=" + sku).slice(0, 200);
      upd.$push = { recent: { $each: [{ q: q.slice(0, 200), sku: sku.slice(0, 200), results: r.total, at: now }], $slice: -30 } };
    }
    db.collection(P.LINKS)
      .updateOne({ _id: link._id }, upd)
      .catch((e) => console.error("Price link use count error:", e.message));

    if (!r) {
      if (asText) return res.type("text/plain; charset=utf-8").send(["iMobile price lists", NOTE, "", HOW].join("\n") + "\n");
      return res.json({ success: true, title: "iMobile price lists", note: NOTE, priceLists: LIST_LABELS, howToSearch: HOW, examples: ["?q=s24 plus screen imb", "?q=iphone 13 battery -mini -pro", "?sku=15291,8691", "?q=pixel 7a screen&format=text"] });
    }

    const more = r.truncated ? `Showing ${r.items.length} of ${r.total} — add words to narrow the search.` : null;
    const none = r.total ? null : "Nothing matched. Try fewer or different words (e.g. drop the colour or the quality), or check the SKU.";
    if (asText) {
      const lines = [
        `iMobile price lists — search: ${q || ""}${sku ? (q ? " | " : "") + "sku " + sku : ""} — ${r.total} match${r.total === 1 ? "" : "es"} (${melTime(now)} Melbourne)`,
        NOTE,
      ];
      if (more) lines.push(more);
      if (none) lines.push(none);
      if (r.items.length) {
        lines.push("", ["SKU", "Name", ...LIST_LABELS].join(" | "));
        for (const it of r.items) lines.push([it.sku, it.name, ...LIST_LABELS.map((l) => money(it.prices[l]))].join(" | "));
      }
      return res.type("text/plain; charset=utf-8").send(lines.join("\n") + "\n");
    }
    return res.json({
      success: true,
      query: r.query,
      sku: r.skus.length ? r.skus : undefined,
      total: r.total,
      shown: r.items.length,
      truncated: r.truncated,
      message: more || none || undefined,
      currency: "AUD",
      gst: "excluded",
      note: NOTE,
      priceLists: LIST_LABELS,
      items: r.items,
    });
  } catch (e) {
    console.error("Price link error:", e);
    return res.status(500).json({ success: false, message: "Something went wrong — please try again." });
  }
});

module.exports = router;
