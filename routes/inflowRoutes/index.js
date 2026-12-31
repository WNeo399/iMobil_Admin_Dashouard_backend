// InFlow — sales orders + customers, ingested via the public webhook
// (routes/inflowWebhookRoutes). Read-only listing plus admin payment recording.
//
//   GET  /inflow/salesorders            paginated, filterable list
//   GET  /inflow/salesorders/next-number   the next ISO- order number (New Order)
//   GET  /inflow/salesorders/:id        one order (line items + payments)
//   GET / POST /inflow/creditnotes, GET / DELETE /inflow/creditnotes/:id   credit notes (their own module)
//   GET  /inflow/salesorders/:id/email  the Email Invoice dialog's starting point
//   POST /inflow/salesorders/:id/email  email the invoice from its vendor's account
//   PUT / DELETE /inflow/vendors/:id/email, POST …/email/test   a vendor's email settings
//                                       (?user=<username> = that user's own mailbox for the vendor)
//   GET  /inflow/mail-users             the staff who can email invoices
//   POST /inflow/salesorders/:id/payment   record a payment  (inflow:order:payment)
//   GET  /inflow/customers              per-customer aggregates
//   POST /inflow/customers              add a customer       (inflow:order:create)
//   PUT  /inflow/customers/:name        edit its details     (inflow:order:create)
//   GET  /inflow/customer-prices        its price-list rates for New Order
//   GET  /inflow/filters                distinct customers / vendors
//
// balance = totalAmount - paidAmount. status is derived:
//   totalAmount < 0 → "credit"  (a credit note under the customer)
//   paidAmount <= 0 → "unpaid"; paid < total → "partial"; else "paid".

var express = require("express");
var router = express.Router();
const { ObjectId } = require("mongodb");
const crypto = require("crypto");
const { connectToDatabase } = require("../../utils/mongodb");
const { requirePermission, requireAnyPermission } = require("../../middleware/auth");
const { hasPermission, getPermissionsForRoles, rolesOfUser } = require("../../constants/roles");
const { hashPassword } = require("../../utils/authToken");
const {
  getViewData,
  handleZohoInventoryPostRequest,
} = require("../../utils/zohoRequest");

const {
  canonicalVendor,
  parseDMY,
  upsertNamed,
  ensureOrderIndexes,
} = require("../inflowWebhookRoutes");
// Live Blackbelt report fetch for the portal's My Devices detail.
const blackbelt = require("../../utils/blackbelt");
// Each vendor's own mail account, for emailing invoices.
const vendorMail = require("../../utils/vendorMail");
// shelf bins and shelf order for the printed pick sheet (shared with the PDA pick)
const { binOf, sortByShelf } = require("../../utils/stockLocations");

const VIEW_ORDERS = requirePermission("inflow:order:view");
const VIEW_CUSTOMERS = requirePermission("inflow:customer:view");
const PAY = requirePermission("inflow:order:payment");
// Approving a credit note (2026-12-30): its own permission. Only Admin holds
// it ("*:*:*") until a role is given it in constants/roles.js.
const APPROVE_CREDIT = requirePermission("inflow:credit:approve");
const CREATE = requirePermission("inflow:order:create");
// Emailing an invoice: whoever makes orders or records their payments.
const EMAIL_INVOICE = requireAnyPermission("inflow:order:create", "inflow:order:payment");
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
// Vendor (2026-12-29, the Vendor page): phone is its Tel; bank / accountName /
// bsb / acc are the bank details the invoice prints for paying it.
const PARTY_FIELDS = {
  vendor: ["address", "email", "phone", "mobile", "abn", "bank", "accountName", "bsb", "acc"],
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
  const proj = { projection: { name: 1, invoiceDetails: 1, phone: 1, address: 1, contactName: 1 } };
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
    // The customer's own details (Customer page) fill in what its invoice
    // details leave blank: address → billing address, phone → phone.
    customer: {
      name: order.customerName || (c && c.name) || "",
      ...cleanDetails({ billingAddress: c && c.address, phone: c && c.phone, contact: c && c.contactName }, PARTY_FIELDS.customer),
      ...cleanDetails(c && c.invoiceDetails, PARTY_FIELDS.customer),
    },
  };
}

// ── Customer details (user ask 2026-12-29) ─────────────────────────
// Each customer has a name, phone, email, address, remark and a price list:
// one of the four Zoho Inventory price lists. The stock register mirrors
// their rates (imb_stock_items price<List>), so New Order fills unit prices
// from it with no Zoho calls. The name is what links the customer to its
// orders (customerName, as InFlow sends it), portal logins and dispatch
// records, so it can only change while nothing uses it.
const CUSTOMER_PRICE_LISTS = {
  platinum: { label: "Platinum", field: "pricePlatinum" },
  vip: { label: "VIP", field: "priceVip" },
  svip: { label: "SVIP", field: "priceSvip" },
  wholesale: { label: "Wholesale", field: "priceWholesale" },
};
// contactName (user 2026-12-31): the person we deal with — the invoice's
// "contact" and the greeting of an emailed invoice. email holds one or
// SEVERAL addresses (same day), kept as "a@x.com, b@y.com": an emailed
// invoice goes to all of them unless some are taken off in the dialog.
const CUSTOMER_FIELDS = { contactName: 100, phone: 60, email: 600, address: 500, remark: 2000 };
const CUSTOMER_FIELD_LABELS = { contactName: "The contact name" };
const CUSTOMER_EMAILS_MAX = 5;
// a customer's addresses as a list
const customerEmails = (d) => {
  const r = vendorMail.addressList(d && d.email, 50);
  return r.list || [];
};
// Payment terms (user 2026-12-31): each customer has one of these, in days.
// A new order takes its customer's; it can be changed on the order.
const PAYMENT_TERM_DAYS = [10, 15, 30, 60];
// → 0 (no terms) | one of the options | null (not an option)
function termDaysOf(v) {
  if (v == null || String(v).trim() === "") return 0;
  const x = Number(v);
  return PAYMENT_TERM_DAYS.includes(x) ? x : null;
}
const TERMS_BAD = "Payment terms are 10, 15, 30 or 60 days";

// Discount (user 2026-12-31): each customer can have a discount rate, a
// percentage. A new order or credit note takes it (`discountPercent` on the
// order) and it can be changed on that one order. Every line carries the
// rate (`discount`, printed in the PDF's DISCOUNT column) and its subTotal
// is qty × price less the discount — so `subtotal`, GST and the total are
// already after discount everywhere. Shipping is not discounted.
const DISCOUNT_BAD = "The discount is a percentage from 0 to 100";
// what a form sent → 0…100 (two decimals); null when it is no usable rate
function readDiscount(v) {
  if (v == null || v === "") return 0;
  const x = typeof v === "number" ? v : Number(String(v).replace(/%/g, "").trim());
  if (!Number.isFinite(x) || x < 0 || x > 100) return null;
  return Math.round(x * 100) / 100;
}
const discountOf = (o) => {
  const d = readDiscount(o && o.discountPercent);
  return d == null ? 0 : d;
};
const lineTotal = (quantity, unitPrice, discount) =>
  round2(((Number(quantity) || 0) * (Number(unitPrice) || 0) * (100 - (discount || 0))) / 100);
// The discount is per line (user 2026-12-31): a line the page sent with its
// own rate (`_disc`, read by sentLineDiscount) keeps it; any other line
// takes `discount`. The order's `discountPercent` is the one rate all its
// lines share — nothing when they differ (commonDiscount).
function applyDiscount(lines, discount) {
  for (const li of lines) {
    const d = li._disc === undefined ? discount || 0 : li._disc;
    delete li._disc;
    li.subTotal = lineTotal(li.quantity, li.unitPrice, d);
    if (d) li.discount = d;
    else delete li.discount;
  }
  return lines;
}
const lineDiscount = (li) => {
  const d = readDiscount(li && li.discount);
  return d == null ? 0 : d;
};
function commonDiscount(lines) {
  const live = (lines || []).filter(Boolean);
  if (!live.length) return 0;
  const d = lineDiscount(live[0]);
  return live.every((l) => lineDiscount(l) === d) ? d : 0;
}
// a sent line's own rate: undefined = not sent, null = not a usable rate
const sentLineDiscount = (li) => (li && "discount" in li ? readDiscount(li.discount) : undefined);
// lines the page sent with their rates, and the rate for the rest: counted
// only when some line really gets a discount (a file's own sub totals stay
// otherwise). Returns the rate the lines share.
function settleDiscount(lines, discount) {
  const some = lines.some((l) => (l._disc === undefined ? discount || 0 : l._disc) > 0);
  if (some) applyDiscount(lines, discount);
  else for (const l of lines) delete l._disc;
  return commonDiscount(lines);
}
const STOCK_ITEMS = "imb_stock_items";
// Price Monitoring's "price still to be set" value.
const PLACEHOLDER_RATE = 9999.99;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The details as the Customer page shows them.
function customerView(doc) {
  const d = doc || {};
  const pl = CUSTOMER_PRICE_LISTS[d.priceList] ? d.priceList : null;
  return {
    id: d._id || null,
    phone: d.phone || "",
    contactName: d.contactName || "",
    email: customerEmails(d).join(", ") || d.email || "",
    emails: customerEmails(d),
    address: d.address || "",
    remark: d.remark || "",
    priceList: pl,
    priceListLabel: pl ? CUSTOMER_PRICE_LISTS[pl].label : "",
    // days to pay; null = none set
    paymentTermDays: PAYMENT_TERM_DAYS.includes(d.paymentTermDays) ? d.paymentTermDays : null,
    // the customer's discount rate, a percentage; 0 = none
    discountPercent: discountOf(d),
    // the vendor New Order starts with for this customer ("" = the default vendor)
    defaultVendor: d.defaultVendor || "",
  };
}

// Body → { set, unset, error } for the fields present in it (a blank one is
// cleared). The name is handled by the callers.
function customerFieldsOf(body) {
  const b = body || {};
  const set = {};
  const unset = {};
  for (const [k, max] of Object.entries(CUSTOMER_FIELDS)) {
    if (!(k in b)) continue;
    let v = (Array.isArray(b[k]) ? b[k].join(", ") : String(b[k] == null ? "" : b[k])).trim();
    if (k === "contactName") v = v.replace(/\s+/g, " ");
    if (v.length > max) return { error: `${CUSTOMER_FIELD_LABELS[k] || k[0].toUpperCase() + k.slice(1)} is too long (${max} characters at most)` };
    if (k === "email" && v) {
      const list = vendorMail.addressList(v, CUSTOMER_EMAILS_MAX);
      if (list.error) return { error: "Email: " + list.error };
      v = list.list.join(", ");
    }
    if (v) set[k] = v;
    else unset[k] = "";
  }
  if ("priceList" in b) {
    const v = String(b.priceList == null ? "" : b.priceList).trim();
    if (v && !CUSTOMER_PRICE_LISTS[v]) return { error: "Unknown price list" };
    if (v) set.priceList = v;
    else unset.priceList = "";
  }
  if ("paymentTermDays" in b) {
    const v = termDaysOf(b.paymentTermDays);
    if (v == null) return { error: TERMS_BAD };
    if (v) set.paymentTermDays = v;
    else unset.paymentTermDays = "";
  }
  if ("discountPercent" in b) {
    const v = readDiscount(b.discountPercent);
    if (v == null) return { error: DISCOUNT_BAD };
    if (v) set.discountPercent = v;
    else unset.discountPercent = "";
  }
  // Default vendor (2026-12-29): the callers check it is a vendor we know.
  if ("defaultVendor" in b) {
    const v = customerNameOf(b.defaultVendor);
    if (v.length > 200) return { error: "That vendor's name is too long" };
    if (v) set.defaultVendor = v;
    else unset.defaultVendor = "";
  }
  return { set, unset };
}

function customerNameOf(v) {
  return String(v == null ? "" : v).replace(/\s+/g, " ").trim();
}

// A vendor's name as we keep it — from its record, else from an order — or
// null when there is no such vendor.
async function knownVendorName(db, name) {
  const n = customerNameOf(name);
  if (!n) return null;
  const doc = await db.collection(VENDORS).findOne({ nameLower: n.toLowerCase() }, { projection: { name: 1 } });
  if (doc && doc.name) return doc.name;
  const order = await db
    .collection(ORDERS)
    .findOne({ vendor: { $regex: "^" + escapeRegex(n) + "$", $options: "i" } }, { projection: { vendor: 1 } });
  return order ? order.vendor : null;
}

// A customer's default vendor must be one of the vendors: f.set gets the
// name as kept; an unknown one → the message to refuse with.
async function checkDefaultVendor(db, f) {
  if (!f.set.defaultVendor) return null;
  const known = await knownVendorName(db, f.set.defaultVendor);
  if (!known) return `"${f.set.defaultVendor}" is not one of the vendors`;
  f.set.defaultVendor = known;
  return null;
}

