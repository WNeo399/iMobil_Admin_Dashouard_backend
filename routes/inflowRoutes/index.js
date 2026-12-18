// InFlow — sales orders + customers, ingested via the public webhook
// (routes/inflowWebhookRoutes). Read-only listing plus admin payment recording.
//
//   GET  /inflow/salesorders            paginated, filterable list
//   GET  /inflow/salesorders/:id        one order (line items + payments)
//   POST /inflow/salesorders/:id/payment   record a payment  (inflow:order:payment)
//   GET  /inflow/customers              per-customer aggregates
//   GET  /inflow/filters                distinct customers / vendors
//
// balance = totalAmount - paidAmount. status is derived:
//   totalAmount < 0 → "credit"  (a credit note under the customer)
//   paidAmount <= 0 → "unpaid"; paid < total → "partial"; else "paid".

var express = require("express");
var router = express.Router();
const { ObjectId } = require("mongodb");
const { connectToDatabase } = require("../../utils/mongodb");
const { requirePermission } = require("../../middleware/auth");
const { hasPermission } = require("../../constants/roles");
const { hashPassword } = require("../../utils/authToken");
const {
  getViewData,
  handleZohoInventoryPostRequest,
} = require("../../utils/zohoRequest");

const {
  canonicalVendor,
  parseDMY,
  upsertNamed,
} = require("../inflowWebhookRoutes");
// Live Blackbelt report fetch for the portal's My Devices detail.
const blackbelt = require("../../utils/blackbelt");

const VIEW_ORDERS = requirePermission("inflow:order:view");
const VIEW_CUSTOMERS = requirePermission("inflow:customer:view");
const PAY = requirePermission("inflow:order:payment");
const CREATE = requirePermission("inflow:order:create");
const PORTAL = requirePermission("inflow:portal:manage");
const STATEMENT = requirePermission("inflow:statement:view");
// My Devices — the Devices Customer role (2026-11-09), linked per login to
// a Refurbished customer (users.refurbCustomerId).
const DEVICES_PORTAL = requirePermission("refurb:portal:view");
// An InFlow Customer login, whether that is its only role or held with
// Devices Customer.
const INFLOW_LOGIN = { $or: [{ role: "inflow-customer" }, { roles: "inflow-customer" }] };

const ORDERS = "inflow_salesorders";
const CUSTOMERS = "inflow_customers";
const VENDORS = "inflow_vendors";
const USERS = "users";
// Refurbished Device module collections — read-only here, for the portal's
// Devices tab (an inflow customer can be linked to a refurb customer).
const REFURB_CUSTOMERS = "refurb_customers";
const REFURB_SALES_ORDERS = "refurb_sales_orders";
const REFURB_DEVICES = "refurb_devices";
// Global customer-barcode → iMobile-SKU mapping list (InFlow → SKU
// Mapping page). Each barcode is mapped ONCE; saving a mapping
// retro-applies it to existing orders' line items and the webhook looks
// it up for every future order, so mapped orders arrive dispatch-ready.
const SKU_MAP = "inflow_sku_map";

// Manually uploaded dispatch lists (Order Dispatch → Upload List). Kept in
// their own collection — NOT inflow_salesorders — so they can never leak
// into the Sales Orders page or customer aggregates. Each doc carries a
// hand-typed invoiceNumber and pre-mapped lineItems. A record can be
// linked to a sales order (at upload time or later) — the link is PURELY a
// relationship (linkedOrderId + linkedInvoiceNumber); nothing is
// transferred and the record stays on the dispatch list, where the
// warehouse keeps dispatching from it.
const DISPATCH_UPLOADS = "inflow_dispatch_uploads";

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
function round2(v) {
  return Math.round(num(v) * 100) / 100;
}
function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// The webhook stores just the invoice PDF's S3 object key; join it to a base
// URL (override with INFLOW_INVOICE_BASE_URL) so the UI can preview it.
const INVOICE_BASE = (
  process.env.INFLOW_INVOICE_BASE_URL ||
  "https://imobile-airtable-files.s3.us-east-1.amazonaws.com/"
).replace(/\/?$/, "/");

function withPdf(o) {
  if (!o) return o;
  const u = o.invoiceUrl;
  o.invoicePdfUrl = u
    ? /^https?:\/\//i.test(u)
      ? u
      : INVOICE_BASE + String(u).replace(/^\/+/, "")
    : null;
  return o;
}

// ── Generated invoices (orders with no InFlow PDF) ─────────────────
// The browser draws the invoice in InFlow's layout from the order and the
// parties' invoice details. Those details are not in the webhook, so they
// are kept on the vendor / customer records (invoiceDetails) and edited
// from Sales Orders. Free text, trimmed; a blank field is left out.
const PARTY_FIELDS = {
  vendor: ["address", "email", "phone", "abn"],
  customer: ["billingAddress", "shippingAddress", "contact", "phone", "paymentTerms"],
};
function cleanDetails(src, keys) {
  const out = {};
  for (const k of keys) {
    const v = String((src && src[k]) || "").trim().slice(0, 500);
    if (v) out[k] = v;
  }
  return out;
}
async function findParty(db, coll, id, name) {
  const proj = { projection: { name: 1, invoiceDetails: 1 } };
  if (id && ObjectId.isValid(String(id))) {
    const d = await db.collection(coll).findOne({ _id: new ObjectId(String(id)) }, proj);
    if (d) return d;
  }
  if (name) return db.collection(coll).findOne({ nameLower: String(name).toLowerCase() }, proj);
  return null;
}
// { vendor: { name, address?, email?, phone?, abn? }, customer: { name, billingAddress?, … } }
async function invoiceParties(db, order) {
  const [v, c] = await Promise.all([
    findParty(db, VENDORS, order.vendorId, order.vendor),
    findParty(db, CUSTOMERS, order.customerId, order.customerName),
  ]);
  return {
    vendor: { name: order.vendor || (v && v.name) || "", ...cleanDetails(v && v.invoiceDetails, PARTY_FIELDS.vendor) },
    customer: { name: order.customerName || (c && c.name) || "", ...cleanDetails(c && c.invoiceDetails, PARTY_FIELDS.customer) },
  };
}

// Derived balance + status, added via aggregation so we can also filter on them.
const DERIVED = {
  balance: { $subtract: [{ $ifNull: ["$totalAmount", 0] }, { $ifNull: ["$paidAmount", 0] }] },
  lineItemCount: { $size: { $ifNull: ["$lineItems", []] } },
  status: {
    $switch: {
      branches: [
        { case: { $lt: [{ $ifNull: ["$totalAmount", 0] }, 0] }, then: "credit" },
        { case: { $lte: [{ $ifNull: ["$paidAmount", 0] }, 0] }, then: "unpaid" },
        { case: { $lt: [{ $ifNull: ["$paidAmount", 0] }, "$totalAmount"] }, then: "partial" },
      ],
      default: "paid",
    },
  },
};

// Attach dispatch state to sales-order rows: whether a dispatch record is
// linked and, if so, its progress. Drives the Sales Orders page — a linked
// order gets the "Dispatch Status" action, an unlinked one is offered
// create/link inside its detail dialog instead.
// A dispatch record's status from its quantities: pending / partial /
// dispatched — or "closed" once someone closed it with quantity still
// undispatched (user ask 2026-10-07); a fully dispatched record stays
// "dispatched" either way.
function dispatchStatusOf(rec, ordered, dispatched) {
  const base = dispatched <= 0 ? "pending" : dispatched < ordered ? "partial" : "dispatched";
  return rec && rec.closed && base !== "dispatched" ? "closed" : base;
}
const CLOSED_MSG = "This dispatch is closed — reopen it to dispatch more";

async function attachDispatchState(db, orders) {
  const list = (orders || []).filter(Boolean);
  if (!list.length) return orders;
  const ids = list.map((o) => o._id).filter(Boolean);
  if (!ids.length) return orders;
  const recs = await db
    .collection(DISPATCH_UPLOADS)
    .find(
      { linkedOrderId: { $in: ids } },
      { projection: { linkedOrderId: 1, invoiceNumber: 1, lineItems: 1, closed: 1 } },
    )
    .toArray();
  const byOrder = new Map();
  const recByOrder = new Map();
  for (const r of recs) {
    const items = Array.isArray(r.lineItems) ? r.lineItems : [];
    const ordered = items.reduce((s, li) => s + num(li && li.quantity), 0);
    const dispatched = items.reduce((s, li) => s + num(li && li.dispatchedQty), 0);
    recByOrder.set(String(r.linkedOrderId), r);
    byOrder.set(String(r.linkedOrderId), {
      dispatchLinked: true,
      dispatchRecordId: r._id,
      dispatchInvoiceNumber: r.invoiceNumber || "",
      dispatchOrderedQty: ordered,
      dispatchDispatchedQty: dispatched,
      dispatchStatus: dispatchStatusOf(r, ordered, dispatched),
    });
  }
  for (const o of list) {
    Object.assign(o, byOrder.get(String(o._id)) || { dispatchLinked: false });

    // Per-line dispatch progress, for the order detail dialog. The dispatch
    // record is a separate document (its lines are never written back onto
    // the order), so match them up by barcode — pooling per barcode and
    // filling the order's lines in turn, so duplicate lines of the same
    // product each get their share.
    const rec = recByOrder.get(String(o._id));
    if (rec && Array.isArray(o.lineItems) && o.lineItems.length) {
      const pool = new Map();
      for (const li of rec.lineItems || []) {
        if (!li) continue;
        const bc = String(li.sku || "");
        pool.set(bc, (pool.get(bc) || 0) + num(li.dispatchedQty));
      }
      for (const li of o.lineItems) {
        if (!li) continue;
        const bc = String(li.sku || "");
        const want = num(li.quantity);
        const avail = pool.get(bc) || 0;
        const take = Math.max(0, Math.min(avail, want));
        pool.set(bc, avail - take);
        li.dispatchedQty = take;
        // A closed record's unfinished lines read "closed" too.
        li.dispatchStatus = dispatchStatusOf(rec, want, take);
      }
    }
  }
  return orders;
}

function statusOf(total, paid) {
  if (total < 0) return "credit";
  if (paid <= 0) return "unpaid";
  if (paid < total) return "partial";
  return "paid";
}

// ── GET /inflow/salesorders ─────────────────────────────────────────
router.get("/salesorders", VIEW_ORDERS, async (req, res) => {
  try {
    const db = await connectToDatabase();
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 25, 1), 200);

    const match = {};
    if (req.query.customer) match.customerName = String(req.query.customer);
    if (req.query.vendor) match.vendor = String(req.query.vendor);
    const type = String(req.query.type || "");
    if (type === "credit") match.totalAmount = { $lt: 0 };
    else if (type === "invoice") match.totalAmount = { $gte: 0 };
    const search = String(req.query.search || "").trim();
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      match.$or = [{ invoiceNumber: rx }, { customerName: rx }, { vendor: rx }];
    }
    if (req.query.dateFrom || req.query.dateTo) {
      match.invoiceDate = {};
      if (req.query.dateFrom) match.invoiceDate.$gte = new Date(req.query.dateFrom);
      if (req.query.dateTo) {
        const d = new Date(req.query.dateTo);
        d.setHours(23, 59, 59, 999);
        match.invoiceDate.$lte = d;
      }
    }

    const statusFilter = ["unpaid", "partial", "paid", "credit"].includes(req.query.status)
      ? req.query.status
      : null;
    const sortField = ["invoiceDate", "totalAmount", "paidAmount", "balance", "customerName", "invoiceNumber"].includes(req.query.sort)
      ? req.query.sort
      : "invoiceDate";
    const sortDir = String(req.query.order).toLowerCase() === "asc" ? 1 : -1;

    const [agg] = await db
      .collection(ORDERS)
      .aggregate([
        { $match: match },
        { $addFields: DERIVED },
        ...(statusFilter ? [{ $match: { status: statusFilter } }] : []),
        { $sort: { [sortField]: sortDir, _id: -1 } },
        {
          $facet: {
            rows: [
              { $skip: (page - 1) * pageSize },
              { $limit: pageSize },
              { $project: { lineItems: 0, payments: 0 } },
            ],
            total: [{ $count: "n" }],
          },
        },
      ])
      .toArray();

    const rows = ((agg && agg.rows) || []).map(withPdf);
    await attachDispatchState(db, rows);
    return res.json({
      success: true,
      page,
      pageSize,
      total: agg && agg.total && agg.total[0] ? agg.total[0].n : 0,
      rows,
    });
  } catch (e) {
    console.error("InFlow orders list error:", e);
    return res.status(500).json({ success: false, message: "Failed to load sales orders" });
  }
});

