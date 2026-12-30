// Inbound InFlow sales-order webhook.
//
// An external system (InFlow / a Flow automation) POSTs an invoice payload here;
// we upsert the customer + vendor and the sales order. Idempotent by
// invoiceNumber — a repeat webhook refreshes the invoice fields but PRESERVES
// paidAmount + payments (recorded in-app).
//
// totalAmount may be negative — a negative order is a CREDIT NOTE under the
// customer (it reduces what they owe).
//
// Payload (JSON body):
//   { invoiceNumber, vendor, customerName, invoiceDate ("DD/MM/YYYY"),
//     subtotal, tax, totalAmount,
//     lineItems: [{ sku, description, quantity, unitPrice, subTotal }] }
//
// Public (no JWT). Optional shared secret: if INFLOW_WEBHOOK_SECRET is set, the
// caller must send a matching `x-webhook-secret` header (or `secret` param).

var express = require("express");
var router = express.Router();
const { connectToDatabase } = require("../../utils/mongodb");

const ORDERS = "inflow_salesorders";
const CUSTOMERS = "inflow_customers";
const VENDORS = "inflow_vendors";
// Global customer-barcode → iMobile-SKU mapping list, maintained on the
// InFlow → SKU Mapping page. Applied at ingest so mapped orders arrive
// dispatch-ready without any manual step.
const SKU_MAP = "inflow_sku_map";

// Canonical vendor display names, keyed by the lowercased/whitespace-collapsed
// invoice title. Different casings or spacings of the same company on incoming
// invoices ("Ess International Pty LTD" / "...LTd") collapse to one entry so the
// dashboard groups them together. Add an alias by mapping its key to the wanted
// display name.
const VENDOR_CANONICAL = {
  "ess international pty ltd": "Ess International Pty Ltd",
};