// What uses a customer's name: orders, portal logins, dispatch records.
async function customerLinks(db, doc) {
  const exact = { $regex: "^" + escapeRegex(doc.name) + "$", $options: "i" };
  const [orders, logins, dispatches] = await Promise.all([
    db.collection(ORDERS).countDocuments({ $or: [{ customerId: doc._id }, { customerName: exact }] }),
    db.collection(USERS).countDocuments({ ...INFLOW_LOGIN, inflowCustomerName: exact }),
    db.collection(DISPATCH_UPLOADS).countDocuments({ $or: [{ customerId: doc._id }, { customerName: exact }] }),
  ]);
  return { orders, logins, dispatches };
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
// A line can hold MORE than ordered (a pick, 2026-12-31): for a whole record
// "dispatched" therefore means every line has its quantity — a line that is
// over never makes up for one that is short. byLines false = the figures are
// one line's own.
function dispatchStatusOf(rec, ordered, dispatched, byLines) {
  let full = dispatched >= ordered;
  if (full && byLines !== false && rec && Array.isArray(rec.lineItems)) {
    full = !rec.lineItems.some((li) => li && !li.removed && num(li.quantity) > num(li.dispatchedQty));
  }
  const base = dispatched <= 0 ? "pending" : !full ? "partial" : "dispatched";
  return rec && rec.closed && base !== "dispatched" ? "closed" : base;
}
const CLOSED_MSG = "This dispatch is closed — reopen it to dispatch more";

const RECORD_CHANGED_MSG = "This dispatch record changed meanwhile (a pick or an order edit) — reopen it and try again";

// ── The pick path (user 2026-12-31) ─────────────────────────────────
// "Only orders whose line items contain an item with a barcode need an
// order dispatch record, as the warehouse might need it to fill in the SKU.
// The other orders just dispatch using the picking system." So an order made
// here with no barcode line has NO dispatch record: it is picked on the PDA
// from its own lines, and what is dispatched is read from its pick records
// (plus what was marked as dispatched by hand, kept on the order).
const needsDispatchRecord = (lineItems) =>
  (Array.isArray(lineItems) ? lineItems : []).some((li) => li && String(li.sku || "").trim());
const isPickPathOrder = (o) => !!o && o.source === "upload" && !o.isCreditNote && num(o.totalAmount) >= 0;
// a pick line's key for an order line — the same the PDA gives it
const pickLineKey = (li, i) => (li && li.lineId ? "l" + li.lineId : "i" + i);
// orderId → Map(line key → units picked), from the submitted picks
async function pickCountsOf(db, orderIds) {
  const out = new Map();
  if (!orderIds.length) return out;
  const picks = await db
    .collection("imb_pick_records")
    .find(
      { source: "inflow", orderId: { $in: orderIds.map(String) }, status: { $nin: ["picking", "discarded"] } },
      { projection: { orderId: 1, "lines.key": 1, "lines.picked": 1, "lines.extra": 1, "lines.sku": 1 } },
    )
    .toArray();
  for (const p of picks) {
    const m = out.get(p.orderId) || new Map();
    for (const l of p.lines || []) {
      if (!l) continue;
      // an item picked that is not on the order: kept by its SKU, for a line
      // of that SKU the order gets later ("Update order to dispatched")
      const key = l.extra ? (String(l.sku || "").trim() ? "x:" + String(l.sku).trim().toUpperCase() : "") : String(l.key);
      if (!key) continue;
      m.set(key, (m.get(key) || 0) + num(l.picked));
    }
    out.set(p.orderId, m);
  }
  return out;
}
// line id → units marked as dispatched by hand
function manualCountsOf(order) {
  const m = new Map();
  for (const d of (order && order.manualDispatches) || []) {
    for (const l of (d && d.lines) || []) m.set(String(l.lineId), (m.get(String(l.lineId)) || 0) + num(l.qty));
  }
  return m;
}
// What is dispatched of a pick-path order, per line (index → units).
function pickPathCounts(order, lineItems, picked) {
  const manual = manualCountsOf(order);
  const extras = new Map();
  if (picked) for (const [k, v] of picked) if (k.startsWith("x:")) extras.set(k, v);
  return (lineItems || []).map((li, i) => {
    if (!li) return 0;
    let n = (picked ? picked.get(pickLineKey(li, i)) || 0 : 0) + (li.lineId ? manual.get(String(li.lineId)) || 0 : 0);
    // the first line of that SKU takes what was picked of it off the order
    const xk = "x:" + String(li.imbSku || "").trim().toUpperCase();
    if (xk !== "x:" && extras.get(xk)) { n += extras.get(xk); extras.delete(xk); }
    return n;
  });
}

async function attachDispatchState(db, orders) {
  const list = (orders || []).filter(Boolean);
  if (!list.length) return orders;
  const ids = list.map((o) => o._id).filter(Boolean);
  if (!ids.length) return orders;
  const recs = await db
    .collection(DISPATCH_UPLOADS)
    .find(
      { linkedOrderId: { $in: ids } },
      { projection: { linkedOrderId: 1, invoiceNumber: 1, lineItems: 1, closed: 1, fromOrder: 1 } },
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
      dispatchFromOrder: !!r.fromOrder,
    });
  }
  // the orders on the pick path: what their picks (and marks by hand) hold
  const onPick = list.filter((o) => !byOrder.has(String(o._id)) && isPickPathOrder(o));
  if (onPick.length) {
    const picked = await pickCountsOf(db, onPick.map((o) => o._id));
    // a list row comes without its lines
    const bare = onPick.filter((o) => !Array.isArray(o.lineItems) || !("manualDispatches" in o));
    const full = bare.length
      ? await db
          .collection(ORDERS)
          .find({ _id: { $in: bare.map((o) => o._id) } }, { projection: { "lineItems.lineId": 1, "lineItems.quantity": 1, manualDispatches: 1 } })
          .toArray()
      : [];
    const fullOf = new Map(full.map((f) => [String(f._id), f]));
    for (const o of onPick) {
      const src = fullOf.get(String(o._id)) || {};
      const items = Array.isArray(o.lineItems) ? o.lineItems : src.lineItems || [];
      const counts = pickPathCounts({ manualDispatches: o.manualDispatches || src.manualDispatches }, items, picked.get(String(o._id)));
      const ordered = items.reduce((s, li) => s + num(li && li.quantity), 0);
      const dispatched = counts.reduce((s, n) => s + n, 0);
      const short = items.some((li, i) => li && num(li.quantity) > counts[i]);
      byOrder.set(String(o._id), {
        dispatchLinked: false,
        dispatchVia: "pick",
        dispatchOrderedQty: ordered,
        dispatchDispatchedQty: dispatched,
        dispatchStatus: dispatched <= 0 ? "pending" : short ? "partial" : "dispatched",
      });
      if (Array.isArray(o.lineItems)) {
        o.lineItems.forEach((li, i) => {
          if (!li) return;
          li.dispatchedQty = counts[i];
          li.dispatchStatus = dispatchStatusOf(null, num(li.quantity), counts[i], false);
        });
      }
    }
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
      // lines that pair one to one with the record's (always so for a record
      // made from its order): each line's own count, no pooling
      const pairs = pairLines(o, rec);
      if (pairs) {
        o.lineItems.forEach((li, i) => {
          if (!li) return;
          const r = rec.lineItems[pairs.get(i)];
          const take = r ? num(r.dispatchedQty) : 0;
          li.dispatchedQty = take;
          li.dispatchStatus = dispatchStatusOf(rec, num(li.quantity), take, false);
        });
        continue;
      }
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
        li.dispatchStatus = dispatchStatusOf(rec, want, take, false);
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
// Not money yet: a credit note waiting for approval (pendingApproval: true,
// 2026-12-30). It counts in no balance and gives no credit to use. (The
// "Uninvoiced" order status of 2026-12-30 was removed on 2026-12-31: an old
// `uninvoiced` field on an order is no longer read.)
const NOT_MONEY_YET = { $eq: ["$pendingApproval", true] };
const creditPendingMsg = (number) => `${number || "This credit note"} is waiting for approval — its credit can't be used yet`;

// ── Dispatch from a sales order (2026-12-30) ────────────────────────
// Every dispatch record comes from a sales order (fromOrder: true) and its
// lines follow the order's, line by line (lineId on both). A line taken off
// the order stays in its place in the record as { removed: true, quantity:
// 0 } — positions never move, so the batches (lines[].lineIndex), an open
// dispatch dialog and a PDA pick keep pointing at the right line.
const PICKS = "imb_pick_records";
const PICK_RESUME_MS = 7 * 24 * 3600 * 1000; // as long as the PDA carries a pick on
const newLineId = () => crypto.randomBytes(6).toString("hex");
const liveLines = (items) => (Array.isArray(items) ? items : []).filter((li) => li && !li.removed);
const actorOf = (req) => (req.user && (req.user.username || req.user.email)) || null;

// Shipping cost and remark (user 2026-12-31).
// Shipping cost: an order's freight, typed ex GST like the unit prices. The
// order's GST — when it has GST — is 10% of lines + shipping, and the total
// is lines + shipping + GST. `subtotal` stays the lines alone.
// Remark: the dashboard's own note on an order or a credit note. It is not
// printed on the invoice and never sent to the customer's portal.
const MAX_SHIPPING = 1000000;
const REMARK_MAX = 2000;
const shippingOf = (o) => Math.max(0, round2(num(o && o.shippingCost)));
// what a form sent → an amount of 0 or more; null when it is no usable amount
function readShipping(v) {
  if (v == null || v === "") return 0;
  const x = typeof v === "number" ? v : Number(String(v).replace(/[$,\s]/g, ""));
  if (!Number.isFinite(x) || x < 0 || x > MAX_SHIPPING) return null;
  return round2(x);
}
const SHIPPING_BAD = "The shipping cost must be 0 or more";
const cleanRemark = (v) => String(v == null ? "" : v).replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").trim().slice(0, REMARK_MAX);
// Fields of an order that stay inside the dashboard. The remark itself is
// printed on the order's PDF (user's example, 2026-12-31), so the customer's
// own pages get it too — who wrote it and when stay inside.
const HIDDEN_FROM_CUSTOMER = ["remarkAt", "remarkBy", "creditReason", "paymentTermAt", "paymentTermBy"];

// The order's lines against its record's: Map(order line index → record
// line index) when every line pairs with exactly one live record line —
// by lineId, else the same barcode + quantity (+ description first). null
// when they do not pair (a record that was made separately from the order).
function pairLines(order, rec) {
  const ol = Array.isArray(order && order.lineItems) ? order.lineItems : [];
  const rl = Array.isArray(rec && rec.lineItems) ? rec.lineItems : [];
  const pairs = new Map();
  const used = new Set();
  const recById = new Map();
  rl.forEach((li, j) => { if (li && !li.removed && li.lineId && !recById.has(li.lineId)) recById.set(li.lineId, j); });
  const rest = [];
  ol.forEach((li, i) => {
    if (!li) return;
    const j = li.lineId ? recById.get(li.lineId) : undefined;
    if (j !== undefined && !used.has(j)) { pairs.set(i, j); used.add(j); } else rest.push(i);
  });
  const free = rl.map((li, j) => j).filter((j) => rl[j] && !rl[j].removed && !used.has(j));
  if (rest.length !== free.length) return null;
  const text = (v) => String(v == null ? "" : v).trim().toLowerCase();
  const full = (li) => [text(li.sku), num(li.quantity), text(li.description)].join("|");
  // without a barcode only the description says what the line is
  const loose = (li) => (text(li.sku) ? [text(li.sku), num(li.quantity)].join("|") : null);
  for (const key of [full, loose]) {
    for (const i of rest) {
      if (pairs.has(i)) continue;
      const k = key(ol[i]);
      if (k == null) continue;
      const j = free.find((x) => !used.has(x) && key(rl[x]) === k);
      if (j !== undefined) { pairs.set(i, j); used.add(j); }
    }
  }
  return pairs.size === ol.filter(Boolean).length ? pairs : null;
}

// Why an order's lines can't be changed here ("" = they can).
function lineEditBlock(order, rec) {
  if (!order) return "Not found";
  if (order.source !== "upload") return "This order came from InFlow — its lines are changed there";
  if (num(order.totalAmount) < 0 || order.isCreditNote) return "A credit note's lines can't be changed here";
  if (num(order.paidAmount) > 0 || (order.payments || []).length) {
    return "Only an order without a payment can be changed — this one has a payment";
  }
  if (rec && !pairLines(order, rec)) {
    return "This order's dispatch record was made separately — its lines can't be changed here";
  }
  return "";
}

// A PDA pick of the order that is not submitted yet (picking or on hold).
function openPickOf(db, orderId) {
  return db.collection(PICKS).findOne(
    { source: "inflow", orderId: String(orderId), status: "picking", startedAt: { $gte: new Date(Date.now() - PICK_RESUME_MS) } },
    { projection: { picker: 1, startedAt: 1 } },
  );
}

// Deleting an order (user 2026-12-30): "when there is no payment recorded
// and nothing dispatched". For an order made in the dashboard only — one
// from the office InFlow is that system's invoice, and most of those have no
// dispatch record here although they were shipped. → { block: "" (it can be
// deleted) | why not, recs: its dispatch records }
async function orderDeleteCheck(db, order) {
  if (!order) return { block: "Not found", recs: [] };
  if (num(order.totalAmount) < 0 || order.isCreditNote) return { block: "A credit note is deleted on Credit Notes", recs: [] };
  if (order.source !== "upload") return { block: "This order came from InFlow — it can't be deleted here", recs: [] };
  if (Math.abs(num(order.paidAmount)) > 0.005 || (Array.isArray(order.payments) && order.payments.length)) {
    return { block: "It has a payment recorded — remove the payment first", recs: [] };
  }
  const recs = await db
    .collection(DISPATCH_UPLOADS)
    .find({ linkedOrderId: order._id }, { projection: { invoiceNumber: 1, fromOrder: 1, lineItems: 1, dispatchBatches: 1 } })
    .toArray();
  for (const rec of recs) {
    const units = (rec.lineItems || []).reduce((t, li) => t + num(li && li.dispatchedQty), 0);
    if (units > 0) {
      return { block: `${units} unit${units === 1 ? " is" : "s are"} already dispatched — an order with a dispatch can't be deleted`, recs };
    }
    if ((rec.dispatchBatches || []).length) {
      return { block: "It has a recorded dispatch batch — an order with a dispatch can't be deleted", recs };
    }
  }
  if ((order.manualDispatches || []).length) {
    return { block: "It was marked as dispatched — an order with a dispatch can't be deleted", recs };
  }
  // a pick from the PDA: one not submitted yet, or one that was submitted
  const open = await openPickOf(db, order._id);
  if (open) {
    return { block: `${open.picker || "Someone"} has an unfinished pick of this order on the PDA — it must be submitted or discarded first`, recs };
  }
  const picked = await db.collection(PICKS).findOne(
    { source: "inflow", orderId: String(order._id), status: { $nin: ["picking", "discarded"] } },
    { projection: { _id: 1 } },
  );
  if (picked) return { block: "It was picked on the PDA — an order with a pick can't be deleted", recs };
  return { block: "", recs };
}

// Lines typed with a barcode only: our SKU from the SKU Mapping list.
async function stampMappedSkus(db, lineItems) {
  const barcodes = [...new Set(lineItems.filter((li) => !li.imbSku).map((li) => li.sku).filter(Boolean))];
  if (!barcodes.length) return 0;
  const maps = await db
    .collection(SKU_MAP)
    .find({ barcode: { $in: barcodes }, sku: { $nin: ["", null] } })
    .toArray();
  const skuByBarcode = new Map(maps.map((m) => [m.barcode, m.sku]));
  let mapped = 0;
  for (const li of lineItems) {
    if (!li.imbSku && skuByBarcode.has(li.sku)) {
      li.imbSku = skuByBarcode.get(li.sku);
      mapped++;
    }
  }
  return mapped;
}

// Every dispatch line that carries a barcode also feeds the global SKU
// Mapping list. Lines WITH a SKU upsert a matched mapping (the last one
// wins); lines WITHOUT one create a PENDING entry only if the barcode is
// new — an existing matched mapping is never downgraded. Existing sales
// orders are NEVER retro-applied.
async function feedSkuMap(db, lineItems, by, now) {
  const mapByBarcode = new Map();
  for (const li of lineItems) {
    if (li.sku) mapByBarcode.set(li.sku, { sku: li.imbSku, description: li.description });
  }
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
  return { mappingsSaved, pendingSaved };
}

// The dispatch record of an order, made from the order's own lines (the
// same line shape: sku = the barcode, imbSku = our SKU). One per order.
// → { id, lines, unmappedLines } or { error, status }.
async function createDispatchForOrder(db, order, by, opts = {}) {
  const had = await db.collection(DISPATCH_UPLOADS).findOne({ linkedOrderId: order._id }, { projection: { _id: 1 } });
  if (had) return { error: "This order already has a dispatch record", status: 409, id: had._id };
  const lineItems = [];
  for (const li of order.lineItems || []) {
    if (!li) continue;
    const sku = String(li.sku || "").trim();
    const imbSku = String(li.imbSku || "").trim();
    const description = String(li.description || "").trim();
    const quantity = num(li.quantity);
    if ((!sku && !imbSku && !description) || quantity <= 0) continue;
    const line = { sku, imbSku, description, quantity };
    if (li.lineId) line.lineId = li.lineId;
    lineItems.push(line);
  }
  if (!lineItems.length) return { error: "This order has no line to dispatch", status: 400 };
  const now = new Date();
  const doc = {
    invoiceNumber: order.invoiceNumber || "",
    source: "upload",
    fromOrder: true,
    lineItems,
    linkedOrderId: order._id,
    linkedInvoiceNumber: order.invoiceNumber || null,
    linkedCustomNumber: order.customNumber || null,
    linkedAt: now,
    linkedBy: by,
    customerId: order.customerId || null,
    customerName: order.customerName || null,
    faultyCodePrefix: String(opts.faultyCodePrefix || "").trim() || null,
    createdAt: now,
    createdBy: by,
    updatedAt: now,
  };
  let r;
  try {
    r = await db.collection(DISPATCH_UPLOADS).insertOne(doc);
  } catch (e) {
    // the one-record-per-order index: someone made it at the same moment
    if (e && e.code === 11000) return { error: "This order already has a dispatch record", status: 409 };
    throw e;
  }
  const fed = await feedSkuMap(db, lineItems, by, now);
  return { id: r.insertedId, lines: lineItems.length, unmappedLines: lineItems.filter((li) => !li.imbSku).length, ...fed };
}

// The record's lines brought in step with the order's, by lineId: barcode,
// SKU, description and quantity follow; a new order line is added at the
// end; a line gone from the order stays in place as removed. A quantity
// never goes under what is dispatched. Running it again changes nothing.
async function syncDispatchLines(db, orderId, by) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const [order, rec] = await Promise.all([
      db.collection(ORDERS).findOne({ _id: orderId }, { projection: { lineItems: 1, invoiceNumber: 1 } }),
      db.collection(DISPATCH_UPLOADS).findOne({ linkedOrderId: orderId }),
    ]);
    if (!order || !rec) return null;
    const now = new Date();
    const items = (rec.lineItems || []).map((li) => (li ? { ...li } : li));
    const idxById = new Map();
    items.forEach((li, j) => { if (li && li.lineId && !idxById.has(li.lineId)) idxById.set(li.lineId, j); });
    const kept = new Set();
    let added = 0;
    let changed = 0;
    let removed = 0;
    for (const ol of order.lineItems || []) {
      if (!ol || !ol.lineId) continue;
      const want = {
        sku: String(ol.sku || "").trim(),
        imbSku: String(ol.imbSku || "").trim(),
        description: String(ol.description || "").trim(),
        quantity: num(ol.quantity),
      };
      const j = idxById.get(ol.lineId);
      if (j === undefined) {
        items.push({ lineId: ol.lineId, ...want });
        added++;
        continue;
      }
      kept.add(j);
      const li = items[j];
      const quantity = Math.max(want.quantity, num(li.dispatchedQty));
      // a SKU mapped in the dispatch dialog stays when the order line has none
      const imbSku = want.imbSku || String(li.imbSku || "");
      if (li.removed || String(li.sku || "") !== want.sku || String(li.imbSku || "") !== imbSku ||
          String(li.description || "") !== want.description || num(li.quantity) !== quantity) {
        Object.assign(li, { sku: want.sku, imbSku, description: want.description, quantity });
        delete li.removed;
        delete li.removedAt;
        delete li.removedBy;
        changed++;
      }
    }
    items.forEach((li, j) => {
      // only lines that were paired with the order (they carry a lineId)
      if (!li || kept.has(j) || !li.lineId || li.removed) return;
      if (j >= (rec.lineItems || []).length) return; // added just now
      if (num(li.dispatchedQty) > 0) {
        // never reached through the route (it refuses); keep what left the shelf
        if (num(li.quantity) !== num(li.dispatchedQty)) { li.quantity = num(li.dispatchedQty); changed++; }
        return;
      }
      Object.assign(li, { quantity: 0, removed: true, removedAt: now, removedBy: by || null });
      removed++;
    });
    if (!added && !changed && !removed) return { changed: false };
    const r = await db.collection(DISPATCH_UPLOADS).updateOne(
      { _id: rec._id, updatedAt: rec.updatedAt == null ? null : rec.updatedAt },
      { $set: { lineItems: items, updatedAt: now } },
    );
    if (r.matchedCount) return { changed: true, added, updated: changed, removed };
  }
  return { error: "The dispatch record is busy — open the order again" };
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
    // Sales Orders asks for "invoice": credit notes have their own page
    else if (type === "invoice") match.totalAmount = { $not: { $lt: 0 } };
    const search = String(req.query.search || "").trim();
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      match.$or = [{ invoiceNumber: rx }, { customNumber: rx }, { customerName: rx }, { vendor: rx }];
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

    // byStatus is taken before the status filter: the page's status tabs show
    // how many orders each status holds under the other filters (2026-12-30).
    const onlyStatus = statusFilter ? [{ $match: { status: statusFilter } }] : [];
    const [agg] = await db
      .collection(ORDERS)
      .aggregate([
        { $match: match },
        { $addFields: DERIVED },
        {
          $facet: {
            rows: [
              ...onlyStatus,
              { $sort: { [sortField]: sortDir, _id: -1 } },
              { $skip: (page - 1) * pageSize },
              { $limit: pageSize },
              { $project: { lineItems: 0, payments: 0, emailLog: 0 } },
            ],
            total: [...onlyStatus, { $count: "n" }],
            byStatus: [
              {
                $group: { _id: "$status", n: { $sum: 1 } },
              },
            ],
          },
        },
      ])
      .toArray();

    const rows = ((agg && agg.rows) || []).map(withPdf);
    await attachDispatchState(db, rows);

    // How many orders each status holds, for the page's status tabs.
    const statusCounts = { all: 0, unpaid: 0, partial: 0, paid: 0, credit: 0 };
    for (const g of (agg && agg.byStatus) || []) {
      if (!(g._id in statusCounts)) continue;
      statusCounts[g._id] = g.n;
      statusCounts.all += g.n;
    }

    return res.json({
      success: true,
      page,
      pageSize,
      total: agg && agg.total && agg.total[0] ? agg.total[0].n : 0,
      rows,
      statusCounts,
    });
  } catch (e) {
    console.error("InFlow orders list error:", e);
    return res.status(500).json({ success: false, message: "Failed to load sales orders" });
  }
});

// ── Order numbers (user ask 2026-12-29) ─────────────────────────────
// An order made in the dashboard is numbered ISO-<number> (ISO-10001 first).
// The number is the system's (user 2026-12-30): it is never typed and never
// changed — it is what the warehouse scans on the pick sheet. The user's own
// number (a customer's PO, an old list's title) goes in the optional
// customNumber, which can be set or changed at any time and need not be
// unique. The next number is the highest ISO- number in use + 1. New Order shows
// the next one when it opens (a look: nothing is taken); it is taken when
// the order is saved, through the counter, so two people saving at once get
// different numbers and a cancelled dialog leaves no gap. The counter only
// counts for a minute — after that the orders themselves say what is next.
const COUNTERS = "inflow_counters";
const ORDER_NO_PREFIX = "ISO-";
const ORDER_NO_BASE = 10000;
const ORDER_NO_HOLD_MS = 60 * 1000;

// The order that already carries this number — letter case aside, so
// "bs-1" and "BS-1" count as the same number. null = the number is free.
async function orderWithNumber(db, invoiceNumber, exceptId) {
  const q = { invoiceNumber: { $regex: "^" + escapeRegex(invoiceNumber) + "$", $options: "i" } };
  if (exceptId) q._id = { $ne: exceptId };
  return db.collection(ORDERS).findOne(q, { projection: { invoiceNumber: 1 } });
}

// Two number series (2026-12-30): sales orders are ISO-<number>, credit
// notes made in the dashboard are ICN-<number> — each with its own counter.
// also: a deleted order / credit note keeps its number (it is never given again)
const ORDERS_DELETED = "inflow_salesorders_deleted";
const ORDER_SERIES = { prefix: ORDER_NO_PREFIX, base: ORDER_NO_BASE, counter: "salesOrder", also: ORDERS_DELETED };
const CREDIT_NO_PREFIX = "ICN-";
const CREDIT_SERIES = { prefix: CREDIT_NO_PREFIX, base: 10000, counter: "creditNote", also: "inflow_creditnotes_deleted" };

// The highest <prefix><number> a document carries (the base when there is none).
async function highestOrderNo(db, series = ORDER_SERIES) {
  const q = { invoiceNumber: { $regex: "^" + escapeRegex(series.prefix) + "[0-9]{1,9}$", $options: "i" } };
  const rows = await db.collection(ORDERS).find(q, { projection: { invoiceNumber: 1 } }).toArray();
  if (series.also) rows.push(...(await db.collection(series.also).find(q, { projection: { invoiceNumber: 1 } }).toArray()));
  let max = series.base;
  for (const r of rows) {
    const n = Number(String(r.invoiceNumber).slice(series.prefix.length));
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max;
}

// The number the next one would get — a look only.
async function peekOrderNo(db, series = ORDER_SERIES) {
  const [highest, c] = await Promise.all([
    highestOrderNo(db, series),
    db.collection(COUNTERS).findOne({ _id: series.counter }),
  ]);
  const held = c && c.at && Date.now() - new Date(c.at).getTime() < ORDER_NO_HOLD_MS ? Number(c.last) || 0 : 0;
  return series.prefix + (Math.max(highest, held) + 1);
}

// Take the next number: one atomic step on the counter, so each caller gets
// its own.
async function takeOrderNo(db, series = ORDER_SERIES) {
  const col = db.collection(COUNTERS);
  for (let i = 0; i < 25; i++) {
    const highest = await highestOrderNo(db, series);
    const now = new Date();
    let doc;
    try {
      const r = await col.findOneAndUpdate(
        { _id: series.counter },
        [
          {
            $set: {
              last: {
                $add: [
                  {
                    $max: [
                      highest,
                      { $cond: [{ $gt: ["$at", new Date(now.getTime() - ORDER_NO_HOLD_MS)] }, { $ifNull: ["$last", 0] }, 0] },
                    ],
                  },
                  1,
                ],
              },
              at: now,
            },
          },
        ],
        { upsert: true, returnDocument: "after" },
      );
      doc = r ? r.value || r : null;
    } catch (e) {
      if (e && e.code === 11000) continue; // two first-ever saves at once
      throw e;
    }
    if (!doc || !Number.isFinite(Number(doc.last))) break;
    const invoiceNumber = series.prefix + doc.last;
    const used = await db.collection(ORDERS).findOne({ invoiceNumber }, { projection: { _id: 1 } });
    if (!used) return invoiceNumber;
  }
  throw new Error("Could not take a number");
}

// Where a new order's number comes from — replaced in tests, so a test takes
// no real number (router.__setOrderNumbers / __setCreditNumbers).
let takeNumber = (db) => takeOrderNo(db, ORDER_SERIES);
const takeCreditNo = (db) => takeOrderNo(db, CREDIT_SERIES);
let takeCreditNumber = takeCreditNo;

// A system number: ISO-<digits> (an order) or ICN-<digits> (a credit note
// made here). Never typed, never changed.
const isSystemOrderNo = (v) => /^(ISO|ICN)-[0-9]{1,9}$/i.test(String(v == null ? "" : v).trim());

// The user's own number for an order: one line, 60 characters at most.
const cleanCustomNo = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, 60);

// Other orders carrying the same custom number (letter case aside) — told to
// the user as a warning; it is allowed.
async function ordersWithCustomNo(db, customNumber, exceptId) {
  if (!customNumber) return [];
  const rows = await db
    .collection(ORDERS)
    .find(
      { customNumber: { $regex: "^" + escapeRegex(customNumber) + "$", $options: "i" }, ...(exceptId ? { _id: { $ne: exceptId } } : {}) },
      { projection: { invoiceNumber: 1 } },
    )
    .limit(5)
    .toArray();
  return rows.map((r) => r.invoiceNumber);
}

// GET /inflow/salesorders/next-number → { number: "ISO-10001" }
router.get("/salesorders/next-number", CREATE, async (req, res) => {
  try {
    const db = await connectToDatabase();
    await ensureOrderIndexes(db);
    return res.json({ success: true, number: await peekOrderNo(db), prefix: ORDER_NO_PREFIX });
  } catch (e) {
    console.error("InFlow next order number error:", e);
    return res.status(500).json({ success: false, message: "Failed to get the next order number" });
  }
});