// ── POST /inflow/salesorders — create an order from an uploaded list ─
// The dashboard-side twin of the ingestion webhook: the user types the
// order number, picks the supplier + customer, and uploads the item list
// (parsed to rows in the browser). Same document shape and side effects
// as a webhook ingest — customer/vendor upserted, SKU mappings stamped so
// a mapped order arrives dispatch-ready — but a duplicate order number is
// refused instead of refreshed: this is manual entry, and silently
// overwriting a real order would hide a typo.
router.post("/salesorders", CREATE, async (req, res) => {
  try {
    const p = req.body || {};
    const invoiceNumber = String(p.invoiceNumber || "").trim();
    const customerName = String(p.customerName || "").trim();
    const vendorName = canonicalVendor(p.vendor);
    if (!invoiceNumber) {
      return res.status(400).json({ success: false, message: "Order number is required" });
    }
    if (!vendorName) {
      return res.status(400).json({ success: false, message: "Supplier is required" });
    }
    if (!customerName) {
      return res.status(400).json({ success: false, message: "Customer is required" });
    }

    const lineItems = [];
    for (const li of Array.isArray(p.lineItems) ? p.lineItems : []) {
      if (!li) continue;
      const sku = String(li.sku == null ? "" : li.sku).trim();
      const description = String(li.description == null ? "" : li.description).trim();
      // Our own (Zoho) SKU, when the line was typed in and a product picked
      // (2026-12-15) — stored as the dispatch SKU; beats the barcode mapping.
      const imbSku = String(li.imbSku == null ? "" : li.imbSku).trim();
      const quantity = num(li.quantity);
      const unitPrice = round2(li.unitPrice);
      if ((!sku && !description && !imbSku) || quantity <= 0) continue;
      const line = {
        sku,
        description,
        quantity,
        unitPrice,
        subTotal: round2(li.subTotal == null || li.subTotal === "" ? quantity * unitPrice : li.subTotal),
      };
      if (imbSku) line.imbSku = imbSku;
      // The supplier's own item number, when the file carries one — kept
      // for reference; nothing downstream keys on it.
      const itemNo = String(li.itemNo == null ? "" : li.itemNo).trim();
      if (itemNo) line.itemNo = itemNo;
      lineItems.push(line);
    }
    if (!lineItems.length) {
      return res.status(400).json({ success: false, message: "No usable line items in the file" });
    }

    const db = await connectToDatabase();
    const dup = await db
      .collection(ORDERS)
      .findOne({ invoiceNumber }, { projection: { _id: 1 } });
    if (dup) {
      return res
        .status(409)
        .json({ success: false, message: `Order ${invoiceNumber} already exists` });
    }

    const now = new Date();
    const customerId = await upsertNamed(db, CUSTOMERS, customerName, now);
    const vendorId = await upsertNamed(db, VENDORS, vendorName, now);

    const barcodes = [...new Set(lineItems.filter((li) => !li.imbSku).map((li) => li.sku).filter(Boolean))];
    let mapped = 0;
    if (barcodes.length) {
      const maps = await db
        .collection(SKU_MAP)
        .find({ barcode: { $in: barcodes }, sku: { $nin: ["", null] } })
        .toArray();
      const skuByBarcode = new Map(maps.map((m) => [m.barcode, m.sku]));
      for (const li of lineItems) {
        if (!li.imbSku && skuByBarcode.has(li.sku)) {
          li.imbSku = skuByBarcode.get(li.sku);
          mapped++;
        }
      }
    }

    const subtotal = round2(lineItems.reduce((s, li) => s + li.subTotal, 0));
    const tax = round2(p.tax);
    const totalAmount = round2(subtotal + tax);
    const dateRaw = p.invoiceDate != null && String(p.invoiceDate).trim() ? String(p.invoiceDate).trim() : null;
    const doc = {
      invoiceNumber,
      vendor: vendorName,
      vendorId,
      customerName,
      customerId,
      invoiceDate: parseDMY(dateRaw) || new Date(now.getFullYear(), now.getMonth(), now.getDate()),
      invoiceDateRaw: dateRaw,
      invoiceUrl: null,
      subtotal,
      tax,
      totalAmount,
      isCreditNote: totalAmount < 0,
      lineItems,
      paidAmount: 0,
      payments: [],
      source: "upload",
      createdBy: (req.user && (req.user.username || req.user.email)) || null,
      createdAt: now,
      updatedAt: now,
    };
    const r = await db.collection(ORDERS).insertOne(doc);
    return res.json({
      success: true,
      id: r.insertedId,
      invoiceNumber,
      lines: lineItems.length,
      mapped,
      subtotal,
      totalAmount,
    });
  } catch (e) {
    console.error("InFlow create order error:", e);
    return res.status(500).json({ success: false, message: "Failed to create sales order" });
  }
});

// ── GET /inflow/salesorders/:id ─────────────────────────────────────
router.get("/salesorders/:id", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const [order] = await db
      .collection(ORDERS)
      .aggregate([{ $match: { _id: new ObjectId(req.params.id) } }, { $addFields: DERIVED }])
      .toArray();
    if (!order) return res.status(404).json({ success: false, message: "Not found" });
    await attachDispatchState(db, [order]);
    // no InFlow PDF: what the generated invoice shows for the two parties
    if (!order.invoiceUrl) order.invoiceParties = await invoiceParties(db, order);
    return res.json({ success: true, order: withPdf(order) });
  } catch (e) {
    console.error("InFlow order detail error:", e);
    return res.status(500).json({ success: false, message: "Failed to load order" });
  }
});

// ── PUT /inflow/salesorders/:id/invoice-details ─────────────────────
// The vendor's and customer's details on generated invoices, edited from
// one of their orders. Body: { vendor: { address, email, phone, abn },
// customer: { billingAddress, shippingAddress, contact, phone, paymentTerms } }.
// Saved on the vendor / customer records, so every order of theirs uses them.
router.put("/salesorders/:id/invoice-details", CREATE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const order = await db.collection(ORDERS).findOne(
      { _id: new ObjectId(req.params.id) },
      { projection: { vendor: 1, vendorId: 1, customerName: 1, customerId: 1 } },
    );
    if (!order) return res.status(404).json({ success: false, message: "Not found" });
    const b = req.body || {};
    const now = new Date();
    const save = async (coll, id, name, details) => {
      if (!name && !id) return;
      const found = await findParty(db, coll, id, name);
      if (found) {
        await db.collection(coll).updateOne({ _id: found._id }, { $set: { invoiceDetails: details, invoiceDetailsAt: now } });
      } else if (name) {
        await db.collection(coll).insertOne({ name, nameLower: String(name).toLowerCase(), createdAt: now, updatedAt: now, invoiceDetails: details, invoiceDetailsAt: now });
      }
    };
    if (b.vendor) await save(VENDORS, order.vendorId, order.vendor, cleanDetails(b.vendor, PARTY_FIELDS.vendor));
    if (b.customer) await save(CUSTOMERS, order.customerId, order.customerName, cleanDetails(b.customer, PARTY_FIELDS.customer));
    return res.json({ success: true, invoiceParties: await invoiceParties(db, order) });
  } catch (e) {
    console.error("InFlow invoice details error:", e);
    return res.status(500).json({ success: false, message: "Failed to save the invoice details" });
  }
});

// ── PUT /inflow/salesorders/:id/invoice-number ──────────────────────
// Rename an order's invoice number. invoiceNumber is the webhook's identity
// key (repeat webhooks match on it), so this is mainly for fixing typos on
// dashboard-created orders or realigning with a number changed in InFlow.
// Real cross-references are by ObjectId; the display-string copies (linked
// dispatch records, credit-note payment rows, credit applications) are
// updated here so nothing shows the stale number.
router.put("/salesorders/:id/invoice-number", CREATE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const invoiceNumber = String((req.body || {}).invoiceNumber || "").trim();
    if (!invoiceNumber) {
      return res.status(400).json({ success: false, message: "Invoice number is required." });
    }

    const db = await connectToDatabase();
    const col = db.collection(ORDERS);
    const _id = new ObjectId(req.params.id);
    const order = await col.findOne({ _id }, { projection: { invoiceNumber: 1 } });
    if (!order) return res.status(404).json({ success: false, message: "Not found" });
    if (order.invoiceNumber === invoiceNumber) {
      return res.json({ success: true, invoiceNumber, changed: false });
    }

    // Same uniqueness rule as create — invoiceNumber identifies the order.
    const dup = await col.findOne({ invoiceNumber, _id: { $ne: _id } }, { projection: { _id: 1 } });
    if (dup) {
      return res.status(409).json({ success: false, message: `Order ${invoiceNumber} already exists` });
    }

    const now = new Date();
    await col.updateOne({ _id }, { $set: { invoiceNumber, updatedAt: now } });

    // Display-string copies. Each is best-effort by id, so a miss is a no-op.
    await db
      .collection(DISPATCH_UPLOADS)
      .updateMany({ linkedOrderId: _id }, { $set: { linkedInvoiceNumber: invoiceNumber } });
    // If this order is a credit note: payment rows on the invoices it paid.
    await col.updateMany(
      { "payments.creditNoteId": _id },
      { $set: { "payments.$[p].creditNoteNumber": invoiceNumber } },
      { arrayFilters: [{ "p.creditNoteId": _id }] },
    );
    // Applications recorded ON credit notes that were spent on this invoice.
    await col.updateMany(
      { "creditApplications.invoiceId": _id },
      { $set: { "creditApplications.$[a].invoiceNumber": invoiceNumber } },
      { arrayFilters: [{ "a.invoiceId": _id }] },
    );

    return res.json({
      success: true,
      invoiceNumber,
      changed: true,
      previous: order.invoiceNumber || "",
    });
  } catch (e) {
    console.error("InFlow rename invoice error:", e);
    return res.status(500).json({ success: false, message: "Failed to update the invoice number" });
  }
});

// ── PUT /inflow/salesorders/:id/prices ──────────────────────────────
// Line prices of an UNPAID order (user 2026-12-18): no payment or credit of
// any kind recorded, not a credit note. Body: { lines: [{ index, sku,
// unitPrice }], includeTax }. index = the line's position in lineItems; its
// sku must still match (the lines may have changed since the page loaded).
// A changed line's subTotal becomes qty × price; the order subtotal moves by
// the lines' difference (an order-level discount from InFlow stays); GST is
// 10% of the new subtotal when includeTax, else 0. Each edit is kept in
// priceEdits. An InFlow order's own PDF keeps its old prices, and a repeat
// webhook from InFlow replaces the lines again.
const MAX_UNIT_PRICE = 1000000;
router.put("/salesorders/:id/prices", CREATE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const body = req.body || {};
    const changes = Array.isArray(body.lines) ? body.lines : null;
    if (!changes) return res.status(400).json({ success: false, message: "No lines given" });
    if (typeof body.includeTax !== "boolean") {
      return res.status(400).json({ success: false, message: "Say whether GST is included" });
    }

    const db = await connectToDatabase();
    const col = db.collection(ORDERS);
    const _id = new ObjectId(req.params.id);
    const order = await col.findOne({ _id });
    if (!order) return res.status(404).json({ success: false, message: "Not found" });
    if (num(order.totalAmount) < 0 || order.isCreditNote) {
      return res.status(400).json({ success: false, message: "A credit note's prices can't be changed here" });
    }
    if (num(order.paidAmount) > 0 || (order.payments || []).length) {
      return res.status(400).json({ success: false, message: "Only an unpaid order's prices can be changed — this one has a payment" });
    }

    const lines = (order.lineItems || []).map((li) => ({ ...li }));
    if (changes.length > lines.length) {
      return res.status(400).json({ success: false, message: "More lines than the order has" });
    }
    const seen = new Set();
    const edited = [];
    let delta = 0;
    for (const c of changes) {
      const index = Number(c && c.index);
      if (!Number.isInteger(index) || index < 0 || index >= lines.length || seen.has(index)) {
        return res.status(400).json({ success: false, message: "Bad line" });
      }
      seen.add(index);
      const li = lines[index];
      if (String((c && c.sku) || "") !== String(li.sku || "")) {
        return res.status(409).json({ success: false, message: "The order's lines changed — reopen it and try again" });
      }
      const raw = c && c.unitPrice;
      const price = raw === "" || raw == null ? NaN : Number(raw);
      if (!Number.isFinite(price) || price < 0 || price > MAX_UNIT_PRICE) {
        return res.status(400).json({ success: false, message: `Line ${index + 1}: the price must be 0 or more` });
      }
      const to = round2(price);
      const from = round2(li.unitPrice);
      if (to === from) continue;
      const subTo = round2(num(li.quantity) * to);
      delta += subTo - round2(li.subTotal);
      edited.push({ index, sku: li.sku || "", description: li.description || "", quantity: num(li.quantity), from, to, subTotalFrom: round2(li.subTotal), subTotalTo: subTo });
      li.unitPrice = to;
      li.subTotal = subTo;
    }

    const subtotal = round2(num(order.subtotal) + delta);
    const tax = body.includeTax ? round2(subtotal * 0.1) : 0;
    const totalAmount = round2(subtotal + tax);
    if (!edited.length && tax === round2(order.tax)) {
      return res.json({ success: true, changed: false, subtotal: round2(order.subtotal), tax: round2(order.tax), totalAmount: round2(order.totalAmount) });
    }

    const now = new Date();
    const by = (req.user && (req.user.username || req.user.email)) || null;
    // only while still unpaid and unchanged since it was read (a payment or a
    // webhook in between refuses the edit rather than overwrite it)
    const r = await col.updateOne(
      {
        _id,
        updatedAt: order.updatedAt == null ? null : order.updatedAt,
        paidAmount: { $not: { $gt: 0 } },
        $or: [{ payments: { $exists: false } }, { payments: { $size: 0 } }],
      },
      {
        $set: { lineItems: lines, subtotal, tax, totalAmount, isCreditNote: totalAmount < 0, updatedAt: now },
        $push: {
          priceEdits: {
            at: now,
            by,
            lines: edited,
            subtotal: { from: round2(order.subtotal), to: subtotal },
            tax: { from: round2(order.tax), to: tax },
            totalAmount: { from: round2(order.totalAmount), to: totalAmount },
          },
        },
      },
    );
    if (!r.matchedCount) {
      return res.status(409).json({ success: false, message: "The order changed meanwhile (a payment or an update from InFlow) — reopen it and try again" });
    }
    return res.json({ success: true, changed: true, lines: edited.length, subtotal, tax, totalAmount });
  } catch (e) {
    console.error("InFlow order prices error:", e);
    return res.status(500).json({ success: false, message: "Failed to update the prices" });
  }
});

// ── GET /inflow/salesorders/:id/credits ─────────────────────────────
// Credit notes for THIS order's customer that still have credit to apply.
// available = paidAmount - totalAmount  (credit consumed lowers paidAmount).
router.get("/salesorders/:id/credits", PAY, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const order = await db
      .collection(ORDERS)
      .findOne({ _id: new ObjectId(req.params.id) }, { projection: { customerName: 1 } });
    if (!order) return res.status(404).json({ success: false, message: "Not found" });
    const name = order.customerName;
    if (!name) return res.json({ success: true, credits: [] });

    const docs = await db
      .collection(ORDERS)
      .find(
        { customerName: name, totalAmount: { $lt: 0 } },
        { projection: { invoiceNumber: 1, invoiceDate: 1, invoiceDateRaw: 1, vendor: 1, totalAmount: 1, paidAmount: 1 } },
      )
      .toArray();

    const credits = docs
      .map((c) => {
        const creditAmount = -num(c.totalAmount);
        const available = num(c.paidAmount) - num(c.totalAmount);
        return {
          _id: c._id,
          invoiceNumber: c.invoiceNumber,
          invoiceDate: c.invoiceDate,
          invoiceDateRaw: c.invoiceDateRaw,
          vendor: c.vendor || null,
          creditAmount,
          applied: creditAmount - available,
          available,
        };
      })
      .filter((c) => c.available > 0.005)
      .sort((a, b) => new Date(a.invoiceDate || 0) - new Date(b.invoiceDate || 0));

    return res.json({ success: true, credits });
  } catch (e) {
    console.error("InFlow credits list error:", e);
    return res.status(500).json({ success: false, message: "Failed to load credits" });
  }
});