function canonicalVendor(name) {
  const trimmed = String(name || "").trim();
  if (!trimmed) return trimmed;
  const key = trimmed.toLowerCase().replace(/\s+/g, " ");
  return VENDOR_CANONICAL[key] || trimmed;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// "DD/MM/YYYY" → Date (local midnight); falls back to Date parsing; null if bad.
function parseDMY(s) {
  if (s == null) return null;
  const str = String(s).trim();
  if (!str) return null;
  const m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) {
    const d = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
    return isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
}

// Upsert a customer/vendor by case-insensitive name; returns its _id.
async function upsertNamed(db, collection, name, now) {
  if (!name) return null;
  const nameLower = name.toLowerCase();
  const r = await db.collection(collection).findOneAndUpdate(
    { nameLower },
    { $setOnInsert: { name, nameLower, createdAt: now }, $set: { updatedAt: now } },
    { upsert: true, returnDocument: "after" },
  );
  const doc = r ? r.value || r : null;
  return doc ? doc._id : null;
}

// No two orders with the same number (user ask 2026-12-29: several people
// work in InFlow at once). The unique index is what guarantees it — a check
// before saving can't, when two saves land together. Made once per process;
// if it can't be made (duplicates already there) that is logged and the
// checks in the routes still apply.
let _orderIndexed = false;
async function ensureOrderIndexes(db) {
  if (_orderIndexed) return;
  try {
    await db.collection(ORDERS).createIndex({ invoiceNumber: 1 }, { unique: true, name: "invoice_number_unique" });
    _orderIndexed = true;
  } catch (e) {
    console.warn("InFlow order-number index not created:", (e && e.message) || e);
  }
}

async function handleWebhook(req, res) {
  try {
    const secret = process.env.INFLOW_WEBHOOK_SECRET;
    if (secret) {
      const provided =
        req.get("x-webhook-secret") ||
        (req.query && req.query.secret) ||
        (req.body && req.body.secret);
      if (provided !== secret) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
    }

    const p = req.body || {};
    const invoiceNumber = String(p.invoiceNumber || "").trim();
    if (!invoiceNumber) {
      return res.status(400).json({ success: false, message: "invoiceNumber is required" });
    }

    const db = await connectToDatabase();
    await ensureOrderIndexes(db);
    const now = new Date();
    const customerName = String(p.customerName || "").trim();
    const vendorName = canonicalVendor(p.vendor);

    const customerId = await upsertNamed(db, CUSTOMERS, customerName, now);
    const vendorId = await upsertNamed(db, VENDORS, vendorName, now);

    const lineItems = Array.isArray(p.lineItems)
      ? p.lineItems.map((li) => ({
          sku: String((li && li.sku) || "").trim(),
          description: String((li && li.description) || ""),
          quantity: num(li && li.quantity),
          unitPrice: num(li && li.unitPrice),
          subTotal: num(li && li.subTotal),
        }))
      : [];

    // Stamp the iMobile warehouse SKU on lines whose barcode has a mapping
    // in the global SKU Mapping list — mapped once, applied to every order.
    const barcodes = [...new Set(lineItems.map((li) => li.sku).filter(Boolean))];
    if (barcodes.length) {
      // Pending mappings (barcode imported without a SKU yet) don't stamp.
      const maps = await db
        .collection(SKU_MAP)
        .find({ barcode: { $in: barcodes }, sku: { $nin: ["", null] } })
        .toArray();
      const skuByBarcode = new Map(maps.map((m) => [m.barcode, m.sku]));
      for (const li of lineItems) {
        if (skuByBarcode.has(li.sku)) li.imbSku = skuByBarcode.get(li.sku);
      }
    }

    // Repeat webhooks replace lineItems wholesale — carry the warehouse's
    // dispatch progress (and any legacy imbSku stamp not covered by the
    // mapping list) over from the stored order. Greedy match on
    // sku+description so duplicate lines each keep their own values. The
    // fresh mapping above wins over a carried-over imbSku, so mapping
    // updates propagate on re-ingest.
    const existing = await db
      .collection(ORDERS)
      .findOne({ invoiceNumber }, { projection: { lineItems: 1 } });
    if (existing && Array.isArray(existing.lineItems)) {
      const pool = existing.lineItems.filter(
        (li) => li && (li.dispatchedQty != null || li.imbSku),
      );
      for (const li of lineItems) {
        const i = pool.findIndex(
          (old) => old.sku === li.sku && old.description === li.description,
        );
        if (i !== -1) {
          if (pool[i].imbSku && !li.imbSku) li.imbSku = pool[i].imbSku;
          if (pool[i].dispatchedQty != null) li.dispatchedQty = pool[i].dispatchedQty;
          if (pool[i].dispatchedAt) li.dispatchedAt = pool[i].dispatchedAt;
          pool.splice(i, 1);
        }
      }
    }

    const totalAmount = num(p.totalAmount);
    const set = {
      vendor: vendorName || null,
      vendorId,
      customerName: customerName || null,
      customerId,
      invoiceDate: parseDMY(p.invoiceDate),
      invoiceDateRaw: p.invoiceDate != null ? String(p.invoiceDate) : null,
      // S3 object key of the invoice PDF (joined to a base URL for preview).
      invoiceUrl: p.invoiceUrl != null && String(p.invoiceUrl).trim() ? String(p.invoiceUrl).trim() : null,
      subtotal: num(p.subtotal),
      tax: num(p.tax),
      totalAmount,
      isCreditNote: totalAmount < 0,
      lineItems,
      updatedAt: now,
    };

    const save = () =>
      db.collection(ORDERS).findOneAndUpdate(
        { invoiceNumber },
        {
          $set: set,
          // preserve in-app payment state across repeat webhooks
          $setOnInsert: {
            invoiceNumber,
            paidAmount: 0,
            payments: [],
            createdAt: now,
            source: "webhook",
          },
        },
        { upsert: true, returnDocument: "after" },
      );
    let r;
    try {
      r = await save();
    } catch (e) {
      // The same order sent twice at the same moment: the other call made
      // it first (unique order number) — this one then updates that order.
      if (!e || e.code !== 11000) throw e;
      r = await save();
    }
    const doc = r ? r.value || r : null;

    return res.json({
      success: true,
      id: doc ? doc._id : null,
      invoiceNumber,
      isCreditNote: totalAmount < 0,
    });
  } catch (error) {
    console.error("InFlow webhook error:", error);
    return res.status(500).json({ success: false, message: "Failed to record sales order" });
  }
}

// Accept GET or POST so it works with whatever the caller is configured for.
router.all("/", handleWebhook);

module.exports = router;
// Shared with the authenticated create-order endpoint (routes/inflowRoutes),
// so an uploaded order lands with exactly the webhook's shape and side
// effects — same vendor canonicalisation, date parsing and name upserts.
module.exports.canonicalVendor = canonicalVendor;
module.exports.parseDMY = parseDMY;
module.exports.upsertNamed = upsertNamed;
module.exports.ensureOrderIndexes = ensureOrderIndexes;