// ── POST /inflow/salesorders — create an order from an uploaded list ─
// The dashboard-side twin of the ingestion webhook: the user types the
// order number, picks the supplier + customer, and uploads the item list
// (parsed to rows in the browser). Same document shape and side effects
// as a webhook ingest — customer/vendor upserted, SKU mappings stamped so
// a mapped order arrives dispatch-ready — but a duplicate order number is
// refused instead of refreshed: this is manual entry, and silently
// overwriting a real order would hide a typo. With no number typed — or
// The order always gets the next ISO- number (2026-12-30); the user's own
// number is the optional customNumber.
router.post("/salesorders", CREATE, async (req, res) => {
  try {
    const p = req.body || {};
    // Always the next ISO- number (2026-12-30) — a typed number is not taken.
    // A page opened before the change may still send one: it is kept as the
    // order's custom number, not thrown away.
    const autoNumber = true;
    let invoiceNumber = "";
    const typedNo = p.autoNumber === false ? String(p.invoiceNumber || "").trim() : "";
    const customNumber = cleanCustomNo(String(p.customNumber == null ? "" : p.customNumber).trim() ? p.customNumber : typedNo);
    const customerName = String(p.customerName || "").trim();
    const vendorName = canonicalVendor(p.vendor);
    if (!vendorName) {
      return res.status(400).json({ success: false, message: "Company is required" });
    }
    if (!customerName) {
      return res.status(400).json({ success: false, message: "Customer is required" });
    }
    const shippingCost = readShipping(p.shippingCost);
    if (shippingCost == null) return res.status(400).json({ success: false, message: SHIPPING_BAD });
    const remark = cleanRemark(p.remark);
    // payment terms: what the page sent ("" = none); not sent = the customer's
    const sentTerms = "paymentTermDays" in p ? termDaysOf(p.paymentTermDays) : undefined;
    if (sentTerms === null) return res.status(400).json({ success: false, message: TERMS_BAD });
    // discount: what the page sent ("" = none); not sent = the customer's
    const sentDiscount = "discountPercent" in p ? readDiscount(p.discountPercent) : undefined;
    if (sentDiscount === null) return res.status(400).json({ success: false, message: DISCOUNT_BAD });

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
        // its own id: the dispatch record's line carries the same one (2026-12-30)
        lineId: newLineId(),
        sku,
        description,
        quantity,
        unitPrice,
        subTotal: round2(li.subTotal == null || li.subTotal === "" ? quantity * unitPrice : li.subTotal),
      };
      if (imbSku) line.imbSku = imbSku;
      const ownRate = sentLineDiscount(li);
      if (ownRate === null) return res.status(400).json({ success: false, message: DISCOUNT_BAD });
      if (ownRate !== undefined) line._disc = ownRate;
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
    await ensureOrderIndexes(db);
    const now = new Date();
    const customerId = await upsertNamed(db, CUSTOMERS, customerName, now);
    const vendorId = await upsertNamed(db, VENDORS, vendorName, now);

    const mapped = await stampMappedSkus(db, lineItems);

    let discountPercent = sentDiscount || 0;
    if (sentDiscount === undefined) {
      discountPercent = discountOf(await db.collection(CUSTOMERS).findOne({ _id: customerId }, { projection: { discountPercent: 1 } }));
    }
    discountPercent = settleDiscount(lineItems, discountPercent);
    const anyDiscount = lineItems.some((li) => li.discount);
    const subtotal = round2(lineItems.reduce((s, li) => s + li.subTotal, 0));
    // with a discount the GST is worked out here, on the discounted lines
    const tax = anyDiscount ? (num(p.tax) ? round2((subtotal + shippingCost) * 0.1) : 0) : round2(p.tax);
    const totalAmount = round2(subtotal + shippingCost + tax);
    const dateRaw = p.invoiceDate != null && String(p.invoiceDate).trim() ? String(p.invoiceDate).trim() : null;
    let paymentTermDays = sentTerms || 0;
    if (sentTerms === undefined && totalAmount >= 0) {
      const cust = await db.collection(CUSTOMERS).findOne({ _id: customerId }, { projection: { paymentTermDays: 1 } });
      paymentTermDays = cust && PAYMENT_TERM_DAYS.includes(cust.paymentTermDays) ? cust.paymentTermDays : 0;
    }
    if (totalAmount < 0) paymentTermDays = 0; // a credit has nothing to pay
    // taken last, so an order that is refused above uses no number
    invoiceNumber = await takeNumber(db);
    const doc = {
      invoiceNumber,
      ...(customNumber ? { customNumber } : {}),
      vendor: vendorName,
      vendorId,
      customerName,
      customerId,
      invoiceDate: parseDMY(dateRaw) || new Date(now.getFullYear(), now.getMonth(), now.getDate()),
      invoiceDateRaw: dateRaw,
      invoiceUrl: null,
      subtotal,
      ...(discountPercent ? { discountPercent } : {}),
      ...(shippingCost ? { shippingCost } : {}),
      tax,
      totalAmount,
      ...(paymentTermDays ? { paymentTermDays } : {}),
      isCreditNote: totalAmount < 0,
      lineItems,
      paidAmount: 0,
      payments: [],
      source: "upload",
      ...(remark ? { remark, remarkAt: now, remarkBy: actorOf(req) } : {}),
      createdBy: (req.user && (req.user.username || req.user.email)) || null,
      createdAt: now,
      updatedAt: now,
    };
    // The save itself can still meet a number someone took in the same
    // moment (the unique index refuses it): it moves on to the next one.
    let r = null;
    for (let attempt = 0; !r; attempt++) {
      try {
        r = await db.collection(ORDERS).insertOne(doc);
      } catch (e) {
        if (!e || e.code !== 11000) throw e;
        if (attempt >= 5) {
          return res
            .status(409)
            .json({ success: false, message: `Order ${doc.invoiceNumber} already exists` });
        }
        delete doc._id;
        doc.invoiceNumber = invoiceNumber = await takeNumber(db);
      }
    }
    // Its dispatch record (2026-12-30): every dispatch comes from an order.
    // The order stands whatever happens here — Sales Orders still offers
    // "Create" in the Dispatch column when this did not work.
    // Since 2026-12-31 only for an order with a barcode line — the others
    // are picked on the PDA from the order itself.
    let dispatch = null;
    if (totalAmount >= 0 && needsDispatchRecord(doc.lineItems)) {
      try {
        dispatch = await createDispatchForOrder(db, { ...doc, _id: r.insertedId }, doc.createdBy);
      } catch (e) {
        console.error("InFlow order dispatch record error:", e);
        dispatch = { error: "The dispatch record could not be made" };
      }
    }
    return res.json({
      success: true,
      id: r.insertedId,
      invoiceNumber,
      autoNumber,
      customNumber,
      // other orders with the same custom number — allowed, but worth a look
      sameCustomNumber: await ordersWithCustomNo(db, customNumber, r.insertedId),
      lines: lineItems.length,
      mapped,
      subtotal,
      discountPercent,
      shippingCost,
      tax,
      totalAmount,
      paymentTermDays: paymentTermDays || null,
      dispatchId: (dispatch && !dispatch.error && dispatch.id) || null,
      dispatchError: (dispatch && dispatch.error) || null,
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
    // Edit order (2026-12-30): whether its lines can be changed here, and
    // each line's key for the edit (PUT …/lines)
    const rec = order.dispatchLinked
      ? await db.collection(DISPATCH_UPLOADS).findOne({ linkedOrderId: order._id }, { projection: { lineItems: 1 } })
      : null;
    const block = lineEditBlock(order, rec);
    order.linesEditable = !block;
    if (block) order.linesLockReason = block;
    // Delete (2026-12-30): one made here, with no payment and nothing dispatched
    order.madeHere = order.source === "upload";
    const del = await orderDeleteCheck(db, order);
    order.canDelete = !del.block;
    if (del.block) order.deleteBlock = del.block;
    // an ISO- number is the system's: it is never changed (2026-12-30)
    order.numberLocked = isSystemOrderNo(order.invoiceNumber);
    (order.lineItems || []).forEach((li, i) => { if (li) li.lineKey = li.lineId || "i" + i; });
    // no InFlow PDF: what the generated invoice shows for the two parties
    if (!order.invoiceUrl) order.invoiceParties = await invoiceParties(db, order);
    return res.json({ success: true, order: withPdf(order) });
  } catch (e) {
    console.error("InFlow order detail error:", e);
    return res.status(500).json({ success: false, message: "Failed to load order" });
  }
});

// ── DELETE /inflow/salesorders/:id ──────────────────────────────────
// An order made in the dashboard, while no payment is recorded and nothing
// is dispatched (orderDeleteCheck). The dispatch record made with it goes
// too; a record that was made separately and only linked goes back to
// having no order. A copy of both is kept in inflow_salesorders_deleted,
// and the order's number is never given again.
router.delete("/salesorders/:id", CREATE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const doc = await db.collection(ORDERS).findOne({ _id });
    if (!doc) return res.status(404).json({ success: false, message: "Not found" });
    const { block, recs } = await orderDeleteCheck(db, doc);
    if (block) return res.status(400).json({ success: false, message: block });

    const by = (req.user && (req.user.username || req.user.email)) || null;
    const now = new Date();
    const CHANGED = "This order changed meanwhile — open it again";
    const ownIds = recs.filter((r) => r.fromOrder === true).map((r) => r._id);
    const own = ownIds.length ? await db.collection(DISPATCH_UPLOADS).find({ _id: { $in: ownIds } }).toArray() : [];
    const { _id: originalId, ...rest } = doc;
    const kept = await db
      .collection(ORDERS_DELETED)
      .insertOne({ ...rest, originalId, dispatchRecords: own, deletedAt: now, deletedBy: by });
    const removed = [];
    const putBack = async () => {
      if (removed.length) await db.collection(DISPATCH_UPLOADS).insertMany(removed);
      await db.collection(ORDERS_DELETED).deleteOne({ _id: kept.insertedId });
    };
    // its own dispatch record — only while still untouched (a batch or a pick
    // recorded in this very moment keeps everything)
    for (const rec of own) {
      const r = await db.collection(DISPATCH_UPLOADS).deleteOne({
        _id: rec._id,
        linkedOrderId: _id,
        "dispatchBatches.0": { $exists: false },
        lineItems: { $not: { $elemMatch: { dispatchedQty: { $gt: 0 } } } },
      });
      if (!r.deletedCount) {
        await putBack();
        return res.status(409).json({ success: false, message: CHANGED });
      }
      removed.push(rec);
    }
    // the order — only while still without a payment
    const r = await db.collection(ORDERS).deleteOne({
      _id,
      source: "upload",
      totalAmount: { $not: { $lt: 0 } },
      paidAmount: { $in: [0, null] },
      "payments.0": { $exists: false },
    });
    if (!r.deletedCount) {
      await putBack();
      return res.status(409).json({ success: false, message: CHANGED });
    }
    // a record made separately and only linked: back to having no order
    const un = await db.collection(DISPATCH_UPLOADS).updateMany(
      { linkedOrderId: _id },
      { $set: { linkedOrderId: null, linkedInvoiceNumber: null, linkedCustomNumber: null, linkedAt: null, linkedBy: null, updatedAt: now } },
    );
    console.log(`InFlow order ${doc.invoiceNumber} deleted by ${by || "?"}: ${doc.customerName}, ${doc.totalAmount}, ${removed.length} dispatch record(s) with it`);
    return res.json({
      success: true,
      invoiceNumber: doc.invoiceNumber,
      dispatchDeleted: removed.length,
      dispatchUnlinked: (un && un.modifiedCount) || 0,
    });
  } catch (e) {
    console.error("InFlow order delete error:", e);
    return res.status(500).json({ success: false, message: "Failed to delete the order" });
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
    // Only the fields the dialog sent are set or cleared; what it does not
    // know (a vendor's mobile and bank details, from the Vendor page) stays.
    const save = async (coll, id, name, sent, keys) => {
      if (!name && !id) return;
      const found = await findParty(db, coll, id, name);
      const details = { ...((found && found.invoiceDetails) || {}) };
      for (const k of keys) if (k in sent) delete details[k];
      Object.assign(details, cleanDetails(sent, keys.filter((k) => k in sent)));
      if (found) {
        await db.collection(coll).updateOne({ _id: found._id }, { $set: { invoiceDetails: details, invoiceDetailsAt: now } });
      } else if (name) {
        await db.collection(coll).insertOne({ name, nameLower: String(name).toLowerCase(), createdAt: now, updatedAt: now, invoiceDetails: details, invoiceDetailsAt: now });
      }
    };
    if (b.vendor) await save(VENDORS, order.vendorId, order.vendor, b.vendor, PARTY_FIELDS.vendor);
    if (b.customer) await save(CUSTOMERS, order.customerId, order.customerName, b.customer, PARTY_FIELDS.customer);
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
    // an ISO- number is the system's (2026-12-30): never changed, never typed
    if (isSystemOrderNo(order.invoiceNumber)) {
      return res.status(400).json({
        success: false,
        message: `${order.invoiceNumber} is the system's number — it can't be changed. Use the custom number for your own number.`,
      });
    }
    if (order.invoiceNumber === invoiceNumber) {
      return res.json({ success: true, invoiceNumber, changed: false });
    }
    if (isSystemOrderNo(invoiceNumber)) {
      return res.status(400).json({ success: false, message: "ISO- and ICN- numbers are given by the system — they can't be typed" });
    }

    // Same uniqueness rule as create — invoiceNumber identifies the order.
    await ensureOrderIndexes(db);
    const dup = await orderWithNumber(db, invoiceNumber, _id);
    if (dup) {
      return res.status(409).json({ success: false, message: `Order ${dup.invoiceNumber} already exists` });
    }

    const now = new Date();
    try {
      await col.updateOne({ _id }, { $set: { invoiceNumber, updatedAt: now } });
    } catch (e) {
      // another order got this number in the same moment
      if (e && e.code === 11000) {
        return res.status(409).json({ success: false, message: `Order ${invoiceNumber} already exists` });
      }
      throw e;
    }

    // Display-string copies. Each is best-effort by id, so a miss is a no-op.
    await db
      .collection(DISPATCH_UPLOADS)
      .updateMany({ linkedOrderId: _id }, { $set: { linkedInvoiceNumber: invoiceNumber } });
    // A record made from this order still carrying its old number as the
    // title takes the new one (a title renamed by hand is left alone).
    if (order.invoiceNumber) {
      await db
        .collection(DISPATCH_UPLOADS)
        .updateMany(
          { linkedOrderId: _id, fromOrder: true, invoiceNumber: order.invoiceNumber },
          { $set: { invoiceNumber, updatedAt: now } },
        );
    }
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

// ── PUT /inflow/salesorders/:id/custom-number ───────────────────────
// The user's own number for an order (2026-12-30): optional, changed at any
// time, on any order (paid, from InFlow, a credit note). Body:
// { customNumber } — empty clears it. Not unique: other orders with the same
// one are named in the answer. Its dispatch record carries a copy, so Order
// Dispatch shows and finds it. Neither document's updatedAt moves — an open
// edit or dispatch dialog is not made stale by a label.
router.put("/salesorders/:id/custom-number", CREATE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const raw = (req.body || {}).customNumber;
    if (raw != null && typeof raw !== "string" && typeof raw !== "number") {
      return res.status(400).json({ success: false, message: "Bad custom number" });
    }
    if (String(raw == null ? "" : raw).trim().length > 60) {
      return res.status(400).json({ success: false, message: "The custom number is too long (60 characters at most)" });
    }
    const customNumber = cleanCustomNo(raw);
    const db = await connectToDatabase();
    const col = db.collection(ORDERS);
    const _id = new ObjectId(req.params.id);
    const order = await col.findOne({ _id }, { projection: { invoiceNumber: 1, customNumber: 1 } });
    if (!order) return res.status(404).json({ success: false, message: "Not found" });
    const previous = order.customNumber || "";
    if (previous === customNumber) {
      return res.json({ success: true, customNumber, changed: false, sameCustomNumber: await ordersWithCustomNo(db, customNumber, _id) });
    }
    const stamp = { customNumberAt: new Date(), customNumberBy: actorOf(req) };
    await col.updateOne(
      { _id },
      customNumber ? { $set: { customNumber, ...stamp } } : { $unset: { customNumber: "" }, $set: stamp },
    );
    await db
      .collection(DISPATCH_UPLOADS)
      .updateMany({ linkedOrderId: _id }, { $set: { linkedCustomNumber: customNumber || null } });
    return res.json({
      success: true,
      customNumber,
      changed: true,
      previous,
      sameCustomNumber: await ordersWithCustomNo(db, customNumber, _id),
    });
  } catch (e) {
    console.error("InFlow custom number error:", e);
    return res.status(500).json({ success: false, message: "Failed to save the custom number" });
  }
});

// ── PUT /inflow/salesorders/:id/remark ──────────────────────────────
// ── PUT /inflow/creditnotes/:id/remark ──────────────────────────────
// The remark of an order / a credit note (user 2026-12-31). Body { remark };
// blank removes it. For any order or credit note — also a paid one, and one
// from the office InFlow (a repeat webhook leaves it alone). It changes no
// money and is not what Edit order guards on, so updatedAt stays as it is.
// A credit note's needs the permission that makes one (payment).
const saveRemark = (forCredit) => async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const raw = (req.body || {}).remark;
    if (raw != null && typeof raw !== "string") {
      return res.status(400).json({ success: false, message: "Bad remark" });
    }
    if (String(raw == null ? "" : raw).trim().length > REMARK_MAX) {
      return res.status(400).json({ success: false, message: `The remark is too long (${REMARK_MAX.toLocaleString("en-AU")} characters at most)` });
    }
    const remark = cleanRemark(raw);
    const db = await connectToDatabase();
    const col = db.collection(ORDERS);
    const _id = new ObjectId(req.params.id);
    const doc = await col.findOne({ _id }, { projection: { invoiceNumber: 1, totalAmount: 1, remark: 1, creditReason: 1 } });
    if (!doc) return res.status(404).json({ success: false, message: "Not found" });
    if (num(doc.totalAmount) < 0 !== forCredit) {
      return res.status(400).json({
        success: false,
        message: forCredit ? `${doc.invoiceNumber} is not a credit note` : "A credit note's remark is changed on Credit Notes",
      });
    }
    const previous = doc.remark || doc.creditReason || "";
    if (previous === remark) return res.json({ success: true, remark, changed: false });
    const stamp = { remarkAt: new Date(), remarkBy: actorOf(req) };
    // what "Reason" held on a credit note is the remark now
    await col.updateOne(
      { _id },
      remark ? { $set: { remark, ...stamp }, $unset: { creditReason: "" } } : { $set: stamp, $unset: { remark: "", creditReason: "" } },
    );
    return res.json({ success: true, remark, changed: true, previous, ...stamp });
  } catch (e) {
    console.error("InFlow remark error:", e);
    return res.status(500).json({ success: false, message: "Failed to save the remark" });
  }
};
router.put("/salesorders/:id/remark", CREATE, saveRemark(false));

// ── PUT /inflow/salesorders/:id/payment-terms ───────────────────────
// Change one order's payment terms (user 2026-12-31): body
// { paymentTermDays: 10 | 15 | 30 | 60 | "" (none) }. The customer's own
// terms are not touched. Like the remark it changes no money, so any order
// can have it changed at any time and updatedAt stays.
router.put("/salesorders/:id/payment-terms", CREATE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const days = termDaysOf((req.body || {}).paymentTermDays);
    if (days == null) return res.status(400).json({ success: false, message: TERMS_BAD });
    const db = await connectToDatabase();
    const col = db.collection(ORDERS);
    const _id = new ObjectId(req.params.id);
    const doc = await col.findOne({ _id }, { projection: { invoiceNumber: 1, totalAmount: 1, paymentTermDays: 1 } });
    if (!doc) return res.status(404).json({ success: false, message: "Not found" });
    if (num(doc.totalAmount) < 0) {
      return res.status(400).json({ success: false, message: "A credit note has no payment terms" });
    }
    const previous = PAYMENT_TERM_DAYS.includes(doc.paymentTermDays) ? doc.paymentTermDays : null;
    if ((previous || 0) === days) return res.json({ success: true, paymentTermDays: days || null, changed: false });
    const stamp = { paymentTermAt: new Date(), paymentTermBy: actorOf(req) };
    await col.updateOne({ _id }, days ? { $set: { paymentTermDays: days, ...stamp } } : { $set: stamp, $unset: { paymentTermDays: "" } });
    return res.json({ success: true, paymentTermDays: days || null, changed: true, previous });
  } catch (e) {
    console.error("InFlow payment terms error:", e);
    return res.status(500).json({ success: false, message: "Failed to save the payment terms" });
  }
});
router.put("/creditnotes/:id/remark", PAY, saveRemark(true));

// ── PUT /inflow/salesorders/:id/discount ────────────────────────────
// Change one order's or one credit note's discount rate. Body
// { discountPercent: 0…100 | "" (none) }. Every line is re-counted at the new
// rate, then the GST (when the order has GST) and the total. An order: while
// it has no payment (order-create permission). A credit note: while none of
// it is used or refunded (payment permission). Dashboard-made ones only —
// an office InFlow order keeps the figures InFlow gave it.
router.put("/salesorders/:id/discount", requireAnyPermission("inflow:order:create", "inflow:order:payment"), async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const d = readDiscount((req.body || {}).discountPercent);
    if (d == null) return res.status(400).json({ success: false, message: DISCOUNT_BAD });
    const db = await connectToDatabase();
    const col = db.collection(ORDERS);
    const _id = new ObjectId(req.params.id);
    const order = await col.findOne({ _id });
    if (!order) return res.status(404).json({ success: false, message: "Not found" });
    const credit = num(order.totalAmount) < 0 || order.isCreditNote === true;
    const perms = (req.user && req.user.permissions) || [];
    if (!hasPermission(perms, credit ? "inflow:order:payment" : "inflow:order:create")) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }
    if (order.source !== "upload") {
      return res.status(400).json({ success: false, message: "Only an order made in the dashboard can take a discount here" });
    }
    const used = num(order.paidAmount) !== 0 || (order.payments || []).length || (order.creditApplications || []).length;
    if (used) {
      return res.status(400).json({
        success: false,
        message: credit
          ? "This credit note is already used — its discount can't change"
          : "Only an unpaid order's discount can be changed — this one has a payment",
      });
    }
    const was = discountOf(order);
    const out = (o, changed) => ({ success: true, changed, discountPercent: discountOf(o), previous: was, subtotal: round2(o.subtotal), tax: round2(o.tax), totalAmount: round2(o.totalAmount) });
    if ((order.lineItems || []).every((li) => lineDiscount(li) === d)) return res.json(out(order, false));

    const lines = applyDiscount((order.lineItems || []).map((li) => ({ ...li })), d);
    const subtotal = round2(lines.reduce((s, li) => s + num(li.subTotal), 0));
    const shippingCost = shippingOf(order);
    const hadTax = num(order.tax) !== 0 || !(num(order.subtotal) + shippingCost);
    const tax = hadTax ? round2((subtotal + shippingCost) * 0.1) : 0;
    const totalAmount = round2(subtotal + shippingCost + tax);
    if (credit && !(totalAmount < 0)) {
      return res.status(400).json({ success: false, message: "A credit note needs an amount — that discount leaves nothing" });
    }
    const now = new Date();
    const update = {
      $set: { lineItems: lines, subtotal, tax, totalAmount, updatedAt: now },
      $push: {
        lineEdits: {
          at: now,
          by: actorOf(req),
          added: [],
          removed: [],
          changed: [],
          discountPercent: { from: was, to: d },
          subtotal: { from: round2(order.subtotal), to: subtotal },
          tax: { from: round2(order.tax), to: tax },
          totalAmount: { from: round2(order.totalAmount), to: totalAmount },
        },
      },
    };
    if (d) update.$set.discountPercent = d;
    else update.$unset = { discountPercent: "" };
    // only while still unused and unchanged since it was read
    const r = await col.updateOne(
      {
        _id,
        updatedAt: order.updatedAt == null ? null : order.updatedAt,
        paidAmount: { $in: [0, null] },
        $and: [
          { $or: [{ payments: { $exists: false } }, { payments: { $size: 0 } }] },
          { $or: [{ creditApplications: { $exists: false } }, { creditApplications: { $size: 0 } }] },
        ],
      },
      update,
    );
    if (!r.matchedCount) return res.status(409).json({ success: false, message: "The order changed meanwhile — reopen it and try again" });
    console.log(`InFlow discount of ${order.invoiceNumber}: ${was}% → ${d}% by ${actorOf(req) || "?"}`);
    return res.json(out({ discountPercent: d, subtotal, tax, totalAmount }, true));
  } catch (e) {
    console.error("InFlow order discount error:", e);
    return res.status(500).json({ success: false, message: "Failed to change the discount" });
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
      const subTo = lineTotal(num(li.quantity), to, order.source === "upload" ? lineDiscount(li) : 0);
      delta += subTo - round2(li.subTotal);
      edited.push({ index, sku: li.sku || "", description: li.description || "", quantity: num(li.quantity), from, to, subTotalFrom: round2(li.subTotal), subTotalTo: subTo });
      li.unitPrice = to;
      li.subTotal = subTo;
    }

    const subtotal = round2(num(order.subtotal) + delta);
    // the order's shipping cost is not changed here, but it is part of the sums
    const shippingCost = shippingOf(order);
    const tax = body.includeTax ? round2((subtotal + shippingCost) * 0.1) : 0;
    const totalAmount = round2(subtotal + shippingCost + tax);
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