// ── POST /inflow/salesorders/:id/payment ────────────────────────────
// Records a cash payment and/or applies available credit notes against the
// order balance. Body: { amount, date, note, credits: [{ creditNoteId, amount }] }.
// Applying credit is a transfer: the invoice's paidAmount goes up, and the
// credit note's paidAmount goes down (consuming its available credit), so the
// customer's overall balance is unchanged.
router.post("/salesorders/:id/payment", PAY, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const body = req.body || {};
    const amount = Number(body.amount) || 0;
    const hasCash = Number.isFinite(amount) && amount !== 0;

    // Parse + sanitise the requested credit applications.
    const credits = [];
    for (const c of Array.isArray(body.credits) ? body.credits : []) {
      if (!c || !ObjectId.isValid(c.creditNoteId)) continue;
      const amt = Math.round((Number(c.amount) || 0) * 100) / 100;
      if (amt > 0) credits.push({ creditNoteId: new ObjectId(c.creditNoteId), amount: amt });
    }
    if (!hasCash && credits.length === 0) {
      return res
        .status(400)
        .json({ success: false, message: "Enter a payment amount or a credit to apply." });
    }

    const db = await connectToDatabase();
    const col = db.collection(ORDERS);
    const _id = new ObjectId(req.params.id);
    const now = new Date();
    let date = now;
    if (body.date) {
      const d = new Date(body.date);
      if (!isNaN(d.getTime())) date = d;
    }
    const by = (req.user && (req.user.username || req.user.email)) || null;
    const byId = req.user ? req.user._id : null;

    const order = await col.findOne({ _id }, { projection: { customerName: 1, invoiceNumber: 1 } });
    if (!order) return res.status(404).json({ success: false, message: "Not found" });

    const payments = [];
    const cnUpdates = [];
    let paidInc = 0;

    if (hasCash) {
      payments.push({
        _id: new ObjectId(),
        amount,
        date,
        note: String(body.note || "").trim(),
        method: "cash",
        recordedBy: by,
        recordedById: byId,
        recordedAt: now,
      });
      paidInc += amount;
    }

    if (credits.length) {
      const cnDocs = await col
        .find(
          { _id: { $in: credits.map((c) => c.creditNoteId) } },
          { projection: { invoiceNumber: 1, customerName: 1, totalAmount: 1, paidAmount: 1 } },
        )
        .toArray();
      const cnMap = new Map(cnDocs.map((d) => [String(d._id), d]));
      for (const c of credits) {
        const cn = cnMap.get(String(c.creditNoteId));
        if (!cn) return res.status(400).json({ success: false, message: "Credit note not found." });
        if (num(cn.totalAmount) >= 0) {
          return res.status(400).json({ success: false, message: `${cn.invoiceNumber} is not a credit note.` });
        }
        if (cn.customerName !== order.customerName) {
          return res.status(400).json({ success: false, message: "Credit note belongs to another customer." });
        }
        const available = num(cn.paidAmount) - num(cn.totalAmount);
        if (c.amount > available + 0.005) {
          return res
            .status(400)
            .json({ success: false, message: `Only ${available.toFixed(2)} available on ${cn.invoiceNumber}.` });
        }
        const applicationId = new ObjectId();
        payments.push({
          _id: new ObjectId(),
          amount: c.amount,
          date,
          note: "",
          method: "credit",
          creditNoteId: c.creditNoteId,
          creditNoteNumber: cn.invoiceNumber,
          applicationId,
          recordedBy: by,
          recordedById: byId,
          recordedAt: now,
        });
        paidInc += c.amount;
        cnUpdates.push({
          cnId: c.creditNoteId,
          amount: c.amount,
          application: {
            applicationId,
            invoiceId: _id,
            invoiceNumber: order.invoiceNumber,
            amount: c.amount,
            date,
            appliedAt: now,
            appliedBy: by,
          },
        });
      }
    }

    const r = await col.findOneAndUpdate(
      { _id },
      { $push: { payments: { $each: payments } }, $inc: { paidAmount: paidInc }, $set: { updatedAt: now } },
      { returnDocument: "after" },
    );
    const doc = r ? r.value || r : null;
    if (!doc) return res.status(404).json({ success: false, message: "Not found" });

    // Consume each credit note (lower its paidAmount + record the application).
    for (const u of cnUpdates) {
      await col.updateOne(
        { _id: u.cnId },
        { $inc: { paidAmount: -u.amount }, $push: { creditApplications: u.application }, $set: { updatedAt: now } },
      );
    }

    const total = num(doc.totalAmount);
    const paid = num(doc.paidAmount);
    doc.balance = total - paid;
    doc.status = statusOf(total, paid);
    return res.json({ success: true, order: withPdf(doc) });
  } catch (e) {
    console.error("InFlow payment error:", e);
    return res.status(500).json({ success: false, message: "Failed to record payment" });
  }
});

