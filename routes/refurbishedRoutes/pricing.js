// Refurbished Device → Pricing (user 2026-12-21: "a new page for
// pricing … use the PDF price for those models already in the file; models
// we have in stock but no price need a missing price section where users
// can input a price").
//
// ONE price list: the Stock Chat's (refurb_stock_chat_prices) — the customer
// stock page, the WhatsApp bot and the wholesale list all sell from it, so a
// price saved here shows there at once. Most rows came from the CrazyParts
// used-phone list PDF (07 Sep 2026; updatedBy "claude-import (CrazyParts …)").
// See utils/stockChat.js pricingOverview for what the page gets.
//
//   GET    /refurbished/pricing[?fresh=1]   by model: storage rows × chat grade cells   (refurb:price:view)
//   PUT    /refurbished/pricing/prices      { rows: [{ model, storage, grade, price, currency? }], remove: [id] }
//                                           → each row saved on its Model + Storage + Grade (added or
//                                             updated), the ids removed (a cleared cell); any bad row
//                                             stops the save   (refurb:price:manage)
//   DELETE /refurbished/pricing/prices/:id  (refurb:price:manage)
//   GET    /refurbished/pricing/stock-list[?fresh=1]
//                                           the wholesale stock list as an Excel workbook: what a
//                                           customer may buy, by section, with its price ex GST or
//                                           "Contact us" — no costs (utils/wholesaleStockList;
//                                           user 2026-12-29)   (refurb:price:view)
//
// Admin (*:*:*) and iMobile Admin (refurb:*:*) hold both permissions.
var express = require("express");
var router = express.Router();
const { ObjectId } = require("mongodb");
const { connectToDatabase } = require("../../utils/mongodb");
const { requirePermission } = require("../../middleware/auth");
const SC = require("../../utils/stockChat");
const { stockListWorkbook } = require("../../utils/wholesaleStockList");

const VIEW = requirePermission("refurb:price:view");
const MANAGE = requirePermission("refurb:price:manage");
const MAX_ROWS = 300;
const HISTORY_KEEP = 20;

const actor = (req) => (req.user && (req.user.username || req.user.email)) || null;

router.get("/", VIEW, async (req, res) => {
  try {
    const fresh = req.query.fresh === "1" || req.query.fresh === "true";
    const overview = await SC.pricingOverview({ fresh });
    return res.json({ success: true, ...overview });
  } catch (e) {
    console.error("Refurb pricing overview error:", e);
    return res.status(500).json({ success: false, message: "Failed to load the prices" });
  }
});

router.get("/stock-list", VIEW, async (req, res) => {
  try {
    const fresh = req.query.fresh === "1" || req.query.fresh === "true";
    const list = await stockListWorkbook({ fresh });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${list.filename}"`);
    await list.wb.xlsx.write(res);
    res.end();
  } catch (e) {
    console.error("Refurb stock list export error:", e);
    if (!res.headersSent) res.status(500).json({ success: false, message: "Failed to build the stock list" });
  }
});

router.put("/prices", MANAGE, async (req, res) => {
  try {
    const raw = Array.isArray(req.body && req.body.rows) ? req.body.rows : [];
    const removeRaw = Array.isArray(req.body && req.body.remove) ? req.body.remove : [];
    if (!raw.length && !removeRaw.length) return res.status(400).json({ success: false, message: "No prices to save" });
    if (raw.length + removeRaw.length > MAX_ROWS) return res.status(400).json({ success: false, message: `At most ${MAX_ROWS} prices at a time` });
    if (removeRaw.some((id) => !ObjectId.isValid(String(id)))) return res.status(400).json({ success: false, message: "Bad price id" });
    const removeIds = [...new Set(removeRaw.map(String))].map((id) => new ObjectId(id));
    const rows = new Map();
    const errors = [];
    raw.forEach((r, i) => {
      const p = SC.parsePriceRow(r);
      if (p.error) errors.push(`Row ${i + 1}: ${p.error}`);
      else rows.set([p.row.modelKey, p.row.storageKey, p.row.gradeKey].join("|"), p.row); // a later duplicate wins
    });
    if (errors.length) {
      return res.status(400).json({ success: false, message: errors.length === 1 ? errors[0] : `${errors.length} prices can't be saved`, errors: errors.slice(0, 50) });
    }
    const db = await connectToDatabase();
    const P = db.collection(SC.PRICES);
    const list = [...rows.values()];
    const before = list.length ? await P.find({ $or: list.map((r) => ({ modelKey: r.modelKey, storageKey: r.storageKey, gradeKey: r.gradeKey })) }).toArray() : [];
    const was = new Map(before.map((r) => [[r.modelKey, r.storageKey, r.gradeKey].join("|"), r]));
    const now = new Date();
    const who = actor(req);
    let added = 0;
    let updated = 0;
    let unchanged = 0;
    const ops = [];
    for (const r of list) {
      const old = was.get([r.modelKey, r.storageKey, r.gradeKey].join("|"));
      if (old && old.price === r.price && (old.currency || "AUD") === r.currency) {
        unchanged += 1;
        continue;
      }
      if (old) updated += 1;
      else added += 1;
      ops.push({
        updateOne: {
          filter: { modelKey: r.modelKey, storageKey: r.storageKey, gradeKey: r.gradeKey },
          update: {
            $set: { ...r, updatedAt: now, updatedBy: who },
            $setOnInsert: { createdAt: now, createdBy: who },
            // what each change was, newest last (the page's own saves)
            $push: { history: { $each: [{ at: now, by: who, from: old ? old.price : null, to: r.price, currency: r.currency }], $slice: -HISTORY_KEEP } },
          },
          upsert: true,
        },
      });
    }
    if (ops.length) await P.bulkWrite(ops, { ordered: false });
    const removed = removeIds.length ? (await P.deleteMany({ _id: { $in: removeIds } })).deletedCount : 0;
    return res.json({ success: true, saved: added + updated, added, updated, unchanged, removed });
  } catch (e) {
    console.error("Refurb pricing save error:", e);
    return res.status(500).json({ success: false, message: "Failed to save the prices" });
  }
});

router.delete("/prices/:id", MANAGE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const db = await connectToDatabase();
    const r = await db.collection(SC.PRICES).deleteOne({ _id: new ObjectId(req.params.id) });
    if (!r.deletedCount) return res.status(404).json({ success: false, message: "Price not found" });
    return res.json({ success: true });
  } catch (e) {
    console.error("Refurb pricing delete error:", e);
    return res.status(500).json({ success: false, message: "Failed to delete the price" });
  }
});

module.exports = router;