// ── PUT /inflow/salesorders/:id/lines ───────────────────────────────
// Change an order made in the dashboard (user 2026-12-30): add and remove
// lines, change quantities and prices — until a payment is recorded. Body:
// { updatedAt, lines: [{ key?, sku, imbSku, description, quantity,
// unitPrice }], includeTax, shippingCost? } — the whole new list;
// key = the line's lineKey from GET (none = a new line); updatedAt = the
// order's, as read. A quantity can't go under what is dispatched, a line
// with a dispatch can't be removed or become another item, and nothing
// changes while a PDA pick of the order is unfinished. The dispatch record
// follows (syncDispatchLines).
const MAX_ORDER_LINES = 2000;
const MAX_LINE_QTY = 1000000;
router.put("/salesorders/:id/lines", CREATE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const body = req.body || {};
    const sent = Array.isArray(body.lines) ? body.lines : null;
    if (!sent || !sent.length) {
      return res.status(400).json({ success: false, message: "An order needs at least one line" });
    }
    if (sent.length > MAX_ORDER_LINES) {
      return res.status(400).json({ success: false, message: "Too many lines (max 2,000)" });
    }
    if (typeof body.includeTax !== "boolean") {
      return res.status(400).json({ success: false, message: "Say whether GST is included" });
    }
    // shipping cost: only when the page sent one (an older page does not) —
    // otherwise the order keeps what it has
    const sentShipping = "shippingCost" in body ? readShipping(body.shippingCost) : undefined;
    if (sentShipping === null) return res.status(400).json({ success: false, message: SHIPPING_BAD });
    // the discount likewise: only when the page sent one
    const sentDiscount = "discountPercent" in body ? readDiscount(body.discountPercent) : undefined;
    if (sentDiscount === null) return res.status(400).json({ success: false, message: DISCOUNT_BAD });

    const db = await connectToDatabase();
    const col = db.collection(ORDERS);
    const _id = new ObjectId(req.params.id);
    const order = await col.findOne({ _id });
    if (!order) return res.status(404).json({ success: false, message: "Not found" });
    const rec = await db.collection(DISPATCH_UPLOADS).findOne({ linkedOrderId: _id });
    const block = lineEditBlock(order, rec);
    if (block) return res.status(400).json({ success: false, message: block });
    const CHANGED = "The order changed meanwhile — reopen it and try again";
    const stamp = order.updatedAt ? new Date(order.updatedAt).toISOString() : "";
    const sentStamp = body.updatedAt ? new Date(body.updatedAt) : null;
    if (!sentStamp || isNaN(sentStamp) || sentStamp.toISOString() !== stamp) {
      return res.status(409).json({ success: false, message: CHANGED });
    }
    {
      const open = await openPickOf(db, _id);
      if (open) {
        return res.status(409).json({
          success: false,
          message: `${open.picker || "Someone"} has an unfinished pick of this order on the PDA — it must be submitted or discarded first`,
        });
      }
    }
    // no dispatch record: what its picks and marks by hand hold, per line
    const pathCounts = rec ? null : pickPathCounts(order, order.lineItems || [], (await pickCountsOf(db, [_id])).get(String(_id)));

    const pairs = rec ? pairLines(order, rec) : new Map();
    const cur = (order.lineItems || []).map((li, i) => ({
      li: li || {},
      i,
      key: (li && li.lineId) || "i" + i,
      lineId: (li && li.lineId) || newLineId(),
      dispatched: rec ? (pairs.has(i) ? num(rec.lineItems[pairs.get(i)].dispatchedQty) : 0) : pathCounts[i] || 0,
    }));
    const byKey = new Map(cur.map((c) => [c.key, c]));
    const label = (l) => l.description || l.imbSku || l.sku || "a line";
    const seen = new Set();
    const next = [];
    const added = [];
    const changed = [];
    for (let n = 0; n < sent.length; n++) {
      const b = sent[n] || {};
      const sku = String(b.sku == null ? "" : b.sku).trim();
      const imbSku = String(b.imbSku == null ? "" : b.imbSku).trim();
      const description = String(b.description == null ? "" : b.description).trim();
      const quantity = num(b.quantity);
      const unitPrice = b.unitPrice === "" || b.unitPrice == null ? 0 : Number(b.unitPrice);
      if (!sku && !imbSku && !description) {
        return res.status(400).json({ success: false, message: `Line ${n + 1} needs a description, a barcode or a SKU` });
      }
      if (!(quantity > 0) || quantity > MAX_LINE_QTY) {
        return res.status(400).json({ success: false, message: `Line ${n + 1}: the quantity must be above 0` });
      }
      if (!Number.isFinite(unitPrice) || unitPrice < 0 || unitPrice > MAX_UNIT_PRICE) {
        return res.status(400).json({ success: false, message: `Line ${n + 1}: the price must be 0 or more` });
      }
      const price = round2(unitPrice);
      const fields = { sku, description, quantity, unitPrice: price, subTotal: round2(quantity * price) };
      // its own discount rate; not sent = the rate sent for the order, else what it had
      const ownRate = sentLineDiscount(b);
      if (ownRate === null) return res.status(400).json({ success: false, message: `Line ${n + 1}: ${DISCOUNT_BAD.toLowerCase()}` });
      const rateOr = (kept) => (ownRate !== undefined ? ownRate : sentDiscount !== undefined ? sentDiscount : kept);
      const key = b.key == null ? "" : String(b.key);
      if (!key) {
        const line = { lineId: newLineId(), ...fields, _disc: rateOr(discountOf(order)) };
        if (imbSku) line.imbSku = imbSku;
        next.push(line);
        added.push(line);
        continue;
      }
      const c = byKey.get(key);
      if (!c || seen.has(key)) return res.status(409).json({ success: false, message: CHANGED });
      seen.add(key);
      const old = c.li;
      // not under what is dispatched — unless the line already is (picked
      // over its quantity) and the quantity is not being lowered
      if (quantity < c.dispatched && quantity < num(old.quantity)) {
        return res.status(400).json({
          success: false,
          message: `"${label(fields)}": ${c.dispatched} already dispatched — the quantity can't be less`,
        });
      }
      if (c.dispatched > 0 && (sku !== String(old.sku || "") || imbSku !== String(old.imbSku || ""))) {
        return res.status(400).json({
          success: false,
          message: `"${label(old)}" is already dispatched in part — its barcode and SKU can't change`,
        });
      }
      const line = { ...old, ...fields, lineId: c.lineId, _disc: rateOr(lineDiscount(old)) };
      if (imbSku) line.imbSku = imbSku;
      else delete line.imbSku;
      const ch = {};
      if (line._disc !== lineDiscount(old)) ch.discount = { from: lineDiscount(old), to: line._disc };
      if (num(old.quantity) !== quantity) ch.quantity = { from: num(old.quantity), to: quantity };
      if (round2(old.unitPrice) !== price) ch.unitPrice = { from: round2(old.unitPrice), to: price };
      if (String(old.sku || "") !== sku) ch.barcode = { from: String(old.sku || ""), to: sku };
      if (String(old.imbSku || "") !== imbSku) ch.imbSku = { from: String(old.imbSku || ""), to: imbSku };
      if (String(old.description || "") !== description) ch.descriptionFrom = String(old.description || "");
      if (Object.keys(ch).length) changed.push({ lineId: c.lineId, sku, description, ...ch });
      next.push(line);
    }
    const removed = [];
    for (const c of cur) {
      if (seen.has(c.key)) continue;
      if (c.dispatched > 0) {
        return res.status(400).json({
          success: false,
          message: `"${label(c.li)}" has ${c.dispatched} dispatched — it can't be removed`,
        });
      }
      removed.push({
        lineId: c.lineId,
        sku: c.li.sku || "",
        imbSku: c.li.imbSku || "",
        description: c.li.description || "",
        quantity: num(c.li.quantity),
        unitPrice: round2(c.li.unitPrice),
      });
    }
    // a new line typed with a barcode only: our SKU from the mapping list
    await stampMappedSkus(db, added);

    const discWas = discountOf(order);
    applyDiscount(next, 0);
    const discountPercent = commonDiscount(next);
    const subtotal = round2(next.reduce((s, li) => s + num(li.subTotal), 0));
    const shipWas = shippingOf(order);
    const shippingCost = sentShipping === undefined ? shipWas : sentShipping;
    const tax = body.includeTax ? round2((subtotal + shippingCost) * 0.1) : 0;
    const totalAmount = round2(subtotal + shippingCost + tax);
    const newIds = cur.some((c) => !c.li.lineId);
    if (!added.length && !removed.length && !changed.length && !newIds && tax === round2(order.tax) && shippingCost === shipWas && discountPercent === discWas) {
      return res.json({
        success: true,
        changed: false,
        subtotal: round2(order.subtotal),
        tax: round2(order.tax),
        totalAmount: round2(order.totalAmount),
      });
    }

    const now = new Date();
    const by = actorOf(req);
    // paired with its record for the first time: the record's lines take
    // the same ids, so they can follow the order from here on
    if (rec) {
      const ids = {};
      for (const c of cur) {
        const j = pairs.get(c.i);
        if (j !== undefined && rec.lineItems[j].lineId !== c.lineId) ids[`lineItems.${j}.lineId`] = c.lineId;
      }
      if (Object.keys(ids).length) await db.collection(DISPATCH_UPLOADS).updateOne({ _id: rec._id }, { $set: ids });
    }

    const set = { lineItems: next, subtotal, tax, totalAmount, isCreditNote: false, updatedAt: now };
    if (shippingCost || shipWas) set.shippingCost = shippingCost;
    const update = { $set: set };
    if (discountPercent) set.discountPercent = discountPercent;
    else if (discWas) update.$unset = { discountPercent: "" };
    const strip = (l) => ({ lineId: l.lineId, sku: l.sku || "", imbSku: l.imbSku || "", description: l.description || "", quantity: num(l.quantity), unitPrice: round2(l.unitPrice) });
    update.$push = {
      lineEdits: {
        at: now,
        by,
        added: added.slice(0, 500).map(strip),
        removed: removed.slice(0, 500),
        changed: changed.slice(0, 500),
        ...(shippingCost !== shipWas ? { shippingCost: { from: shipWas, to: shippingCost } } : {}),
        ...(discountPercent !== discWas ? { discountPercent: { from: discWas, to: discountPercent } } : {}),
        subtotal: { from: round2(order.subtotal), to: subtotal },
        tax: { from: round2(order.tax), to: tax },
        totalAmount: { from: round2(order.totalAmount), to: totalAmount },
      },
    };
    // only while still unpaid and unchanged since it was read
    const r = await col.updateOne(
      {
        _id,
        updatedAt: order.updatedAt == null ? null : order.updatedAt,
        paidAmount: { $not: { $gt: 0 } },
        $or: [{ payments: { $exists: false } }, { payments: { $size: 0 } }],
      },
      update,
    );
    if (!r.matchedCount) return res.status(409).json({ success: false, message: CHANGED });
    let dispatch = rec ? await syncDispatchLines(db, _id, by) : null;
    // a barcode line came onto an order that had none and nothing is out
    // yet: from now on it has its dispatch record
    if (!rec && needsDispatchRecord(next) && !pathCounts.some((n) => n > 0)) {
      try {
        const made = await createDispatchForOrder(db, { ...order, lineItems: next }, by);
        dispatch = made && made.id && !made.error ? { changed: true, created: true } : dispatch;
      } catch (e) {
        console.error("InFlow order dispatch record error:", e);
      }
    }
    return res.json({
      success: true,
      changed: true,
      added: added.length,
      removed: removed.length,
      changedLines: changed.length,
      subtotal,
      discountPercent,
      shippingCost,
      tax,
      totalAmount,
      dispatch,
    });
  } catch (e) {
    console.error("InFlow order lines error:", e);
    return res.status(500).json({ success: false, message: "Failed to save the order" });
  }
});

// ── GET /inflow/salesorders/:id/credits ─────────────────────────────
// Credit notes for THIS order's customer that still have credit to apply.
// One waiting for approval is not offered.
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
        { customerName: name, totalAmount: { $lt: 0 }, pendingApproval: { $ne: true } },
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
          { projection: { invoiceNumber: 1, customerName: 1, totalAmount: 1, paidAmount: 1, pendingApproval: 1 } },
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
        if (cn.pendingApproval === true) {
          return res.status(400).json({ success: false, message: creditPendingMsg(cn.invoiceNumber) + "." });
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
        // a credit note waiting for approval (2026-12-30) counts as a
        // document, not as money
        {
          $addFields: {
            totalAmount: { $cond: [NOT_MONEY_YET, 0, { $ifNull: ["$totalAmount", 0] }] },
            paidAmount: { $cond: [NOT_MONEY_YET, 0, { $ifNull: ["$paidAmount", 0] }] },
          },
        },
        {
          $group: {
            _id: "$customerName",
            orderCount: { $sum: 1 },
            totalAmount: { $sum: { $ifNull: ["$totalAmount", 0] } },
            invoiced: { $sum: { $cond: [{ $gt: ["$totalAmount", 0] }, "$totalAmount", 0] } },
            credits: { $sum: { $cond: [{ $lt: ["$totalAmount", 0] }, "$totalAmount", 0] } },
            paid: { $sum: { $ifNull: ["$paidAmount", 0] } },
            // What the customer owes (each order's unpaid part) and the
            // credit it can still use (each credit note's unapplied part,
            // plus any overpayment), as Zoho shows a customer's
            // receivables and unused credits. outstanding = the two netted.
            balance: {
              $sum: { $max: [0, { $subtract: [{ $ifNull: ["$totalAmount", 0] }, { $ifNull: ["$paidAmount", 0] }] }] },
            },
            availableCredit: {
              $sum: { $max: [0, { $subtract: [{ $ifNull: ["$paidAmount", 0] }, { $ifNull: ["$totalAmount", 0] }] }] },
            },
            lastInvoiceDate: { $max: "$invoiceDate" },
          },
        },
        { $addFields: { name: "$_id", outstanding: { $subtract: ["$totalAmount", "$paid"] } } },
        { $sort: { balance: -1, name: 1 } },
        { $limit: 1000 },
      ])
      .toArray();

    // The aggregate above only knows customers that HAVE orders. Customers
    // created up front (e.g. to link a dispatch record to, before any order
    // exists) live in inflow_customers — fold them in with zeroed figures
    // so they're visible and manageable here too.
    const knownNames = new Set(rows.map((r) => String(r.name).toLowerCase()));
    const custMatch = {};
    if (search) custMatch.name = { $regex: escapeRegex(search), $options: "i" };
    const custDocs = await db
      .collection(CUSTOMERS)
      .find(custMatch, {
        projection: { name: 1, nameLower: 1, portalEnabled: 1, contactName: 1, phone: 1, email: 1, address: 1, remark: 1, priceList: 1, defaultVendor: 1, paymentTermDays: 1, discountPercent: 1 },
      })
      .limit(1000)
      .toArray();
    const docByName = new Map();
    for (const c of custDocs) {
      if (c.name) docByName.set(c.nameLower || String(c.name).toLowerCase(), c);
    }
    for (const c of custDocs) {
      if (!c.name || knownNames.has(String(c.name).toLowerCase())) continue;
      knownNames.add(String(c.name).toLowerCase());
      rows.push({
        _id: c.name,
        name: c.name,
        orderCount: 0,
        totalAmount: 0,
        invoiced: 0,
        credits: 0,
        paid: 0,
        outstanding: 0,
        balance: 0,
        availableCredit: 0,
        lastInvoiceDate: null,
      });
    }
    rows.forEach((r) => {
      r.balance = round2(r.balance);
      r.availableCredit = round2(r.availableCredit);
      Object.assign(r, customerView(docByName.get(String(r.name).toLowerCase())));
    });
    rows.sort((a, b) => (b.balance - a.balance) || String(a.name).localeCompare(String(b.name)));

    // Annotate each customer with portal status + login count.
    const names = rows.map((r) => r.name).filter(Boolean);
    if (names.length) {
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
        const doc = docByName.get(String(r.name).toLowerCase());
        r.portalEnabled = !!(doc && doc.portalEnabled);
        r.portalUserCount = counts[r.name] || 0;
      });
    }

    return res.json({ success: true, rows });
  } catch (e) {
    console.error("InFlow customers error:", e);
    return res.status(500).json({ success: false, message: "Failed to load customers" });
  }
});

// ── POST /inflow/customers ──────────────────────────────────────────
// Add a customer. Body { name, phone, email, address, remark, priceList, defaultVendor }.
router.post("/customers", CREATE, async (req, res) => {
  try {
    const name = customerNameOf(req.body && req.body.name);
    if (!name) return res.status(400).json({ success: false, message: "The customer's name is required" });
    if (name.length > 200) return res.status(400).json({ success: false, message: "The name is too long (200 characters at most)" });
    const f = customerFieldsOf(req.body);
    if (f.error) return res.status(400).json({ success: false, message: f.error });
    const db = await connectToDatabase();
    const badVendor = await checkDefaultVendor(db, f);
    if (badVendor) return res.status(400).json({ success: false, message: badVendor });
    const nameLower = name.toLowerCase();
    const now = new Date();
    const by = (req.user && req.user.username) || "";
    // An existing name is refused, also one that only orders use so far
    // (the webhook makes a record for every customer it sees, so that is a
    // safety net).
    const dup = await db.collection(CUSTOMERS).findOne({ nameLower }, { projection: { name: 1 } });
    const dupOrder = dup
      ? null
      : await db.collection(ORDERS).findOne(
          { customerName: { $regex: "^" + escapeRegex(name) + "$", $options: "i" } },
          { projection: { customerName: 1 } },
        );
    if (dup || dupOrder) {
      return res.status(409).json({
        success: false,
        message: `There is already a customer called "${(dup && dup.name) || dupOrder.customerName}"`,
      });
    }
    const doc = { name, nameLower, ...f.set, createdAt: now, createdBy: by, updatedAt: now };
    let r;
    try {
      r = await db.collection(CUSTOMERS).insertOne(doc);
    } catch (e) {
      if (e && e.code === 11000) {
        return res.status(409).json({ success: false, message: `There is already a customer called "${name}"` });
      }
      throw e;
    }
    doc._id = r.insertedId;
    return res.json({ success: true, customer: { name, ...customerView(doc) } });
  } catch (e) {
    console.error("InFlow customer create error:", e);
    return res.status(500).json({ success: false, message: "Failed to add the customer" });
  }
});

// ── PUT /inflow/customers/:name ─────────────────────────────────────
// Edit a customer's details. Body: any of { name, phone, email, address,
// remark, priceList, defaultVendor }; a blank field is cleared. A customer known only from
// its orders gets its record here. Each change is kept in `edits` (last 50).
router.put("/customers/:name", CREATE, async (req, res) => {
  try {
    const current = customerNameOf(req.params.name);
    if (!current) return res.status(400).json({ success: false, message: "Customer required" });
    const f = customerFieldsOf(req.body);
    if (f.error) return res.status(400).json({ success: false, message: f.error });
    const db = await connectToDatabase();
    const badVendor = await checkDefaultVendor(db, f);
    if (badVendor) return res.status(400).json({ success: false, message: badVendor });
    const now = new Date();
    const by = (req.user && req.user.username) || "";

    let doc = await db.collection(CUSTOMERS).findOne({ nameLower: current.toLowerCase() });
    if (!doc) {
      const order = await db.collection(ORDERS).findOne(
        { customerName: { $regex: "^" + escapeRegex(current) + "$", $options: "i" } },
        { projection: { customerName: 1 } },
      );
      if (!order) return res.status(404).json({ success: false, message: "Customer not found" });
      const r = await db.collection(CUSTOMERS).findOneAndUpdate(
        { nameLower: order.customerName.toLowerCase() },
        { $setOnInsert: { name: order.customerName, nameLower: order.customerName.toLowerCase(), createdAt: now } },
        { upsert: true, returnDocument: "after" },
      );
      doc = r ? r.value || r : null;
      if (!doc) return res.status(500).json({ success: false, message: "Failed to save the customer" });
    }

    const set = { ...f.set };
    const unset = { ...f.unset };
    // A new name — only while nothing uses the old one.
    if (req.body && "name" in req.body) {
      const name = customerNameOf(req.body.name);
      if (!name) return res.status(400).json({ success: false, message: "The customer's name is required" });
      if (name.length > 200) return res.status(400).json({ success: false, message: "The name is too long (200 characters at most)" });
      if (name !== doc.name) {
        const links = await customerLinks(db, doc);
        const used = [
          links.orders && `${links.orders} order${links.orders === 1 ? "" : "s"}`,
          links.logins && `${links.logins} portal login${links.logins === 1 ? "" : "s"}`,
          links.dispatches && `${links.dispatches} dispatch record${links.dispatches === 1 ? "" : "s"}`,
        ].filter(Boolean);
        if (used.length) {
          return res.status(409).json({
            success: false,
            message: `The name can't change: ${used.join(", ")} use "${doc.name}"`,
          });
        }
        if (name.toLowerCase() !== doc.nameLower) {
          const dup = await db.collection(CUSTOMERS).findOne(
            { nameLower: name.toLowerCase(), _id: { $ne: doc._id } },
            { projection: { name: 1 } },
          );
          if (dup) return res.status(409).json({ success: false, message: `There is already a customer called "${dup.name}"` });
        }
        set.name = name;
        set.nameLower = name.toLowerCase();
      }
    }

    // What changed, for the history.
    const changes = {};
    for (const k of Object.keys(set)) {
      if (k === "nameLower") continue;
      if ((doc[k] || "") !== set[k]) changes[k] = { from: doc[k] || null, to: set[k] };
    }
    for (const k of Object.keys(unset)) {
      if (doc[k]) changes[k] = { from: doc[k], to: null };
      else delete unset[k];
    }
    if (!Object.keys(changes).length) {
      return res.json({ success: true, unchanged: true, customer: { name: doc.name, ...customerView(doc) } });
    }
    for (const k of Object.keys(set)) if (k !== "nameLower" && !changes[k]) delete set[k];
    if (!set.name) delete set.nameLower;

    const update = {
      $set: { ...set, updatedAt: now, updatedBy: by },
      $push: { edits: { $each: [{ at: now, by, changes }], $slice: -50 } },
    };
    if (Object.keys(unset).length) update.$unset = unset;
    let r;
    try {
      r = await db.collection(CUSTOMERS).findOneAndUpdate({ _id: doc._id }, update, { returnDocument: "after" });
    } catch (e) {
      if (e && e.code === 11000) {
        return res.status(409).json({ success: false, message: `There is already a customer called "${set.name}"` });
      }
      throw e;
    }
    const after = r ? r.value || r : null;
    if (!after) return res.status(404).json({ success: false, message: "Customer not found" });
    return res.json({ success: true, customer: { name: after.name, ...customerView(after) } });
  } catch (e) {
    console.error("InFlow customer update error:", e);
    return res.status(500).json({ success: false, message: "Failed to save the customer" });
  }
});

// The customer's price list and its rate for each of these SKUs →
// { priceList: { key, label } | null, prices: { sku: rate | null } }.
// Read by New Order (GET /customer-prices) and by the credit note check.
async function customerListPrices(db, name, skus) {
  const cust = await db.collection(CUSTOMERS).findOne({ nameLower: String(name || "").toLowerCase() }, { projection: { priceList: 1 } });
  const key = cust && CUSTOMER_PRICE_LISTS[cust.priceList] ? cust.priceList : null;
  if (!key) return { priceList: null, prices: {} };
  const { label, field } = CUSTOMER_PRICE_LISTS[key];
  const prices = {};
  skus.forEach((k) => { prices[k] = null; });
  if (skus.length) {
    const items = await db
      .collection(STOCK_ITEMS)
      .find({ sku: { $in: skus } }, { projection: { sku: 1, [field]: 1 } })
      .toArray();
    for (const it of items) {
      const v = Number(it[field]);
      if (it[field] == null || !Number.isFinite(v) || v <= 0 || Math.abs(v - PLACEHOLDER_RATE) < 0.001) continue;
      if (prices[it.sku] == null) prices[it.sku] = round2(v);
    }
  }
  return { priceList: { key, label }, prices };
}