// ── DELETE /inflow/salesorders/:id/payment/:paymentId ───────────────
// Remove a recorded payment and recompute paidAmount from what remains
// (so it stays exact — no accumulated drift). Admin-only.
router.delete("/salesorders/:id/payment/:paymentId", PAY, async (req, res) => {
  try {
    const { id, paymentId } = req.params;
    if (!ObjectId.isValid(id) || !ObjectId.isValid(paymentId)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const _id = new ObjectId(id);
    const pid = new ObjectId(paymentId);

    const order = await db
      .collection(ORDERS)
      .findOne({ _id }, { projection: { payments: 1, totalAmount: 1 } });
    if (!order) return res.status(404).json({ success: false, message: "Not found" });
    const removed = (order.payments || []).find((p) => p && p._id && String(p._id) === paymentId);
    if (!removed) return res.status(404).json({ success: false, message: "Payment not found" });

    // If this payment applied a credit note, hand the credit back: raise the
    // credit note's paidAmount by the amount and drop its application record.
    if (removed.method === "credit" && removed.creditNoteId) {
      await db.collection(ORDERS).updateOne(
        { _id: new ObjectId(removed.creditNoteId) },
        {
          $inc: { paidAmount: num(removed.amount) },
          $pull: { creditApplications: { applicationId: removed.applicationId } },
          $set: { updatedAt: new Date() },
        },
      );
    }

    const r = await db.collection(ORDERS).findOneAndUpdate(
      { _id },
      [
        {
          $set: {
            payments: {
              $filter: {
                input: { $ifNull: ["$payments", []] },
                cond: { $ne: ["$$this._id", pid] },
              },
            },
          },
        },
        { $set: { paidAmount: { $sum: "$payments.amount" }, updatedAt: new Date() } },
      ],
      { returnDocument: "after" },
    );
    const doc = r ? r.value || r : null;
    if (!doc) return res.status(404).json({ success: false, message: "Not found" });
    const total = num(doc.totalAmount);
    const paid = num(doc.paidAmount);
    doc.balance = total - paid;
    doc.status = statusOf(total, paid);
    return res.json({ success: true, order: withPdf(doc) });
  } catch (e) {
    console.error("InFlow delete payment error:", e);
    return res.status(500).json({ success: false, message: "Failed to delete payment" });
  }
});

// ── GET /inflow/customers ───────────────────────────────────────────
router.get("/customers", VIEW_CUSTOMERS, async (req, res) => {
  try {
    const db = await connectToDatabase();
    const match = { customerName: { $nin: [null, ""] } };
    const search = String(req.query.search || "").trim();
    if (search) match.customerName = { $regex: escapeRegex(search), $options: "i" };

    const rows = await db
      .collection(ORDERS)
      .aggregate([
        { $match: match },
        {
          $group: {
            _id: "$customerName",
            orderCount: { $sum: 1 },
            totalAmount: { $sum: { $ifNull: ["$totalAmount", 0] } },
            invoiced: { $sum: { $cond: [{ $gt: ["$totalAmount", 0] }, "$totalAmount", 0] } },
            credits: { $sum: { $cond: [{ $lt: ["$totalAmount", 0] }, "$totalAmount", 0] } },
            paid: { $sum: { $ifNull: ["$paidAmount", 0] } },
            lastInvoiceDate: { $max: "$invoiceDate" },
          },
        },
        { $addFields: { name: "$_id", outstanding: { $subtract: ["$totalAmount", "$paid"] } } },
        { $sort: { outstanding: -1, name: 1 } },
        { $limit: 1000 },
      ])
      .toArray();

    // The aggregate above only knows customers that HAVE orders. Customers
    // created up front (e.g. to link a dispatch record to, before any order
    // exists) live in inflow_customers — fold them in with zeroed figures
    // so they're visible and manageable here too.
    const knownNames = new Set(rows.map((r) => r.name));
    const custMatch = {};
    if (search) custMatch.name = { $regex: escapeRegex(search), $options: "i" };
    const custDocs = await db
      .collection(CUSTOMERS)
      .find(custMatch, { projection: { name: 1 } })
      .limit(1000)
      .toArray();
    for (const c of custDocs) {
      if (!c.name || knownNames.has(c.name)) continue;
      rows.push({
        _id: c.name,
        name: c.name,
        orderCount: 0,
        totalAmount: 0,
        invoiced: 0,
        credits: 0,
        paid: 0,
        outstanding: 0,
        lastInvoiceDate: null,
      });
    }
    rows.sort((a, b) => (b.outstanding - a.outstanding) || String(a.name).localeCompare(String(b.name)));

    // Annotate each customer with portal status + login count.
    const names = rows.map((r) => r.name).filter(Boolean);
    if (names.length) {
      const enabledDocs = await db
        .collection(CUSTOMERS)
        .find({ name: { $in: names }, portalEnabled: true }, { projection: { name: 1 } })
        .toArray();
      const enabled = new Set(enabledDocs.map((c) => c.name));
      const countDocs = await db
        .collection(USERS)
        .aggregate([
          { $match: { ...INFLOW_LOGIN, inflowCustomerName: { $in: names } } },
          { $group: { _id: "$inflowCustomerName", n: { $sum: 1 } } },
        ])
        .toArray();
      const counts = {};
      countDocs.forEach((c) => { counts[c._id] = c.n; });
      rows.forEach((r) => {
        r.portalEnabled = enabled.has(r.name);
        r.portalUserCount = counts[r.name] || 0;
      });
    }

    return res.json({ success: true, rows });
  } catch (e) {
    console.error("InFlow customers error:", e);
    return res.status(500).json({ success: false, message: "Failed to load customers" });
  }
});

// ── GET /inflow/filters ─────────────────────────────────────────────
router.get("/filters", VIEW_ORDERS, async (req, res) => {
  try {
    const db = await connectToDatabase();
    const distinct = async (field) =>
      (
        await db
          .collection(ORDERS)
          .aggregate([
            { $match: { [field]: { $nin: [null, ""] } } },
            { $group: { _id: `$${field}` } },
            { $sort: { _id: 1 } },
            { $limit: 2000 },
          ])
          .toArray()
      ).map((r) => r._id);
    const [customers, vendors] = await Promise.all([distinct("customerName"), distinct("vendor")]);
    // Customers created up front (no orders yet) also belong in the picker —
    // a dispatch record often exists before any InFlow sales order does.
    const custDocs = await db
      .collection(CUSTOMERS)
      .find({ name: { $nin: [null, ""] } }, { projection: { name: 1 } })
      .limit(2000)
      .toArray();
    const allCustomers = [...new Set(customers.concat(custDocs.map((c) => c.name)))].sort((a, b) =>
      String(a).localeCompare(String(b)),
    );
    return res.json({ success: true, customers: allCustomers, vendors });
  } catch (e) {
    console.error("InFlow filters error:", e);
    return res.status(500).json({ success: false, message: "Failed to load filters" });
  }
});

// ── Customer portal management (Admin — inflow:portal:manage) ───────
// Portal logins live in `users` with role "inflow-customer" + inflowCustomerName.
// Device purchases are NOT linked here any more: since 2026-11-09 they belong
// to the Devices Customer role, linked per login on System → Users.
function shapeUser(u) {
  if (!u) return u;
  const { passwordHash, ...rest } = u;
  return rest;
}

// GET /inflow/customers/:name/portal → { portalEnabled, users }
router.get("/customers/:name/portal", PORTAL, async (req, res) => {
  try {
    const name = String(req.params.name || "").trim();
    if (!name) return res.status(400).json({ success: false, message: "Customer required" });
    const db = await connectToDatabase();
    const cust = await db.collection(CUSTOMERS).findOne({ nameLower: name.toLowerCase() });
    const users = await db
      .collection(USERS)
      .find({ ...INFLOW_LOGIN, inflowCustomerName: name }, { projection: { passwordHash: 0 } })
      .sort({ createdAt: 1 })
      .toArray();
    return res.json({
      success: true,
      customerName: name,
      portalEnabled: !!(cust && cust.portalEnabled),
      users,
    });
  } catch (e) {
    console.error("InFlow portal get error:", e);
    return res.status(500).json({ success: false, message: "Failed to load portal" });
  }
});

// POST /inflow/customers/:name/portal/users → create a login (enables the portal)
router.post("/customers/:name/portal/users", PORTAL, async (req, res) => {
  try {
    const name = String(req.params.name || "").trim();
    const username = String((req.body && req.body.username) || "").trim();
    const password = req.body && req.body.password;
    const email = String((req.body && req.body.email) || "").trim().toLowerCase();
    if (!name) return res.status(400).json({ success: false, message: "Customer required" });
    if (!username || !password) {
      return res.status(400).json({ success: false, message: "Username and password are required." });
    }
    const db = await connectToDatabase();
    const dupOr = [{ username }];
    if (email) dupOr.push({ email });
    const dup = await db.collection(USERS).findOne({ $or: dupOr });
    if (dup) return res.status(409).json({ success: false, message: "Username or email already in use." });

    const now = new Date();
    await db.collection(CUSTOMERS).updateOne(
      { nameLower: name.toLowerCase() },
      {
        $set: { name, nameLower: name.toLowerCase(), portalEnabled: true, updatedAt: now },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true },
    );
    const cust = await db.collection(CUSTOMERS).findOne({ nameLower: name.toLowerCase() });

    const doc = {
      username,
      email: email || null,
      passwordHash: await hashPassword(password),
      role: "inflow-customer",
      inflowCustomerId: cust ? cust._id : null,
      inflowCustomerName: name,
      shopIds: [],
      active: true,
      createdAt: now,
      updatedAt: now,
    };
    const r = await db.collection(USERS).insertOne(doc);
    return res.json({ success: true, user: shapeUser({ _id: r.insertedId, ...doc }) });
  } catch (e) {
    console.error("InFlow portal create user error:", e);
    return res.status(500).json({ success: false, message: "Failed to create portal user" });
  }
});

// PUT /inflow/customers/:name/portal/users/:userId → toggle active / reset password
router.put("/customers/:name/portal/users/:userId", PORTAL, async (req, res) => {
  try {
    const name = String(req.params.name || "").trim();
    if (!ObjectId.isValid(req.params.userId)) return res.status(400).json({ success: false, message: "Bad id" });
    const set = { updatedAt: new Date() };
    if (req.body && typeof req.body.active === "boolean") set.active = req.body.active;
    if (req.body && req.body.password) set.passwordHash = await hashPassword(req.body.password);
    if (Object.keys(set).length === 1) {
      return res.status(400).json({ success: false, message: "Nothing to update." });
    }
    const db = await connectToDatabase();
    const r = await db.collection(USERS).findOneAndUpdate(
      { _id: new ObjectId(req.params.userId), ...INFLOW_LOGIN, inflowCustomerName: name },
      { $set: set },
      { returnDocument: "after", projection: { passwordHash: 0 } },
    );
    const doc = r ? r.value || r : null;
    if (!doc) return res.status(404).json({ success: false, message: "User not found" });
    return res.json({ success: true, user: doc });
  } catch (e) {
    console.error("InFlow portal update user error:", e);
    return res.status(500).json({ success: false, message: "Failed to update portal user" });
  }
});

// DELETE /inflow/customers/:name/portal/users/:userId → remove a login
router.delete("/customers/:name/portal/users/:userId", PORTAL, async (req, res) => {
  try {
    const name = String(req.params.name || "").trim();
    if (!ObjectId.isValid(req.params.userId)) return res.status(400).json({ success: false, message: "Bad id" });
    const db = await connectToDatabase();
    const r = await db.collection(USERS).deleteOne({
      _id: new ObjectId(req.params.userId),
      ...INFLOW_LOGIN,
      inflowCustomerName: name,
    });
    if (!r.deletedCount) return res.status(404).json({ success: false, message: "User not found" });
    return res.json({ success: true });
  } catch (e) {
    console.error("InFlow portal delete user error:", e);
    return res.status(500).json({ success: false, message: "Failed to remove portal user" });
  }
});

// ── Customer statement ──────────────────────────────────────────────
// Build { summary, orders } for one customer name.
async function buildStatement(db, name) {
  const orders = await db
    .collection(ORDERS)
    .aggregate([
      { $match: { customerName: name } },
      { $addFields: DERIVED },
      { $sort: { invoiceDate: -1, _id: -1 } },
      { $project: { payments: 0, lineItems: 0 } },
    ])
    .toArray();
  orders.forEach(withPdf);
  // Dispatch progress per order, so Order History can show it alongside
  // the payment status.
  await attachDispatchState(db, orders);
  let invoiced = 0, credits = 0, paid = 0, totalAmount = 0;
  orders.forEach((o) => {
    const t = num(o.totalAmount);
    totalAmount += t;
    paid += num(o.paidAmount);
    if (t < 0) credits += t; else invoiced += t;
  });
  return {
    orders,
    summary: { orderCount: orders.length, invoiced, credits, paid, outstanding: totalAmount - paid },
  };
}

// The logged-in customer's OWN statement (portal — inflow:statement:view).
router.get("/statement", STATEMENT, async (req, res) => {
  try {
    const name = req.user && req.user.inflowCustomerName;
    if (!name) return res.json({ success: true, customerName: null, summary: {}, orders: [] });
    const db = await connectToDatabase();
    const { orders, summary } = await buildStatement(db, name);
    return res.json({ success: true, customerName: name, summary, orders });
  } catch (e) {
    console.error("InFlow statement error:", e);
    return res.status(500).json({ success: false, message: "Failed to load statement" });
  }
});

// The Refurbished customer a Devices Customer login is linked to (on the
// user record, System → Users), or null.
async function devicesCustomerOf(db, req) {
  const id = req.user && req.user.refurbCustomerId;
  if (!id || !ObjectId.isValid(String(id))) return null;
  return db.collection(REFURB_CUSTOMERS).findOne({ _id: new ObjectId(String(id)) }, { projection: { name: 1 } });
}

// ── GET /inflow/statement/devices ───────────────────────────────────
// My Devices (Devices Customer role): the linked Refurbished customer's
// sales orders, devices, prices and totals. Pending orders are internal
// drafts and stay hidden; Confirmed and Cancelled show with a status.
router.get("/statement/devices", DEVICES_PORTAL, async (req, res) => {
  try {
    const db = await connectToDatabase();
    const rc = await devicesCustomerOf(db, req);
    if (!rc) return res.json({ success: true, linked: false, orders: [] });
    const rcId = rc._id;

    const raw = await db
      .collection(REFURB_SALES_ORDERS)
      // customerId robustness: match the ObjectId and its string form.
      .find({
        customerId: { $in: [rcId, String(rcId)] },
        status: { $ne: "Pending" },
      })
      .sort({ createdAt: -1 })
      .limit(500)
      .toArray();

    // Blackbelt state lives on the stock register — join it in by the
    // line's deviceId so the portal can show each device's test result.
    const deviceIds = [
      ...new Set(
        raw.flatMap((o) => (Array.isArray(o.lines) ? o.lines : []))
          .map((l) => l && l.deviceId)
          .filter((id) => id && ObjectId.isValid(id)),
      ),
    ].map((id) => new ObjectId(id));
    const regDocs = deviceIds.length
      ? await db
          .collection(REFURB_DEVICES)
          .find(
            { _id: { $in: deviceIds } },
            {
              projection: {
                blackbeltChecked: 1,
                blackbeltStatus: 1,
                blackbeltReportId: 1,
                blackbeltFailedTests: 1,
                blackbeltReportState: 1,
                batteryCycleCount: 1,
                batteryCapacity: 1,
                aNumber: 1,
              },
            },
          )
          .toArray()
      : [];
    const regById = new Map(regDocs.map((d) => [String(d._id), d]));

    const orders = raw.map((o) => ({
      id: String(o._id),
      orderNo: o.orderNo || "",
      date: o.confirmedAt || o.createdAt || null,
      status: o.status || "",
      currency: o.currency || "AUD",
      subTotal: num(o.subTotal),
      gstAmount: num(o.gstAmount),
      total: num(o.total),
      deviceCount: Array.isArray(o.lines) ? o.lines.length : 0,
      lines: (Array.isArray(o.lines) ? o.lines : []).map((l) => {
        const reg = regById.get(String(l && l.deviceId)) || {};
        return {
          deviceId: l && l.deviceId ? String(l.deviceId) : "",
          imei: (l && l.imei) || "",
          serialNumber: (l && l.serialNumber) || "",
          brand: (l && l.brand) || "",
          model: (l && l.model) || "",
          color: (l && l.color) || "",
          storage: (l && l.storage) || "",
          grade: (l && l.grade) || "",
          batteryHealth: l && l.batteryHealth != null ? l.batteryHealth : null,
          price: num(l && l.price),
          // Blackbelt result, from the register record.
          bbChecked: reg.blackbeltChecked === true,
          bbStatus: reg.blackbeltStatus || "",
          bbReportId: reg.blackbeltReportId || "",
          // FAIL tests in the report — any one = Blackbelt "Warning" (2026-11-10)
          bbFailedTests: Array.isArray(reg.blackbeltFailedTests) ? reg.blackbeltFailedTests : [],
          // Not "Completed" = the run never finished = "Warning" (2026-11-18)
          bbReportState: reg.blackbeltReportState || "",
          batteryCycleCount: reg.batteryCycleCount != null ? reg.batteryCycleCount : null,
          batteryCapacity: reg.batteryCapacity || "",
          aNumber: reg.aNumber || "",
        };
      }),
    }));
    const confirmed = orders.filter((o) => o.status !== "Cancelled");
    const summary = {
      orders: confirmed.length,
      devices: confirmed.reduce((s, o) => s + o.deviceCount, 0),
      total: Math.round(confirmed.reduce((s, o) => s + o.total, 0) * 100) / 100,
    };
    return res.json({
      success: true,
      linked: true,
      refurbCustomerName: rc.name || null,
      summary,
      orders,
    });
  } catch (e) {
    console.error("InFlow statement devices error:", e);
    return res.status(500).json({ success: false, message: "Failed to load devices" });
  }
});

// ── GET /inflow/statement/devices/:deviceId/report ──────────────────
// Full Blackbelt report for one of the caller's own devices — fetched
// live by the report id, same as the Refurbished Stock page's Report
// tab. Scoped hard: the device must appear on one of the linked refurb
// customer's (non-pending) sales orders, so a portal login can never
// pull a report for a device that wasn't sold to them.
router.get("/statement/devices/:deviceId/report", DEVICES_PORTAL, async (req, res) => {
  try {
    const deviceId = req.params.deviceId;
    if (!ObjectId.isValid(deviceId)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const rc = await devicesCustomerOf(db, req);
    if (!rc) return res.status(404).json({ success: false, message: "Device not found" });
    const rcId = rc._id;
    const owns = await db.collection(REFURB_SALES_ORDERS).findOne(
      {
        customerId: { $in: [rcId, String(rcId)] },
        status: { $ne: "Pending" },
        "lines.deviceId": { $in: [deviceId, new ObjectId(deviceId)] },
      },
      { projection: { _id: 1 } },
    );
    if (!owns) return res.status(404).json({ success: false, message: "Device not found" });

    const device = await db
      .collection(REFURB_DEVICES)
      .findOne({ _id: new ObjectId(deviceId) }, { projection: { blackbeltReportId: 1 } });
    if (!device || !device.blackbeltReportId) {
      return res.json({ success: true, hasReport: false, message: "No Blackbelt report recorded for this device." });
    }
    const r = await blackbelt.fetchReportDetail(device.blackbeltReportId);
    if (r.notConfigured) {
      return res.json({ success: true, hasReport: false, message: "Blackbelt credentials aren't set on the server." });
    }
    if (r.error) return res.json({ success: true, hasReport: false, message: r.error });
    if (!r.found) {
      return res.json({ success: true, hasReport: false, message: "Blackbelt no longer returns this report." });
    }
    return res.json({
      success: true,
      hasReport: true,
      reportId: String(device.blackbeltReportId),
      report: r.report,
    });
  } catch (e) {
    console.error("InFlow statement device report error:", e);
    return res.status(500).json({ success: false, message: "Failed to load the report" });
  }
});

// A NAMED customer's statement, for admins viewing from the Customer page.
router.get("/customers/:name/statement", VIEW_CUSTOMERS, async (req, res) => {
  try {
    const name = String(req.params.name || "").trim();
    if (!name) return res.status(400).json({ success: false, message: "Customer required" });
    const db = await connectToDatabase();
    const { orders, summary } = await buildStatement(db, name);
    return res.json({ success: true, customerName: name, summary, orders });
  } catch (e) {
    console.error("InFlow customer statement error:", e);
    return res.status(500).json({ success: false, message: "Failed to load statement" });
  }
});

// GET /inflow/statement/order/:id/dispatch → the dispatch record linked to
// one of the customer's OWN orders (scoped by their customer name), for the
// portal's Dispatch Status dialog. Internal fields (who packed it, mapping
// state, line indexes) are deliberately not exposed.
router.get("/statement/order/:id/dispatch", STATEMENT, async (req, res) => {
  try {
    const name = req.user && req.user.inflowCustomerName;
    if (!name || !ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: "Not found" });
    }
    const db = await connectToDatabase();
    const order = await db
      .collection(ORDERS)
      .findOne({ _id: new ObjectId(req.params.id), customerName: name }, { projection: { _id: 1 } });
    if (!order) return res.status(404).json({ success: false, message: "Not found" });

    const rec = await db.collection(DISPATCH_UPLOADS).findOne({ linkedOrderId: order._id });
    if (!rec) return res.json({ success: true, dispatch: null });

    const items = Array.isArray(rec.lineItems) ? rec.lineItems : [];
    const orderedQty = items.reduce((s, li) => s + num(li && li.quantity), 0);
    const dispatchedQty = items.reduce((s, li) => s + num(li && li.dispatchedQty), 0);
    return res.json({
      success: true,
      dispatch: {
        invoiceNumber: rec.invoiceNumber || "",
        orderedQty,
        dispatchedQty,
        dispatchStatus: dispatchStatusOf(rec, orderedQty, dispatchedQty),
        batches: (rec.dispatchBatches || []).map((b) => ({
          batchNo: b.batchNo,
          at: b.at,
          units: b.units,
          tracking: b.tracking || "",
          // Barcode only — imbSku is the internal warehouse code and has no
          // business on a customer-facing screen.
          lines: (b.lines || []).map((l) => ({
            sku: l.sku || "",
            description: l.description || "",
            qty: num(l.qty),
          })),
        })),
      },
    });
  } catch (e) {
    console.error("InFlow statement order dispatch error:", e);
    return res.status(500).json({ success: false, message: "Failed to load dispatch status" });
  }
});

// GET /inflow/statement/order/:id → one of the customer's own orders (scoped)
router.get("/statement/order/:id", STATEMENT, async (req, res) => {
  try {
    const name = req.user && req.user.inflowCustomerName;
    if (!name || !ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: "Not found" });
    }
    const db = await connectToDatabase();
    const [order] = await db
      .collection(ORDERS)
      .aggregate([
        { $match: { _id: new ObjectId(req.params.id), customerName: name } },
        { $addFields: DERIVED },
        { $project: { payments: 0 } },
      ])
      .toArray();
    if (!order) return res.status(404).json({ success: false, message: "Not found" });
    // Per-line dispatch progress for the expanded line-items table.
    await attachDispatchState(db, [order]);
    // no InFlow PDF: the generated invoice's parties
    if (!order.invoiceUrl) order.invoiceParties = await invoiceParties(db, order);
    return res.json({ success: true, order: withPdf(order) });
  } catch (e) {
    console.error("InFlow statement order error:", e);
    return res.status(500).json({ success: false, message: "Failed to load order" });
  }
});

// ── POST /inflow/salesorders/:id/skumap ─────────────────────────────
// Map THIS order's line items to real iMobile warehouse SKUs from the
// user's Excel upload. Body: { rows: [{ barcode, sku }] } where barcode is
// the line item's current `sku` value. A fresh upload replaces the order's
// whole mapping (lines not covered by the new file lose their imbSku);
// dispatch progress on the lines is untouched.
router.post("/salesorders/:id/skumap", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : null;
    if (!rows || !rows.length) {
      return res.status(400).json({ success: false, message: "No mapping rows provided" });
    }
    if (rows.length > 10000) {
      return res.status(400).json({ success: false, message: "Too many rows (max 10,000)" });
    }

    // Last occurrence of a barcode wins within one upload.
    const skuByBarcode = new Map();
    let skipped = 0;
    for (const r of rows) {
      const barcode = String((r && r.barcode) || "").trim();
      const sku = String((r && r.sku) || "").trim();
      if (!barcode || !sku) { skipped++; continue; }
      skuByBarcode.set(barcode, sku);
    }
    if (!skuByBarcode.size) {
      return res.status(400).json({ success: false, message: "No usable rows — every row needs both Barcode and SKU" });
    }

    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const order = await db.collection(ORDERS).findOne({ _id }, { projection: { lineItems: 1 } });
    if (!order) return res.status(404).json({ success: false, message: "Not found" });
    const items = Array.isArray(order.lineItems) ? order.lineItems : [];

    const set = { skuMappedAt: new Date() };
    const unset = {};
    let linesMapped = 0;
    items.forEach((li, i) => {
      const mapped = li && li.sku ? skuByBarcode.get(li.sku) : undefined;
      if (mapped) {
        set[`lineItems.${i}.imbSku`] = mapped;
        linesMapped++;
      } else if (li && li.imbSku !== undefined) {
        unset[`lineItems.${i}.imbSku`] = "";
      }
    });

    await db.collection(ORDERS).updateOne(
      { _id },
      Object.keys(unset).length ? { $set: set, $unset: unset } : { $set: set },
    );

    return res.json({
      success: true,
      linesMapped,
      linesTotal: items.length,
      skipped,
    });
  } catch (e) {
    console.error("InFlow SKU map upload error:", e);
    return res.status(500).json({ success: false, message: "Failed to map SKUs" });
  }
});

// ── GET /inflow/dispatch ────────────────────────────────────────────
// Dispatch records are created ONLY by manual upload — sales orders never
// appear here on their own (linking is a reference; mapping stamps on
// orders are metadata). Records sort by upload time (surfaced as
// invoiceDate) and carry recordType: "manual".
router.get("/dispatch", VIEW_ORDERS, async (req, res) => {
  try {
    const db = await connectToDatabase();
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 25, 1), 200);

    const match = {};
    const search = String(req.query.search || "").trim();
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      match.$or = [
        { invoiceNumber: rx },
        { linkedInvoiceNumber: rx },
        { customerName: rx },
        { "lineItems.imbSku": rx },
        { "lineItems.sku": rx },
        { "lineItems.description": rx },
      ];
    }
    if (req.query.customer) match.customerName = String(req.query.customer);

    // The dispatch status is derived from quantities, so filtering on it
    // has to happen inside the pipeline — matching after pagination would
    // punch holes in the pages. $convert guards against stringy quantities.
    const qtySum = (field) => ({
      $sum: {
        $map: {
          input: { $ifNull: ["$lineItems", []] },
          as: "li",
          in: { $convert: { input: `$$li.${field}`, to: "double", onError: 0, onNull: 0 } },
        },
      },
    });
    const statusStages = [
      { $addFields: { _ordered: qtySum("quantity"), _dispatched: qtySum("dispatchedQty") } },
      {
        $addFields: {
          _status: {
            $cond: [
              // closed with quantity still undispatched
              { $and: [{ $ne: [{ $ifNull: ["$closed", null] }, null] }, { $lt: ["$_dispatched", "$_ordered"] }] },
              "closed",
              {
                $cond: [
                  { $lte: ["$_dispatched", 0] },
                  "pending",
                  { $cond: [{ $lt: ["$_dispatched", "$_ordered"] }, "partial", "dispatched"] },
                ],
              },
            ],
          },
        },
      },
    ];
    // A comma list of statuses ("pending,partial"); nothing or all four
    // means no filter. "active" survives as an alias for the default pair.
    const VALID = ["pending", "partial", "dispatched", "closed"];
    const raw = String(req.query.status || "");
    const picked =
      raw === "active"
        ? ["pending", "partial"]
        : raw.split(",").map((v) => v.trim()).filter((v) => VALID.includes(v));
    if (picked.length && picked.length < VALID.length) {
      statusStages.push({ $match: { _status: { $in: picked } } });
    }

    const [agg] = await db
      .collection(DISPATCH_UPLOADS)
      .aggregate([
        { $match: match },
        ...statusStages,
        { $addFields: { recordType: "manual", invoiceDate: "$createdAt" } },
        { $sort: { invoiceDate: -1, _id: -1 } },
        {
          $facet: {
            rows: [
              { $skip: (page - 1) * pageSize },
              { $limit: pageSize },
              { $project: { payments: 0 } },
            ],
            total: [{ $count: "n" }],
          },
        },
      ])
      .toArray();

    const rows = ((agg && agg.rows) || []).map((o) => {
      const items = Array.isArray(o.lineItems) ? o.lineItems : [];
      const orderedQty = items.reduce((s, li) => s + num(li && li.quantity), 0);
      const dispatchedQty = items.reduce((s, li) => s + num(li && li.dispatchedQty), 0);
      o.orderedQty = orderedQty;
      o.dispatchedQty = dispatchedQty;
      o.dispatchStatus = dispatchStatusOf(o, orderedQty, dispatchedQty);
      return withPdf(o);
    });

    return res.json({
      success: true,
      page,
      pageSize,
      total: agg && agg.total && agg.total[0] ? agg.total[0].n : 0,
      rows,
    });
  } catch (e) {
    console.error("InFlow dispatch list error:", e);
    return res.status(500).json({ success: false, message: "Failed to load dispatch orders" });
  }
});

// ── POST /inflow/dispatch/:id/qty ───────────────────────────────────
// Record the dispatched quantity on one line item. Body: { lineIndex, qty,
// type? }. type: "manual" targets an uploaded dispatch record instead of a
// sales order — the two live in different collections but share the shape.
router.post("/dispatch/:id/qty", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const lineIndex = Number(req.body && req.body.lineIndex);
    const qty = Number(req.body && req.body.qty);
    if (!Number.isInteger(lineIndex) || lineIndex < 0) {
      return res.status(400).json({ success: false, message: "Bad line index" });
    }
    if (!Number.isFinite(qty) || qty < 0) {
      return res.status(400).json({ success: false, message: "Dispatched qty must be 0 or more" });
    }
    const coll =
      String((req.body && req.body.type) || "") === "manual" ? DISPATCH_UPLOADS : ORDERS;

    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const order = await db.collection(coll).findOne({ _id }, { projection: { lineItems: 1, closed: 1 } });
    if (!order) return res.status(404).json({ success: false, message: "Not found" });
    if (order.closed) return res.status(400).json({ success: false, message: CLOSED_MSG });
    if (!Array.isArray(order.lineItems) || lineIndex >= order.lineItems.length) {
      return res.status(400).json({ success: false, message: "Line item not found" });
    }

    await db.collection(coll).updateOne(
      { _id },
      {
        $set: {
          [`lineItems.${lineIndex}.dispatchedQty`]: qty,
          [`lineItems.${lineIndex}.dispatchedAt`]: new Date(),
        },
      },
    );
    return res.json({ success: true });
  } catch (e) {
    console.error("InFlow dispatch qty error:", e);
    return res.status(500).json({ success: false, message: "Failed to save dispatched qty" });
  }
});

// ── POST /inflow/dispatch/:id/close · /reopen ──────────────────────
// Close a dispatch record that still has quantity to dispatch: it is left as
// it is, reads as "closed", leaves Owing Stocks and takes no new dispatch.
// Body: { note? }. Reopen puts it back the way it was.
router.post("/dispatch/:id/close", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const rec = await db.collection(DISPATCH_UPLOADS).findOne({ _id }, { projection: { lineItems: 1, closed: 1 } });
    if (!rec) return res.status(404).json({ success: false, message: "Not found" });
    if (rec.closed) return res.status(400).json({ success: false, message: "Already closed" });
    const items = Array.isArray(rec.lineItems) ? rec.lineItems : [];
    const ordered = items.reduce((s, li) => s + num(li && li.quantity), 0);
    const dispatched = items.reduce((s, li) => s + num(li && li.dispatchedQty), 0);
    if (ordered > 0 && dispatched >= ordered) {
      return res.status(400).json({ success: false, message: "Everything is dispatched already — nothing to close" });
    }
    const closed = {
      at: new Date(),
      by: (req.user && (req.user.username || req.user.email)) || null,
      note: String((req.body && req.body.note) || "").trim().slice(0, 300),
      ordered,
      dispatched,
      remaining: Math.max(0, ordered - dispatched),
    };
    await db.collection(DISPATCH_UPLOADS).updateOne({ _id }, { $set: { closed, updatedAt: closed.at } });
    return res.json({ success: true, closed, dispatchStatus: "closed" });
  } catch (e) {
    console.error("InFlow dispatch close error:", e);
    return res.status(500).json({ success: false, message: "Failed to close the dispatch" });
  }
});

router.post("/dispatch/:id/reopen", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const rec = await db.collection(DISPATCH_UPLOADS).findOne({ _id }, { projection: { lineItems: 1, closed: 1 } });
    if (!rec) return res.status(404).json({ success: false, message: "Not found" });
    if (!rec.closed) return res.status(400).json({ success: false, message: "Not closed" });
    await db.collection(DISPATCH_UPLOADS).updateOne({ _id }, { $unset: { closed: "" }, $set: { updatedAt: new Date() } });
    const items = Array.isArray(rec.lineItems) ? rec.lineItems : [];
    const ordered = items.reduce((s, li) => s + num(li && li.quantity), 0);
    const dispatched = items.reduce((s, li) => s + num(li && li.dispatchedQty), 0);
    return res.json({ success: true, dispatchStatus: dispatchStatusOf(null, ordered, dispatched) });
  } catch (e) {
    console.error("InFlow dispatch reopen error:", e);
    return res.status(500).json({ success: false, message: "Failed to reopen the dispatch" });
  }
});

// ── POST /inflow/dispatch/:id/line-sku ──────────────────────────────
// Set the warehouse SKU on ONE line of a dispatch record — for lines
// uploaded without a barcode, where there is nothing to hang a SKU Mapping
// on. Deliberately does NOT touch the global mapping list.
router.post("/dispatch/:id/line-sku", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const lineIndex = Number(req.body && req.body.lineIndex);
    const sku = String((req.body && req.body.sku) || "").trim();
    if (!Number.isInteger(lineIndex) || lineIndex < 0) {
      return res.status(400).json({ success: false, message: "Bad line index" });
    }
    if (!sku) return res.status(400).json({ success: false, message: "SKU is required" });

    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const doc = await db
      .collection(DISPATCH_UPLOADS)
      .findOne({ _id }, { projection: { lineItems: 1 } });
    if (!doc) return res.status(404).json({ success: false, message: "Not found" });
    if (!Array.isArray(doc.lineItems) || lineIndex >= doc.lineItems.length) {
      return res.status(400).json({ success: false, message: "Line item not found" });
    }

    await db.collection(DISPATCH_UPLOADS).updateOne(
      { _id },
      { $set: { [`lineItems.${lineIndex}.imbSku`]: sku, updatedAt: new Date() } },
    );
    return res.json({ success: true });
  } catch (e) {
    console.error("InFlow dispatch line-sku error:", e);
    return res.status(500).json({ success: false, message: "Failed to save the SKU" });
  }
});

// ── Zoho stock deduction for a dispatch batch ───────────────────────
// Recording a batch means the goods physically left, so the same units are
// written off in Zoho Inventory as a negative quantity adjustment. The
// adjustment id is stored on the batch for traceability.
const ZOHO_ORG_ID = "746138234";
const ZOHO_ITEMS_VIEW_ID = "1404913000003936100";
const ZOHO_WORKSPACE_ID = "1404913000003936002";
// Its own reason so dispatch write-offs stay separable from stocktakes,
// repairs and the other adjustment types in reporting.
const DISPATCH_ADJUSTMENT_REASON = "Dispatch on Dashboard";

// iMobile SKU → Zoho item_id for a set of SKUs, in ONE Analytics query
// (per-SKU lookups would burn through Zoho's rate limit on a big batch).
async function resolveZohoItemIds(skus) {
  const list = [...new Set((skus || []).map((s) => String(s || "").trim()).filter(Boolean))];
  if (!list.length) return new Map();
  const inClause = list.map((s) => `'${s.replace(/'/g, "''")}'`).join(",");
  const config = {
    responseFormat: "json",
    selectedColumns: ["Item ID", "SKU"],
    criteria: `"SKU" IN (${inClause})`,
  };
  const url = `https://analyticsapi.zoho.com/restapi/v2/workspaces/${ZOHO_WORKSPACE_ID}/views/${ZOHO_ITEMS_VIEW_ID}/data?CONFIG=${encodeURIComponent(JSON.stringify(config))}`;
  const rows = await getViewData(url);
  const map = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    const sku = r && r.SKU;
    const id = r && r["Item ID"];
    if (sku && id && !map.has(sku)) map.set(String(sku), String(id));
  }
  return map;
}

// Build + post the negative adjustment for one recorded batch. Never
// throws: a Zoho outage must not cost the warehouse its batch, so failures
// come back as { error } and are stored on the batch for a later retry.
async function createDispatchAdjustment(record, batch) {
  try {
    const bySku = new Map();
    for (const l of batch.lines || []) {
      const sku = String((l && l.imbSku) || "").trim();
      const qty = num(l && l.qty);
      if (!sku || qty <= 0) continue;
      bySku.set(sku, (bySku.get(sku) || 0) + qty);
    }
    const unmapped = (batch.lines || []).filter((l) => l && !String(l.imbSku || "").trim()).length;
    if (!bySku.size) {
      return { skipped: true, unmapped, message: "No mapped SKUs in this batch — nothing to deduct." };
    }

    const idBySku = await resolveZohoItemIds([...bySku.keys()]);
    const lineItems = [];
    const notFound = [];
    for (const [sku, qty] of bySku) {
      const itemId = idBySku.get(sku);
      if (!itemId) { notFound.push(sku); continue; }
      lineItems.push({ item_id: itemId, quantity_adjusted: -Math.abs(qty) });
    }
    if (!lineItems.length) {
      return { skipped: true, unmapped, notFound, message: `No Zoho items found for: ${notFound.join(", ")}` };
    }

    const payload = {
      date: new Date().toISOString().slice(0, 10),
      reason: DISPATCH_ADJUSTMENT_REASON,
      description: `Order Dispatch ${record.invoiceNumber || ""} — batch #${batch.batchNo} (${batch.units} units)`.trim(),
      adjustment_type: "quantity",
      line_items: lineItems,
    };
    const resp = await handleZohoInventoryPostRequest(
      `https://www.zohoapis.com/inventory/v1/inventoryadjustments?organization_id=${ZOHO_ORG_ID}`,
      payload,
    );
    const adj = resp && resp.inventory_adjustment;
    if (!adj || !adj.inventory_adjustment_id) {
      const msg = (resp && (resp.message || resp.error)) || "Zoho did not return an adjustment id";
      return { error: String(msg).slice(0, 300), unmapped, notFound };
    }
    return {
      id: String(adj.inventory_adjustment_id),
      reference: adj.reference_number || "",
      lines: lineItems.length,
      unmapped,
      notFound,
    };
  } catch (e) {
    console.error("Dispatch stock adjustment failed:", e && e.message ? e.message : e);
    return { error: String((e && e.message) || e).slice(0, 300) };
  }
}