// ── GET /inflow/customer-prices?customer=&skus=a,b ──────────────────
// The customer's price list and its rate for each SKU (ex GST, from the
// stock register), for New Order. A SKU with no rate in the list — not in
// the register, never priced, or still the 9999.99 placeholder — is null.
//   reply { priceList: { key, label } | null, prices: { sku: rate | null } }
router.get("/customer-prices", CREATE, async (req, res) => {
  try {
    const name = customerNameOf(req.query.customer);
    if (!name) return res.json({ success: true, priceList: null, prices: {} });
    const skus = [...new Set(
      String(req.query.skus || "").split(",").map((x) => x.trim()).filter(Boolean),
    )].slice(0, 300);
    const db = await connectToDatabase();
    return res.json({ success: true, ...(await customerListPrices(db, name, skus)) });
  } catch (e) {
    console.error("InFlow customer prices error:", e);
    return res.status(500).json({ success: false, message: "Failed to load the price list" });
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
      .find({ name: { $nin: [null, ""] } }, { projection: { name: 1, defaultVendor: 1, paymentTermDays: 1, discountPercent: 1 } })
      .limit(2000)
      .toArray();
    const allCustomers = [...new Set(customers.concat(custDocs.map((c) => c.name)))].sort((a, b) =>
      String(a).localeCompare(String(b)),
    );
    // New Order's vendor list: the vendors on orders plus the ones kept on
    // the Vendor page (added or edited there — `listed`). A record the
    // webhook made for a name no order uses any more stays out.
    const vendorDocs = await db
      .collection(VENDORS)
      .find({ listed: true, name: { $nin: [null, ""] } }, { projection: { name: 1, isDefault: 1 } })
      .limit(2000)
      .toArray();
    const seenVendor = new Set(vendors.map((v) => String(v).toLowerCase()));
    const vendorOptions = vendors
      .concat(vendorDocs.map((v) => v.name).filter((n) => !seenVendor.has(String(n).toLowerCase())))
      .sort((a, b) => String(a).localeCompare(String(b)));
    // The vendor New Order starts with: the customer's own (InFlow →
    // Customer), else the one marked Default on the Vendor page. A customer's
    // vendor that is no longer offered is left out.
    const optionByLower = new Map(vendorOptions.map((v) => [String(v).toLowerCase(), v]));
    const def = vendorDocs.find((v) => v.isDefault);
    const customerVendors = {};
    // the payment terms New Order starts with for a customer (days)
    const customerTerms = {};
    const customerDiscounts = {};
    for (const c of custDocs) {
      const v = c.defaultVendor && optionByLower.get(String(c.defaultVendor).toLowerCase());
      if (v) customerVendors[String(c.name).toLowerCase()] = v;
      if (PAYMENT_TERM_DAYS.includes(c.paymentTermDays)) customerTerms[String(c.name).toLowerCase()] = c.paymentTermDays;
      if (discountOf(c)) customerDiscounts[String(c.name).toLowerCase()] = discountOf(c);
    }
    return res.json({
      success: true,
      customers: allCustomers,
      vendors,
      vendorOptions,
      defaultVendor: def ? def.name : "",
      customerVendors,
      customerTerms,
      // lower-case customer name → their discount rate (%)
      customerDiscounts,
      paymentTermOptions: PAYMENT_TERM_DAYS,
    });
  } catch (e) {
    console.error("InFlow filters error:", e);
    return res.status(500).json({ success: false, message: "Failed to load filters" });
  }
});

// ── Vendors (user ask 2026-12-29) ───────────────────────────────────
// InFlow → Vendor: each vendor's details for the invoices drawn in the
// dashboard (orders without an InFlow PDF) — address, email, tel, mobile and
// the bank details (bank, account name, ABN, BSB, ACC) — kept on its record
// as invoiceDetails, the same object Sales Orders' Invoice details edits. A
// vendor can also be added up front, so New Order offers it. The name is
// what an order carries (vendor), so it only changes while no order uses it,
// and only an unused vendor can be deleted.
const VENDOR_FIELDS = { address: 500, email: 200, phone: 60, mobile: 60, bank: 120, accountName: 200, abn: 30, bsb: 20, acc: 40 };
const VENDOR_LABELS = { address: "Address", email: "Email", phone: "Tel", mobile: "Mobile", bank: "Bank", accountName: "Name", abn: "ABN", bsb: "BSB", acc: "ACC" };

function vendorView(doc, stats) {
  const d = doc || {};
  const det = d.invoiceDetails || {};
  const out = { id: d._id || null, name: d.name || "" };
  for (const k of Object.keys(VENDOR_FIELDS)) out[k] = det[k] ? String(det[k]) : "";
  out.listed = !!d.listed;
  out.isDefault = !!d.isDefault; // the vendor New Order starts with
  out.mail = vendorMail.view(d.emailSettings); // its email settings, never the password
  out.userMails = userMailsView(d); // the users who send from their own mailbox
  out.updatedAt = d.invoiceDetailsAt || null;
  out.updatedBy = d.invoiceDetailsBy || "";
  out.orderCount = (stats && stats.orderCount) || 0;
  out.generatedCount = (stats && stats.generatedCount) || 0; // orders the dashboard draws the invoice for
  out.lastInvoiceDate = (stats && stats.lastInvoiceDate) || null;
  return out;
}

// Body → { details, error } for the fields present in it (blank = cleared).
function vendorFieldsOf(body, current) {
  const b = body || {};
  const details = { ...(current || {}) };
  for (const [k, max] of Object.entries(VENDOR_FIELDS)) {
    if (!(k in b)) continue;
    const v = String(b[k] == null ? "" : b[k]).trim();
    if (v.length > max) return { error: VENDOR_LABELS[k] + " is too long (" + max + " characters at most)" };
    if (k === "email" && v && v.indexOf("@") < 1) return { error: "That email address doesn't look right" };
    if (v) details[k] = v;
    else delete details[k];
  }
  return { details };
}

// The customers whose default vendor is this name.
function vendorCustomersMatch(name) {
  return { defaultVendor: { $regex: "^" + escapeRegex(name) + "$", $options: "i" } };
}

// The orders that carry this vendor (by its id or its name).
function vendorOrdersMatch(doc) {
  return { $or: [{ vendorId: doc._id }, { vendor: { $regex: "^" + escapeRegex(doc.name) + "$", $options: "i" } }] };
}

// GET /inflow/vendors → every vendor with its details and order count
router.get("/vendors", VIEW_ORDERS, async (req, res) => {
  try {
    const db = await connectToDatabase();
    const [docs, stats] = await Promise.all([
      db.collection(VENDORS).find({ name: { $nin: [null, ""] } }).limit(2000).toArray(),
      db
        .collection(ORDERS)
        .aggregate([
          { $match: { vendor: { $nin: [null, ""] } } },
          {
            $group: {
              _id: { $toLower: "$vendor" },
              name: { $first: "$vendor" },
              orderCount: { $sum: 1 },
              generatedCount: { $sum: { $cond: [{ $in: [{ $ifNull: ["$invoiceUrl", ""] }, ["", null]] }, 1, 0] } },
              lastInvoiceDate: { $max: "$invoiceDate" },
            },
          },
        ])
        .toArray(),
    ]);
    const byName = new Map(stats.map((x) => [x._id, x]));
    const seen = new Set();
    const rows = [];
    for (const d of docs) {
      const key = d.nameLower || String(d.name).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(vendorView(d, byName.get(key)));
    }
    // a vendor only orders know (no record yet): listed, and gets its record on the first save
    for (const x of stats) if (!seen.has(x._id)) rows.push(vendorView({ name: x.name }, x));
    rows.sort((a, b) => b.orderCount - a.orderCount || String(a.name).localeCompare(String(b.name)));
    return res.json({ success: true, rows });
  } catch (e) {
    console.error("InFlow vendors error:", e);
    return res.status(500).json({ success: false, message: "Failed to load companies" });
  }
});

// POST /inflow/vendors → add a vendor. Body { name, address, email, phone,
// mobile, bank, accountName, abn, bsb, acc, isDefault }. isDefault: true marks
// it as the vendor New Order starts with (the mark leaves the one that had it).
router.post("/vendors", CREATE, async (req, res) => {
  try {
    const name = customerNameOf(req.body && req.body.name);
    if (!name) return res.status(400).json({ success: false, message: "The company's name is required" });
    if (name.length > 200) return res.status(400).json({ success: false, message: "The name is too long (200 characters at most)" });
    const f = vendorFieldsOf(req.body, null);
    if (f.error) return res.status(400).json({ success: false, message: f.error });
    const db = await connectToDatabase();
    const nameLower = name.toLowerCase();
    const dup = await db.collection(VENDORS).findOne({ nameLower }, { projection: { name: 1 } });
    if (dup) return res.status(409).json({ success: false, message: 'There is already a company called "' + dup.name + '"' });
    const now = new Date();
    const by = (req.user && req.user.username) || "";
    const doc = {
      name,
      nameLower,
      listed: true,
      invoiceDetails: f.details,
      invoiceDetailsAt: now,
      invoiceDetailsBy: by,
      createdAt: now,
      createdBy: by,
      updatedAt: now,
    };
    const r = await db.collection(VENDORS).insertOne(doc);
    doc._id = r.insertedId;
    // Default: only one vendor carries the mark
    if (req.body && req.body.isDefault === true) {
      await db.collection(VENDORS).updateMany({ isDefault: true, _id: { $ne: doc._id } }, { $unset: { isDefault: "" } });
      await db.collection(VENDORS).updateOne({ _id: doc._id }, { $set: { isDefault: true } });
      doc.isDefault = true;
    }
    return res.json({ success: true, vendor: vendorView(doc) });
  } catch (e) {
    console.error("InFlow vendor create error:", e);
    return res.status(500).json({ success: false, message: "Failed to add the company" });
  }
});

// PUT /inflow/vendors/:id → edit a vendor. Body: any of the fields above; a
// blank one is cleared. Body.name renames it while no order uses it.
router.put("/vendors/:id", CREATE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const db = await connectToDatabase();
    const col = db.collection(VENDORS);
    const doc = await col.findOne({ _id: new ObjectId(req.params.id) });
    if (!doc) return res.status(404).json({ success: false, message: "Company not found" });
    const f = vendorFieldsOf(req.body, doc.invoiceDetails);
    if (f.error) return res.status(400).json({ success: false, message: f.error });
    const now = new Date();
    const b = req.body || {};
    const set = { listed: true, updatedAt: now };
    // the details' "last edited" only moves when a detail was sent
    if (Object.keys(VENDOR_FIELDS).some((k) => k in b)) {
      set.invoiceDetails = f.details;
      set.invoiceDetailsAt = now;
      set.invoiceDetailsBy = (req.user && req.user.username) || "";
    }
    if (b.isDefault === true) set.isDefault = true;
    const dropDefault = b.isDefault === false && !!doc.isDefault;
    if ("name" in b) {
      const name = customerNameOf(b.name);
      if (!name) return res.status(400).json({ success: false, message: "The company's name is required" });
      if (name.length > 200) return res.status(400).json({ success: false, message: "The name is too long (200 characters at most)" });
      if (name !== doc.name) {
        const used = await db.collection(ORDERS).countDocuments(vendorOrdersMatch(doc));
        if (used) {
          return res.status(409).json({
            success: false,
            message: used + " order" + (used === 1 ? " uses" : "s use") + " this company's name, so it can't change",
          });
        }
        const clash = await col.findOne({ nameLower: name.toLowerCase(), _id: { $ne: doc._id } }, { projection: { name: 1 } });
        if (clash) return res.status(409).json({ success: false, message: 'There is already a company called "' + clash.name + '"' });
        set.name = name;
        set.nameLower = name.toLowerCase();
      }
    }
    if (set.isDefault) await col.updateMany({ isDefault: true, _id: { $ne: doc._id } }, { $unset: { isDefault: "" } });
    await col.updateOne({ _id: doc._id }, dropDefault ? { $set: set, $unset: { isDefault: "" } } : { $set: set });
    // customers that start with this vendor follow its new name
    if (set.name) {
      await db.collection(CUSTOMERS).updateMany(vendorCustomersMatch(doc.name), { $set: { defaultVendor: set.name } });
    }
    const stats = { orderCount: await db.collection(ORDERS).countDocuments(vendorOrdersMatch({ _id: doc._id, name: set.name || doc.name })) };
    const after = { ...doc, ...set };
    if (dropDefault) delete after.isDefault;
    return res.json({ success: true, vendor: vendorView(after, stats) });
  } catch (e) {
    console.error("InFlow vendor update error:", e);
    return res.status(500).json({ success: false, message: "Failed to save the company" });
  }
});

// DELETE /inflow/vendors/:id → remove a vendor no order uses.
router.delete("/vendors/:id", CREATE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const db = await connectToDatabase();
    const col = db.collection(VENDORS);
    const doc = await col.findOne({ _id: new ObjectId(req.params.id) }, { projection: { name: 1 } });
    if (!doc) return res.status(404).json({ success: false, message: "Company not found" });
    const used = await db.collection(ORDERS).countDocuments(vendorOrdersMatch(doc));
    if (used) {
      return res.status(409).json({
        success: false,
        message: used + " order" + (used === 1 ? " uses" : "s use") + " this company, so it can't be deleted",
      });
    }
    await col.deleteOne({ _id: doc._id });
    // customers that started with it go back to the default vendor
    await db.collection(CUSTOMERS).updateMany(vendorCustomersMatch(doc.name), { $unset: { defaultVendor: "" } });
    console.log("InFlow vendor deleted:", JSON.stringify(doc.name), "by", (req.user && req.user.username) || "?");
    return res.json({ success: true });
  } catch (e) {
    console.error("InFlow vendor delete error:", e);
    return res.status(500).json({ success: false, message: "Failed to delete the company" });
  }
});

// ── Email settings per vendor, and emailing invoices (user ask 2026-12-29) ──
// Each vendor has its own mail account (InFlow → Vendor → Email settings:
// display name, email address, server, port, SSL mode, username, password —
// utils/vendorMail; the password is kept encrypted and never sent back).
// Sales Orders → Email Invoice sends the invoice PDF of one of its orders to
// the customer from that account: InFlow's PDF when the order has one, else
// the invoice the browser draws from the order (posted here as base64 — the
// server never re-draws it). Every email is noted on the order: emailLog,
// plus emailedAt / emailedTo for the list. The customer portal never gets
// these fields.
const MAX_INVOICE_PDF = 8 * 1024 * 1024;
const aud = (v) => "$" + Math.abs(num(v)).toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function mailPartyOf(db, coll, id, name, fields) {
  const proj = { projection: { name: 1, ...fields } };
  if (id && ObjectId.isValid(String(id))) {
    const d = await db.collection(coll).findOne({ _id: new ObjectId(String(id)) }, proj);
    if (d) return d;
  }
  if (name) return db.collection(coll).findOne({ nameLower: String(name).toLowerCase() }, proj);
  return null;
}
const mailVendorOf = (db, order) => mailPartyOf(db, VENDORS, order.vendorId, order.vendor, { emailSettings: 1, userEmailSettings: 1 });

// ── A user's own mailbox for a vendor (user ask 2026-12-31) ──────────
// A vendor's email settings are the default every user sends from. A
// colleague who must send from their own mailbox gets their own settings
// for that vendor: userEmailSettings = [{ user: "<username, lower case>",
// …the same fields }]. Their emails then go out from it; everyone else's,
// and theirs for other vendors, from the default.
const mailUserKey = (v) => String(v == null ? "" : v).trim().toLowerCase();
const userMailList = (vendor) => (vendor && Array.isArray(vendor.userEmailSettings) ? vendor.userEmailSettings.filter((x) => x && x.user) : []);
const userMailOf = (vendor, user) => {
  const key = mailUserKey(user);
  return (key && userMailList(vendor).find((x) => x.user === key)) || null;
};
function userMailsView(vendor) {
  return userMailList(vendor)
    .map((x) => ({ user: x.user, ...vendorMail.view(x) }))
    .sort((a, b) => a.user.localeCompare(b.user));
}
// The vendor as this user sends from it: emailSettings = their own mailbox
// when it is complete, else the vendor's default.
function vendorAsSender(vendor, req) {
  if (!vendor) return vendor;
  const own = userMailOf(vendor, req && req.user && req.user.username);
  if (own && vendorMail.view(own).ready) return { ...vendor, emailSettings: own, mailOwn: true };
  return { ...vendor, mailOwn: false };
}
// The staff who can email invoices (they make orders or record payments).
const canEmailInvoices = (u) => {
  const perms = getPermissionsForRoles(rolesOfUser(u));
  return hasPermission(perms, "inflow:order:create") || hasPermission(perms, "inflow:order:payment");
};
async function mailStaff(db) {
  const users = await db
    .collection(USERS)
    .find({ active: { $ne: false } }, { projection: { username: 1, email: 1, role: 1, roles: 1 } })
    .toArray();
  return users
    .filter((u) => u.username && canEmailInvoices(u))
    .map((u) => ({ username: String(u.username), user: mailUserKey(u.username), email: u.email || "" }))
    .sort((a, b) => a.user.localeCompare(b.user));
}
// ?user= of the three settings routes: "" = the vendor's default.
// { key } or { error }.
async function mailTargetUser(db, req, mustExist) {
  const key = mailUserKey(req.query && req.query.user);
  if (!key) return { key: "" };
  if (key.length > 120) return { error: "Bad user" };
  if (mustExist && !(await mailStaff(db)).some((u) => u.user === key)) {
    return { error: '"' + key + '" is not a user who can email invoices' };
  }
  return { key };
}
const mailCustomerOf = (db, order) => mailPartyOf(db, CUSTOMERS, order.customerId, order.customerName, { email: 1, contactName: 1, invoiceDetails: 1 });

// Why an order can't be emailed yet ("" when it can).
function mailNotReadyReason(order, vendor) {
  if (order && order.pendingApproval === true) return "This credit note is waiting for approval — it can't be emailed yet";
  const name = (vendor && vendor.name) || order.vendor || "";
  if (!name) return "This order has no company, so there is no account to send it from.";
  if (vendorMail.view(vendor && vendor.emailSettings).ready) return "";
  return '"' + name + '" has no email settings yet — set them on InFlow → Company.';
}

// The subject, message and file name the Email Invoice dialog starts with.
function invoiceEmailDraft(order, vendor, customer) {
  const m = vendorMail.view(vendor && vendor.emailSettings);
  const total = num(order.totalAmount);
  const paid = num(order.paidAmount);
  const credit = total < 0;
  const number = String(order.invoiceNumber || "").trim();
  // the email title carries the order's ref (custom number) after the
  // number: "ISO-10003-(PO 77)" (user 2026-12-31)
  const ref = String(order.customNumber || "").replace(/\s+/g, " ").trim();
  const titleNumber = ref ? number + "-(" + ref + ")" : number;
  const fromName = m.displayName || (vendor && vendor.name) || order.vendor || "";
  // the customer's contact person, when its invoice details name one
  const contact = String((customer && (customer.contactName || (customer.invoiceDetails && customer.invoiceDetails.contact))) || "").split(/\r?\n/)[0].trim();
  const greet = (contact && !/[0-9@]/.test(contact) ? contact : "") || order.customerName || (customer && customer.name) || "";
  const lines = [greet ? "Hi " + greet + "," : "Hi,", ""];
  if (credit) {
    lines.push("Please find attached credit note " + number + " for " + aud(total) + ".");
  } else {
    lines.push("Please find attached invoice " + number + " for " + aud(total) + ".");
    const balance = round2(total - paid);
    if (paid > 0 && balance > 0) lines.push(aud(paid) + " has been paid, so the balance due is " + aud(balance) + ".");
    else if (paid > 0) lines.push("It has been paid in full — thank you.");
  }
  lines.push("", "Kind regards,", fromName);
  return {
    subject: (credit ? "Credit Note " : "Invoice ") + titleNumber + (fromName ? " from " + fromName : ""),
    body: lines.join("\n"),
    fileName: (credit ? "CreditNote-" : "Invoice-") + (number || "invoice").replace(/[\\/:*?"<>|]+/g, "_") + ".pdf",
  };
}

// InFlow's own PDF of an order, from where the webhook keeps them.
async function fetchInvoicePdf(url) {
  const fail = (message) => Object.assign(new Error(message), { pdf: true });
  let u, base;
  try {
    u = new URL(url);
    base = new URL(INVOICE_BASE);
  } catch (e) {
    throw fail("This order's InFlow PDF has no usable address");
  }
  if (u.origin !== base.origin) throw fail("This order's PDF is not kept with the InFlow invoices, so it can't be attached");
  let r;
  try {
    r = await fetch(u, { redirect: "error", signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw fail("Could not get this order's InFlow PDF — try again in a moment");
  }
  if (!r.ok) throw fail("Could not get this order's InFlow PDF (the file store answered " + r.status + ")");
  if (Number(r.headers.get("content-length")) > MAX_INVOICE_PDF) throw fail("This order's InFlow PDF is too large to email");
  return Buffer.from(await r.arrayBuffer());
}

// PUT /inflow/vendors/:id/email → save its email settings. Body { displayName,
// email, host, port, sslMode: "explicit" | "implicit", username, password }.
// A blank password keeps the saved one (not when the server or username changed).
router.put("/vendors/:id/email", CREATE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const db = await connectToDatabase();
    const col = db.collection(VENDORS);
    const doc = await col.findOne({ _id: new ObjectId(req.params.id) }, { projection: { name: 1, emailSettings: 1, userEmailSettings: 1 } });
    if (!doc) return res.status(404).json({ success: false, message: "Company not found" });
    const target = await mailTargetUser(db, req, true);
    if (target.error) return res.status(400).json({ success: false, message: target.error });
    const current = target.key ? userMailOf(doc, target.key) : doc.emailSettings;
    const r = vendorMail.settingsFrom(req.body, current);
    if (r.error) return res.status(400).json({ success: false, message: r.error });
    const now = new Date();
    const settings = { ...r.settings, updatedAt: now, updatedBy: (req.user && req.user.username) || "" };
    if (target.key) {
      // one user's own mailbox for this vendor
      const list = userMailList(doc).filter((x) => x.user !== target.key).concat([{ user: target.key, ...settings }]);
      await col.updateOne({ _id: doc._id }, { $set: { userEmailSettings: list, listed: true, updatedAt: now } });
      return res.json({ success: true, user: target.key, mail: vendorMail.view(settings), userMails: userMailsView({ userEmailSettings: list }) });
    }
    await col.updateOne({ _id: doc._id }, { $set: { emailSettings: settings, listed: true, updatedAt: now } });
    return res.json({ success: true, user: "", mail: vendorMail.view(settings), userMails: userMailsView(doc) });
  } catch (e) {
    console.error("InFlow vendor email settings error:", e && e.message);
    return res.status(500).json({ success: false, message: "Failed to save the email settings" });
  }
});

// POST /inflow/vendors/:id/email/test → check the saved settings. Body {} signs
// in to the mail server and sends nothing; { to } sends a short test email.
// Answers 200 either way: { ok, message, mail } (the result is kept on the vendor).
router.post("/vendors/:id/email/test", CREATE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const db = await connectToDatabase();
    const col = db.collection(VENDORS);
    const doc = await col.findOne({ _id: new ObjectId(req.params.id) }, { projection: { name: 1, emailSettings: 1, userEmailSettings: 1 } });
    if (!doc) return res.status(404).json({ success: false, message: "Company not found" });
    const target = await mailTargetUser(db, req, false);
    if (target.error) return res.status(400).json({ success: false, message: target.error });
    const s = target.key ? userMailOf(doc, target.key) : doc.emailSettings;
    if (!vendorMail.view(s).ready) return res.status(400).json({ success: false, message: "Save the email settings first" });
    const to = vendorMail.addressList(req.body && req.body.to, 3);
    if (to.error) return res.status(400).json({ success: false, message: to.error });
    const sendTo = to.list.join(", ");
    const by = (req.user && req.user.username) || "";
    const now = new Date();
    let ok = true;
    let message = "";
    try {
      if (sendTo) {
        await vendorMail.send(
          s,
          {
            to: sendTo,
            subject: "Test email — " + (s.displayName || doc.name),
            text:
              "This is a test from the iMobile Dashboard.\n\n" +
              "It was sent with " + (target.key ? target.key + "'s own email settings for" : "the email settings of") + " the company \"" + doc.name + "\", so invoices of its orders can be emailed from " + s.email + ".\n\n" +
              "Nothing needs to be done with this message.",
          },
          doc.name,
        );
        message = "Test email sent to " + sendTo;
      } else {
        await vendorMail.verify(s);
        message = "Signed in to " + s.host + " as " + s.username;
      }
    } catch (e) {
      ok = false;
      message = vendorMail.errorMessage(e, s);
      console.warn("InFlow vendor email test failed:", JSON.stringify(doc.name), (e && e.code) || "", message);
    }
    const after = { ...s, testedAt: now, testOk: ok, testedBy: by, testError: ok ? "" : message };
    if (!ok) delete after.testedBy;
    if (target.key) {
      // the result is kept on that user's entry (read again: the check takes a while)
      const fresh = await col.findOne({ _id: doc._id }, { projection: { userEmailSettings: 1 } });
      const list = userMailList(fresh).map((x) => {
        if (x.user !== target.key) return x;
        const y = { ...x, testedAt: now, testOk: ok, testedBy: by };
        if (ok) delete y.testError;
        else y.testError = message;
        return y;
      });
      await col.updateOne({ _id: doc._id }, { $set: { userEmailSettings: list } });
      return res.json({ success: true, ok, sent: ok && !!sendTo, to: sendTo, message, user: target.key, mail: vendorMail.view(after), userMails: userMailsView({ userEmailSettings: list }) });
    }
    const set = { "emailSettings.testedAt": now, "emailSettings.testOk": ok, "emailSettings.testedBy": by };
    const update = ok
      ? { $set: set, $unset: { "emailSettings.testError": "" } }
      : { $set: { ...set, "emailSettings.testError": message } };
    await col.updateOne({ _id: doc._id }, update);
    return res.json({ success: true, ok, sent: ok && !!sendTo, to: sendTo, message, user: "", mail: vendorMail.view(after), userMails: userMailsView(doc) });
  } catch (e) {
    console.error("InFlow vendor email test error:", e && e.message);
    return res.status(500).json({ success: false, message: "Failed to check the email settings" });
  }
});