// ── POST /inflow/dispatch/:id/batch ─────────────────────────────────
// Record one warehouse dispatch batch (scanned picks). Body: { lines:
// [{ lineIndex, qty }], type? } — type "manual" targets an uploaded
// record. Appends a numbered batch (snapshotting sku/description per line
// so packing lists can be reprinted later) and adds the quantities onto
// the lines' dispatchedQty. Rejects a batch that would push any line past
// its ordered quantity.
router.post("/dispatch/:id/batch", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const incoming = Array.isArray(req.body && req.body.lines) ? req.body.lines : [];
    // Merge duplicate lineIndex entries so each line gets ONE $set below.
    const qtyByIndex = new Map();
    for (const l of incoming) {
      const idx = Number(l && l.lineIndex);
      const qty = Number(l && l.qty);
      if (!Number.isInteger(idx) || idx < 0 || !Number.isFinite(qty) || qty <= 0) continue;
      qtyByIndex.set(idx, (qtyByIndex.get(idx) || 0) + qty);
    }
    if (!qtyByIndex.size) {
      return res.status(400).json({ success: false, message: "No lines in this batch" });
    }
    const coll =
      String((req.body && req.body.type) || "") === "manual" ? DISPATCH_UPLOADS : ORDERS;

    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const doc = await db
      .collection(coll)
      .findOne({ _id }, { projection: { lineItems: 1, dispatchBatches: 1, invoiceNumber: 1, closed: 1 } });
    if (!doc) return res.status(404).json({ success: false, message: "Not found" });
    if (doc.closed) return res.status(400).json({ success: false, message: CLOSED_MSG });
    const items = Array.isArray(doc.lineItems) ? doc.lineItems : [];

    const now = new Date();
    const set = { updatedAt: now };
    const batchLines = [];
    for (const [idx, qty] of qtyByIndex) {
      const li = items[idx];
      if (!li) {
        return res.status(400).json({ success: false, message: `Line ${idx + 1} not found` });
      }
      const next = (Number(li.dispatchedQty) || 0) + qty;
      if (Number(li.quantity) > 0 && next > Number(li.quantity)) {
        return res.status(400).json({
          success: false,
          message: `"${li.imbSku || li.sku || `line ${idx + 1}`}" would exceed its ordered quantity (${li.quantity})`,
        });
      }
      set[`lineItems.${idx}.dispatchedQty`] = next;
      set[`lineItems.${idx}.dispatchedAt`] = now;
      batchLines.push({
        lineIndex: idx,
        imbSku: li.imbSku || "",
        sku: li.sku || "",
        description: li.description || "",
        qty,
      });
    }

    const batch = {
      // max+1 (not count+1) so numbering stays unique even after a batch
      // is deleted via the edit endpoint below.
      batchNo:
        (Array.isArray(doc.dispatchBatches)
          ? doc.dispatchBatches.reduce((m, b) => Math.max(m, Number(b && b.batchNo) || 0), 0)
          : 0) + 1,
      at: now,
      by: (req.user && req.user.username) || null,
      // Courier tracking number for this consignment — optional at record
      // time (often only known once the label is printed) and editable later.
      tracking: String((req.body && req.body.tracking) || "").trim().slice(0, 100),
      units: batchLines.reduce((s, l) => s + l.qty, 0),
      lines: batchLines,
    };

    await db.collection(coll).updateOne({ _id }, { $set: set, $push: { dispatchBatches: batch } });

    // Deduct the dispatched units from Zoho Inventory. Done AFTER the batch
    // is safely stored so a Zoho failure can't lose the warehouse's work —
    // the outcome is written back onto the batch either way.
    const adj = await createDispatchAdjustment(doc, batch);
    const adjSet = {};
    if (adj.id) {
      adjSet[`dispatchBatches.$[b].inventoryAdjustmentId`] = adj.id;
      adjSet[`dispatchBatches.$[b].inventoryAdjustedAt`] = new Date();
      if (adj.reference) adjSet[`dispatchBatches.$[b].inventoryAdjustmentRef`] = adj.reference;
    } else if (adj.error) {
      adjSet[`dispatchBatches.$[b].inventoryAdjustmentError`] = adj.error;
    }
    if (Object.keys(adjSet).length) {
      await db
        .collection(coll)
        .updateOne({ _id }, { $set: adjSet }, { arrayFilters: [{ "b.batchNo": batch.batchNo }] });
      Object.assign(batch, {
        inventoryAdjustmentId: adj.id || undefined,
        inventoryAdjustmentError: adj.error || undefined,
      });
    }

    // Auto Fulfill closed the record without those barcodes ever needing a
    // mapping — drop their PENDING entries (sku still empty) so the SKU
    // Mapping list doesn't accumulate noise. Mapped entries are untouched.
    let mappingsRemoved = 0;
    if (req.body && req.body.autoFulfill === true) {
      const unmappedBarcodes = [
        ...new Set(items.filter((li) => li && li.sku && !li.imbSku).map((li) => li.sku)),
      ];
      if (unmappedBarcodes.length) {
        const cleanup = await db
          .collection(SKU_MAP)
          .deleteMany({ barcode: { $in: unmappedBarcodes }, sku: "" });
        mappingsRemoved = cleanup.deletedCount || 0;
      }
    }

    const updated = await db.collection(coll).findOne({ _id }, { projection: { payments: 0 } });
    return res.json({ success: true, batch, record: updated, mappingsRemoved, adjustment: adj });
  } catch (e) {
    console.error("InFlow dispatch batch error:", e);
    return res.status(500).json({ success: false, message: "Failed to record dispatch batch" });
  }
});

// ── PUT /inflow/dispatch/:id/batch/:batchNo ─────────────────────────
// Update a recorded batch. Body: { lines?: [{ lineIndex, qty }],
// tracking?, type? }. Lines cover the batch's quantities — qty 0 removes
// a line, and a batch whose every line hits 0 is deleted; the difference
// against the old quantities is applied to the affected lineItems'
// dispatchedQty so totals stay truthful (same over-dispatch guard as
// recording). Send `tracking` alone to attach/correct the tracking number
// without touching quantities.
router.put("/dispatch/:id/batch/:batchNo", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const batchNo = Number(req.params.batchNo);
    if (!Number.isInteger(batchNo) || batchNo <= 0) {
      return res.status(400).json({ success: false, message: "Bad batch number" });
    }
    const incoming = Array.isArray(req.body && req.body.lines) ? req.body.lines : [];
    const qtyByIndex = new Map();
    for (const l of incoming) {
      const idx = Number(l && l.lineIndex);
      const qty = Number(l && l.qty);
      if (!Number.isInteger(idx) || idx < 0 || !Number.isFinite(qty) || qty < 0) {
        return res.status(400).json({ success: false, message: "Bad line quantities" });
      }
      qtyByIndex.set(idx, (qtyByIndex.get(idx) || 0) + qty);
    }
    const coll =
      String((req.body && req.body.type) || "") === "manual" ? DISPATCH_UPLOADS : ORDERS;

    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const doc = await db
      .collection(coll)
      .findOne({ _id }, { projection: { lineItems: 1, dispatchBatches: 1 } });
    if (!doc) return res.status(404).json({ success: false, message: "Not found" });
    const batches = Array.isArray(doc.dispatchBatches) ? doc.dispatchBatches : [];
    const bIdx = batches.findIndex((b) => b && Number(b.batchNo) === batchNo);
    if (bIdx === -1) {
      return res.status(404).json({ success: false, message: "Batch not found" });
    }
    const batch = batches[bIdx];
    const items = Array.isArray(doc.lineItems) ? doc.lineItems : [];

    const now = new Date();
    const set = { updatedAt: now };
    const newLines = [];
    for (const bl of batch.lines || []) {
      if (!bl) continue;
      const idx = Number(bl.lineIndex);
      // Lines not covered by the payload keep their recorded quantity.
      const newQty = qtyByIndex.has(idx) ? qtyByIndex.get(idx) : Number(bl.qty) || 0;
      const delta = newQty - (Number(bl.qty) || 0);
      if (delta !== 0) {
        const li = items[idx];
        if (!li) {
          return res.status(400).json({ success: false, message: `Line ${idx + 1} not found` });
        }
        const next = (Number(li.dispatchedQty) || 0) + delta;
        if (next < 0) {
          return res.status(400).json({
            success: false,
            message: `"${li.imbSku || li.sku || `line ${idx + 1}`}" would drop below 0 dispatched`,
          });
        }
        if (Number(li.quantity) > 0 && next > Number(li.quantity)) {
          return res.status(400).json({
            success: false,
            message: `"${li.imbSku || li.sku || `line ${idx + 1}`}" would exceed its ordered quantity (${li.quantity})`,
          });
        }
        set[`lineItems.${idx}.dispatchedQty`] = next;
        set[`lineItems.${idx}.dispatchedAt`] = now;
      }
      if (newQty > 0) newLines.push({ ...bl, qty: newQty });
    }

    if (newLines.length) {
      set[`dispatchBatches.${bIdx}.lines`] = newLines;
      set[`dispatchBatches.${bIdx}.units`] = newLines.reduce((s, l) => s + l.qty, 0);
      set[`dispatchBatches.${bIdx}.editedAt`] = now;
      set[`dispatchBatches.${bIdx}.editedBy`] = (req.user && req.user.username) || null;
      // Tracking is independent of quantities — only written when supplied,
      // so a quantity edit never wipes an existing number.
      if (req.body && req.body.tracking !== undefined) {
        set[`dispatchBatches.${bIdx}.tracking`] =
          String(req.body.tracking || "").trim().slice(0, 100);
      }
      await db.collection(coll).updateOne({ _id }, { $set: set });
    } else {
      // Every line zeroed — the batch itself goes away. Two steps because
      // $pull can't run alongside a positional $set on the same array.
      await db.collection(coll).updateOne({ _id }, { $set: set });
      await db
        .collection(coll)
        .updateOne({ _id }, { $pull: { dispatchBatches: { batchNo } } });
    }

    const updated = await db.collection(coll).findOne({ _id }, { projection: { payments: 0 } });
    return res.json({
      success: true,
      removed: !newLines.length,
      record: updated,
    });
  } catch (e) {
    console.error("InFlow dispatch batch update error:", e);
    return res.status(500).json({ success: false, message: "Failed to update batch" });
  }
});

// ── SKU Mapping (customer barcode → iMobile SKU) ────────────────────
// Mappings are NEVER applied retroactively to existing sales orders —
// they feed lookups going forward only (webhook ingest of new payloads).
// Manual DISPATCH RECORDS are different: they're the operational objects,
// so completing a mapping stamps their matching lines immediately.
async function applySkuMappingsToUploads(db, allMappings) {
  const mappings = allMappings.filter((m) => m && m.sku);
  if (!mappings.length) return { modified: 0 };
  const r = await db.collection(DISPATCH_UPLOADS).bulkWrite(
    mappings.map((m) => ({
      updateMany: {
        filter: { "lineItems.sku": m.barcode },
        update: { $set: { "lineItems.$[el].imbSku": m.sku } },
        arrayFilters: [{ "el.sku": m.barcode }],
      },
    })),
    { ordered: false },
  );
  return { modified: r.modifiedCount || 0 };
}

// GET /inflow/skumap — paginated, searchable mapping list. pending=1
// narrows to barcodes imported without a SKU yet; pendingTotal always
// reports how many are waiting for staff input.
router.get("/skumap", VIEW_ORDERS, async (req, res) => {
  try {
    const db = await connectToDatabase();
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 25, 1), 200);
    const match = {};
    const filter =
      String(req.query.filter || "") ||
      (String(req.query.pending || "") === "1" ? "pending" : "");
    if (filter === "pending") match.sku = "";
    else if (filter === "matched") match.sku = { $ne: "" };
    const search = String(req.query.search || "").trim();
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      match.$or = [{ barcode: rx }, { sku: rx }, { description: rx }];
    }
    const [total, allTotal, pendingTotal] = await Promise.all([
      db.collection(SKU_MAP).countDocuments(match),
      db.collection(SKU_MAP).countDocuments({}),
      db.collection(SKU_MAP).countDocuments({ sku: "" }),
    ]);
    const rows = await db
      .collection(SKU_MAP)
      .find(match)
      .sort({ updatedAt: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .toArray();
    return res.json({ success: true, page, pageSize, total, allTotal, pendingTotal, rows });
  } catch (e) {
    console.error("InFlow skumap list error:", e);
    return res.status(500).json({ success: false, message: "Failed to load SKU mappings" });
  }
});

// POST /inflow/skumap — create or update ONE mapping (upsert by barcode).
// SKU may be empty — the mapping is saved as pending until staff fill the
// SKU in. No retroactive application to existing orders.
router.post("/skumap", VIEW_ORDERS, async (req, res) => {
  try {
    const barcode = String((req.body && req.body.barcode) || "").trim();
    const sku = String((req.body && req.body.sku) || "").trim();
    const description = String((req.body && req.body.description) || "").trim();
    if (!barcode) {
      return res.status(400).json({ success: false, message: "Barcode is required" });
    }
    const db = await connectToDatabase();
    const now = new Date();
    await db.collection(SKU_MAP).updateOne(
      { barcode },
      {
        $set: { sku, description, updatedAt: now, updatedBy: (req.user && req.user.username) || null },
        $setOnInsert: { barcode, createdAt: now },
      },
      { upsert: true },
    );
    // Completing a mapping stamps matching lines on manual dispatch
    // records (never on sales orders).
    const applied = await applySkuMappingsToUploads(db, [{ barcode, sku }]);
    return res.json({ success: true, pending: !sku, recordsUpdated: applied.modified });
  } catch (e) {
    console.error("InFlow skumap save error:", e);
    return res.status(500).json({ success: false, message: "Failed to save SKU mapping" });
  }
});