// GET /inflow/mail-users → the staff who can email invoices, for the Email
// settings dialog's "mailbox of" list.
router.get("/mail-users", CREATE, async (req, res) => {
  try {
    const db = await connectToDatabase();
    return res.json({ success: true, users: await mailStaff(db), me: mailUserKey(req.user && req.user.username) });
  } catch (e) {
    console.error("InFlow mail users error:", e && e.message);
    return res.status(500).json({ success: false, message: "Failed to load the users" });
  }
});

// DELETE /inflow/vendors/:id/email → remove its email settings (password included).
router.delete("/vendors/:id/email", CREATE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const db = await connectToDatabase();
    const target = await mailTargetUser(db, req, false);
    if (target.error) return res.status(400).json({ success: false, message: target.error });
    if (target.key) {
      // one user's own mailbox: they send from the vendor's default again
      const col = db.collection(VENDORS);
      const doc = await col.findOne({ _id: new ObjectId(req.params.id) }, { projection: { emailSettings: 1, userEmailSettings: 1 } });
      if (!doc) return res.status(404).json({ success: false, message: "Company not found" });
      const list = userMailList(doc).filter((x) => x.user !== target.key);
      await col.updateOne({ _id: doc._id }, { $set: { userEmailSettings: list, updatedAt: new Date() } });
      console.log("InFlow vendor email settings of user removed:", req.params.id, target.key, "by", (req.user && req.user.username) || "?");
      return res.json({ success: true, user: target.key, mail: vendorMail.view(null), userMails: userMailsView({ userEmailSettings: list }) });
    }
    const r = await db
      .collection(VENDORS)
      .updateOne({ _id: new ObjectId(req.params.id) }, { $unset: { emailSettings: "" }, $set: { updatedAt: new Date() } });
    if (!r.matchedCount) return res.status(404).json({ success: false, message: "Company not found" });
    console.log("InFlow vendor email settings removed:", req.params.id, "by", (req.user && req.user.username) || "?");
    const left = await db.collection(VENDORS).findOne({ _id: new ObjectId(req.params.id) }, { projection: { userEmailSettings: 1 } });
    return res.json({ success: true, user: "", mail: vendorMail.view(null), userMails: userMailsView(left) });
  } catch (e) {
    console.error("InFlow vendor email remove error:", e && e.message);
    return res.status(500).json({ success: false, message: "Failed to remove the email settings" });
  }
});

// GET /inflow/salesorders/:id/email → what the Email Invoice dialog starts
// with: the account it goes from, the customer's address, subject, message,
// the PDF's name and the emails already sent for this order.
router.get("/salesorders/:id/email", EMAIL_INVOICE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const db = await connectToDatabase();
    const order = await db
      .collection(ORDERS)
      .findOne({ _id: new ObjectId(req.params.id) }, { projection: { lineItems: 0, payments: 0 } });
    if (!order) return res.status(404).json({ success: false, message: "Not found" });
    const [vendor0, customer] = await Promise.all([mailVendorOf(db, order), mailCustomerOf(db, order)]);
    const vendor = vendorAsSender(vendor0, req);
    const m = vendorMail.view(vendor && vendor.emailSettings);
    const toOptions = customerEmails(customer);
    const to = toOptions.join(", ");
    return res.json({
      success: true,
      from: {
        vendor: (vendor && vendor.name) || order.vendor || "",
        displayName: m.displayName || (vendor && vendor.name) || order.vendor || "",
        email: m.email,
        ready: m.ready,
        // true = this user's own mailbox for the vendor, not the default
        own: !!(vendor && vendor.mailOwn),
        reason: mailNotReadyReason(order, vendor),
      },
      to,
      // every address on the customer's record: all picked to start with
      toOptions,
      customerHasEmail: !!to,
      ...invoiceEmailDraft(order, vendor, customer),
      source: order.invoiceUrl ? "inflow" : "generated",
      creditNote: num(order.totalAmount) < 0,
      log: (Array.isArray(order.emailLog) ? order.emailLog : []).slice(-5).reverse(),
    });
  } catch (e) {
    console.error("InFlow order email draft error:", e && e.message);
    return res.status(500).json({ success: false, message: "Failed to prepare the email" });
  }
});

// POST /inflow/salesorders/:id/email → email the invoice to the customer from
// its vendor's account. Body { to, cc, subject, body, pdfBase64 } — pdfBase64
// only for an order without an InFlow PDF (the browser's drawn invoice).
router.post("/salesorders/:id/email", EMAIL_INVOICE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const b = req.body || {};
    const to = vendorMail.addressList(b.to, 10);
    if (to.error) return res.status(400).json({ success: false, message: "To: " + to.error });
    if (!to.list.length) return res.status(400).json({ success: false, message: "Enter the customer's email address" });
    const cc = vendorMail.addressList(b.cc, 10);
    if (cc.error) return res.status(400).json({ success: false, message: "CC: " + cc.error });
    const subject = String(b.subject || "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);
    if (!subject) return res.status(400).json({ success: false, message: "The email needs a subject" });
    const text = String(b.body || "").slice(0, 10000);
    if (!text.trim()) return res.status(400).json({ success: false, message: "The email needs a message" });

    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const order = await db.collection(ORDERS).findOne({ _id }, { projection: { lineItems: 0, payments: 0, emailLog: 0 } });
    if (!order) return res.status(404).json({ success: false, message: "Not found" });
    const [vendor0, customer] = await Promise.all([mailVendorOf(db, order), mailCustomerOf(db, order)]);
    const vendor = vendorAsSender(vendor0, req);
    const reason = mailNotReadyReason(order, vendor);
    if (reason) return res.status(409).json({ success: false, message: reason });
    const settings = vendor.emailSettings;

    // the PDF: InFlow's own, else the one the browser drew
    let pdf;
    if (order.invoiceUrl) {
      try {
        pdf = await fetchInvoicePdf(withPdf({ invoiceUrl: order.invoiceUrl }).invoicePdfUrl);
      } catch (e) {
        if (!e || !e.pdf) throw e;
        return res.status(502).json({ success: false, message: e.message });
      }
    } else {
      const raw = String(b.pdfBase64 || "");
      const comma = raw.indexOf(",");
      const base64 = raw.startsWith("data:") && comma !== -1 ? raw.slice(comma + 1) : raw;
      if (!base64) return res.status(400).json({ success: false, message: "The invoice PDF is missing" });
      pdf = Buffer.from(base64, "base64");
    }
    if (pdf.length > MAX_INVOICE_PDF) return res.status(400).json({ success: false, message: "The invoice PDF is too large to email" });
    if (pdf.subarray(0, 5).toString("latin1") !== "%PDF-") {
      return res.status(400).json({ success: false, message: "The invoice file is not a PDF" });
    }

    const fileName = invoiceEmailDraft(order, vendor, customer).fileName;
    let info;
    try {
      info = await vendorMail.send(
        settings,
        {
          to: to.list.join(", "),
          cc: cc.list.length ? cc.list.join(", ") : undefined,
          subject,
          text,
          attachments: [{ filename: fileName, content: pdf, contentType: "application/pdf" }],
        },
        vendor.name,
      );
    } catch (e) {
      const message = vendorMail.errorMessage(e, settings);
      console.warn("InFlow invoice email failed:", order.invoiceNumber, (e && e.code) || "", message);
      return res.status(502).json({ success: false, message: "The email was not sent — " + message });
    }

    const entry = {
      at: new Date(),
      by: (req.user && req.user.username) || "",
      from: settings.email,
      to: to.list.join(", "),
      cc: cc.list.join(", "),
      subject,
      fileName,
      messageId: (info && info.messageId) || "",
    };
    await db.collection(ORDERS).updateOne(
      { _id },
      { $push: { emailLog: { $each: [entry], $slice: -50 } }, $set: { emailedAt: entry.at, emailedTo: entry.to } },
    );
    return res.json({ success: true, sent: entry });
  } catch (e) {
    console.error("InFlow invoice email error:", e && e.message);
    return res.status(500).json({ success: false, message: "Failed to email the invoice" });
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
// A credit note waiting for approval is not money yet: out of the sums, and
// not on the customer's own statement (portal: true) until it is approved.
async function buildStatement(db, name, opts = {}) {
  const orders = await db
    .collection(ORDERS)
    .aggregate([
      { $match: { customerName: name, ...(opts.portal ? { pendingApproval: { $ne: true } } : {}) } },
      { $addFields: DERIVED },
      { $sort: { invoiceDate: -1, _id: -1 } },
      { $project: { payments: 0, lineItems: 0, emailLog: 0, emailedAt: 0, emailedTo: 0 } },
    ])
    .toArray();
  if (opts.portal) for (const o of orders) for (const k of HIDDEN_FROM_CUSTOMER) delete o[k];
  orders.forEach(withPdf);
  // Dispatch progress per order, so Order History can show it alongside
  // the payment status.
  await attachDispatchState(db, orders);
  let invoiced = 0, credits = 0, paid = 0, totalAmount = 0;
  orders.forEach((o) => {
    if (o.pendingApproval === true) return;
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
    const { orders, summary } = await buildStatement(db, name, { portal: true });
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

// A NAMED customer's payments, for the Customer page's Payment Detail tab
// (2026-12-29): one row per payment recorded on its orders — cash, or a
// credit note applied — newest first, and the credit it can still use: each
// credit note's unapplied part plus any overpaid invoice, which is what the
// list's Available Credit adds up.
router.get("/customers/:name/payments", VIEW_CUSTOMERS, async (req, res) => {
  try {
    const name = String(req.params.name || "").trim();
    if (!name) return res.status(400).json({ success: false, message: "Customer required" });
    const db = await connectToDatabase();
    const orders = await db
      .collection(ORDERS)
      .find(
        { customerName: name },
        { projection: { invoiceNumber: 1, vendor: 1, invoiceDate: 1, invoiceDateRaw: 1, totalAmount: 1, paidAmount: 1, payments: 1, pendingApproval: 1 } },
      )
      .toArray();
    const payments = [];
    const credits = [];
    let cash = 0, creditApplied = 0, availableCredit = 0;
    for (const o of orders) {
      for (const p of Array.isArray(o.payments) ? o.payments : []) {
        if (!p) continue;
        const amount = num(p.amount);
        const isCredit = p.method === "credit";
        if (isCredit) creditApplied += amount;
        else cash += amount;
        payments.push({
          _id: p._id,
          orderId: o._id,
          invoiceNumber: o.invoiceNumber || "",
          vendor: o.vendor || "",
          date: p.date || p.recordedAt || null,
          amount,
          method: isCredit ? "credit" : "cash",
          creditNoteNumber: isCredit ? p.creditNoteNumber || "" : "",
          note: p.note || "",
          recordedBy: p.recordedBy || "",
          recordedAt: p.recordedAt || null,
        });
      }
      const total = num(o.totalAmount);
      const left = round2(num(o.paidAmount) - total);
      // a credit note waiting for approval is not credit to use yet
      if (left > 0 && o.pendingApproval !== true) {
        availableCredit += left;
        credits.push({
          orderId: o._id,
          invoiceNumber: o.invoiceNumber || "",
          invoiceDate: o.invoiceDate || null,
          invoiceDateRaw: o.invoiceDateRaw || null,
          isCreditNote: total < 0,
          totalAmount: total,
          used: total < 0 ? round2(-total - left) : 0,
          available: left,
        });
      }
    }
    const time = (d) => (d ? new Date(d).getTime() || 0 : 0);
    payments.sort((a, b) => time(b.date) - time(a.date) || time(b.recordedAt) - time(a.recordedAt));
    credits.sort((a, b) => time(b.invoiceDate) - time(a.invoiceDate));
    return res.json({
      success: true,
      customerName: name,
      summary: {
        count: payments.length,
        cash: round2(cash),
        creditApplied: round2(creditApplied),
        availableCredit: round2(availableCredit),
      },
      payments,
      credits,
    });
  } catch (e) {
    console.error("InFlow customer payments error:", e);
    return res.status(500).json({ success: false, message: "Failed to load payments" });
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
        { $match: { _id: new ObjectId(req.params.id), customerName: name, pendingApproval: { $ne: true } } },
        { $addFields: DERIVED },
        { $project: { payments: 0, emailLog: 0, emailedAt: 0, emailedTo: 0, lineEdits: 0, remarkAt: 0, remarkBy: 0, paymentTermAt: 0, paymentTermBy: 0 } },
      ])
      .toArray();
    if (!order) return res.status(404).json({ success: false, message: "Not found" });
    // the remark prints on its PDF (an older credit note keeps it as creditReason)
    order.remark = order.remark || order.creditReason || "";
    delete order.creditReason;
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
    // one sales order's record: the order window's Dispatch tab (2026-12-31)
    if (req.query.orderId != null && req.query.orderId !== "") {
      if (!ObjectId.isValid(String(req.query.orderId))) return res.status(400).json({ success: false, message: "Bad id" });
      match.linkedOrderId = new ObjectId(String(req.query.orderId));
    }
    const search = String(req.query.search || "").trim();
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      match.$or = [
        { invoiceNumber: rx },
        { linkedInvoiceNumber: rx },
        { linkedCustomNumber: rx },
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
    if (ordered > 0 && !items.some((li) => li && !li.removed && num(li.quantity) > num(li.dispatchedQty))) {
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
      .findOne({ _id }, { projection: { lineItems: 1, linkedOrderId: 1 } });
    if (!doc) return res.status(404).json({ success: false, message: "Not found" });
    if (!Array.isArray(doc.lineItems) || lineIndex >= doc.lineItems.length) {
      return res.status(400).json({ success: false, message: "Line item not found" });
    }

    const now = new Date();
    await db.collection(DISPATCH_UPLOADS).updateOne(
      { _id },
      { $set: { [`lineItems.${lineIndex}.imbSku`]: sku, updatedAt: now } },
    );
    // the same line of its sales order keeps the same SKU (2026-12-30)
    const lineId = doc.lineItems[lineIndex] && doc.lineItems[lineIndex].lineId;
    if (lineId && doc.linkedOrderId) {
      await db.collection(ORDERS).updateOne(
        { _id: doc.linkedOrderId, "lineItems.lineId": lineId },
        { $set: { "lineItems.$.imbSku": sku, updatedAt: now } },
      );
    }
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

// tests: a stand-in, so no test ever reaches Zoho (router.__setDispatchAdjust)
let dispatchAdjust = createDispatchAdjustment;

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
      .findOne({ _id }, { projection: { lineItems: 1, dispatchBatches: 1, invoiceNumber: 1, closed: 1, updatedAt: 1 } });
    if (!doc) return res.status(404).json({ success: false, message: "Not found" });
    if (doc.closed) return res.status(400).json({ success: false, message: CLOSED_MSG });
    const items = Array.isArray(doc.lineItems) ? doc.lineItems : [];

    const now = new Date();
    const set = { updatedAt: now };
    const batchLines = [];
    for (const [idx, qty] of qtyByIndex) {
      const li = items[idx];
      if (!li || li.removed) {
        return res.status(400).json({ success: false, message: `Line ${idx + 1} is not on the order any more — reopen the record` });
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

    // Only on the record as it was read (2026-12-30): a PDA pick or an order
    // edit that landed in between has changed the counts this was built on.
    const saved = await db
      .collection(coll)
      .updateOne({ _id, updatedAt: doc.updatedAt == null ? null : doc.updatedAt }, { $set: set, $push: { dispatchBatches: batch } });
    if (!saved.matchedCount) {
      return res.status(409).json({ success: false, message: RECORD_CHANGED_MSG });
    }

    // Deduct the dispatched units from Zoho Inventory. Done AFTER the batch
    // is safely stored so a Zoho failure can't lose the warehouse's work —
    // the outcome is written back onto the batch either way.
    const adj = await dispatchAdjust(doc, batch);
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

// ── POST /inflow/salesorders/:id/mark-dispatched ────────────────────
// Mark the whole order as dispatched by hand (user 2026-12-31): everything
// still left on its dispatch record goes out as ONE batch, and NO stock
// leaves Zoho. For orders the warehouse has nothing to pick for — repair
// services — and for any other order when needed. The batch is marked
// `manual`; it can be edited or removed in Order Dispatch like a scanned one.
const NO_STOCK_NOTE = "Marked as dispatched by hand — no stock deducted";
router.post("/salesorders/:id/mark-dispatched", CREATE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const order = await db.collection(ORDERS).findOne({ _id }, { projection: { invoiceNumber: 1, isCreditNote: 1, totalAmount: 1, source: 1, lineItems: 1, manualDispatches: 1, updatedAt: 1 } });
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });
    if (order.isCreditNote || num(order.totalAmount) < 0) {
      return res.status(400).json({ success: false, message: "A credit note has nothing to dispatch" });
    }
    const rec = await db
      .collection(DISPATCH_UPLOADS)
      .findOne({ linkedOrderId: _id }, { projection: { lineItems: 1, dispatchBatches: 1, closed: 1, updatedAt: 1 } });
    // An order on the pick path (no dispatch record, 2026-12-31): what is
    // left is kept on the order itself, beside its picks.
    if (!rec && isPickPathOrder(order)) {
      const openPick = await openPickOf(db, _id);
      if (openPick) {
        return res.status(409).json({
          success: false,
          message: `${openPick.picker || "Someone"} has an unfinished pick of this order on the PDA — it must be submitted or discarded first`,
        });
      }
      const counts = pickPathCounts(order, order.lineItems || [], (await pickCountsOf(db, [_id])).get(String(_id)));
      const left = [];
      let patched = false;
      const items = (order.lineItems || []).map((li, i) => {
        if (!li) return li;
        // an older line without its id gets one, so the mark can name it
        const line = li.lineId ? li : ((patched = true), { ...li, lineId: newLineId() });
        const q = num(li.quantity) - counts[i];
        if (q > 0) left.push({ lineId: line.lineId, imbSku: li.imbSku || "", sku: li.sku || "", description: li.description || "", qty: q });
        return line;
      });
      if (!left.length) return res.status(400).json({ success: false, message: "Everything on this order is already dispatched" });
      const entry = {
        n: (order.manualDispatches || []).length + 1,
        at: new Date(),
        by: (req.user && (req.user.username || req.user.email)) || null,
        units: left.reduce((s, l) => s + l.qty, 0),
        lines: left,
        note: NO_STOCK_NOTE,
      };
      // updatedAt stays: the order's lines and money are as they were
      const w = await db.collection(ORDERS).updateOne(
        { _id, updatedAt: order.updatedAt == null ? null : order.updatedAt, [`manualDispatches.${entry.n - 1}`]: { $exists: false } },
        { $push: { manualDispatches: entry }, ...(patched ? { $set: { lineItems: items } } : {}) },
      );
      if (!w.matchedCount) return res.status(409).json({ success: false, message: "The order changed meanwhile — reopen it and try again" });
      return res.json({ success: true, dispatchId: null, units: entry.units, lines: left.length, onOrder: true });
    }
    if (!rec) {
      return res.status(400).json({ success: false, message: "This order has no dispatch record yet — create it on the Dispatch tab first" });
    }
    if (rec.closed) return res.status(400).json({ success: false, message: CLOSED_MSG });
    const open = await openPickOf(db, _id);
    if (open) {
      return res.status(409).json({
        success: false,
        message: `${open.picker || "Someone"} has an unfinished pick of this order on the PDA — it must be submitted or discarded first`,
      });
    }
    const now = new Date();
    const set = { updatedAt: now };
    const lines = [];
    (Array.isArray(rec.lineItems) ? rec.lineItems : []).forEach((li, idx) => {
      if (!li || li.removed) return;
      const left = num(li.quantity) - num(li.dispatchedQty);
      if (!(left > 0)) return;
      set[`lineItems.${idx}.dispatchedQty`] = num(li.quantity);
      set[`lineItems.${idx}.dispatchedAt`] = now;
      lines.push({ lineIndex: idx, imbSku: li.imbSku || "", sku: li.sku || "", description: li.description || "", qty: left });
    });
    if (!lines.length) return res.status(400).json({ success: false, message: "Everything on this order is already dispatched" });
    const batch = {
      batchNo: (Array.isArray(rec.dispatchBatches) ? rec.dispatchBatches.reduce((m, b) => Math.max(m, Number(b && b.batchNo) || 0), 0) : 0) + 1,
      at: now,
      by: actorOf(req),
      tracking: "",
      units: lines.reduce((s, l) => s + l.qty, 0),
      lines,
      manual: true,
      inventoryAdjustmentNote: NO_STOCK_NOTE,
    };
    const saved = await db
      .collection(DISPATCH_UPLOADS)
      .updateOne({ _id: rec._id, updatedAt: rec.updatedAt == null ? null : rec.updatedAt }, { $set: set, $push: { dispatchBatches: batch } });
    if (!saved.matchedCount) return res.status(409).json({ success: false, message: RECORD_CHANGED_MSG });
    return res.json({ success: true, dispatchId: rec._id, batchNo: batch.batchNo, units: batch.units, lines: lines.length });
  } catch (e) {
    console.error("InFlow mark dispatched error:", e);
    return res.status(500).json({ success: false, message: "Failed to mark the order as dispatched" });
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
      .findOne({ _id }, { projection: { lineItems: 1, dispatchBatches: 1, updatedAt: 1 } });
    if (!doc) return res.status(404).json({ success: false, message: "Not found" });
    const batches = Array.isArray(doc.dispatchBatches) ? doc.dispatchBatches : [];
    const bIdx = batches.findIndex((b) => b && Number(b.batchNo) === batchNo);
    if (bIdx === -1) {
      return res.status(404).json({ success: false, message: "Batch not found" });
    }
    const batch = batches[bIdx];
    // A batch a PDA pick made (2026-12-30) holds what that pick counted, and
    // its stock left Zoho with the pick: its quantities change by picking
    // again. Its tracking number is still set here.
    if (batch.pick && qtyByIndex.size) {
      return res.status(400).json({
        success: false,
        message: "This batch was made by a pick on the PDA — correct it with Pick again (Picking page or Pick Records)",
      });
    }
    const guard = { _id, updatedAt: doc.updatedAt == null ? null : doc.updatedAt };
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
      const w = await db.collection(coll).updateOne(guard, { $set: set });
      if (!w.matchedCount) return res.status(409).json({ success: false, message: RECORD_CHANGED_MSG });
    } else {
      // Every line zeroed — the batch itself goes away. Two steps because
      // $pull can't run alongside a positional $set on the same array.
      const w = await db.collection(coll).updateOne(guard, { $set: set });
      if (!w.matchedCount) return res.status(409).json({ success: false, message: RECORD_CHANGED_MSG });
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

    // read-only here: the lines taken off the order since are left out
    const items = liveLines(rec.lineItems);
    rec.lineItems = items;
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

// ── GET /inflow/salesorders/:id/pick-sheet ──────────────────────────
// What the printed pick sheet of an order shows (2026-12-30, the Print
// action on Sales Orders): the lines of its dispatch record still on the
// order, each with what is ordered / already dispatched / left to pick and
// its shelf location from the stock register, in shelf order. No prices.
// The sheet's barcode is the order number: scanned on the Picking page
// (InFlow) it opens this order there.
// ── GET /inflow/salesorders/:id/picks ───────────────────────────────
// The PDA pick records of one order and what was marked as dispatched by
// hand — the order window's Dispatch tab for an order without a dispatch
// record (2026-12-31).
router.get("/salesorders/:id/picks", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const order = await db.collection(ORDERS).findOne({ _id }, { projection: { invoiceNumber: 1, manualDispatches: 1 } });
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });
    const recs = await db
      .collection("imb_pick_records")
      .find({ source: "inflow", orderId: String(_id), status: { $ne: "discarded" } })
      .sort({ startedAt: 1 })
      .toArray();
    const picks = recs.map((p) => {
      const z = p.zohoAdjustment || null;
      return {
        _id: p._id,
        status: p.status,
        picker: p.picker || "",
        startedAt: p.startedAt || null,
        submittedAt: p.submittedAt || null,
        durationSec: p.durationSec || 0,
        submits: Array.isArray(p.submits) ? p.submits.length : p.submittedAt ? 1 : 0,
        totals: p.totals || {},
        lines: (p.lines || []).map((l) => ({
          sku: l.sku || "", name: l.name || "", location: l.location || "", extra: !!l.extra,
          ordered: l.extra ? null : num(l.ordered), picked: num(l.picked), short: num(l.short), over: num(l.over), reason: l.reason || "",
        })),
        zoho: z
          ? { status: z.status || "", id: z.id || "", error: z.error || "", message: z.message || "", at: z.at || null,
              deducted: (z.lines || []).reduce((s, l) => s + num(l.qty), 0),
              skipped: (z.skipped || []).map((s) => ({ sku: s.sku || "", name: s.name || "", qty: num(s.qty), why: s.why || "" })) }
          : null,
      };
    });
    return res.json({ success: true, picks, manual: order.manualDispatches || [] });
  } catch (e) {
    console.error("InFlow order picks error:", e);
    return res.status(500).json({ success: false, message: "Failed to load the picks" });
  }
});

router.get("/salesorders/:id/pick-sheet", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const order = await db
      .collection(ORDERS)
      .findOne({ _id }, { projection: { invoiceNumber: 1, customNumber: 1, customerName: 1, invoiceDate: 1, invoiceDateRaw: 1, source: 1, isCreditNote: 1, totalAmount: 1, lineItems: 1, manualDispatches: 1 } });
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });
    let rec = await db.collection(DISPATCH_UPLOADS).findOne({ linkedOrderId: _id });
    if (!rec && isPickPathOrder(order)) {
      // the pick path: the order's own lines, less what is already out
      const counts = pickPathCounts(order, order.lineItems || [], (await pickCountsOf(db, [_id])).get(String(_id)));
      rec = { _id: "", fromOrder: true, lineItems: (order.lineItems || []).map((li, i) => (li ? { ...li, dispatchedQty: counts[i] } : li)) };
    }
    if (!rec) {
      return res.status(400).json({ success: false, message: "This order has no dispatch record yet — create it on the order's Dispatch tab first" });
    }
    const items = Array.isArray(rec.lineItems) ? rec.lineItems : [];
    const skus = [...new Set(items.filter((li) => li && !li.removed).map((li) => String(li.imbSku || "").trim()).filter(Boolean))];
    const reg = skus.length
      ? await db
          .collection(STOCK_ITEMS)
          .find({ sku: { $in: skus } }, { projection: { sku: 1, location: 1 }, collation: { locale: "en", strength: 2 } })
          .toArray()
      : [];
    const locOf = new Map(reg.map((r) => [String(r.sku).toUpperCase(), String(r.location == null ? "" : r.location).replace(/\s+/g, " ").trim()]));
    const lines = [];
    items.forEach((li, idx) => {
      if (!li || li.removed) return;
      const ordered = Math.max(0, num(li.quantity));
      const dispatched = Math.max(0, num(li.dispatchedQty));
      const location = locOf.get(String(li.imbSku || "").trim().toUpperCase()) || "";
      lines.push({
        lineIndex: idx,
        sku: li.imbSku || "",
        barcode: li.sku || "",
        description: li.description || "",
        ordered,
        dispatched,
        toPick: Math.max(0, ordered - dispatched),
        location,
        bin: binOf(location),
        order: idx,
      });
    });
    sortByShelf(lines);
    lines.forEach((l) => { delete l.order; });
    const sum = (f) => lines.reduce((s, l) => s + l[f], 0);
    return res.json({
      success: true,
      sheet: {
        orderId: String(order._id),
        // the barcode on the sheet: the order's system number
        invoiceNumber: order.invoiceNumber,
        customNumber: order.customNumber || "",
        customerName: order.customerName || rec.customerName || "",
        orderDate: order.invoiceDate || null,
        orderDateRaw: order.invoiceDateRaw || "",
        dispatchId: rec._id ? String(rec._id) : "",
        // only a record made from its order is picked on the PDA into batches
        fromOrder: rec.fromOrder === true,
        closed: !!rec.closed,
        lines,
        totals: { lines: lines.length, ordered: sum("ordered"), dispatched: sum("dispatched"), toPick: sum("toPick") },
      },
    });
  } catch (e) {
    console.error("InFlow pick sheet error:", e);
    return res.status(500).json({ success: false, message: "Failed to load the pick sheet" });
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
      match.$or = [{ invoiceNumber: rx }, { linkedInvoiceNumber: rx }, { linkedCustomNumber: rx }, { "lineItems.imbSku": rx }, { "lineItems.sku": rx }];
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
// Create the dispatch record of a sales order (Sales Orders → Dispatch →
// Create, for an order that has none — one from the office InFlow; an
// order made with New Order gets its record by itself). Body: { orderId,
// invoiceNumber, rows: [{ barcode?, sku?, description, quantity }] } where
// sku is the real iMobile warehouse SKU. SKU is OPTIONAL — a row with only
// a barcode creates an unmapped line (auto-filled from an existing mapping
// when one is known) plus a PENDING SKU Mapping entry; staff map it later
// on the SKU Mapping page or in the dispatch dialog. Since 2026-12-30 a
// record is always made FROM an order (orderId is required, one per order).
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

    // The sales order this record is for (2026-12-30): every dispatch record
    // comes from an order — there is no record on its own any more.
    const rawOrderId = req.body && req.body.orderId;
    if (!rawOrderId) {
      return res.status(400).json({
        success: false,
        message: "Create the sales order first — a dispatch record is made from its order",
      });
    }
    if (!ObjectId.isValid(rawOrderId)) {
      return res.status(400).json({ success: false, message: "Bad order id" });
    }
    const order = await db
      .collection(ORDERS)
      .findOne(
        { _id: new ObjectId(rawOrderId) },
        { projection: { invoiceNumber: 1, customNumber: 1, customerName: 1, customerId: 1, lineItems: 1 } },
      );
    if (!order) {
      return res.status(404).json({ success: false, message: "Sales order not found" });
    }
    const had = await db
      .collection(DISPATCH_UPLOADS)
      .findOne({ linkedOrderId: order._id }, { projection: { _id: 1 } });
    if (had) {
      return res.status(409).json({
        success: false,
        message: `Order ${order.invoiceNumber || ""} already has a dispatch record`,
      });
    }
    const by = (req.user && req.user.username) || null;
    const linked = {
      linkedOrderId: order._id,
      linkedInvoiceNumber: order.invoiceNumber || null,
      linkedCustomNumber: order.customNumber || null,
      linkedAt: now,
      linkedBy: by,
    };
    // Rows that are the order's own lines, in its order (what Sales Orders →
    // Create sends): each takes its order line's id, so the record can
    // follow the order when its lines are changed later.
    const own = (order.lineItems || []).filter((li) => li && num(li.quantity) > 0);
    if (
      own.length === lineItems.length &&
      own.every((li, i) => li.lineId && String(li.sku || "").trim() === lineItems[i].sku && num(li.quantity) === lineItems[i].quantity)
    ) {
      lineItems.forEach((li, i) => { li.lineId = own[i].lineId; });
    }

    // An explicitly picked customer wins; otherwise the order's customer —
    // it is what puts the record on that customer's portal view.
    let customer = { customerId: order.customerId || null, customerName: order.customerName || null };
    const rawCustomerName = String((req.body && req.body.customerName) || "").trim();
    if (rawCustomerName) {
      const cust = await db
        .collection(CUSTOMERS)
        .findOne({ nameLower: rawCustomerName.toLowerCase() });
      if (!cust) {
        return res.status(404).json({ success: false, message: "Customer not found" });
      }
      customer = { customerId: cust._id, customerName: cust.name };
    }

    // Oscar Mobile's faulty-item labels carry a return code of the form
    // SS-<prefix>-<barcode>; the prefix (typically a date like 310826) is
    // typed at upload time and stored on the record for label printing.
    const faultyCodePrefix =
      String((req.body && req.body.faultyCodePrefix) || "").trim() || null;

    const doc = {
      invoiceNumber,
      source: "upload",
      fromOrder: true,
      lineItems,
      ...linked,
      ...customer,
      faultyCodePrefix,
      createdAt: now,
      createdBy: by,
      updatedAt: now,
    };
    const r = await db.collection(DISPATCH_UPLOADS).insertOne(doc);
    const fed = await feedSkuMap(db, lineItems, by, now);

    return res.json({
      success: true,
      id: r.insertedId,
      lines: lineItems.length,
      unmappedLines: lineItems.filter((li) => !li.imbSku).length,
      skipped,
      mappingsSaved: fed.mappingsSaved,
      pendingSaved: fed.pendingSaved,
      linkedInvoiceNumber: linked.linkedInvoiceNumber,
      customerName: customer.customerName,
    });
  } catch (e) {
    // the one-record-per-order index: someone made it at the same moment
    if (e && e.code === 11000) {
      return res.status(409).json({ success: false, message: "That order already has a dispatch record" });
    }
    console.error("InFlow dispatch upload error:", e);
    return res.status(500).json({ success: false, message: "Failed to create dispatch record" });
  }
});

// ── POST /inflow/dispatch/manual/:id/order ──────────────────────────
// An OLD record without a sales order (made before 2026-12-30) gets one: an
// order with the record's lines at price 0, for the admin to price with
// Edit order. Body: { customerName?, vendor, customNumber? } — the customer
// defaults to the record's. The order gets the next ISO- number like any
// order (2026-12-30); the record's title becomes its custom number unless
// another (or none: "") is given.
router.post("/dispatch/manual/:id/order", CREATE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const b = req.body || {};
    const db = await connectToDatabase();
    await ensureOrderIndexes(db);
    const _id = new ObjectId(req.params.id);
    const rec = await db.collection(DISPATCH_UPLOADS).findOne({ _id });
    if (!rec) return res.status(404).json({ success: false, message: "Dispatch record not found" });
    if (rec.linkedOrderId) {
      return res.status(409).json({
        success: false,
        message: `This record already belongs to order ${rec.linkedInvoiceNumber || ""}`.trim(),
      });
    }
    const customerName = String(b.customerName || rec.customerName || "").trim();
    if (!customerName) return res.status(400).json({ success: false, message: "Customer is required" });
    const vendorName = canonicalVendor(b.vendor);
    if (!vendorName) return res.status(400).json({ success: false, message: "Company is required" });

    const ids = {};
    const lineItems = [];
    (rec.lineItems || []).forEach((li, j) => {
      if (!li || li.removed || !(num(li.quantity) > 0)) return;
      const lineId = li.lineId || newLineId();
      if (li.lineId !== lineId) ids[`lineItems.${j}.lineId`] = lineId;
      const line = {
        lineId,
        sku: String(li.sku || "").trim(),
        description: String(li.description || "").trim(),
        quantity: num(li.quantity),
        unitPrice: 0,
        subTotal: 0,
      };
      if (String(li.imbSku || "").trim()) line.imbSku = String(li.imbSku).trim();
      lineItems.push(line);
    });
    if (!lineItems.length) return res.status(400).json({ success: false, message: "This record has no lines" });

    // the next ISO- number; the record's title (what staff know it by) is
    // kept as the order's custom number — a page from before the change may
    // still send its typed number as invoiceNumber: that is the custom one too
    const autoNumber = true;
    let invoiceNumber = "";
    const title = String(rec.invoiceNumber || "").trim();
    const customNumber = cleanCustomNo(
      b.customNumber != null ? b.customNumber : String(b.invoiceNumber || "").trim() || title,
    );

    const now = new Date();
    const by = actorOf(req);
    const customerId = await upsertNamed(db, CUSTOMERS, customerName, now);
    const vendorId = await upsertNamed(db, VENDORS, vendorName, now);
    invoiceNumber = await takeNumber(db);
    const doc = {
      invoiceNumber,
      ...(customNumber ? { customNumber } : {}),
      vendor: vendorName,
      vendorId,
      customerName,
      customerId,
      invoiceDate: new Date(now.getFullYear(), now.getMonth(), now.getDate()),
      invoiceDateRaw: null,
      invoiceUrl: null,
      subtotal: 0,
      tax: 0,
      totalAmount: 0,
      isCreditNote: false,
      lineItems,
      paidAmount: 0,
      payments: [],
      source: "upload",
      fromDispatchId: rec._id,
      createdBy: by,
      createdAt: now,
      updatedAt: now,
    };
    let r = null;
    for (let attempt = 0; !r; attempt++) {
      try {
        r = await db.collection(ORDERS).insertOne(doc);
      } catch (e) {
        if (!e || e.code !== 11000) throw e;
        if (attempt >= 5) {
          return res.status(409).json({ success: false, message: `Order ${doc.invoiceNumber} already exists` });
        }
        delete doc._id;
        doc.invoiceNumber = invoiceNumber = await takeNumber(db);
      }
    }
    await db.collection(DISPATCH_UPLOADS).updateOne(
      { _id },
      {
        $set: {
          ...ids,
          fromOrder: true,
          linkedOrderId: r.insertedId,
          linkedInvoiceNumber: invoiceNumber,
          linkedCustomNumber: customNumber || null,
          linkedAt: now,
          linkedBy: by,
          customerId,
          customerName,
          updatedAt: now,
        },
      },
    );
    return res.json({ success: true, id: r.insertedId, invoiceNumber, autoNumber, customNumber, lines: lineItems.length });
  } catch (e) {
    console.error("InFlow dispatch → order error:", e);
    return res.status(500).json({ success: false, message: "Failed to create the sales order" });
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
      .findOne({ _id }, { projection: { _id: 1, fromOrder: 1 } });
    if (!upload) return res.status(404).json({ success: false, message: "Upload record not found" });
    // made from its order (2026-12-30): it is that order's record for good
    if (upload.fromOrder) {
      return res.status(400).json({
        success: false,
        message: "This dispatch record was made from its sales order — it can't be linked to another one or unlinked",
      });
    }

    const now = new Date();
    const rawOrderId = req.body && req.body.orderId;
    if (rawOrderId == null || rawOrderId === "") {
      await db.collection(DISPATCH_UPLOADS).updateOne(
        { _id },
        {
          $set: {
            linkedOrderId: null,
            linkedInvoiceNumber: null,
            linkedCustomNumber: null,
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
        { projection: { invoiceNumber: 1, customNumber: 1, customerName: 1, customerId: 1 } },
      );
    if (!order) return res.status(404).json({ success: false, message: "Sales order not found" });
    // an order has ONE dispatch record (2026-12-30): its batches, picks and
    // the order's Dispatch tab all read that one
    const other = await db
      .collection(DISPATCH_UPLOADS)
      .findOne({ linkedOrderId: order._id, _id: { $ne: _id } }, { projection: { invoiceNumber: 1 } });
    if (other) {
      return res.status(409).json({
        success: false,
        message: `Order ${order.invoiceNumber || ""} already has a dispatch record (${other.invoiceNumber || "untitled"}) — an order has only one`,
      });
    }

    await db.collection(DISPATCH_UPLOADS).updateOne(
      { _id },
      {
        $set: {
          linkedOrderId: order._id,
          linkedInvoiceNumber: order.invoiceNumber || null,
          linkedCustomNumber: order.customNumber || null,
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
    if (e && e.code === 11000) {
      return res.status(409).json({ success: false, message: "That order already has a dispatch record — an order has only one" });
    }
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
      const items = liveLines(rec.lineItems);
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
    const _id = new ObjectId(req.params.id);
    // A record the PDA picks into (2026-12-30) stays: its batches are what a
    // pick dispatched (the Zoho stock left with that pick), and a pick of
    // the order — open or submitted — writes to it.
    const doc = await db.collection(DISPATCH_UPLOADS).findOne({ _id }, { projection: { dispatchBatches: 1, invoiceNumber: 1 } });
    if (!doc) return res.status(404).json({ success: false, message: "Not found" });
    const picked = (doc.dispatchBatches || []).some((b) => b && b.pick)
      || !!(await db.collection(PICKS).findOne({ dispatchId: String(_id), status: { $ne: "discarded" } }, { projection: { _id: 1 } }));
    if (picked) {
      return res.status(400).json({ success: false, message: `${doc.invoiceNumber || "This record"} has a pick from the PDA — it can't be deleted (close it instead)` });
    }
    const r = await db
      .collection(DISPATCH_UPLOADS)
      .deleteOne({ _id });
    if (r.deletedCount === 0) {
      return res.status(404).json({ success: false, message: "Not found" });
    }
    return res.json({ success: true });
  } catch (e) {
    console.error("InFlow dispatch delete error:", e);
    return res.status(500).json({ success: false, message: "Failed to delete dispatch record" });
  }
});

// ═════════════════════════════════════════════════════════════════════
// Credit notes — their own module (user ask 2026-12-30)
// ═════════════════════════════════════════════════════════════════════
// A credit note stays what it always was: a document of inflow_salesorders
// with a negative total (as the office InFlow sends them — each line a
// negative quantity at its price). So Apply Credit, the statements, the
// customer balances and the invoice PDF read it exactly as before. What is
// new: its own list (Sales Orders no longer shows them), its own numbers
// (ICN-10001 …) and making one in the dashboard — where a line the customer
// never ordered gets a warning label (kept on the line as neverOrdered).
//
// Making or deleting one is a money decision: it needs the payment
// permission (inflow:order:payment), like Apply Credit.
//
// Approval (user 2026-12-30): one made in the dashboard starts as Pending
// (pendingApproval: true) and gives no credit until it is approved — not in
// Apply Credit, not in a customer's Available Credit or balance, not on the
// customer's own statement, and it can't be emailed. Approving
// (inflow:credit:approve) takes the mark off and stamps approvedAt / By. A
// credit note without the mark is an approved one: every one that came from
// the office InFlow, and all made before this.

const CREDIT_DELETED = CREDIT_SERIES.also;
const GST_RATE = 0.1;

const normKey = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().toLowerCase();

// What a credit note's money says: the credit it gives, what was applied to
// orders (applying lowers paidAmount) and what is left.
function creditFigures(o) {
  const creditAmount = round2(-num(o.totalAmount));
  // waiting for approval: none of it can be used yet
  if (o.pendingApproval === true) return { creditAmount, applied: 0, available: 0, state: "pending" };
  const available = Math.max(0, round2(num(o.paidAmount) - num(o.totalAmount)));
  const applied = Math.max(0, round2(creditAmount - available));
  const state = available <= 0.005 ? "used" : applied > 0.005 ? "partial" : "open";
  return { creditAmount, applied, available, state };
}

// Everything a customer was ever supplied: each line with a quantity above 0
// on any document of theirs. Looked up by code — the barcode and our SKU are
// one list, because the office InFlow's item code on an iMobile Store order
// IS our SKU, and a barcode's mapped SKU (SKU Mapping) counts too — and by
// description, for lines that carry no code.
async function customerHistory(db, customerName) {
  const rows = await db
    .collection(ORDERS)
    .aggregate([
      { $match: { customerName } },
      { $sort: { invoiceDate: 1, _id: 1 } },
      { $unwind: "$lineItems" },
      { $match: { "lineItems.quantity": { $gt: 0 } } },
      {
        $project: {
          _id: 0,
          n: "$invoiceNumber",
          d: "$invoiceDate",
          v: "$vendor",
          s: "$lineItems.sku",
          i: "$lineItems.imbSku",
          t: "$lineItems.description",
          q: "$lineItems.quantity",
          p: "$lineItems.unitPrice",
          st: "$lineItems.subTotal",
        },
      },
    ])
    .toArray();

  const text = (v) => String(v == null ? "" : v).trim();
  const barcodes = [...new Set(rows.filter((r) => !text(r.i)).map((r) => text(r.s)).filter(Boolean))];
  const mapped = await mappedSkus(db, barcodes);

  const items = [];
  const byCode = new Map();
  const byDesc = new Map();
  // who supplied this customer last — New Credit Note starts with that vendor
  let lastVendor = "";
  for (const r of rows) {
    if (r.v) lastVendor = r.v;
    const sku = text(r.s);
    const imbSku = text(r.i) || mapped.get(sku) || "";
    const description = text(r.t).replace(/\s+/g, " ");
    const codes = [normKey(sku), normKey(imbSku)].filter(Boolean);
    const desc = normKey(description);
    if (!codes.length && !desc) continue;
    let item = null;
    for (const c of codes) if ((item = byCode.get(c))) break;
    if (!item && !codes.length) item = byDesc.get(desc);
    if (!item) {
      item = { sku, imbSku, description, qty: 0, orders: 0, lastNumber: "", lastDate: null, lastPrice: 0, numbers: new Set() };
      items.push(item);
    }
    for (const c of codes) if (!byCode.has(c)) byCode.set(c, item);
    if (desc && !byDesc.has(desc)) byDesc.set(desc, item);
    const q = num(r.q);
    item.qty += q;
    item.numbers.add(r.n);
    // rows come oldest first: the last one seen is the latest order.
    // What the customer paid per unit — the line's sub total carries its discount.
    const paid = q > 0 && r.st != null && r.st !== "" && Number.isFinite(Number(r.st)) ? round2(num(r.st) / q) : round2(r.p);
    item.lastNumber = r.n || "";
    item.lastDate = r.d || null;
    item.lastPrice = paid;
    if (!item.sku && sku) item.sku = sku;
    if (!item.imbSku && imbSku) item.imbSku = imbSku;
    if (description) item.description = description;
  }
  for (const it of items) {
    it.orders = it.numbers.size;
    delete it.numbers;
  }
  return { items, byCode, byDesc, lastVendor };
}

// barcode → our SKU, from the SKU Mapping list
async function mappedSkus(db, barcodes) {
  const out = new Map();
  if (!barcodes.length) return out;
  const maps = await db
    .collection(SKU_MAP)
    .find({ barcode: { $in: barcodes }, sku: { $nin: ["", null] } }, { projection: { barcode: 1, sku: 1 } })
    .toArray();
  for (const m of maps) out.set(m.barcode, m.sku);
  return out;
}

// Did the customer ever get this item? → { item, by } or null.
// by: "barcode" | "sku" | "description".
function matchHistory(hist, line, mapped) {
  const sku = normKey(line.sku);
  const imbSku = normKey(line.imbSku) || normKey(mapped && mapped.get(String(line.sku == null ? "" : line.sku).trim()));
  if (sku && hist.byCode.has(sku)) return { item: hist.byCode.get(sku), by: "barcode" };
  if (imbSku && hist.byCode.has(imbSku)) return { item: hist.byCode.get(imbSku), by: "sku" };
  const desc = normKey(line.description);
  if (desc && hist.byDesc.has(desc)) return { item: hist.byDesc.get(desc), by: "description" };
  return null;
}

const historyItemOut = (it) => ({
  sku: it.sku,
  imbSku: it.imbSku,
  description: it.description,
  qty: it.qty,
  orders: it.orders,
  lastNumber: it.lastNumber,
  lastDate: it.lastDate,
  lastPrice: it.lastPrice,
});

// A customer the system knows: on the Customer page, or on any order.
async function knownCustomer(db, customerName) {
  if (!customerName) return false;
  const [c, o] = await Promise.all([
    db.collection(CUSTOMERS).findOne({ name: customerName }, { projection: { _id: 1 } }),
    db.collection(ORDERS).findOne({ customerName }, { projection: { _id: 1 } }),
  ]);
  return !!(c || o);
}

// ── GET /inflow/creditnotes ─────────────────────────────────────────
// The credit notes: filters customer, vendor, search, dateFrom / dateTo,
// state = pending (waiting for approval) | available (credit left) | used.
router.get("/creditnotes", VIEW_ORDERS, async (req, res) => {
  try {
    const db = await connectToDatabase();
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 25, 1), 200);

    const match = { totalAmount: { $lt: 0 } };
    if (req.query.customer) match.customerName = String(req.query.customer);
    if (req.query.vendor) match.vendor = String(req.query.vendor);
    const search = String(req.query.search || "").trim();
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      match.$or = [{ invoiceNumber: rx }, { customNumber: rx }, { customerName: rx }, { vendor: rx }];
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
    const state = ["pending", "available", "used"].includes(req.query.state) ? req.query.state : null;
    const sortField = ["invoiceDate", "creditAmount", "applied", "available", "customerName", "invoiceNumber"].includes(req.query.sort)
      ? req.query.sort
      : "invoiceDate";
    const sortDir = String(req.query.order).toLowerCase() === "asc" ? 1 : -1;

    const total = { $ifNull: ["$totalAmount", 0] };
    const paid = { $ifNull: ["$paidAmount", 0] };
    const pending = { $eq: ["$pendingApproval", true] };
    const onlyState = state
      ? [{
          $match:
            state === "pending"
              ? { pendingApproval: true }
              : { pendingApproval: { $ne: true }, available: state === "available" ? { $gt: 0.005 } : { $lte: 0.005 } },
        }]
      : [];
    const [agg] = await db
      .collection(ORDERS)
      .aggregate([
        { $match: match },
        {
          $addFields: {
            creditAmount: { $multiply: [-1, total] },
            // nothing of a pending one can be used
            available: { $cond: [pending, 0, { $max: [0, { $subtract: [paid, total] }] }] },
            lineItemCount: { $size: { $ifNull: ["$lineItems", []] } },
            // lines the customer had never ordered when the note was made
            neverOrderedCount: {
              $size: {
                $filter: { input: { $ifNull: ["$lineItems", []] }, as: "li", cond: { $eq: ["$$li.neverOrdered", true] } },
              },
            },
          },
        },
        { $addFields: { applied: { $max: [0, { $subtract: ["$creditAmount", "$available"] }] } } },
        {
          $facet: {
            // counted before the state filter: the tabs show every state
            byState: [
              {
                $group: {
                  _id: { $cond: [pending, "pending", { $cond: [{ $gt: ["$available", 0.005] }, "available", "used"] }] },
                  n: { $sum: 1 },
                },
              },
            ],
            rows: [
              ...onlyState,
              { $sort: { [sortField]: sortDir, _id: -1 } },
              { $skip: (page - 1) * pageSize },
              { $limit: pageSize },
              { $project: { lineItems: 0, payments: 0, emailLog: 0, creditApplications: 0 } },
            ],
            total: [...onlyState, { $count: "n" }],
          },
        },
      ])
      .toArray();

    const rows = ((agg && agg.rows) || []).map((o) => {
      const f = creditFigures(o);
      return withPdf({ ...o, ...f, madeHere: o.source === "upload" });
    });
    const stateCounts = { all: 0, pending: 0, available: 0, used: 0 };
    for (const g of (agg && agg.byState) || []) {
      if (g._id in stateCounts) stateCounts[g._id] += g.n;
      stateCounts.all += g.n;
    }
    return res.json({
      success: true,
      page,
      pageSize,
      total: agg && agg.total && agg.total[0] ? agg.total[0].n : 0,
      rows,
      stateCounts,
    });
  } catch (e) {
    console.error("InFlow credit notes list error:", e);
    return res.status(500).json({ success: false, message: "Failed to load credit notes" });
  }
});

// GET /inflow/creditnotes/next-number → { number: "ICN-10001" } (a look)
router.get("/creditnotes/next-number", PAY, async (req, res) => {
  try {
    const db = await connectToDatabase();
    await ensureOrderIndexes(db);
    return res.json({ success: true, number: await peekOrderNo(db, CREDIT_SERIES), prefix: CREDIT_NO_PREFIX });
  } catch (e) {
    console.error("InFlow next credit note number error:", e);
    return res.status(500).json({ success: false, message: "Failed to get the next credit note number" });
  }
});

// POST /inflow/creditnotes/check — body { customerName, lines: [{ imbSku, description }] }
// → lines: [{ ordered: true | false | null, by, item, listPrice }] in the same
// order, and priceList: { key, label } | null. null = the line names nothing
// yet. This is the answer the warning label of New Credit Note shows; the
// save works it out again. A line is typed as in New Order (user 2026-12-30):
// our SKU, picked from the Zoho products, and a description — no barcode (one
// sent by an older page is still read). item.lastPrice is what the customer
// last paid; listPrice is the SKU's rate in the customer's price list, for an
// item they never ordered — the same price New Order would fill in.
router.post("/creditnotes/check", PAY, async (req, res) => {
  try {
    const b = req.body || {};
    const customerName = String(b.customerName || "").trim();
    const lines = (Array.isArray(b.lines) ? b.lines : []).slice(0, 500);
    if (!customerName) return res.json({ success: true, known: 0, lastVendor: "", priceList: null, lines: lines.map(() => ({ ordered: null })) });
    const db = await connectToDatabase();
    const hist = await customerHistory(db, customerName);
    const mapped = await mappedSkus(
      db,
      [...new Set(lines.filter((l) => l && !normKey(l.imbSku)).map((l) => String(l.sku == null ? "" : l.sku).trim()).filter(Boolean))],
    );
    const text = (v) => String(v == null ? "" : v).trim();
    const skuOf = (l) => (l ? text(l.imbSku) || mapped.get(text(l.sku)) || "" : "");
    const list = await customerListPrices(db, customerName, [...new Set(lines.map(skuOf).filter(Boolean))].slice(0, 500));
    return res.json({
      success: true,
      known: hist.items.length,
      lastVendor: hist.lastVendor,
      priceList: list.priceList,
      lines: lines.map((l) => {
        if (!l || (!normKey(l.sku) && !normKey(l.imbSku) && !normKey(l.description))) return { ordered: null };
        const m = matchHistory(hist, l, mapped);
        const p = list.prices[skuOf(l)];
        return { ...(m ? { ordered: true, by: m.by, item: historyItemOut(m.item) } : { ordered: false }), listPrice: p == null ? null : p };
      }),
    });
  } catch (e) {
    console.error("InFlow credit note check error:", e);
    return res.status(500).json({ success: false, message: "Failed to check the items" });
  }
});

// ── POST /inflow/creditnotes — make a credit note ───────────────────
// Body: { customerName, vendor, invoiceDate (dd/mm/yyyy), customNumber,
// remark, includeTax, lineItems: [{ sku, imbSku, description, quantity,
// unitPrice }] } — quantities and prices typed as positive numbers. Saved in
// InFlow's shape: each line a negative quantity, the totals negative. The
// number is the next ICN- number. A line the customer never ordered is kept
// with neverOrdered: true — a label, never a refusal (user 2026-12-30: they
// may have bought it on another platform of ours, or we take back something
// we never sold them). It is saved as Pending: its credit can be used once
// it is approved (POST /creditnotes/:id/approve).
router.post("/creditnotes", PAY, async (req, res) => {
  try {
    const p = req.body || {};
    const customerName = String(p.customerName || "").trim();
    const vendorName = canonicalVendor(p.vendor);
    if (!customerName) return res.status(400).json({ success: false, message: "Customer is required" });
    if (!vendorName) return res.status(400).json({ success: false, message: "Company is required" });

    const lineItems = [];
    let lineNo = 0;
    for (const li of Array.isArray(p.lineItems) ? p.lineItems : []) {
      if (!li) continue;
      const sku = String(li.sku == null ? "" : li.sku).trim();
      const imbSku = String(li.imbSku == null ? "" : li.imbSku).trim();
      const description = String(li.description == null ? "" : li.description).trim();
      const qtyRaw = String(li.quantity == null ? "" : li.quantity).trim();
      const priceRaw = String(li.unitPrice == null ? "" : li.unitPrice).trim();
      if (!sku && !imbSku && !description && !qtyRaw && !priceRaw) continue; // an empty row
      lineNo++;
      if (!sku && !imbSku && !description) {
        return res.status(400).json({ success: false, message: `Line ${lineNo} needs a description or a SKU` });
      }
      const quantity = Number(qtyRaw);
      if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1000000) {
        return res.status(400).json({ success: false, message: `Line ${lineNo}: the quantity must be above 0` });
      }
      const price = priceRaw === "" ? 0 : Number(priceRaw);
      if (!Number.isFinite(price) || price < 0 || price > 1000000) {
        return res.status(400).json({ success: false, message: `Line ${lineNo}: the price must be 0 or more` });
      }
      const unitPrice = round2(price);
      const line = {
        lineId: newLineId(),
        sku,
        description,
        quantity: -quantity,
        unitPrice,
        subTotal: round2(-(quantity * unitPrice)),
      };
      if (imbSku) line.imbSku = imbSku;
      const ownRate = sentLineDiscount(li);
      if (ownRate === null) return res.status(400).json({ success: false, message: `Line ${lineNo}: ${DISCOUNT_BAD.toLowerCase()}` });
      if (ownRate !== undefined) line._disc = ownRate;
      lineItems.push(line);
    }
    if (!lineItems.length) return res.status(400).json({ success: false, message: "Add at least one line" });
    if (lineItems.length > 500) return res.status(400).json({ success: false, message: "Too many lines (500 at most)" });
    // discount: what the page sent ("" = none); not sent = the customer's
    const sentDiscount = "discountPercent" in p ? readDiscount(p.discountPercent) : undefined;
    if (sentDiscount === null) return res.status(400).json({ success: false, message: DISCOUNT_BAD });
    const NO_AMOUNT = "A credit note needs an amount — give at least one line a price";
    if (!lineItems.some((li) => li.subTotal < 0)) return res.status(400).json({ success: false, message: NO_AMOUNT });

    const db = await connectToDatabase();
    await ensureOrderIndexes(db);
    if (!(await knownCustomer(db, customerName))) {
      return res.status(400).json({ success: false, message: `${customerName} is not a customer yet — a credit note goes to an existing customer` });
    }
    const now = new Date();
    const customerId = await upsertNamed(db, CUSTOMERS, customerName, now);
    const vendorId = await upsertNamed(db, VENDORS, vendorName, now);
    let discountPercent = sentDiscount || 0;
    if (sentDiscount === undefined) {
      discountPercent = discountOf(await db.collection(CUSTOMERS).findOne({ _id: customerId }, { projection: { discountPercent: 1 } }));
    }
    discountPercent = settleDiscount(lineItems, discountPercent);
    const subtotal = round2(lineItems.reduce((s, li) => s + li.subTotal, 0));
    const tax = p.includeTax === false ? 0 : round2(subtotal * GST_RATE);
    const totalAmount = round2(subtotal + tax);
    if (!(totalAmount < 0)) return res.status(400).json({ success: false, message: NO_AMOUNT });

    // The warning label: lines this customer was never supplied. Worked out
    // before the mapped SKUs are stamped, on the same data the dialog asked.
    const hist = await customerHistory(db, customerName);
    const mapped = await mappedSkus(db, [...new Set(lineItems.filter((l) => !l.imbSku).map((l) => l.sku).filter(Boolean))]);
    let neverOrdered = 0;
    for (const li of lineItems) {
      if (!matchHistory(hist, li, mapped)) {
        li.neverOrdered = true;
        neverOrdered++;
      }
    }
    await stampMappedSkus(db, lineItems);

    const customNumber = cleanCustomNo(p.customNumber);
    // the remark (2026-12-31) — what "Reason" was; a page opened before still sends reason
    const remark = cleanRemark(p.remark != null && String(p.remark).trim() ? p.remark : p.reason);
    const dateRaw = p.invoiceDate != null && String(p.invoiceDate).trim() ? String(p.invoiceDate).trim() : null;
    const by = (req.user && (req.user.username || req.user.email)) || null;
    let invoiceNumber = await takeCreditNumber(db);
    const doc = {
      invoiceNumber,
      ...(customNumber ? { customNumber } : {}),
      vendor: vendorName,
      vendorId,
      customerName,
      customerId,
      invoiceDate: parseDMY(dateRaw) || new Date(now.getFullYear(), now.getMonth(), now.getDate()),
      invoiceDateRaw: dateRaw,
      invoiceUrl: null,
      subtotal,
      ...(discountPercent ? { discountPercent } : {}),
      tax,
      totalAmount,
      isCreditNote: true,
      pendingApproval: true,
      ...(remark ? { remark, remarkAt: now, remarkBy: by } : {}),
      lineItems,
      paidAmount: 0,
      payments: [],
      creditApplications: [],
      source: "upload",
      createdBy: by,
      createdAt: now,
      updatedAt: now,
    };
    let r = null;
    for (let attempt = 0; !r; attempt++) {
      try {
        r = await db.collection(ORDERS).insertOne(doc);
      } catch (e) {
        if (!e || e.code !== 11000) throw e;
        if (attempt >= 5) {
          return res.status(409).json({ success: false, message: `Credit note ${doc.invoiceNumber} already exists` });
        }
        delete doc._id;
        doc.invoiceNumber = invoiceNumber = await takeCreditNumber(db);
      }
    }
    console.log(`InFlow credit note ${invoiceNumber} made by ${by || "?"}: ${customerName}, ${totalAmount}, ${lineItems.length} lines, ${neverOrdered} never ordered`);
    return res.json({
      success: true,
      id: r.insertedId,
      invoiceNumber,
      customNumber,
      lines: lineItems.length,
      neverOrdered,
      subtotal,
      discountPercent,
      tax,
      totalAmount,
      creditAmount: round2(-totalAmount),
      pending: true,
    });
  } catch (e) {
    console.error("InFlow create credit note error:", e);
    return res.status(500).json({ success: false, message: "Failed to create the credit note" });
  }
});

// ── POST /inflow/creditnotes/:id/approve ────────────────────────────
// A Pending credit note becomes credit the customer can use. Once.
router.post("/creditnotes/:id/approve", APPROVE_CREDIT, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const doc = await db
      .collection(ORDERS)
      .findOne({ _id }, { projection: { invoiceNumber: 1, customerName: 1, totalAmount: 1, pendingApproval: 1 } });
    if (!doc) return res.status(404).json({ success: false, message: "Not found" });
    if (!(num(doc.totalAmount) < 0)) {
      return res.status(400).json({ success: false, message: `${doc.invoiceNumber} is not a credit note` });
    }
    if (doc.pendingApproval !== true) {
      return res.status(400).json({ success: false, message: `${doc.invoiceNumber} is already approved`, alreadyApproved: true });
    }
    const by = (req.user && (req.user.username || req.user.email)) || null;
    const now = new Date();
    // still a pending credit note? (deleted or approved in this very moment)
    const r = await db.collection(ORDERS).updateOne(
      { _id, totalAmount: { $lt: 0 }, pendingApproval: true },
      { $unset: { pendingApproval: "" }, $set: { approvedAt: now, approvedBy: by, updatedAt: now } },
    );
    if (!r.modifiedCount) {
      return res.status(409).json({ success: false, message: "This credit note changed meanwhile — open it again" });
    }
    console.log(`InFlow credit note ${doc.invoiceNumber} approved by ${by || "?"}: ${doc.customerName}, ${doc.totalAmount}`);
    return res.json({
      success: true,
      invoiceNumber: doc.invoiceNumber,
      creditAmount: round2(-num(doc.totalAmount)),
      approvedAt: now,
      approvedBy: by,
    });
  } catch (e) {
    console.error("InFlow credit note approve error:", e);
    return res.status(500).json({ success: false, message: "Failed to approve the credit note" });
  }
});