// POST /inflow/skumap/import — bulk rows from an Excel upload:
// { rows: [{ barcode, sku?, description? }] }. Only the barcode is
// required — rows without a SKU import as PENDING mappings for staff to
// fill in on the dashboard. Last occurrence of a barcode wins. Existing
// orders are never touched.
router.post("/skumap/import", VIEW_ORDERS, async (req, res) => {
  try {
    const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : null;
    if (!rows || !rows.length) {
      return res.status(400).json({ success: false, message: "No mapping rows provided" });
    }
    if (rows.length > 5000) {
      return res.status(400).json({ success: false, message: "Too many rows (max 5,000)" });
    }
    const byBarcode = new Map();
    let skipped = 0;
    for (const r of rows) {
      const barcode = String((r && r.barcode) || "").trim();
      const sku = String((r && r.sku) || "").trim();
      if (!barcode) { skipped++; continue; }
      byBarcode.set(barcode, { barcode, sku, description: String((r && r.description) || "").trim() });
    }
    if (!byBarcode.size) {
      return res.status(400).json({ success: false, message: "No usable rows — every row needs a Barcode" });
    }
    const db = await connectToDatabase();
    const now = new Date();
    const by = (req.user && req.user.username) || null;
    const mappings = [...byBarcode.values()];
    await db.collection(SKU_MAP).bulkWrite(
      mappings.map((m) => ({
        updateOne: {
          filter: { barcode: m.barcode },
          update: {
            $set: { sku: m.sku, description: m.description, updatedAt: now, updatedBy: by },
            $setOnInsert: { barcode: m.barcode, createdAt: now },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );
    // Completed mappings stamp matching lines on manual dispatch records
    // (never on sales orders).
    await applySkuMappingsToUploads(db, mappings);
    return res.json({
      success: true,
      mappings: mappings.length,
      pending: mappings.filter((m) => !m.sku).length,
      skipped,
    });
  } catch (e) {
    console.error("InFlow skumap import error:", e);
    return res.status(500).json({ success: false, message: "Failed to import SKU mappings" });
  }
});

// POST /inflow/skumap/resolve — bulk barcode → iMobile SKU lookup.
// Body: { barcodes: [...] } → { map: { barcode: sku } } for the barcodes
// that have a COMPLETED mapping (pending entries are omitted). Used when
// building a dispatch record from a sales order, so the UI can prefill the
// SKUs it knows and ask the user only about the rest.
router.post("/skumap/resolve", VIEW_ORDERS, async (req, res) => {
  try {
    const list = Array.isArray(req.body && req.body.barcodes) ? req.body.barcodes : [];
    const barcodes = [
      ...new Set(list.map((b) => String(b == null ? "" : b).trim()).filter(Boolean)),
    ].slice(0, 2000);
    if (!barcodes.length) return res.json({ success: true, map: {} });
    const db = await connectToDatabase();
    const rows = await db
      .collection(SKU_MAP)
      .find({ barcode: { $in: barcodes }, sku: { $nin: ["", null] } })
      .toArray();
    const map = {};
    rows.forEach((r) => { map[r.barcode] = r.sku; });
    return res.json({ success: true, map });
  } catch (e) {
    console.error("InFlow skumap resolve error:", e);
    return res.status(500).json({ success: false, message: "Failed to resolve SKU mappings" });
  }
});

// DELETE /inflow/skumap/:id — remove a mapping. Lines already stamped on
// orders keep their imbSku (dispatch progress may depend on it); only
// future lookups stop.
router.delete("/skumap/:id", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const r = await db.collection(SKU_MAP).deleteOne({ _id: new ObjectId(req.params.id) });
    if (r.deletedCount === 0) return res.status(404).json({ success: false, message: "Not found" });
    return res.json({ success: true });
  } catch (e) {
    console.error("InFlow skumap delete error:", e);
    return res.status(500).json({ success: false, message: "Failed to delete SKU mapping" });
  }
});

// ── GET /inflow/salesorders/:id/dispatch ────────────────────────────
// The dispatch record linked to this sales order (or null). Powers the
// Sales Orders page's "Dispatch Status" action: linked → show progress,
// not linked → offer to link an existing record or create one.
router.get("/salesorders/:id/dispatch", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const rec = await db
      .collection(DISPATCH_UPLOADS)
      .findOne({ linkedOrderId: new ObjectId(req.params.id) });
    if (!rec) return res.json({ success: true, dispatch: null });

    const items = Array.isArray(rec.lineItems) ? rec.lineItems : [];
    const orderedQty = items.reduce((s, li) => s + num(li && li.quantity), 0);
    const dispatchedQty = items.reduce((s, li) => s + num(li && li.dispatchedQty), 0);
    rec.orderedQty = orderedQty;
    rec.dispatchedQty = dispatchedQty;
    rec.dispatchStatus = dispatchStatusOf(rec, orderedQty, dispatchedQty);
    rec.recordType = "manual";
    return res.json({ success: true, dispatch: rec });
  } catch (e) {
    console.error("InFlow order dispatch lookup error:", e);
    return res.status(500).json({ success: false, message: "Failed to load dispatch status" });
  }
});

// ── GET /inflow/dispatch/owing ──────────────────────────────────────
// Outstanding stock: line items whose dispatched quantity is still short
// of the ordered quantity, grouped by SKU with the owing amounts summed
// and the contributing records listed. Mirrors the dispatch page — manual
// upload records only, and not the closed ones (what they still lack was
// let go when they were closed).
// The Spare Parts Purchase lines raised from one dispatch record (they keep
// dispatchRef.recordId / customerSku), so the dispatch dialog can show each
// line's purchase status (user ask 2026-10-14).
router.get("/dispatch/:id/po-lines", VIEW_ORDERS, async (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    if (!id) return res.status(400).json({ success: false, message: "invalid id" });
    const db = await connectToDatabase();
    const lines = await db
      .collection("imb_spp_orders")
      .find({ "dispatchRef.recordId": id }, { projection: { orderNo: 1, status: 1, orderQty: 1, shippedQty: 1, receivedQty: 1, batchNo: 1, sku: 1, forCustomer: 1, createdAt: 1, "dispatchRef.customerSku": 1 } })
      .sort({ createdAt: 1 })
      .toArray();
    return res.json({
      success: true,
      lines: lines.map((l) => ({
        orderNo: l.orderNo, status: l.status, orderQty: l.orderQty, shippedQty: l.shippedQty, receivedQty: l.receivedQty, batchNo: l.batchNo || "",
        sku: l.sku || "", forCustomer: l.forCustomer || "", createdAt: l.createdAt, customerSku: (l.dispatchRef && l.dispatchRef.customerSku) || "",
      })),
    });
  } catch (e) {
    console.error("InFlow dispatch po-lines error:", e);
    return res.status(500).json({ success: false, message: "Failed to load the purchase order lines" });
  }
});

// One of those lines in full, for the popup on the dispatch dialog (user ask
// 2026-11-02). An InFlow viewer may not have the Purchase Order page, so the
// supplier, prices and history details only go to those who do.
router.get("/dispatch/:id/po-lines/:orderNo", VIEW_ORDERS, async (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    const orderNo = String(req.params.orderNo || "").trim();
    if (!id || !orderNo) return res.status(400).json({ success: false, message: "invalid id" });
    const canSeePrice = hasPermission(req.user.permissions, "spp:order:view");
    const projection = {
      _id: 0, orderNo: 1, status: 1, productName: 1, sku: 1, category: 1, forCustomer: 1, orderQty: 1, images: 1, history: 1,
      note: 1, shortageNote: 1, cancelNote: 1, splitFrom: 1, splitTo: 1, completed: 1, createdAt: 1, createdBy: 1, orderedAt: 1, orderedBy: 1,
      shippedQty: 1, shippedAt: 1, batchNo: 1, tracking: 1, receivedQty: 1, receivedAt: 1, receivedBy: 1,
      ...(canSeePrice ? { supplier: 1, unitPrice: 1, quotedPrice: 1, lineTotal: 1 } : {}),
    };
    const db = await connectToDatabase();
    const line = await db.collection("imb_spp_orders").findOne({ orderNo, "dispatchRef.recordId": id }, { projection });
    if (!line) return res.status(404).json({ success: false, message: "Purchase order line not found" });
    if (!canSeePrice) line.history = (line.history || []).map(({ at, by, action }) => ({ at, by, action }));
    return res.json({ success: true, line: { ...line, canSeePrice } });
  } catch (e) {
    console.error("InFlow dispatch po-line error:", e);
    return res.status(500).json({ success: false, message: "Failed to load the purchase order line" });
  }
});

router.get("/dispatch/owing", VIEW_ORDERS, async (req, res) => {
  try {
    const db = await connectToDatabase();
    const uploads = await db
      .collection(DISPATCH_UPLOADS)
      .find({ closed: null }, { projection: { invoiceNumber: 1, linkedInvoiceNumber: 1, lineItems: 1, customerName: 1, faultyCodePrefix: 1 } })
      .toArray();

    // Group by iMobile SKU; lines without one fall back to barcode +
    // description so they still aggregate consistently.
    const byKey = new Map();
    const add = (rec, type, li) => {
      const ordered = Number(li.quantity) || 0;
      const dispatched = Number(li.dispatchedQty) || 0;
      const owing = ordered - dispatched;
      if (owing <= 0) return;
      const imbSku = String(li.imbSku || "").trim();
      const key = imbSku || `raw:${li.sku || ""}|${li.description || ""}`;
      let row = byKey.get(key);
      if (!row) {
        row = {
          imbSku,
          sku: li.sku || "",
          description: li.description || "",
          owing: 0,
          ordered: 0,
          dispatched: 0,
          orders: [],
        };
        byKey.set(key, row);
      }
      row.owing += owing;
      row.ordered += ordered;
      row.dispatched += dispatched;
      if (!row.description && li.description) row.description = li.description;
      // Duplicate lines within one order merge into a single orders entry.
      const existing = row.orders.find((o) => String(o.id) === String(rec._id));
      if (existing) existing.owing += owing;
      else {
        row.orders.push({
          id: rec._id,
          invoiceNumber: rec.invoiceNumber || "",
          type,
          owing,
          // whose order it is, and the line as the customer wrote it — a
          // purchase order line raised from here keeps both (2026-10-14)
          customerName: rec.customerName || "",
          faultyCodePrefix: rec.faultyCodePrefix || "",
          sku: li.sku || "",
          description: li.description || "",
        });
      }
    };
    for (const u of uploads) for (const li of u.lineItems || []) if (li) add(u, "manual", li);

    let rows = [...byKey.values()];
    const search = String(req.query.search || "").trim().toLowerCase();
    if (search) {
      rows = rows.filter(
        (r) =>
          r.imbSku.toLowerCase().includes(search) ||
          String(r.sku).toLowerCase().includes(search) ||
          String(r.description).toLowerCase().includes(search) ||
          r.orders.some((o) => String(o.invoiceNumber).toLowerCase().includes(search)),
      );
    }
    rows.sort((a, b) => b.owing - a.owing);
    return res.json({
      success: true,
      total: rows.length,
      totalOwing: rows.reduce((s, r) => s + r.owing, 0),
      rows,
    });
  } catch (e) {
    console.error("InFlow owing stocks error:", e);
    return res.status(500).json({ success: false, message: "Failed to load owing stocks" });
  }
});

// ── GET /inflow/dispatch/manual ─────────────────────────────────────
// Unlinked manual dispatch records, for the Sales Orders page's "Link
// Dispatch" picker (the reverse direction of the dispatch page's Link
// action — same underlying link endpoint either way).
router.get("/dispatch/manual", VIEW_ORDERS, async (req, res) => {
  try {
    const db = await connectToDatabase();
    const match = { linkedOrderId: null };
    const search = String(req.query.search || "").trim();
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      match.$or = [{ invoiceNumber: rx }, { "lineItems.imbSku": rx }, { "lineItems.sku": rx }];
    }
    const rows = await db
      .collection(DISPATCH_UPLOADS)
      .find(match)
      .sort({ createdAt: -1 })
      .limit(20)
      .toArray();
    return res.json({
      success: true,
      rows: rows.map((r) => ({
        _id: r._id,
        invoiceNumber: r.invoiceNumber,
        createdAt: r.createdAt,
        createdBy: r.createdBy || null,
        lineCount: Array.isArray(r.lineItems) ? r.lineItems.length : 0,
        units: (r.lineItems || []).reduce((s, li) => s + (num(li && li.quantity) || 0), 0),
        dispatchedUnits: (r.lineItems || []).reduce((s, li) => s + (num(li && li.dispatchedQty) || 0), 0),
      })),
    });
  } catch (e) {
    console.error("InFlow dispatch manual list error:", e);
    return res.status(500).json({ success: false, message: "Failed to load dispatch records" });
  }
});