// Why a credit note can't be deleted ("" = it can): only one made in the
// dashboard, and only while none of its credit is applied to an order.
function creditDeleteBlock(o) {
  if (o.source !== "upload") return "This credit note came from InFlow — it can't be deleted here";
  const apps = Array.isArray(o.creditApplications) ? o.creditApplications : [];
  if (apps.length || Math.abs(num(o.paidAmount)) > 0.005) {
    const where = [...new Set(apps.map((a) => a && a.invoiceNumber).filter(Boolean))].slice(0, 3).join(", ");
    return "Its credit is applied to " + (where || "an order") + " — remove that payment from the order first";
  }
  return "";
}

// ── GET /inflow/creditnotes/:id ─────────────────────────────────────
router.get("/creditnotes/:id", VIEW_ORDERS, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const [note] = await db
      .collection(ORDERS)
      .aggregate([{ $match: { _id: new ObjectId(req.params.id) } }, { $addFields: DERIVED }])
      .toArray();
    if (!note) return res.status(404).json({ success: false, message: "Not found" });
    if (!(num(note.totalAmount) < 0)) {
      return res.status(400).json({ success: false, message: `${note.invoiceNumber} is not a credit note`, notCreditNote: true });
    }
    Object.assign(note, creditFigures(note));
    note.madeHere = note.source === "upload";
    // one made before 2026-12-31 carries its note as creditReason
    note.remark = note.remark || note.creditReason || "";
    delete note.creditReason;
    note.numberLocked = isSystemOrderNo(note.invoiceNumber);
    const time = (d) => (d ? new Date(d).getTime() || 0 : 0);
    note.applications = (Array.isArray(note.creditApplications) ? note.creditApplications : [])
      .map((a) => ({
        applicationId: a.applicationId,
        invoiceId: a.invoiceId,
        invoiceNumber: a.invoiceNumber || "",
        amount: round2(a.amount),
        date: a.date || a.appliedAt || null,
        appliedBy: a.appliedBy || "",
      }))
      .sort((a, b) => time(b.date) - time(a.date));
    delete note.creditApplications;
    const block = creditDeleteBlock({ ...note, creditApplications: note.applications });
    note.canDelete = !block;
    if (block) note.deleteBlock = block;
    note.neverOrderedCount = (note.lineItems || []).filter((li) => li && li.neverOrdered === true).length;
    // no InFlow PDF: what the drawn credit note shows for the two parties
    if (!note.invoiceUrl) note.invoiceParties = await invoiceParties(db, note);
    return res.json({ success: true, creditNote: withPdf(note) });
  } catch (e) {
    console.error("InFlow credit note detail error:", e);
    return res.status(500).json({ success: false, message: "Failed to load the credit note" });
  }
});

// ── DELETE /inflow/creditnotes/:id ──────────────────────────────────
// A credit note made in the dashboard by mistake, while nothing of it is
// applied. A copy is kept in inflow_creditnotes_deleted.
router.delete("/creditnotes/:id", PAY, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Bad id" });
    }
    const db = await connectToDatabase();
    const _id = new ObjectId(req.params.id);
    const doc = await db.collection(ORDERS).findOne({ _id });
    if (!doc) return res.status(404).json({ success: false, message: "Not found" });
    if (!(num(doc.totalAmount) < 0)) {
      return res.status(400).json({ success: false, message: `${doc.invoiceNumber} is not a credit note` });
    }
    const block = creditDeleteBlock(doc);
    if (block) return res.status(400).json({ success: false, message: block });
    const by = (req.user && (req.user.username || req.user.email)) || null;
    const { _id: originalId, ...rest } = doc;
    const kept = await db.collection(CREDIT_DELETED).insertOne({ ...rest, originalId, deletedAt: new Date(), deletedBy: by });
    // still untouched? (a credit applied in this very moment keeps it)
    const r = await db.collection(ORDERS).deleteOne({
      _id,
      totalAmount: { $lt: 0 },
      source: "upload",
      paidAmount: { $in: [0, null] },
      "creditApplications.0": { $exists: false },
    });
    if (!r.deletedCount) {
      await db.collection(CREDIT_DELETED).deleteOne({ _id: kept.insertedId });
      return res.status(409).json({ success: false, message: "This credit note changed meanwhile — open it again" });
    }
    console.log(`InFlow credit note ${doc.invoiceNumber} deleted by ${by || "?"}: ${doc.customerName}, ${doc.totalAmount}`);
    return res.json({ success: true, invoiceNumber: doc.invoiceNumber });
  } catch (e) {
    console.error("InFlow credit note delete error:", e);
    return res.status(500).json({ success: false, message: "Failed to delete the credit note" });
  }
});

// tests: a stand-in for a batch's Zoho stock adjustment
router.__setDispatchAdjust = (fn) => { dispatchAdjust = fn || createDispatchAdjustment; };
// tests: where a new order's number comes from, so none takes a real ISO- number
router.__setOrderNumbers = (fn) => { takeNumber = fn || ((db) => takeOrderNo(db, ORDER_SERIES)); };
// … and a credit note's ICN- number
router.__setCreditNumbers = (fn) => { takeCreditNumber = fn || takeCreditNo; };
module.exports = router;