// ── POST /inflow/dispatch/manual ────────────────────────────────────
// Create a dispatch record from an uploaded Excel list. The invoice number
// is typed by the user; rows are { barcode?, sku?, description, quantity }
// where sku is the real iMobile warehouse SKU. SKU is OPTIONAL — a row
// with only a barcode creates an unmapped line (auto-filled from an
// existing mapping when one is known) plus a PENDING SKU Mapping entry;
// staff map it later on the SKU Mapping page or in the dispatch dialog.
// The record can be linked to a real sales order later.
router.post("/dispatch/manual", VIEW_ORDERS, async (req, res) => {
  try {
    const invoiceNumber = String((req.body && req.body.invoiceNumber) || "").trim();
    if (!invoiceNumber) {
      return res.status(400).json({ success: false, message: "Invoice # is required" });
    }
    const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : null;
    if (!rows || !rows.length) {
      return res.status(400).json({ success: false, message: "No rows provided" });
    }
    if (rows.length > 2000) {
      return res.status(400).json({ success: false, message: "Too many rows (max 2,000)" });
    }

    let skipped = 0;
    const lineItems = [];
    for (const r of rows) {
      const imbSku = String((r && r.sku) || "").trim();
      const barcode = String((r && r.barcode) || "").trim();
      const description = String((r && r.description) || "").trim();
      const quantity = Number(r && r.quantity);
      // SKU and barcode are both optional — a row only needs a positive
      // quantity and SOMETHING identifying it. Description-only lines can't
      // be scanned or auto-deducted in Zoho, but they can be batch-recorded
      // by hand, which is all some supplier lists allow.
      if ((!imbSku && !barcode && !description) || !Number.isFinite(quantity) || quantity <= 0) {
        skipped++;
        continue;
      }
      lineItems.push({
        // Same line shape as a sales order: sku = the barcode, imbSku = the
        // warehouse SKU — so the dispatch page (and the link step) treat
        // manual lines exactly like mapped order lines.
        sku: barcode,
        imbSku,
        description,
        quantity,
      });
    }
    if (!lineItems.length) {
      return res.status(400).json({
        success: false,
        message: "No usable rows — every row needs a positive Quantity and a SKU, Barcode or Description",
      });
    }

    const db = await connectToDatabase();
    const now = new Date();

    // Rows uploaded without a SKU borrow it from an existing mapping when
    // the barcode is already known.
    const lookupBarcodes = [
      ...new Set(lineItems.filter((li) => !li.imbSku && li.sku).map((li) => li.sku)),
    ];
    if (lookupBarcodes.length) {
      const known = await db
        .collection(SKU_MAP)
        .find({ barcode: { $in: lookupBarcodes }, sku: { $nin: ["", null] } })
        .toArray();
      const skuByBarcode = new Map(known.map((m) => [m.barcode, m.sku]));
      for (const li of lineItems) {
        if (!li.imbSku && skuByBarcode.has(li.sku)) li.imbSku = skuByBarcode.get(li.sku);
      }
    }

    // Optional: link the record to a sales order right at upload time.
    let linked = { linkedOrderId: null, linkedInvoiceNumber: null };
    let orderCustomer = null;
    const rawOrderId = req.body && req.body.orderId;
    if (rawOrderId) {
      if (!ObjectId.isValid(rawOrderId)) {
        return res.status(400).json({ success: false, message: "Bad order id" });
      }
      const order = await db
        .collection(ORDERS)
        .findOne(
          { _id: new ObjectId(rawOrderId) },
          { projection: { invoiceNumber: 1, customerName: 1, customerId: 1 } },
        );
      if (!order) {
        return res.status(404).json({ success: false, message: "Sales order not found" });
      }
      linked = {
        linkedOrderId: order._id,
        linkedInvoiceNumber: order.invoiceNumber || null,
        linkedAt: now,
        linkedBy: (req.user && req.user.username) || null,
      };
      orderCustomer = { customerId: order.customerId || null, customerName: order.customerName || null };
    }

    // Optional: link a customer directly — used when the dispatch list is
    // uploaded BEFORE the invoice exists, so the customer's portal login
    // can already see the dispatch status. An explicitly picked customer
    // wins; otherwise a linked order's customer is adopted.
    let customer = { customerId: null, customerName: null };
    const rawCustomerName = String((req.body && req.body.customerName) || "").trim();
    if (rawCustomerName) {
      const cust = await db
        .collection(CUSTOMERS)
        .findOne({ nameLower: rawCustomerName.toLowerCase() });
      if (!cust) {
        return res.status(404).json({ success: false, message: "Customer not found" });
      }
      customer = { customerId: cust._id, customerName: cust.name };
    } else if (orderCustomer) {
      customer = orderCustomer;
    }

    // Oscar Mobile's faulty-item labels carry a return code of the form
    // SS-<prefix>-<barcode>; the prefix (typically a date like 310826) is
    // typed at upload time and stored on the record for label printing.
    const faultyCodePrefix =
      String((req.body && req.body.faultyCodePrefix) || "").trim() || null;

    const doc = {
      invoiceNumber,
      source: "upload",
      lineItems,
      ...linked,
      ...customer,
      faultyCodePrefix,
      createdAt: now,
      createdBy: (req.user && req.user.username) || null,
      updatedAt: now,
    };
    const r = await db.collection(DISPATCH_UPLOADS).insertOne(doc);

    // Every uploaded row that carries a barcode also feeds the global SKU
    // Mapping list. Rows WITH a SKU upsert a matched mapping (last upload
    // wins); rows WITHOUT one create a PENDING entry only if the barcode
    // is new — an existing matched mapping is never downgraded. Existing
    // sales orders are NEVER retro-applied.
    const mapByBarcode = new Map();
    for (const li of lineItems) {
      if (li.sku) mapByBarcode.set(li.sku, { sku: li.imbSku, description: li.description });
    }
    const by = (req.user && req.user.username) || null;
    const matched = [...mapByBarcode].filter(([, m]) => m.sku);
    const pendingRows = [...mapByBarcode].filter(([, m]) => !m.sku);
    let mappingsSaved = 0;
    let pendingSaved = 0;
    if (matched.length) {
      await db.collection(SKU_MAP).bulkWrite(
        matched.map(([barcode, m]) => ({
          updateOne: {
            filter: { barcode },
            update: {
              $set: { sku: m.sku, description: m.description, updatedAt: now, updatedBy: by },
              $setOnInsert: { barcode, createdAt: now },
            },
            upsert: true,
          },
        })),
        { ordered: false },
      );
      mappingsSaved = matched.length;
      // Other dispatch records with the same barcodes pick the SKUs up too.
      await applySkuMappingsToUploads(db, matched.map(([barcode, m]) => ({ barcode, sku: m.sku })));
    }
    if (pendingRows.length) {
      const pr = await db.collection(SKU_MAP).bulkWrite(
        pendingRows.map(([barcode, m]) => ({
          updateOne: {
            filter: { barcode },
            update: {
              $setOnInsert: {
                barcode,
                sku: "",
                description: m.description,
                createdAt: now,
                updatedAt: now,
                updatedBy: by,
              },
            },
            upsert: true,
          },
        })),
        { ordered: false },
      );
      pendingSaved = pr.upsertedCount || 0;
    }

    return res.json({
      success: true,
      id: r.insertedId,
      lines: lineItems.length,
      unmappedLines: lineItems.filter((li) => !li.imbSku).length,
      skipped,
      mappingsSaved,
      pendingSaved,
      linkedInvoiceNumber: linked.linkedInvoiceNumber,
      customerName: customer.customerName,
    });
  } catch (e) {
    console.error("InFlow dispatch upload error:", e);
    return res.status(500).json({ success: false, message: "Failed to create dispatch record" });
  }
});

// ── POST /inflow/dispatch/manual/:id/link ───────────────────────────
// Link (re-link, or unlink) an uploaded dispatch record to a sales order.
// PURELY a relationship — nothing is transferred and the record stays on
// the dispatch list; the warehouse keeps dispatching from it. Body:
// { orderId } to link, { orderId: null } to unlink.
router.post("/dispatch/manual/:id/link", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const upload = await db
      .collection(DISPATCH_UPLOADS)
      .findOne({ _id }, { projection: { _id: 1 } });
    if (!upload) return res.status(404).json({ success: false, message: "Upload record not found" });

    const now = new Date();
    const rawOrderId = req.body && req.body.orderId;
    if (rawOrderId == null || rawOrderId === "") {
      await db.collection(DISPATCH_UPLOADS).updateOne(
        { _id },
        {
          $set: {
            linkedOrderId: null,
            linkedInvoiceNumber: null,
            linkedAt: null,
            linkedBy: null,
            updatedAt: now,
          },
        },
      );
      return res.json({ success: true, unlinked: true });
    }

    if (!ObjectId.isValid(rawOrderId)) {
      return res.status(400).json({ success: false, message: "Bad order id" });
    }
    const order = await db
      .collection(ORDERS)
      .findOne(
        { _id: new ObjectId(rawOrderId) },
        { projection: { invoiceNumber: 1, customerName: 1, customerId: 1 } },
      );
    if (!order) return res.status(404).json({ success: false, message: "Sales order not found" });

    await db.collection(DISPATCH_UPLOADS).updateOne(
      { _id },
      {
        $set: {
          linkedOrderId: order._id,
          linkedInvoiceNumber: order.invoiceNumber || null,
          linkedAt: now,
          linkedBy: (req.user && req.user.username) || null,
          // The order is authoritative for the customer once linked — this
          // is what puts the record on that customer's portal view.
          customerId: order.customerId || null,
          customerName: order.customerName || null,
          updatedAt: now,
        },
      },
    );
    return res.json({
      success: true,
      orderInvoiceNumber: order.invoiceNumber || "",
      customerName: order.customerName || null,
    });
  } catch (e) {
    console.error("InFlow dispatch link error:", e);
    return res.status(500).json({ success: false, message: "Failed to link dispatch record" });
  }
});

// ── POST /inflow/dispatch/manual/:id/customer ───────────────────────
// Link (or unlink) an uploaded dispatch record to an existing customer —
// used when the dispatch list arrives before the invoice exists, so the
// customer's portal login can already follow the dispatch status. Body:
// { customerName } to link, { customerName: null } to clear.
// ── POST /inflow/dispatch/manual/:id/title — rename a record ────────
// The title (invoiceNumber) is hand-typed at upload; typos happen, and
// records created before an order existed often want the real invoice
// number later. Display-only everywhere it appears (labels, packing
// lists, portal), so renaming is safe — no other document keys on it.
router.post("/dispatch/manual/:id/title", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const title = String((req.body && req.body.invoiceNumber) || "").trim();
    if (!title) {
      return res.status(400).json({ success: false, message: "Title is required" });
    }
    const db = await connectToDatabase();
    const r = await db.collection(DISPATCH_UPLOADS).findOneAndUpdate(
      { _id: new ObjectId(req.params.id) },
      { $set: { invoiceNumber: title, updatedAt: new Date() } },
      { returnDocument: "after", projection: { invoiceNumber: 1 } },
    );
    const doc = r ? r.value || r : null;
    if (!doc) return res.status(404).json({ success: false, message: "Record not found" });
    return res.json({ success: true, invoiceNumber: doc.invoiceNumber });
  } catch (e) {
    console.error("InFlow dispatch rename error:", e);
    return res.status(500).json({ success: false, message: "Failed to rename the record" });
  }
});

// ── POST /inflow/dispatch/manual/:id/return-code ────────────────────
// Oscar Mobile's supplier cards print the return code SS-<prefix>-<barcode>.
// The prefix is usually typed at upload (or when the customer is linked);
// this sets or changes it from the dispatch dialog, where the labels are
// printed (user ask 2026-10-01). Body { faultyCodePrefix } — empty clears.
// It ends up in a barcode and a QR, so no spaces.
router.post("/dispatch/manual/:id/return-code", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const prefix = String((req.body && req.body.faultyCodePrefix) || "").trim();
    if (/\s/.test(prefix) || prefix.length > 40) {
      return res.status(400).json({ success: false, message: "The return code can't have spaces (40 characters at most)" });
    }
    const db = await connectToDatabase();
    const r = await db.collection(DISPATCH_UPLOADS).findOneAndUpdate(
      { _id: new ObjectId(req.params.id) },
      { $set: { faultyCodePrefix: prefix || null, updatedAt: new Date() } },
      { returnDocument: "after", projection: { faultyCodePrefix: 1 } },
    );
    const doc = r ? r.value || r : null;
    if (!doc) return res.status(404).json({ success: false, message: "Record not found" });
    return res.json({ success: true, faultyCodePrefix: doc.faultyCodePrefix || null });
  } catch (e) {
    console.error("InFlow dispatch return code error:", e);
    return res.status(500).json({ success: false, message: "Failed to save the return code" });
  }
});

router.post("/dispatch/manual/:id/customer", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const upload = await db
      .collection(DISPATCH_UPLOADS)
      .findOne({ _id }, { projection: { _id: 1 } });
    if (!upload) return res.status(404).json({ success: false, message: "Upload record not found" });

    const now = new Date();
    const rawName = String((req.body && req.body.customerName) || "").trim();
    if (!rawName) {
      await db
        .collection(DISPATCH_UPLOADS)
        .updateOne({ _id }, { $set: { customerId: null, customerName: null, updatedAt: now } });
      return res.json({ success: true, customerName: null });
    }
    const cust = await db
      .collection(CUSTOMERS)
      .findOne({ nameLower: rawName.toLowerCase() });
    if (!cust) return res.status(404).json({ success: false, message: "Customer not found" });
    const set = { customerId: cust._id, customerName: cust.name, updatedAt: now };
    // Optional faulty-code prefix (Oscar Mobile) — set alongside the
    // customer so records linked after upload can still print return codes.
    if (req.body && req.body.faultyCodePrefix !== undefined) {
      set.faultyCodePrefix = String(req.body.faultyCodePrefix || "").trim() || null;
    }
    await db.collection(DISPATCH_UPLOADS).updateOne({ _id }, { $set: set });
    return res.json({ success: true, customerName: cust.name });
  } catch (e) {
    console.error("InFlow dispatch customer link error:", e);
    return res.status(500).json({ success: false, message: "Failed to link customer" });
  }
});

// ── GET /inflow/dispatch/mine ───────────────────────────────────────
// The logged-in CUSTOMER's dispatch status (portal — inflow:statement:view).
// Read-only: their linked upload records plus their mapped sales orders,
// with per-line progress and the consignments already shipped. Internal
// fields (warehouse SKU, uploader / picker, inventory adjustment ids) are
// deliberately not exposed.
router.get("/dispatch/mine", STATEMENT, async (req, res) => {
  try {
    const name = req.user && req.user.inflowCustomerName;
    if (!name) return res.json({ success: true, customerName: null, rows: [] });
    const db = await connectToDatabase();
    // Dispatch records only — same source as the admin Order Dispatch page.
    // This used to ALSO list the customer's sales orders that had any
    // SKU-mapped line, which showed every linked order twice: once as its
    // dispatch record and once as the order itself (the webhook stamps
    // imbSku from the mapping list at ingest, so linked orders always
    // qualified).
    const uploads = await db
      .collection(DISPATCH_UPLOADS)
      .find({ customerName: name })
      .sort({ createdAt: -1 })
      .toArray();

    const shape = (rec, recordType) => {
      const items = Array.isArray(rec.lineItems) ? rec.lineItems : [];
      const orderedQty = items.reduce((s, li) => s + num(li && li.quantity), 0);
      const dispatchedQty = items.reduce((s, li) => s + num(li && li.dispatchedQty), 0);
      return {
        _id: rec._id,
        recordType,
        invoiceNumber: rec.invoiceNumber || "",
        linkedInvoiceNumber: rec.linkedInvoiceNumber || null,
        date: rec.invoiceDate || rec.createdAt || null,
        invoiceDateRaw: rec.invoiceDateRaw || null,
        orderedQty,
        dispatchedQty,
        dispatchStatus: dispatchStatusOf(rec, orderedQty, dispatchedQty),
        lineItems: items.map((li) => ({
          sku: (li && li.sku) || "",
          description: (li && li.description) || "",
          quantity: num(li && li.quantity),
          dispatchedQty: num(li && li.dispatchedQty),
        })),
        // What has actually shipped, per consignment. Customer-facing
        // fields only: no warehouse SKU, no picker name, no inventory
        // adjustment ids. Tracking is included — it's theirs to use.
        batches: (Array.isArray(rec.dispatchBatches) ? rec.dispatchBatches : []).map((b) => ({
          batchNo: num(b && b.batchNo),
          at: (b && b.at) || null,
          units: num(b && b.units),
          tracking: (b && b.tracking) || "",
          lines: (Array.isArray(b && b.lines) ? b.lines : []).map((l) => ({
            sku: (l && l.sku) || "",
            description: (l && l.description) || "",
            qty: num(l && l.qty),
          })),
        })),
      };
    };

    const rows = uploads
      .map((u) => shape(u, "manual"))
      .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
    return res.json({ success: true, customerName: name, rows });
  } catch (e) {
    console.error("InFlow customer dispatch error:", e);
    return res.status(500).json({ success: false, message: "Failed to load dispatch status" });
  }
});

// ── DELETE /inflow/dispatch/manual/:id ──────────────────────────────
// Remove an uploaded dispatch record. The link is just a relationship, so
// linked records are deletable too — the confirm dialog is the guard.
router.delete("/dispatch/manual/:id", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const r = await db
      .collection(DISPATCH_UPLOADS)
      .deleteOne({ _id: new ObjectId(req.params.id) });
    if (r.deletedCount === 0) {
      return res.status(404).json({ success: false, message: "Not found" });
    }
    return res.json({ success: true });
  } catch (e) {
    console.error("InFlow dispatch delete error:", e);
    return res.status(500).json({ success: false, message: "Failed to delete dispatch record" });
  }
});

module.exports = router;
