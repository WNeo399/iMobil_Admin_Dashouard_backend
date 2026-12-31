// Warehouse picking (2026-11-16). iMobile Warehouse Staff pick orders on a
// PDA: they scan (or type) the order on the printed paper, scan each item —
// or tap / type a quantity when it has no barcode label — and submit. We
// keep a pick record: what was picked, what was short (and why), who picked
// it, when they started and when they submitted. RECORD ONLY — nothing is
// written to Zoho or InFlow (user 2026-11-16).
//
// Orders come from two places:
//   · Zoho Inventory sales orders (SO-95000), also found from a package /
//     packing slip (P27505) or an invoice (INV-158011, whose reference is
//     the SO number) — only a sales order prints a barcode;
//   · a Zoho invoice with no sales order (2026-12-22, e.g. INV-160161): the
//     invoice itself is picked — source "zoho", order id "inv-<invoice_id>";
//   · InFlow orders from the office InFlow server (2026-12-17): the PDA's
//     browser fetches them on the office network and posts them to
//     /inflow-order (the pick page's InFlow switch); the older search of our
//     own inflow_salesorders (SO-003874(PO11316…)) is still in /find.
//
//   · InFlow orders made in the dashboard (2026-12-30): every one has a
//     dispatch record (Order Dispatch) made from it; the code on its printed
//     pick sheet is its number. /find (source inflow) answers those first —
//     the PDA asks the office server only when we have none. Their lines are
//     the dispatch record's, and a submitted pick becomes a batch of that
//     record (syncPickToDispatch).
//
//   GET  /picking/find?code=&source= the orders a scanned / typed code points at
//   POST /picking/records/:id/dispatch-sync  write a submitted pick to its dispatch record again
//   POST /picking/inflow-order       keep an order fetched from the office InFlow server
//   POST /picking/records/:id/zoho-adjust   retry a submitted InFlow pick's Zoho stock adjustment
//   (InFlow submit, 2026-12-17: deducts the picked stock in Zoho — reason
//   "Inflow Sales Order", see adjustInflowPick)
//   (on hold, 2026-12-17: POST /progress with hold: true puts an unfinished
//   pick on hold — kept, unlocked; /start then answers "held" to a colleague,
//   who takes it over (takeOver: <its _id>) or starts over (fresh: true))
//   GET  /picking/order?source=&id=  one order's lines (with bin locations)
//   POST /picking/start              open an order to pick: its lines + a NEW pick
//                                    record (status "picking", started now) — or,
//                                    when the picker has an unfinished pick of it,
//                                    that one to carry on (fresh: true = start over)
//   POST /picking/progress           the picked counts so far (from the PDA, quietly)
//   POST /picking/discard            the picker dropped an unfinished pick
//   POST /picking/submit             finish the pick (status "submitted")
//   GET  /picking/mine               the picker's own picks today
//   GET  /picking/records            Pick Records (pick:record:view)
//   GET  /picking/records/:id
//
// A pick record (2026-12-16) exists from the moment the order is opened, so
// the start time is the server's and an unfinished pick still shows up:
//   picking   → opened, not submitted yet (counts follow /progress)
//   submitted → done; ordered / picked / short per line
//   discarded → the picker dropped it on the PDA
// Records from before 2026-12-16 have no status: they were submitted.
//
// One picker per order (user 2026-12-16): an order with an open pick is
// LOCKED to its picker — /start refuses everyone else (answer `locked`).
// A lock lapses after LOCK_IDLE_MS without a scan / tap (the PDA died, the
// picker went home): the next picker takes the order over and the old pick
// becomes "discarded" (discardNote says by whom). A supervisor can release a
// lock straight away in Pick Records (pick:record:release). A unique index
// (one "picking" record per order) stops two PDAs taking it at once.
//   GET  /picking/status?source=&id= the order's pick status for the PDA: its
//                                    open pick (lock) + last submitted pick
//   POST /picking/records/:id/release  release a lock (pick:record:release)
//
// Pick again (user 2026-12-24: an order already submitted has to change —
// items added, a quantity changed — and stays ONE pick record): /start with
// reopen: true opens the order's latest submitted record again, status
// "picking", with the counts it had on the order as it is now, so the picker
// scans only what changed. reopenPrev keeps the record as it was submitted:
// a re-pick that is dropped (discarded, released, started over) puts it back
// (repickDrops lists those). Every submit is listed in `submits` (who, when,
// how long, what changed); a re-submit moves the last Zoho adjustment to
// `zohoAdjustments`. An InFlow re-submit deducts in Zoho what is more than
// before and adds back what is less (user: "add the stock back in Zoho").

var express = require("express");
var router = express.Router();
const { ObjectId } = require("mongodb");
const { connectToDatabase } = require("../../utils/mongodb");
const { requirePermission } = require("../../middleware/auth");
const { handleZohoInventoryRequest, handleZohoInventoryPostRequest } = require("../../utils/zohoRequest");
const { imageUrlFromId } = require("../../utils/productImage");
// shelf bins and shelf order, shared with the InFlow pick sheet (2026-12-30)
const { binOf, sortByShelf } = require("../../utils/stockLocations");

const PICK = requirePermission("pick:order:pick");
const VIEW = requirePermission("pick:record:view");
const RELEASE = requirePermission("pick:record:release");
const ADJUST = requirePermission("pick:record:adjust");
const PICKS = "imb_pick_records";
const INFLOW_ORDERS = "inflow_salesorders";
// the warehouse side of an InFlow order (Order Dispatch) — routes/inflowRoutes
const DISPATCH = "inflow_dispatch_uploads";
// InFlow orders from the office InFlow server (2026-12-17): that server is
// only reachable on the office network, so the PDA's browser fetches the
// order (GET http://192.168.1.132:3000/inflowSales?orderNumber=…) and posts
// it here; /start and /submit read the copy kept here. _id = the order
// number (upper case), which is also the pick record's orderId.
const INFLOW_OFFICE = "imb_pick_inflow_orders";
const MAX_OFFICE_LINES = 500;
const STOCK_ITEMS = "imb_stock_items";
const ZOHO_ORG = "746138234";
const ZOHO = "https://www.zohoapis.com/inventory/v1";
// the order id of a Zoho invoice picked as itself: "inv-<invoice_id>"
const INVOICE_ID_PREFIX = "inv-";
// user 2026-12-16: "Damaged" out, "Cancelled" in (old picks keep "Damaged")
const SHORT_REASONS = ["Out of stock", "Cannot find it", "Cancelled", "Not a stock item", "Other"];
const MAX_SCANS_PER_LINE = 300;
const PICKING = "picking";
const SUBMITTED = "submitted";
const DISCARDED = "discarded";
// submitted picks, including the ones from before statuses existed
const SUBMITTED_Q = { status: { $nin: [PICKING, DISCARDED] } };
const isSubmitted = (r) => !!r && r.status !== PICKING && r.status !== DISCARDED;
// an unfinished pick older than this no longer counts as "being picked"
const PICKING_FRESH_MS = 12 * 3600 * 1000;
// how long the picker's own unfinished pick can be carried on (any device)
const RESUME_MS = 7 * 24 * 3600 * 1000;
// an open pick locks its order until this long after its last scan / tap
const LOCK_IDLE_MS = 2 * 3600 * 1000;
const lastActivity = (r) => Math.max(+new Date(r.startedAt || 0), +new Date(r.progressAt || 0));
// On hold (2026-12-17, user: an order is put aside for an urgent one, or
// passed to a colleague): heldAt set, status still "picking" with its
// progress, but it doesn't lock — whoever opens the order next carries it
// on (the picker) or takes it over (a colleague), or starts over.
const isLocking = (r, now = Date.now()) => !!r && r.status === PICKING && !r.heldAt && now - lastActivity(r) < LOCK_IDLE_MS;
// time on hold so far, for the pick's duration
const heldMsOf = (r, now = Date.now()) => (Number(r && r.heldMs) || 0) + (r && r.heldAt ? Math.max(0, now - new Date(r.heldAt)) : 0);
// the payload to carry an open pick on (its own or a taken-over one)
const carryOf = (rec) => ({
  _id: rec._id,
  clientId: rec.clientId,
  startedAt: rec.startedAt,
  progressAt: rec.progressAt || null,
  heldAt: rec.heldAt || null,
  totals: rec.totals,
  // a re-pick of a submitted record (2026-12-24)
  ...(rec.reopen ? { again: { n: rec.reopen.n, prevPicker: rec.reopen.prevPicker, prevSubmittedAt: rec.reopen.prevSubmittedAt } } : {}),
  lines: (rec.lines || []).map((l) => ({
    key: l.key, picked: l.picked, reason: l.reason || "", scans: l.scans || [], tapped: l.tapped || 0,
    // a line not on the order travels whole: the order can't rebuild it
    ...(l.extra ? { extra: true, sku: l.sku, name: l.name, location: l.location || "" } : {}),
  })),
});
// what the PDA shows about a lock
const lockInfo = (r) => ({
  _id: r._id,
  by: r.picker,
  since: r.startedAt,
  lastAt: new Date(lastActivity(r)),
  until: new Date(lastActivity(r) + LOCK_IDLE_MS),
  heldAt: r.heldAt || null,
  totals: r.totals,
});
const validClientId = (v) => (/^[A-Za-z0-9_-]{8,64}$/.test(String(v || "")) ? String(v) : null);
const userError = (message, status = 400) => Object.assign(new Error(message), { status, user: true });

// ── Pick again on the same record (2026-12-24) ──────────────────────────
// the fields a re-pick changes; reopenPrev keeps them as they were submitted
const SNAPSHOT_FIELDS = ["status", "clientId", "picker", "lines", "totals", "complete", "startedAt", "submittedAt", "progressAt", "day", "durationSec", "heldMs", "device", "orderNumber", "customer", "orderDate", "handovers"];
const snapshotOf = (rec) => {
  const out = {};
  for (const f of SNAPSHOT_FIELDS) if (rec[f] !== undefined) out[f] = rec[f];
  return out;
};
// how many times the record was submitted (records from before 2026-12-24
// have no `submits`: once)
const submitsOf = (rec) => Math.max(1, ((rec && rec.submits) || []).length);
// The update that drops an open pick: a re-pick goes back to the record it
// was submitted as (its session's clientId is kept in repickDrops, so that
// PDA is told); any other pick is discarded.
function dropUpdate(rec, note, by, extra = {}) {
  const now = new Date();
  if (!rec.reopenPrev) return { $set: { status: DISCARDED, discardedAt: now, ...(note ? { discardNote: note } : {}), ...extra } };
  const prev = rec.reopenPrev;
  const $set = {};
  const $unset = { reopen: "", reopenPrev: "", heldAt: "", heldBy: "" };
  for (const f of SNAPSHOT_FIELDS) {
    if (prev[f] !== undefined) $set[f] = prev[f];
    else $unset[f] = "";
  }
  return { $set, $unset, $push: { repickDrops: { at: now, clientId: rec.clientId, picker: rec.picker, by: by || null, note: note || "dropped", totals: rec.totals } } };
}
async function dropOpen(d, rec, note, by, extra) {
  const u = await d.collection(PICKS).updateOne({ _id: rec._id, status: PICKING }, dropUpdate(rec, note, by, extra));
  return u.modifiedCount === 1;
}
// A PDA's clientId that is no longer any record's: a re-pick that was
// dropped ("dropped"), or a session of a record picked again since ("past").
async function formerClientId(d, clientId) {
  if (!clientId) return null;
  const r = await d.collection(PICKS).findOne(
    { $or: [{ "repickDrops.clientId": clientId }, { pastClientIds: clientId }] },
    { projection: { "repickDrops.clientId": 1 } },
  );
  if (!r) return null;
  return { record: r, dropped: (r.repickDrops || []).some((x) => x.clientId === clientId) };
}
// The submitted record's counts on the order as it is now. A line keeps its
// count by its key when the SKU is the same, else by its SKU (our own InFlow
// orders key their lines by position); an item scanned as "not on the order"
// that the order now lists counts for that line. Lines no longer on the
// order come back as `removed` (the PDA tells the picker to take them out).
function carryCounts(orderLines, recLines) {
  const same = (a, b) => (codeKey(a.sku) ? codeKey(a.sku) === codeKey(b.sku) : !!codeKey(a.name) && codeKey(a.name) === codeKey(b.name));
  const byKey = new Map(orderLines.map((l) => [l.key, l]));
  const got = new Map();
  const add = (line, r) => {
    const cur = got.get(line.key) || { key: line.key, picked: 0, reason: "", scans: [], taps: 0 };
    cur.picked += Math.max(0, Number(r.picked) || 0);
    cur.reason = cur.reason || r.reason || "";
    cur.scans = cur.scans.concat(r.scans || []);
    cur.taps += Math.max(0, Number(r.tapped) || 0);
    got.set(line.key, cur);
  };
  const removed = [];
  const extras = [];
  const later = [];
  const all = recLines || [];
  for (const r of all.filter((x) => !x.extra)) {
    const l = byKey.get(r.key);
    if (l && same(l, r) && !got.has(l.key)) add(l, r);
    else later.push(r);
  }
  for (const r of later) {
    const l = orderLines.find((x) => !got.has(x.key) && same(x, r));
    if (l) add(l, r);
    else if (Number(r.picked) > 0) removed.push({ sku: r.sku, name: r.name, picked: Number(r.picked) });
  }
  for (const r of all.filter((x) => x.extra && Number(x.picked) > 0)) {
    const l = codeKey(r.sku) ? orderLines.find((x) => codeKey(x.sku) === codeKey(r.sku)) : null;
    if (l) add(l, r);
    else extras.push({ key: r.key, extra: true, sku: r.sku, name: r.name, location: r.location || "", picked: r.picked, reason: "", scans: r.scans || [], taps: r.tapped || 0 });
  }
  return { sent: [...got.values(), ...extras], removed };
}
// What a re-submit changed, by SKU: picked from → to, and the ordered
// quantity when the order itself changed.
function changesOf(prevLines, lines) {
  const sum = (list) => {
    const m = new Map();
    for (const l of list || []) {
      const k = codeKey(l.sku) || "N:" + codeKey(l.name);
      const c = m.get(k) || { sku: l.sku, name: l.name, extra: !!l.extra, ordered: 0, picked: 0 };
      c.ordered += Number(l.ordered) || 0;
      c.picked += Number(l.picked) || 0;
      c.extra = c.extra && !!l.extra;
      m.set(k, c);
    }
    return m;
  };
  const a = sum(prevLines);
  const b = sum(lines);
  const out = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(k);
    const y = b.get(k);
    const from = x ? x.picked : 0;
    const to = y ? y.picked : 0;
    const of = x ? x.ordered : 0;
    const ot = y ? y.ordered : 0;
    if (from === to && of === ot) continue;
    const l = y || x;
    out.push({ sku: l.sku, name: l.name, ...(l.extra ? { extra: true } : {}), from, to, ...(of !== ot ? { orderedFrom: of, orderedTo: ot } : {}) });
  }
  return out.slice(0, 200);
}

const actor = (req) => (req.user && req.user.username) || null;
const clean = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();
// A scanned / typed code, compared without case or spaces.
const codeKey = (v) => String(v == null ? "" : v).replace(/\s+/g, "").toUpperCase();
const escapeRegex = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const melbourneDay = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne" }).format(d);

async function zget(path) {
  const url = `${ZOHO}${path}${path.includes("?") ? "&" : "?"}organization_id=${ZOHO_ORG}`;
  const data = await handleZohoInventoryRequest(url);
  if (!data || (data.code !== undefined && data.code !== 0)) {
    const err = new Error((data && data.message) || "Zoho didn't answer");
    err.zoho = true;
    throw err;
  }
  return data;
}

let indexed = false;
async function db() {
  const d = await connectToDatabase();
  if (!indexed) {
    await Promise.all([
      d.collection(PICKS).createIndex({ clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: "string" } } }),
      d.collection(PICKS).createIndex({ source: 1, orderId: 1, submittedAt: -1 }),
      d.collection(PICKS).createIndex({ day: 1, submittedAt: -1 }),
      d.collection(PICKS).createIndex({ picker: 1, day: 1 }),
    ]);
    // the lock: at most one open ("picking") pick per order. Best-effort —
    // /start checks the lock itself too, this only closes the race.
    await d
      .collection(PICKS)
      .createIndex({ source: 1, orderId: 1 }, { unique: true, name: "one_open_pick_per_order", partialFilterExpression: { status: PICKING } })
      .catch((e) => console.error("Picking lock index:", e.message));
    indexed = true;
  }
  return d;
}

// The latest SUBMITTED pick of each order, for "already picked by … at …",
// and an unfinished one, for "being picked by … since …".
async function lastPicks(d, source, ids) {
  if (!ids.length) return { done: new Map(), picking: new Map() };
  const orderId = { $in: ids.map(String) };
  const [rows, open] = await Promise.all([
    d.collection(PICKS)
      .find({ source, orderId, ...SUBMITTED_Q }, { projection: { orderId: 1, picker: 1, submittedAt: 1, complete: 1, totals: 1 } })
      .sort({ submittedAt: -1 })
      .toArray(),
    d.collection(PICKS)
      .find({ source, orderId, status: PICKING, startedAt: { $gte: new Date(Date.now() - RESUME_MS) } }, { projection: { orderId: 1, picker: 1, startedAt: 1, progressAt: 1, totals: 1, status: 1, heldAt: 1 } })
      .sort({ startedAt: -1 })
      .toArray(),
  ]);
  const done = new Map();
  for (const r of rows) {
    if (!done.has(r.orderId)) done.set(r.orderId, { by: r.picker, at: r.submittedAt, complete: r.complete, short: (r.totals && r.totals.short) || 0, count: 0 });
    done.get(r.orderId).count += 1;
  }
  const picking = new Map();
  for (const r of open) if (!picking.has(r.orderId)) picking.set(r.orderId, { by: r.picker, at: r.startedAt, locked: isLocking(r), held: !!r.heldAt, lastAt: new Date(lastActivity(r)), totals: r.totals });
  return { done, picking };
}

// For the pick screen: the last submitted picks of an order, and anyone
// else picking it right now (not this device's own pick).
async function orderPicks(d, order, ownClientId) {
  const [previousPicks, inProgress] = await Promise.all([
    d.collection(PICKS)
      .find({ source: order.source, orderId: order.id, ...SUBMITTED_Q }, { projection: { picker: 1, submittedAt: 1, complete: 1, totals: 1 } })
      .sort({ submittedAt: -1 })
      .limit(5)
      .toArray(),
    d.collection(PICKS)
      .find(
        {
          source: order.source,
          orderId: order.id,
          status: PICKING,
          startedAt: { $gte: new Date(Date.now() - PICKING_FRESH_MS) },
          ...(ownClientId ? { clientId: { $ne: ownClientId } } : {}),
        },
        { projection: { picker: 1, startedAt: 1, totals: 1 } },
      )
      .sort({ startedAt: -1 })
      .limit(5)
      .toArray(),
  ]);
  return { previousPicks, inProgress };
}

// ── finding the order ───────────────────────────────────────────────
async function zohoCandidates(up) {
  const out = [];
  const add = (s) => {
    if (s && !out.some((o) => o.id === s.salesorder_id)) {
      out.push({
        source: "zoho",
        id: s.salesorder_id,
        number: s.salesorder_number,
        customer: s.customer_name || "",
        date: s.date || "",
        status: s.order_status || s.status || "",
      });
    }
  };
  // Some SO numbers carry a suffix, "SO-96564(RSO-10201)": look the number up
  // as "starts with" and keep the ones whose digits end there (SO-9656 must
  // not match SO-96564). Scanned in full, the exact one comes first.
  const bySoDigits = async (digits, full) => {
    const r = await zget(`/salesorders?salesorder_number_startswith=${encodeURIComponent("SO-" + digits)}`);
    const own = new RegExp(`^SO-?${digits}(?!\\d)`);
    const hits = (r.salesorders || []).filter((s) => own.test(codeKey(s.salesorder_number)));
    hits.sort((a, b) => (codeKey(b.salesorder_number) === full) - (codeKey(a.salesorder_number) === full));
    hits.forEach(add);
  };
  const soDigits = (v) => (codeKey(v).match(/^SO-*(\d+)/) || [])[1];
  // The prefix says what was scanned / typed (user 2026-12-16):
  //   none (digits)  → a sales order number    SO  → the sales order
  //   INV → an invoice → its sales order       P   → a package → its sales order
  let m;
  if ((m = up.match(/^(\d{3,})$/))) {
    await bySoDigits(m[1], `SO-${m[1]}`);
  } else if (soDigits(up)) {
    await bySoDigits(soDigits(up), up.replace(/^SO-*/, "SO-"));
  } else if ((m = up.match(/^P-?(\d+)$/))) {
    // a package / packing slip → its sales order
    const r = await zget(`/packages?package_number=${encodeURIComponent("P" + m[1])}`);
    for (const p of (r.packages || []).filter((p) => codeKey(p.package_number) === "P" + m[1])) {
      const d = soDigits(p.salesorder_number);
      if (d) await bySoDigits(d, codeKey(p.salesorder_number));
    }
  } else if ((m = up.match(/^INV-?(\d+)$/))) {
    // an invoice → the SO number in its reference ("SO-96621 | Purchase Order #: …");
    // an invoice with no sales order (none in the reference, or that SO is
    // gone) is picked as itself (user 2026-12-22, INV-160161)
    const r = await zget(`/invoices?invoice_number=${encodeURIComponent("INV-" + m[1])}`);
    for (const inv of (r.invoices || []).filter((i) => codeKey(i.invoice_number) === "INV-" + m[1])) {
      const before = out.length;
      const so = codeKey(inv.reference_number).match(/SO-?(\d+)/);
      if (so) await bySoDigits(so[1], `SO-${so[1]}`);
      if (out.length === before) {
        out.push({
          source: "zoho",
          kind: "invoice",
          id: INVOICE_ID_PREFIX + inv.invoice_id,
          number: inv.invoice_number,
          customer: inv.customer_name || "",
          date: inv.date || "",
          status: inv.status || "",
        });
      }
    }
  }
  return out;
}

// Our own InFlow orders that are picked from their dispatch record
// (2026-12-30): the order whose number is EXACTLY the code (case and spaces
// aside — also without the "SO-" the PDA puts in front of typed digits) and
// that has a dispatch record made from it. Left out: a closed record (its
// number goes in info.closed, for the PDA to say so) and a number already
// picked through the office InFlow server — one path per order, so its Zoho
// stock is never deducted twice. Before this, the search was a loose one
// over every order of ours; the PDA has not used it since 2026-12-17.
async function inflowCandidates(d, up, info = {}) {
  const forms = [...new Set([up, up.replace(/^SO-/, "")])].filter((c) => c.length >= 3 && c.length <= 80);
  if (!forms.length) return [];
  const exact = (c) => new RegExp("^\\s*" + c.split("").map(escapeRegex).join("\\s*") + "\\s*$", "i");
  const orders = await d
    .collection(INFLOW_ORDERS)
    .find({ $or: forms.map((c) => ({ invoiceNumber: exact(c) })), isCreditNote: { $ne: true } }, { projection: { source: 1, totalAmount: 1, lineItems: 1, invoiceNumber: 1, customNumber: 1, customerName: 1, invoiceDate: 1 } })
    .sort({ invoiceDate: -1 })
    .limit(10)
    .toArray();
  if (!orders.length) return [];
  const [recs, office] = await Promise.all([
    d.collection(DISPATCH)
      .find({ linkedOrderId: { $in: orders.map((o) => o._id) } }, { projection: { linkedOrderId: 1, closed: 1, lineItems: 1, fromOrder: 1 } })
      .toArray(),
    d.collection(PICKS)
      .find({ source: "inflow", orderId: { $in: orders.map((o) => codeKey(o.invoiceNumber)) }, status: { $ne: DISCARDED } }, { projection: { orderId: 1 } })
      .toArray(),
  ]);
  const recOf = new Map(recs.map((r) => [String(r.linkedOrderId), r]));
  const viaOffice = new Set(office.map((p) => p.orderId));
  const out = [];
  for (const o of orders) {
    let rec = recOf.get(String(o._id));
    if (viaOffice.has(codeKey(o.invoiceNumber))) continue;
    // a record made separately and linked later is not picked through here
    if (rec && !rec.fromOrder) continue;
    // An order made in the dashboard with no dispatch record (none of its
    // lines has a barcode, 2026-12-31): picked from the order itself.
    if (!rec) {
      if (o.source !== "upload" || Number(o.totalAmount) < 0) continue;
      rec = { lineItems: o.lineItems || [] };
    }
    if (rec.closed) {
      info.closed = (info.closed || []).concat(o.invoiceNumber);
      continue;
    }
    out.push({
      source: "inflow",
      id: String(o._id),
      number: o.invoiceNumber,
      // the order's custom number, shown beside the customer — the order is found by its system number only
      customNumber: o.customNumber || "",
      customer: o.customerName || "",
      date: o.invoiceDate ? new Date(o.invoiceDate).toISOString().slice(0, 10) : "",
      status: "",
      lines: (rec.lineItems || []).filter((l) => l && !l.removed).length,
      dispatch: !!rec._id,
    });
  }
  return out;
}

// What a scanned code is, when it matches no line on the order (2026-12-17):
// the register's item with that SKU or barcode, exact (case ignored; an
// EAN-13 read with or without its leading 0), so the picker hears which
// wrong item they hold. Never a partial or name match — the old picking
// system's LIKE '%code%' could name an unrelated item.
router.get("/lookup", PICK, async (req, res) => {
  try {
    const code = clean(req.query.code).slice(0, 80);
    if (code.length < 3) return res.json({ success: true, items: [] });
    // as scanned, upper / lower case, and a numeric code with 0 to 6 leading
    // zeros (UPC-A 12 digits = EAN-13 with a 0) — plain $in, so the indexes serve it
    const forms = new Set([code, code.toUpperCase(), code.toLowerCase()]);
    if (/^\d{8,14}$/.test(code)) {
      const bare = code.replace(/^0+/, "");
      for (let n = bare.length; n <= 14; n++) forms.add(bare.padStart(n, "0"));
    }
    const list = [...forms];
    const d = await db();
    const proj = { projection: { _id: 0, sku: 1, name: 1, location: 1, imageId: 1 } };
    let items = await d.collection(STOCK_ITEMS)
      .find({ active: true, $or: [{ sku: { $in: list } }, { barcodes: { $in: list } }] }, proj)
      .limit(5)
      .toArray();
    // a mixed-case SKU typed in another case ("16257-incell" → 16257-Incell)
    if (!items.length) {
      items = await d.collection(STOCK_ITEMS).find({ active: true, sku: code }, proj).collation({ locale: "en", strength: 2 }).limit(5).toArray();
    }
    return res.json({ success: true, items: items.map((i) => ({ sku: i.sku, name: i.name || "", location: clean(i.location), image: imageUrlFromId(i.imageId) || "" })) });
  } catch (e) {
    console.error("Picking lookup error:", e);
    return res.status(500).json({ success: false, message: "Lookup failed" });
  }
});

router.get("/find", PICK, async (req, res) => {
  try {
    let up = codeKey(req.query.code);
    if (!up) return res.status(400).json({ success: false, message: "Scan or type the order number" });
    // The system's own order numbers (ISO-10001: an InFlow order made in the
    // dashboard — the barcode on its pick sheet) are InFlow orders whichever
    // way the PDA's switch stands (user 2026-12-30): looked up among our own
    // orders only, Zoho is not asked. ISO10001 is read as ISO-10001.
    const iso = up.match(/^ISO-*(\d{1,9})$/);
    if (iso) up = "ISO-" + iso[1];
    // source (2026-12-17): the pick page's Zoho / InFlow switch — InFlow
    // numbers start with SO- too. None given (an older page) = both.
    const only = iso ? "inflow" : req.query.source === "zoho" || req.query.source === "inflow" ? req.query.source : "";
    const d = await db();
    let zohoError = null;
    const info = {};
    const [zoho, inflow] = await Promise.all([
      only === "inflow" ? [] : zohoCandidates(up).catch((e) => { zohoError = e.message; return []; }),
      only === "zoho" ? [] : inflowCandidates(d, up, info),
    ]);
    const all = zoho.concat(inflow);
    for (const source of ["zoho", "inflow"]) {
      const picks = await lastPicks(d, source, all.filter((c) => c.source === source).map((c) => c.id));
      all.filter((c) => c.source === source).forEach((c) => {
        c.lastPick = picks.done.get(String(c.id)) || null;
        c.picking = picks.picking.get(String(c.id)) || null;
      });
    }
    if (!all.length) {
      return res.json({
        success: true,
        candidates: [],
        // closed in Order Dispatch: not picked until it is reopened there
        ...(info.closed ? { closed: info.closed } : {}),
        message: zohoError
          ? `Zoho couldn't be checked (${zohoError})${only ? "" : ` and no InFlow order matches ${up}`}`
          : `No ${only === "zoho" ? "Zoho " : only === "inflow" ? "InFlow " : ""}order found for ${up}`,
      });
    }
    return res.json({ success: true, candidates: all, zohoError });
  } catch (e) {
    console.error("Picking find error:", e);
    return res.status(500).json({ success: false, message: "Couldn't look the order up — try again" });
  }
});

// ── an order from the office InFlow server ───────────────────────────
// Body: what the office server answered — { orderNumber, orderDate,
// lineItems: [{ SKU, Description, QuantityOrdered }] }. Kept (replacing the
// last copy) for /start and /submit; answers the order as /find would, with
// its pick status. The lines come from the device here — this server can't
// reach the office one to check them.
router.post("/inflow-order", PICK, async (req, res) => {
  try {
    const b = req.body || {};
    const number = clean(b.orderNumber).slice(0, 80);
    const items = Array.isArray(b.lineItems) ? b.lineItems : null;
    if (!number || !items) return res.status(400).json({ success: false, message: "Bad InFlow order" });
    if (items.length > MAX_OFFICE_LINES) return res.status(400).json({ success: false, message: `More than ${MAX_OFFICE_LINES} lines` });
    // a line's key: its SKU (or name) + which copy of it — stays with the line
    // if the order is fetched again in another order
    const seen = new Map();
    const lines = items.map((l) => {
      const sku = clean(l && l.SKU).slice(0, 80);
      const name = clean(l && l.Description).slice(0, 300);
      const qty = Math.max(0, Math.min(100000, Math.round(Number(l && l.QuantityOrdered) || 0)));
      const base = codeKey(sku) || codeKey(name).slice(0, 40) || "LINE";
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      return { key: `${base}#${n}`, sku, name, qty };
    });
    // InFlow's own (office) time, sent as if it were UTC: the date as written
    const date = (String(b.orderDate || "").match(/^\d{4}-\d{2}-\d{2}/) || [""])[0];
    const id = codeKey(number);
    const d = await db();
    await d.collection(INFLOW_OFFICE).updateOne(
      { _id: id },
      { $set: { number, date, lines, fetchedAt: new Date(), fetchedBy: actor(req) } },
      { upsert: true },
    );
    const picks = await lastPicks(d, "inflow", [id]);
    return res.json({
      success: true,
      candidate: {
        source: "inflow", id, number, customer: "", date, status: "", lines: lines.length,
        lastPick: picks.done.get(id) || null,
        picking: picks.picking.get(id) || null,
      },
    });
  } catch (e) {
    console.error("Picking InFlow order error:", e);
    return res.status(500).json({ success: false, message: "Couldn't keep the InFlow order — try again" });
  }
});

// ── one order's lines ───────────────────────────────────────────────
// { order, lines: [{ key, sku, name, qty, codes, location }] } — codes are
// what a scan may match (Zoho: the SKU; InFlow: our SKU and the customer's
// barcode).
async function loadOrder(d, source, id) {
  // a Zoho invoice with no sales order, picked as itself (2026-12-22)
  const invoiceId = source === "zoho" && (String(id).match(/^inv-(\d{6,25})$/) || [])[1];
  if (invoiceId) {
    let r;
    try {
      r = await zget(`/invoices/${invoiceId}`);
    } catch (e) {
      return { error: `Zoho: ${e.message}`, status: 502 };
    }
    const inv = r.invoice;
    if (!inv) return { error: "Invoice not found", status: 404 };
    if (/void/i.test(inv.status || "")) return { error: `${inv.invoice_number} is void`, status: 409 };
    return {
      order: { source, kind: "invoice", id: INVOICE_ID_PREFIX + inv.invoice_id, number: inv.invoice_number, customer: inv.customer_name || "", date: inv.date || "", status: inv.status || "", reference: inv.reference_number || "" },
      lines: (inv.line_items || []).map((l) => ({
        key: String(l.line_item_id),
        sku: clean(l.sku),
        name: clean(l.name),
        qty: Math.max(0, Math.round(Number(l.quantity) || 0)),
        codes: [codeKey(l.sku)].filter(Boolean),
      })),
    };
  }
  if (source === "zoho") {
    if (!/^\d{6,25}$/.test(String(id))) return { error: "Bad order id", status: 400 };
    let r;
    try {
      r = await zget(`/salesorders/${id}`);
    } catch (e) {
      return { error: `Zoho: ${e.message}`, status: 502 };
    }
    const so = r.salesorder;
    if (!so) return { error: "Sales order not found", status: 404 };
    const status = so.order_status || so.status || "";
    if (/void/i.test(status)) return { error: `${so.salesorder_number} is void`, status: 409 };
    return {
      order: { source, id: String(so.salesorder_id), number: so.salesorder_number, customer: so.customer_name || "", date: so.date || "", status, reference: so.reference_number || "" },
      lines: (so.line_items || []).map((l) => ({
        key: String(l.line_item_id),
        sku: clean(l.sku),
        name: clean(l.name),
        qty: Math.max(0, Math.round(Number(l.quantity) || 0)),
        codes: [codeKey(l.sku)].filter(Boolean),
      })),
    };
  }
  // an order from the office InFlow server: the copy the PDA last sent
  if (source === "inflow" && !/^[a-f0-9]{24}$/i.test(String(id))) {
    const o = await d.collection(INFLOW_OFFICE).findOne({ _id: codeKey(id) });
    if (!o) return { error: "Look the InFlow order up again on the office Wi-Fi", status: 404 };
    return {
      order: { source, id: o._id, number: o.number, customer: o.customer || "", date: o.date || "", status: "" },
      lines: o.lines.map((l) => ({ key: l.key, sku: l.sku, name: l.name, qty: l.qty, codes: [codeKey(l.sku)].filter(Boolean) })),
    };
  }
  if (source === "inflow") {
    if (!ObjectId.isValid(String(id))) return { error: "Bad order id", status: 400 };
    const o = await d.collection(INFLOW_ORDERS).findOne({ _id: new ObjectId(String(id)) });
    if (!o) return { error: "InFlow order not found", status: 404 };
    // An order with a dispatch record made from it (2026-12-30) is picked
    // from that record: its lines by their place there ("d<index>" — places
    // never move, a line taken off the order is only marked removed). What
    // Order Dispatch recorded itself (batches that are not a pick's) is
    // already gone, so the pick offers the rest; a line with nothing left
    // is left out. The picks' own batches are not taken off — a pick record
    // keeps its total count across "Pick again".
    const rec = await d.collection(DISPATCH).findOne({ linkedOrderId: o._id, fromOrder: true }, { projection: { lineItems: 1, dispatchBatches: 1, closed: 1 } });
    if (rec) {
      const byPicks = new Map();
      for (const b of rec.dispatchBatches || []) {
        if (!b || !b.pick) continue;
        for (const bl of b.lines || []) byPicks.set(bl.lineIndex, (byPicks.get(bl.lineIndex) || 0) + (Number(bl.qty) || 0));
      }
      const lines = [];
      (rec.lineItems || []).forEach((l, i) => {
        if (!l || l.removed) return;
        const elsewhere = Math.max(0, (Number(l.dispatchedQty) || 0) - (byPicks.get(i) || 0));
        const qty = Math.max(0, Math.round(Number(l.quantity) || 0) - elsewhere);
        if (!qty) return;
        lines.push({
          key: "d" + i,
          sku: clean(l.imbSku || l.sku),
          barcode: clean(l.sku),
          name: clean(l.description),
          qty,
          codes: [...new Set([codeKey(l.imbSku), codeKey(l.sku)].filter(Boolean))],
        });
      });
      return {
        order: {
          source, id: String(o._id), number: o.invoiceNumber, customer: o.customerName || "",
          date: o.invoiceDate ? new Date(o.invoiceDate).toISOString().slice(0, 10) : "", status: "",
          customNumber: o.customNumber || "",
          dispatchId: String(rec._id), ...(rec.closed ? { closed: true } : {}),
        },
        lines,
      };
    }
    return {
      order: { source, id: String(o._id), number: o.invoiceNumber, customer: o.customerName || "", date: o.invoiceDate ? new Date(o.invoiceDate).toISOString().slice(0, 10) : "", status: "" },
      lines: (o.lineItems || []).map((l, i) => ({
        // by the line's own id, so an edit of the order never moves a count
        key: l && l.lineId ? "l" + l.lineId : "i" + i,
        sku: clean(l.imbSku || l.sku),
        barcode: clean(l.sku),
        name: clean(l.description),
        qty: Math.max(0, Math.round(Number(l.quantity) || 0)),
        codes: [...new Set([codeKey(l.imbSku), codeKey(l.sku)].filter(Boolean))],
      })),
    };
  }
  return { error: "Unknown order source", status: 400 };
}

// Bin locations and photos from the stock register, then the lines in shelf
// order: lines with a bin by the bin, then other notes ("N/A",
// "Discontinue"), then no location at all; the order's own line order breaks
// ties. The photo (2026-12-17) is the website's public URL of the item's main
// image — no Zoho call; "" = no photo. Not stored on the pick record.
async function withLocations(d, lines) {
  const skus = [...new Set(lines.map((l) => l.sku).filter(Boolean))];
  const items = skus.length
    ? await d.collection(STOCK_ITEMS).find({ sku: { $in: skus } }, { projection: { sku: 1, location: 1, imageId: 1, barcodes: 1 } }).toArray()
    : [];
  const bySku = new Map(items.map((i) => [String(i.sku), i]));
  lines.forEach((l, i) => {
    const it = bySku.get(l.sku) || {};
    // the maker's barcodes from the register (Zoho's "Barcode" field,
    // 2026-12-17): a scan of the box's EAN finds the line, matched exactly
    // on the PDA — no lookup per scan. Kept apart from `codes`, whose
    // plain-SKU fallback ("16269" → "16269-INCELL") must not reach them.
    l.barcodes = [...new Set((it.barcodes || []).map(codeKey).filter((c) => c && !l.codes.includes(c)))];
    if (!l.barcode && l.barcodes.length) l.barcode = (it.barcodes || [])[0];
    l.location = clean(it.location);
    l.bin = binOf(l.location);
    l.image = imageUrlFromId(it.imageId) || "";
    l.order = i;
  });
  return sortByShelf(lines);
}

router.get("/order", PICK, async (req, res) => {
  try {
    const d = await db();
    const r = await loadOrder(d, String(req.query.source || ""), String(req.query.id || ""));
    if (r.error) return res.status(r.status).json({ success: false, message: r.error });
    const lines = await withLocations(d, r.lines);
    const { previousPicks, inProgress } = await orderPicks(d, r.order);
    return res.json({ success: true, order: r.order, lines, previousPicks, inProgress, shortReasons: SHORT_REASONS });
  } catch (e) {
    console.error("Picking order error:", e);
    return res.status(500).json({ success: false, message: "Couldn't load the order — try again" });
  }
});

// ── a pick's lines ──────────────────────────────────────────────────
// The order's lines (authoritative names / quantities) + what the device
// says was picked. strict (submit): an impossible count or a short line
// without a reason is refused; otherwise (progress) counts are clamped.
// More than ordered is allowed (user 2026-12-17): `over` says by how much.
const scansOf = (s) => (Array.isArray(s.scans) ? s.scans : [])
  .slice(0, MAX_SCANS_PER_LINE)
  .map((x) => ({ at: new Date(x && x.at), code: clean(x && x.code).slice(0, 80) }))
  .filter((x) => !isNaN(x.at));
const MAX_EXTRA_LINES = 50;
const MAX_EXTRA_QTY = 9999;

function pickLines(orderLines, sentLines, strict) {
  const list = Array.isArray(sentLines) ? sentLines : [];
  // an entry marked extra never counts for an order line, whatever its key
  const sent = new Map(list.filter((l) => !(l && l.extra === true)).map((l) => [String(l && l.key), l || {}]));
  const out = orderLines.map((l) => {
    const s = sent.get(l.key) || {};
    let picked = Math.round(Number(s.picked) || 0);
    if (picked < 0 || picked > l.qty + MAX_EXTRA_QTY) {
      if (strict) throw userError(`${l.sku || l.name}: picked ${picked} of ${l.qty}`);
      picked = Math.min(Math.max(picked, 0), l.qty + MAX_EXTRA_QTY);
    }
    const short = Math.max(0, l.qty - picked);
    const over = Math.max(0, picked - l.qty);
    const reason = short ? clean(s.reason).slice(0, 120) : "";
    if (strict && short && !reason) throw userError(`${l.sku || l.name}: say why ${short} ${short === 1 ? "is" : "are"} short`);
    const scans = scansOf(s);
    return {
      key: l.key,
      sku: l.sku,
      barcode: l.barcode || undefined,
      name: l.name,
      location: l.location,
      ordered: l.qty,
      picked,
      short,
      ...(over ? { over } : {}),
      reason,
      scanned: scans.length,
      tapped: Math.max(0, Math.round(Number(s.taps) || 0)),
      scans,
    };
  });
  // Items scanned that are NOT on the order (user 2026-12-17): a line of
  // their own, ordered 0, as the PDA counted them — the PDA named them from
  // the register (GET /lookup). Shown like a short line; an InFlow pick
  // deducts them in Zoho too (planAdjustment, 2026-12-22). A line taken back
  // to 0 is dropped.
  const own = new Set(orderLines.map((l) => l.key));
  const seen = new Set();
  for (const s of list) {
    if (!s || s.extra !== true) continue;
    const key = clean(s.key).slice(0, 100);
    if (!key || own.has(key) || seen.has(key)) continue;
    let picked = Math.round(Number(s.picked) || 0);
    if (picked <= 0) continue;
    const sku = clean(s.sku).slice(0, 80);
    if (picked > MAX_EXTRA_QTY) {
      if (strict) throw userError(`${sku || "An item not on the order"}: picked ${picked}`);
      picked = MAX_EXTRA_QTY;
    }
    if (seen.size >= MAX_EXTRA_LINES) {
      if (strict) throw userError(`More than ${MAX_EXTRA_LINES} items not on the order`);
      break;
    }
    seen.add(key);
    const scans = scansOf(s);
    out.push({
      key,
      extra: true,
      sku,
      name: clean(s.name).slice(0, 300),
      location: clean(s.location).slice(0, 120),
      ordered: 0,
      picked,
      short: 0,
      reason: "",
      scanned: scans.length,
      tapped: Math.max(0, Math.round(Number(s.taps) || 0)),
      scans,
    });
  }
  return out;
}

// the order's own lines make the counts; what was picked beyond them is
// counted apart — more than ordered (over / overLines) and items not on the
// order (extra / extraLines) — so "12 of 12 picked" stays true
const totalsOf = (all) => {
  const lines = all.filter((l) => !l.extra);
  const extra = all.filter((l) => l.extra);
  return {
    lines: lines.length,
    ordered: lines.reduce((n, l) => n + l.ordered, 0),
    picked: lines.reduce((n, l) => n + Math.min(l.picked, l.ordered), 0),
    short: lines.reduce((n, l) => n + l.short, 0),
    shortLines: lines.filter((l) => l.short).length,
    over: lines.reduce((n, l) => n + (l.over || 0), 0),
    overLines: lines.filter((l) => l.over).length,
    extra: extra.reduce((n, l) => n + l.picked, 0),
    extraLines: extra.length,
  };
};

// ── start a pick ─────────────────────────────────────────────────────
// Body: { clientId, source, id, fresh }. Loads the order (one Zoho read) and
// opens its pick record — status "picking", startedAt = now (server clock),
// every line at 0 picked. A retry with the same clientId returns the same
// record.
// Resume from the server (user 2026-12-16): when the picker already has an
// unfinished pick of this order (last 7 days, any device), nothing is
// created — the answer carries `resumable` (its clientId, start time and the
// counts saved by /progress) for the PDA to carry on. fresh: true = start
// over: the picker's unfinished picks of this order become "discarded" and a
// new one is opened.
router.post("/start", PICK, async (req, res) => {
  try {
    const b = req.body || {};
    const clientId = validClientId(b.clientId);
    if (!clientId) return res.status(400).json({ success: false, message: "Bad pick id — reload the page" });
    const d = await db();
    const r = await loadOrder(d, String(b.source || ""), String(b.id || ""));
    if (r.error) return res.status(r.status).json({ success: false, message: r.error });
    const lines = await withLocations(d, r.lines);

    let record = await d.collection(PICKS).findOne({ clientId });
    // an order picked from its dispatch record (2026-12-30): a NEW pick is
    // not opened on a closed record, or when Order Dispatch has dispatched
    // everything and nothing was ever picked (a pick already open goes on)
    if (r.order.dispatchId && !record) {
      const before = await d.collection(PICKS).findOne({ source: r.order.source, orderId: r.order.id, status: { $ne: DISCARDED } }, { projection: { _id: 1, status: 1 } });
      if (r.order.closed && !(before && before.status === PICKING)) {
        return res.status(409).json({ success: false, message: `${r.order.number} is closed in Order Dispatch — reopen it there before picking` });
      }
      if (!r.lines.length && !before) {
        return res.status(409).json({ success: false, message: `Everything on ${r.order.number} is already dispatched — nothing to pick` });
      }
    }
    if (record && (record.source !== r.order.source || record.orderId !== r.order.id)) {
      return res.status(409).json({ success: false, message: "This pick id belongs to another order — reload the page" });
    }
    if (!record) {
      const now = new Date();
      const me = actor(req);
      // the order's open pick — at most one (the unique index)
      const cur = await d.collection(PICKS).find({ source: r.order.source, orderId: r.order.id, status: PICKING }).sort({ startedAt: -1 }).limit(1).next();
      const carryOn = async (rec, extra) => {
        const { previousPicks, inProgress } = await orderPicks(d, r.order, rec.clientId);
        return res.json({
          success: true,
          order: r.order,
          lines,
          previousPicks,
          inProgress: inProgress.filter((p) => p.picker !== me),
          shortReasons: SHORT_REASONS,
          resumable: carryOf(rec),
          ...extra,
        });
      };
      if (cur && cur.picker !== me) {
        // someone else picking it now: locked — show who, nothing is created
        if (isLocking(cur, +now)) {
          return res.json({ success: true, order: r.order, locked: lockInfo(cur), message: `${cur.picker} is picking ${r.order.number}` });
        }
        // on hold (or idle past the lock): take it over with its progress, or
        // start over (b.fresh) — the PDA asks which
        if (b.takeOver && String(b.takeOver) === String(cur._id)) {
          const taken = await d.collection(PICKS).findOneAndUpdate(
            { _id: cur._id, status: PICKING, picker: cur.picker },
            {
              // progressAt: the new picker's lock starts now
              $set: { picker: me, heldMs: heldMsOf(cur, +now), progressAt: now },
              $unset: { heldAt: "", heldBy: "" },
              $push: { handovers: { from: cur.picker, to: me, at: now } },
            },
            { returnDocument: "after" },
          );
          const rec = taken && (taken.value !== undefined ? taken.value : taken);
          if (!rec || !rec._id) return res.status(409).json({ success: false, message: "Someone else just opened this pick — try again" });
          return carryOn(rec, { takenOver: { from: cur.picker } });
        }
        if (b.fresh !== true) {
          return res.json({
            success: true,
            order: r.order,
            held: { _id: cur._id, by: cur.picker, startedAt: cur.startedAt, heldAt: cur.heldAt || null, lastAt: new Date(lastActivity(cur)), totals: cur.totals },
            message: `${cur.picker} has an unfinished pick of ${r.order.number}`,
          });
        }
        await dropOpen(d, cur, `started over by ${me}`, me);
      } else if (cur) {
        // the picker's own unfinished pick: carry on (the PDA asks), or start over
        if (b.fresh !== true) return carryOn(cur);
        await dropOpen(d, cur, "started over", me);
      }
      // Pick again (2026-12-24): one record per order — the order's latest
      // submitted record is picked again, with its counts (the PDA sends
      // reopen: true; older pages still get a new record)
      if (b.reopen === true) {
        const last = await d.collection(PICKS).find({ source: r.order.source, orderId: r.order.id, ...SUBMITTED_Q }).sort({ submittedAt: -1 }).limit(1).next();
        if (last) {
          const a = last.zohoAdjustment;
          if (a && a.status === "pending" && +now - new Date(a.at) < ADJUST_STALE_MS) {
            return res.status(409).json({ success: false, message: `The Zoho stock of the last pick of ${r.order.number} is still being deducted — try again in a minute` });
          }
          const { sent, removed } = carryCounts(lines, last.lines);
          const out = pickLines(lines, sent, false);
          const totals = totalsOf(out);
          let rec;
          try {
            const u = await d.collection(PICKS).findOneAndUpdate(
              { _id: last._id, ...SUBMITTED_Q },
              {
                $set: {
                  status: PICKING,
                  clientId,
                  picker: me,
                  orderNumber: r.order.number,
                  customer: r.order.customer,
                  orderDate: r.order.date,
                  ...(r.order.dispatchId ? { dispatchId: r.order.dispatchId } : {}),
                  lines: out,
                  totals,
                  complete: totals.short === 0,
                  startedAt: now,
                  submittedAt: null,
                  progressAt: null,
                  day: melbourneDay(now),
                  durationSec: null,
                  device: clean(req.get("user-agent")).slice(0, 200),
                  reopen: { at: now, by: me, n: submitsOf(last) + 1, prevSubmittedAt: last.submittedAt || null, prevPicker: last.picker || null },
                  reopenPrev: snapshotOf(last),
                },
                $unset: { heldAt: "", heldBy: "", heldMs: "" },
                ...(last.clientId ? { $push: { pastClientIds: last.clientId } } : {}),
              },
              { returnDocument: "after" },
            );
            rec = u && (u.value !== undefined ? u.value : u);
          } catch (e) {
            if (!(e && e.code === 11000)) throw e;
            // another PDA opened this order a moment ago
            const other = await d.collection(PICKS).findOne({ source: r.order.source, orderId: r.order.id, status: PICKING });
            if (other && other.picker !== me) {
              return res.json({ success: true, order: r.order, locked: lockInfo(other), message: `${other.picker} is picking ${r.order.number}` });
            }
            throw e;
          }
          if (!rec || !rec._id) return res.status(409).json({ success: false, message: "Someone else just opened this order — try again" });
          const { previousPicks, inProgress } = await orderPicks(d, r.order, clientId);
          return res.json({
            success: true,
            order: r.order,
            lines,
            previousPicks,
            inProgress,
            shortReasons: SHORT_REASONS,
            reopened: { ...carryOf(rec), n: rec.reopen.n, prevSubmittedAt: rec.reopen.prevSubmittedAt, prevPicker: rec.reopen.prevPicker, removed },
          });
        }
      }
      const out = pickLines(lines, [], false);
      const totals = totalsOf(out);
      const doc = {
        clientId,
        status: PICKING,
        source: r.order.source,
        orderId: r.order.id,
        orderNumber: r.order.number,
        customer: r.order.customer,
        orderDate: r.order.date,
        // its dispatch record (Order Dispatch), when the order is picked from one
        ...(r.order.dispatchId ? { dispatchId: r.order.dispatchId } : {}),
        lines: out,
        totals,
        complete: false,
        picker: actor(req),
        startedAt: now,
        submittedAt: null,
        progressAt: null,
        day: melbourneDay(now),
        durationSec: null,
        device: clean(req.get("user-agent")).slice(0, 200),
      };
      try {
        const ins = await d.collection(PICKS).insertOne(doc);
        record = { ...doc, _id: ins.insertedId };
      } catch (e) {
        if (!(e && e.code === 11000)) throw e;
        record = await d.collection(PICKS).findOne({ clientId });
        if (!record) {
          // not our clientId: another PDA opened this order a moment ago
          const other = await d.collection(PICKS).findOne({ source: r.order.source, orderId: r.order.id, status: PICKING });
          if (other && other.picker !== me) {
            return res.json({ success: true, order: r.order, locked: lockInfo(other), message: `${other.picker} is picking ${r.order.number}` });
          }
          throw e;
        }
      }
    }
    const { previousPicks, inProgress } = await orderPicks(d, r.order, clientId);
    return res.json({
      success: true,
      order: r.order,
      lines,
      previousPicks,
      inProgress,
      shortReasons: SHORT_REASONS,
      record: { _id: record._id, status: record.status, startedAt: record.startedAt },
    });
  } catch (e) {
    console.error("Picking start error:", e);
    return res.status(500).json({ success: false, message: "Couldn't open the order — try again" });
  }
});

// ── progress while picking ───────────────────────────────────────────
// Body: { clientId, lines: [{ key, picked, reason, scans, taps }] }. Sent
// quietly by the PDA a moment after each scan / tap, so Pick Records shows
// how far an unfinished pick got. No Zoho call: the lines come from the
// record. Only the picker's own record, and only while it is "picking".
router.post("/progress", PICK, async (req, res) => {
  try {
    const b = req.body || {};
    const clientId = validClientId(b.clientId);
    if (!clientId) return res.status(400).json({ success: false, message: "Bad pick id" });
    const d = await db();
    const rec = await d.collection(PICKS).findOne({ clientId }, { projection: { status: 1, picker: 1, lines: 1, discardNote: 1, heldAt: 1, heldMs: 1, handovers: 1 } });
    if (!rec) {
      const former = await formerClientId(d, clientId);
      if (former) return res.json({ success: true, ignored: former.dropped ? DISCARDED : SUBMITTED, note: former.dropped ? "dropped" : "picked again since" });
      return res.status(404).json({ success: false, message: "Pick not found" });
    }
    if (rec.picker !== actor(req)) {
      // a colleague took this pick over: this PDA's copy is dead
      if ((rec.handovers || []).some((h) => h.from === actor(req))) return res.json({ success: true, ignored: "taken", note: `taken over by ${rec.picker}` });
      return res.status(403).json({ success: false, message: "Not your pick" });
    }
    if (rec.status !== PICKING) return res.json({ success: true, ignored: rec.status, note: rec.discardNote || "" });
    // the order's lines from the record; items not on the order come from the PDA
    const orderLines = (rec.lines || []).filter((l) => !l.extra).map((l) => ({ key: l.key, sku: l.sku, barcode: l.barcode, name: l.name, location: l.location, qty: l.ordered }));
    const out = pickLines(orderLines, b.lines, false);
    const totals = totalsOf(out);
    const now = new Date();
    // on hold: b.hold (put on hold now, with these last counts); otherwise
    // the picker is picking it again
    const hold = b.hold === true;
    const set = { lines: out, totals, complete: totals.short === 0, progressAt: now };
    const update = { $set: set };
    if (hold) {
      if (!rec.heldAt) Object.assign(set, { heldAt: now, heldBy: actor(req) });
    } else if (rec.heldAt) {
      set.heldMs = heldMsOf(rec, +now);
      update.$unset = { heldAt: "", heldBy: "" };
    }
    await d.collection(PICKS).updateOne({ _id: rec._id, status: PICKING }, update);
    return res.json({ success: true, at: now, totals, held: hold });
  } catch (e) {
    console.error("Picking progress error:", e);
    return res.status(500).json({ success: false, message: "Couldn't save the progress" });
  }
});

// ── discard an unfinished pick ───────────────────────────────────────
router.post("/discard", PICK, async (req, res) => {
  try {
    const clientId = validClientId((req.body || {}).clientId);
    if (!clientId) return res.status(400).json({ success: false, message: "Bad pick id" });
    const d = await db();
    // a re-pick (2026-12-24) goes back to the pick it was submitted as
    const rec = await d.collection(PICKS).findOne({ clientId, picker: actor(req), status: PICKING });
    const ok = rec ? await dropOpen(d, rec, rec.reopenPrev ? "discarded on the PDA" : "", actor(req)) : false;
    return res.json({ success: true, discarded: ok, ...(ok && rec.reopenPrev ? { restored: true } : {}) });
  } catch (e) {
    console.error("Picking discard error:", e);
    return res.status(500).json({ success: false, message: "Couldn't discard the pick" });
  }
});

// ── submit ───────────────────────────────────────────────────────────
// Body: { clientId, source, id, startedAt, lines: [{ key, picked, reason,
// scans: [{ at, code }], taps }] }. The order is re-read, so names and
// quantities come from Zoho / InFlow, never from the device. clientId makes
// a re-sent submit (flaky Wi-Fi) land once. The record opened by /start is
// finished in place (its server start time stays); a pick with no record
// (started before 2026-12-16) is written new with the device's start time.
// ── Zoho stock for submitted InFlow picks (2026-12-17) ─────────────────
// User: "after submitting an InFlow order, create an inventory adjustment for
// all linked active items in Zoho Inventory to deduct the stock quantity;
// reason Inflow Sales Order, the order number in the note". It replaces the
// old picking system's "Inflow Recurring Adjustment".
// - linked active item = the line's SKU in the stock register (exact, or the
//   same letters in another case) with a Zoho itemId and active: true
// - quantity = what was PICKED (a short line deducts only what left), up to
//   the ordered quantity: more than ordered is listed as not deducted
//   (2026-12-17)
// - items not on the order are deducted too, all that was picked (user
//   2026-12-22: "it might be a replacement to another item in the same
//   order" — the replaced line is short, so it isn't deducted)
// - a later pick of the same order deducts only what is more than the
//   order's earlier adjustments; since 2026-12-24 a re-submit of the same
//   record also adds back what is less (an item came off the order, or its
//   quantity went down) — up to what that record deducted
// - the result is kept on the pick record (zohoAdjustment); a failure never
//   undoes the submit — a supervisor retries from Pick Records
const ADJUSTMENT_REASON = "Inflow Sales Order";
const ADJUST_WAIT_MS = 25 * 1000;     // the PDA waits this long for the answer
const ADJUST_STALE_MS = 10 * 60 * 1000; // a "pending" older than this may be retried
const ZOHO_ORG_ID = "746138234";
let zohoPost = handleZohoInventoryPostRequest; // replaced in tests

// ── a pick becomes a dispatch batch (2026-12-30) ─────────────────────────
// An InFlow order made in the dashboard is picked from its dispatch record
// (Order Dispatch): the pick's lines are that record's lines (key "d<index>")
// and every submit writes what it changed there —
//   · more than this pick's batches hold → ONE new batch (pick: { recordId,
//     n }, by the picker), like a batch recorded in Order Dispatch;
//   · less → taken off this pick's batches, the latest first (an emptied
//     batch goes);
//   · each line's dispatchedQty follows; items picked that are not on the
//     order ride on the batch as `extras`.
// The stock leaves Zoho once, with the pick's own adjustment (adjustInflowPick)
// — never with Order Dispatch's — and that outcome is shown on the batch.
// One guarded write (the record as it was read), so a batch recorded in
// Order Dispatch or an order edit in between is never overwritten; run
// twice it changes nothing. Never throws: the outcome is kept on the pick
// record (dispatchSync) and a supervisor can run it again.
const pickBatchOf = (b, recId) => !!(b && b.pick && String(b.pick.recordId) === String(recId));
const extraKey = (x) => codeKey(x && x.sku) || "N:" + codeKey(x && x.name);
const qn = (v) => Math.max(0, Math.round(Number(v) || 0));

async function syncPickOnce(d, recId) {
  const rec = await d.collection(PICKS).findOne({ _id: recId }, { projection: { "lines.scans": 0, reopenPrev: 0 } });
  if (!rec || !rec.dispatchId || !ObjectId.isValid(String(rec.dispatchId))) return { status: "skipped" };
  if (!isSubmitted(rec)) return { status: "skipped", message: "The pick is not submitted" };
  const _id = new ObjectId(String(rec.dispatchId));
  const n = submitsOf(rec);
  for (let attempt = 0; attempt < 5; attempt++) {
    const doc = await d.collection(DISPATCH).findOne({ _id }, { projection: { lineItems: 1, dispatchBatches: 1, updatedAt: 1, invoiceNumber: 1 } });
    if (!doc) return { status: "failed", error: "The dispatch record of this order no longer exists" };
    const items = Array.isArray(doc.lineItems) ? doc.lineItems : [];
    const batches = (Array.isArray(doc.dispatchBatches) ? doc.dispatchBatches : []).map((b) => ({
      ...b,
      lines: (b.lines || []).map((l) => ({ ...l })),
      ...(Array.isArray(b.extras) ? { extras: b.extras.map((x) => ({ ...x })) } : {}),
    }));
    const mine = (b) => pickBatchOf(b, rec._id);

    // what this pick's batches hold now
    const held = new Map();
    const heldX = new Map();
    for (const b of batches) {
      if (!mine(b)) continue;
      for (const l of b.lines) held.set(l.lineIndex, (held.get(l.lineIndex) || 0) + qn(l.qty));
      for (const x of b.extras || []) heldX.set(extraKey(x), (heldX.get(extraKey(x)) || 0) + qn(x.qty));
    }
    // what the pick says now: per order line everything the warehouse
    // submitted — more than ordered included, it left the shelf all the same
    // (user 2026-12-31; before that a line stopped at its ordered quantity)
    const want = new Map();
    const wantX = new Map();
    for (const l of rec.lines || []) {
      if (l.extra) {
        if (qn(l.picked) > 0) {
          const k = extraKey(l);
          const cur = wantX.get(k) || { sku: clean(l.sku), name: clean(l.name), qty: 0 };
          cur.qty += qn(l.picked);
          wantX.set(k, cur);
        }
        continue;
      }
      const m = /^d(\d+)$/.exec(String(l.key || ""));
      if (!m) continue;
      const idx = Number(m[1]);
      const li = items[idx];
      if (!li) continue;
      want.set(idx, (want.get(idx) || 0) + qn(l.picked));
    }

    const now = new Date();
    const set = { updatedAt: now };
    const added = [];
    const addedX = [];
    const touched = new Set();
    let taken = 0;
    // off this pick's batches, the latest first
    const takeOff = (left, pickFrom) => {
      let got = 0;
      for (let i = batches.length - 1; i >= 0 && left > 0; i--) {
        const b = batches[i];
        if (!mine(b)) continue;
        for (const e of pickFrom(b)) {
          if (left <= 0) break;
          const t = Math.min(qn(e.qty), left);
          if (!t) continue;
          e.qty = qn(e.qty) - t;
          left -= t;
          got += t;
          touched.add(b);
        }
      }
      return got;
    };
    for (const idx of new Set([...held.keys(), ...want.keys()])) {
      const delta = (want.get(idx) || 0) - (held.get(idx) || 0);
      if (!delta) continue;
      const li = items[idx] || {};
      let applied = delta;
      if (delta > 0) {
        added.push({ lineIndex: idx, imbSku: li.imbSku || "", sku: li.sku || "", description: li.description || "", qty: delta });
        set[`lineItems.${idx}.dispatchedAt`] = now;
      } else {
        applied = -takeOff(-delta, (b) => b.lines.filter((l) => l.lineIndex === idx));
        taken += -applied;
      }
      if (applied) set[`lineItems.${idx}.dispatchedQty`] = Math.max(0, qn(li.dispatchedQty) + applied);
    }
    for (const k of new Set([...heldX.keys(), ...wantX.keys()])) {
      const w = wantX.get(k);
      const delta = ((w && w.qty) || 0) - (heldX.get(k) || 0);
      if (delta > 0) addedX.push({ sku: w.sku, name: w.name, qty: delta });
      else if (delta < 0) takeOff(-delta, (b) => (b.extras || []).filter((x) => extraKey(x) === k));
    }

    const unitsOf = (b) => b.lines.reduce((s, l) => s + qn(l.qty), 0);
    const mineNow = () => batches.filter(mine);
    if (!added.length && !addedX.length && !touched.size) {
      const last = mineNow().pop();
      return { status: "done", unchanged: true, batchNo: last ? last.batchNo : null, units: mineNow().reduce((s, b) => s + unitsOf(b), 0) };
    }
    // the batches this submit changed: counts as they are now; an emptied one goes
    const removed = [];
    let kept = batches.filter((b) => {
      if (!touched.has(b)) return true;
      b.lines = b.lines.filter((l) => qn(l.qty) > 0);
      if (b.extras) {
        b.extras = b.extras.filter((x) => qn(x.qty) > 0);
        if (!b.extras.length) delete b.extras;
      }
      if (!b.lines.length && !b.extras) { removed.push(b.batchNo); return false; }
      b.units = unitsOf(b);
      b.pick = { ...b.pick, changedAt: now, changedN: n };
      return true;
    });
    let batchNo = null;
    let units = 0;
    if (added.length || addedX.length) {
      // max + 1 over the batches as they were read, so a number is not reused
      batchNo = batches.reduce((mx, b) => Math.max(mx, Number(b && b.batchNo) || 0), 0) + 1;
      units = added.reduce((s, l) => s + l.qty, 0);
      added.sort((a, b) => a.lineIndex - b.lineIndex);
      kept = kept.concat({
        batchNo,
        at: now,
        by: rec.picker || null,
        tracking: "",
        units,
        lines: added,
        pick: { recordId: String(rec._id), n },
        ...(addedX.length ? { extras: addedX } : {}),
      });
    }
    set.dispatchBatches = kept;
    const w = await d.collection(DISPATCH).updateOne({ _id, updatedAt: doc.updatedAt == null ? null : doc.updatedAt }, { $set: set });
    if (w.matchedCount) {
      const mineKept = kept.filter(mine);
      return {
        status: "done",
        ...(batchNo ? { batchNo, units } : { batchNo: mineKept.length ? mineKept[mineKept.length - 1].batchNo : null }),
        ...(taken ? { taken } : {}),
        ...(removed.length ? { removedBatches: removed } : {}),
        ...(batchNo ? { created: true } : {}),
        n,
      };
    }
    // Order Dispatch wrote in between: read again
  }
  return { status: "failed", error: "The dispatch record kept changing — try again" };
}

async function syncPickToDispatch(d, recId, by) {
  let out;
  try {
    out = await syncPickOnce(d, recId);
  } catch (e) {
    out = { status: "failed", error: clean((e && e.message) || e).slice(0, 300) };
  }
  if (out.status === "skipped" && !out.message) return null; // not an order with a dispatch record
  out = { ...out, at: new Date(), by: by || null };
  try {
    await d.collection(PICKS).updateOne({ _id: recId }, { $set: { dispatchSync: out } });
  } catch (e) {
    console.error("Pick dispatch sync: couldn't keep the outcome —", e.message);
  }
  if (out.status === "failed") console.error(`Pick ${recId}: dispatch record not updated — ${out.error}`);
  return out;
}

// The pick's Zoho outcome on the batch its submit made (also after a slow
// Zoho or a supervisor's retry). updatedAt is left alone: nothing about the
// counts changes.
async function stampPickBatch(d, rec, adj) {
  try {
    if (!rec || !rec.dispatchId || !ObjectId.isValid(String(rec.dispatchId)) || !adj) return;
    const set = {};
    const unset = {};
    const f = (name) => `dispatchBatches.$[b].${name}`;
    if (adj.status === "done") {
      set[f("inventoryAdjustmentId")] = adj.id;
      set[f("inventoryAdjustedAt")] = adj.at || new Date();
      if (adj.number) set[f("inventoryAdjustmentRef")] = adj.number;
      unset[f("inventoryAdjustmentError")] = "";
    } else if (adj.status === "failed") {
      set[f("inventoryAdjustmentError")] = adj.error || "The Zoho adjustment failed";
    } else if (adj.status === "skipped") {
      set[f("inventoryAdjustmentNote")] = adj.message || "Nothing to deduct in Zoho";
      unset[f("inventoryAdjustmentError")] = "";
    } else {
      return;
    }
    await d.collection(DISPATCH).updateOne(
      { _id: new ObjectId(String(rec.dispatchId)) },
      { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
      { arrayFilters: [{ "b.pick.recordId": String(rec._id), "b.pick.n": submitsOf(rec) }] },
    );
  } catch (e) {
    console.error("Pick dispatch stamp:", e.message);
  }
}

async function planAdjustment(d, rec) {
  // register rows for the picked SKUs: exact first, then any case.
  // Items not on the order are deducted in full (2026-12-22, a replacement
  // for a short line); before that they were skipped as "Not on the order",
  // which older records still show.
  const picked = (rec.lines || []).filter((l) => Number(l.picked) > 0);
  // more than ordered: the order sells what it lists, the rest is not deducted
  const sold = (l) => (l.extra || l.ordered == null ? Number(l.picked) : Math.min(Number(l.picked), Number(l.ordered)));
  const notOnOrder = [];
  for (const l of picked) {
    const over = Number(l.picked) - sold(l);
    if (over > 0) notOnOrder.push({ sku: clean(l.sku), name: l.name, qty: over, why: "More than ordered" });
  }
  const skus = [...new Set(picked.map((l) => clean(l.sku)).filter(Boolean))];
  const rows = skus.length
    ? await d.collection(STOCK_ITEMS)
        .find({ sku: { $in: skus } }, { projection: { sku: 1, itemId: 1, active: 1, name: 1 }, collation: { locale: "en", strength: 2 } })
        .toArray()
    : [];
  const exact = new Map(rows.map((r) => [String(r.sku), r]));
  const anyCase = new Map();
  for (const r of rows) if (!anyCase.has(codeKey(r.sku))) anyCase.set(codeKey(r.sku), r);

  // Already deducted for this order, net of what was added back: this
  // record's earlier submits (zohoAdjustments, 2026-12-24) and the order's
  // other records (picked again before one record per order).
  const others = await d.collection(PICKS)
    .find({ source: rec.source, orderId: rec.orderId, _id: { $ne: rec._id } }, { projection: { zohoAdjustment: 1, zohoAdjustments: 1 } })
    .toArray();
  const tally = (map, adjs) => {
    for (const a of adjs) {
      if (!a || a.status !== "done") continue;
      const bump = (l, q) => {
        const id = String(l.itemId);
        const c = map.get(id) || { qty: 0, sku: l.sku, name: l.name };
        c.qty += q;
        map.set(id, c);
      };
      for (const l of a.lines || []) bump(l, Number(l.qty || 0));
      for (const l of a.returned || []) bump(l, -Number(l.qty || 0));
    }
  };
  const own = new Map();
  const other = new Map();
  tally(own, rec.zohoAdjustments || []);
  for (const p of others) tally(other, [p.zohoAdjustment, ...(p.zohoAdjustments || [])]);

  const byItem = new Map();
  const seen = new Set(); // Zoho items still picked, linked or not
  const skipped = [...notOnOrder];
  for (const l of picked) {
    const sku = clean(l.sku);
    const it = sku ? exact.get(sku) || anyCase.get(codeKey(sku)) : null;
    if (it && it.itemId) seen.add(String(it.itemId));
    const why = !sku ? "No SKU" : !it ? "Not in the stock register" : !it.itemId ? "No Zoho item" : it.active !== true ? "Inactive in Zoho" : "";
    if (why) { skipped.push({ sku, name: l.name, qty: sold(l), why }); continue; }
    const id = String(it.itemId);
    const cur = byItem.get(id) || { itemId: it.itemId, sku: it.sku, name: it.name || l.name, qty: 0 };
    cur.qty += sold(l);
    byItem.set(id, cur);
  }
  // per item: this pick's count against what is already out — more is
  // deducted; less is added back, up to what THIS record took (a count
  // another record deducted is never added back from here)
  const lines = [];
  const returned = [];
  for (const [id, x] of byItem) {
    const o = (own.get(id) || {}).qty || 0;
    const left = x.qty - o - ((other.get(id) || {}).qty || 0);
    const back = left < 0 ? Math.min(-left, Math.max(0, o)) : 0;
    if (left > 0) lines.push({ ...x, qty: left });
    else if (back > 0) returned.push({ ...x, qty: back });
    else skipped.push({ sku: x.sku, name: x.name, qty: x.qty, why: "Already deducted by an earlier pick" });
  }
  // deducted by an earlier submit of this record and no longer picked at all
  // (the item came off the order): all of it back
  const gone = [...own].filter(([id, c]) => !seen.has(id) && c.qty > 0);
  if (gone.length) {
    const regs = await d.collection(STOCK_ITEMS)
      .find({ itemId: { $in: gone.map(([id]) => id) } }, { projection: { itemId: 1, active: 1, sku: 1, name: 1 } })
      .toArray();
    const byId = new Map(regs.map((r) => [String(r.itemId), r]));
    for (const [id, c] of gone) {
      const it = byId.get(id);
      if (!it || it.active !== true) { skipped.push({ sku: c.sku, name: c.name, qty: c.qty, why: "Inactive in Zoho", back: true }); continue; }
      returned.push({ itemId: it.itemId, sku: it.sku || c.sku, name: it.name || c.name, qty: c.qty });
    }
  }
  return { lines, returned, skipped };
}

// Claims the record (so a repeated submit or two retries can't post twice),
// posts the adjustment and stores the outcome. Never throws.
async function adjustInflowPick(d, recId, by) {
  const now = new Date();
  const claim = await d.collection(PICKS).findOneAndUpdate(
    {
      _id: recId,
      source: "inflow",
      status: SUBMITTED,
      $or: [
        { zohoAdjustment: { $exists: false } },
        { "zohoAdjustment.status": "failed" },
        { "zohoAdjustment.status": "pending", "zohoAdjustment.at": { $lt: new Date(+now - ADJUST_STALE_MS) } },
      ],
    },
    { $set: { zohoAdjustment: { status: "pending", at: now, by } } },
    { returnDocument: "after" },
  );
  const rec = claim && (claim.value !== undefined ? claim.value : claim);
  if (!rec || !rec._id) {
    const cur = await d.collection(PICKS).findOne({ _id: recId }, { projection: { zohoAdjustment: 1 } });
    return (cur && cur.zohoAdjustment) || null;
  }
  let out;
  try {
    const { lines, returned, skipped } = await planAdjustment(d, rec);
    if (!lines.length && !returned.length) {
      out = { status: "skipped", message: "Nothing to deduct in Zoho", skipped };
    } else {
      // a re-submit (2026-12-24) says which pick of the order it is
      const n = (rec.submits || []).length;
      const payload = {
        date: melbourneDay(rec.submittedAt ? new Date(rec.submittedAt) : now),
        reason: ADJUSTMENT_REASON,
        description: n > 1 ? `${rec.orderNumber} (pick ${n})` : rec.orderNumber,
        adjustment_type: "quantity",
        line_items: [
          ...lines.map((l) => ({ item_id: l.itemId, quantity_adjusted: -l.qty })),
          ...returned.map((l) => ({ item_id: l.itemId, quantity_adjusted: l.qty })),
        ],
      };
      const resp = await zohoPost(`https://www.zohoapis.com/inventory/v1/inventoryadjustments?organization_id=${ZOHO_ORG_ID}`, payload);
      const adj = resp && resp.inventory_adjustment;
      if (adj && adj.inventory_adjustment_id) {
        out = { status: "done", id: String(adj.inventory_adjustment_id), number: adj.reference_number || "", lines, returned, skipped };
      } else {
        const z = (resp && (resp.error || resp)) || {};
        const msg = clean(z.message || (typeof z === "string" ? z : "") || "Zoho did not return an adjustment");
        out = { status: "failed", error: msg.slice(0, 300), lines, returned, skipped };
      }
    }
  } catch (e) {
    out = { status: "failed", error: clean((e && e.message) || e).slice(0, 300) };
  }
  out = { ...out, at: new Date(), by };
  // the claim still stands: the outcome is the record's; if the record was
  // picked again meanwhile, it goes in its history (never lost)
  const w = await d.collection(PICKS).updateOne({ _id: rec._id, "zohoAdjustment.status": "pending", "zohoAdjustment.at": now }, { $set: { zohoAdjustment: out } });
  if (!w.matchedCount) await d.collection(PICKS).updateOne({ _id: rec._id }, { $push: { zohoAdjustments: out } });
  // the batch this submit made in the order's dispatch record shows it too
  await stampPickBatch(d, rec, out);
  if (out.status === "failed") console.error(`Pick ${rec.orderNumber}: Zoho adjustment failed — ${out.error}`);
  return out;
}

// the PDA waits a while; a slow Zoho finishes in the background
function adjustWithin(d, recId, by) {
  const job = adjustInflowPick(d, recId, by);
  return Promise.race([job, new Promise((r) => setTimeout(() => r({ status: "pending" }), ADJUST_WAIT_MS))]);
}

router.post("/submit", PICK, async (req, res) => {
  try {
    const b = req.body || {};
    const clientId = validClientId(b.clientId);
    const d = await db();
    const existing = clientId ? await d.collection(PICKS).findOne({ clientId }) : null;
    if (isSubmitted(existing)) return res.json({ success: true, duplicate: true, record: existing });
    if (!existing && clientId) {
      // a re-pick that was dropped, or a pick whose record was picked again since
      const former = await formerClientId(d, clientId);
      if (former && former.dropped) {
        return res.status(409).json({ success: false, taken: true, message: "This pick was dropped (released or started over) — open the order again" });
      }
      if (former) {
        const record = await d.collection(PICKS).findOne({ _id: former.record._id });
        return res.json({ success: true, duplicate: true, record });
      }
    }
    if (existing && existing.picker !== actor(req)) {
      if ((existing.handovers || []).some((h) => h.from === actor(req))) {
        return res.status(409).json({ success: false, taken: true, message: `${existing.picker} took this pick over — it can't be submitted here` });
      }
      return res.status(403).json({ success: false, message: `This pick was started by ${existing.picker}` });
    }
    if (existing && existing.status === DISCARDED) {
      return res.status(409).json({
        success: false,
        taken: true,
        message: `This pick can't be submitted any more (${existing.discardNote || "discarded"}) — open the order again`,
      });
    }
    const r = await loadOrder(d, String(b.source || ""), String(b.id || ""));
    if (r.error) return res.status(r.status).json({ success: false, message: r.error });
    if (existing && (existing.source !== r.order.source || existing.orderId !== r.order.id)) {
      return res.status(409).json({ success: false, message: "This pick belongs to another order" });
    }
    const lines = await withLocations(d, r.lines);
    const out = pickLines(lines, b.lines, true);
    const totals = totalsOf(out);

    const now = new Date();
    let startedAt = existing ? existing.startedAt : new Date(b.startedAt);
    // the device clock (no record): trusted only within the last day
    if (!existing && (isNaN(startedAt) || startedAt > now || now - startedAt > 24 * 3600 * 1000)) startedAt = null;
    const fields = {
      status: SUBMITTED,
      orderNumber: r.order.number,
      customer: r.order.customer,
      orderDate: r.order.date,
      ...(r.order.dispatchId ? { dispatchId: r.order.dispatchId } : {}),
      lines: out,
      totals,
      complete: totals.short === 0,
      submittedAt: now,
      day: melbourneDay(now),
      // time on hold doesn't count (2026-12-17)
      durationSec: startedAt ? Math.max(0, Math.round((now - new Date(startedAt) - heldMsOf(existing, +now)) / 1000)) : null,
      heldMs: heldMsOf(existing, +now) || undefined,
      device: clean(req.get("user-agent")).slice(0, 200),
    };

    if (fields.heldMs === undefined) delete fields.heldMs;
    // every submit is listed (2026-12-24); a re-pick also says what changed
    const entry = { n: 1, at: now, by: actor(req), startedAt: startedAt || null, durationSec: fields.durationSec, totals };
    let id;
    if (existing) {
      const update = { $set: fields, $unset: { heldAt: "", heldBy: "" }, $push: { submits: entry } };
      if (existing.reopen) {
        const prev = existing.reopenPrev || {};
        // a record from before 2026-12-24: its first submit, from what it was
        const first = (existing.submits || []).length ? [] : [{ n: 1, at: prev.submittedAt || null, by: prev.picker || null, startedAt: prev.startedAt || null, durationSec: prev.durationSec == null ? null : prev.durationSec, totals: prev.totals || null }];
        entry.n = existing.reopen.n || submitsOf(existing) + 1;
        entry.changes = changesOf(prev.lines, out);
        update.$push = { submits: { $each: [...first, entry] } };
        // the last submit's Zoho adjustment joins the history; this one is new
        if (existing.zohoAdjustment) {
          update.$push.zohoAdjustments = existing.zohoAdjustment;
          update.$unset.zohoAdjustment = "";
        }
        update.$unset.reopen = "";
        update.$unset.reopenPrev = "";
      }
      const u = await d.collection(PICKS).updateOne({ _id: existing._id, status: PICKING, clientId }, update);
      // released / started over on the server just now
      if (!u.matchedCount) return res.status(409).json({ success: false, taken: true, message: "This pick was released or taken over — open the order again" });
      id = existing._id;
    } else {
      const doc = { ...(clientId ? { clientId } : {}), source: r.order.source, orderId: r.order.id, picker: actor(req), startedAt, ...fields, submits: [entry] };
      id = (await d.collection(PICKS).insertOne(doc)).insertedId;
    }
    // picked from its dispatch record: this submit becomes a batch there
    // (before the Zoho call, whose outcome is then shown on that batch)
    if (r.order.dispatchId) await syncPickToDispatch(d, id, actor(req));
    // InFlow: the stock leaves Zoho too (the pick is saved whatever happens)
    if (r.order.source === "inflow") await adjustWithin(d, id, actor(req));
    const record = await d.collection(PICKS).findOne({ _id: id });
    return res.json({ success: true, record });
  } catch (e) {
    if (e && e.user) return res.status(e.status).json({ success: false, message: e.message });
    if (e && e.code === 11000) {
      const d = await db();
      const dup = await d.collection(PICKS).findOne({ clientId: String((req.body || {}).clientId) });
      return res.json({ success: true, duplicate: true, record: dup });
    }
    console.error("Picking submit error:", e);
    return res.status(500).json({ success: false, message: "Couldn't save the pick — try again" });
  }
});

// ── an order's pick status (for the PDA) ────────────────────────────
// { open: the current pick of the order (lock) or null, lastPick: the
// latest submitted pick with its lines (no scan list) or null }. Anyone who
// picks may see it — "who picked this, how much" (user 2026-12-16).
router.get("/status", PICK, async (req, res) => {
  try {
    const source = String(req.query.source || "");
    const orderId = String(req.query.id || "");
    if (!["zoho", "inflow"].includes(source) || !orderId) return res.status(400).json({ success: false, message: "Bad order" });
    const d = await db();
    const [open, lastPick] = await Promise.all([
      d.collection(PICKS).find({ source, orderId, status: PICKING }).sort({ startedAt: -1 }).limit(1).next(),
      d.collection(PICKS)
        .find({ source, orderId, ...SUBMITTED_Q }, { projection: { "lines.scans": 0, device: 0, clientId: 0 } })
        .sort({ submittedAt: -1 })
        .limit(1)
        .next(),
    ]);
    // how many times the order was submitted (one record can hold several, 2026-12-24)
    const subs = await d.collection(PICKS).find({ source, orderId, ...SUBMITTED_Q }, { projection: { "submits.n": 1 } }).toArray();
    const picks = subs.reduce((n, p) => n + submitsOf(p), 0);
    return res.json({
      success: true,
      open: open ? { ...lockInfo(open), locked: isLocking(open), mine: open.picker === actor(req) } : null,
      lastPick,
      picks,
    });
  } catch (e) {
    console.error("Picking status error:", e);
    return res.status(500).json({ success: false, message: "Couldn't load the pick status" });
  }
});

// ── release a lock (supervisor) ──────────────────────────────────────
router.post("/records/:id/release", RELEASE, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const d = await db();
    const _id = new ObjectId(req.params.id);
    const open = await d.collection(PICKS).findOne({ _id, status: PICKING });
    // a re-pick (2026-12-24) goes back to the pick it was submitted as
    const ok = open ? await dropOpen(d, open, `released by ${actor(req)}`, actor(req), { releasedBy: actor(req) }) : false;
    if (!ok) return res.status(409).json({ success: false, message: "This pick is not open any more" });
    const record = await d.collection(PICKS).findOne({ _id }, { projection: { reopenPrev: 0 } });
    return res.json({ success: true, record, ...(open.reopenPrev ? { restored: true } : {}) });
  } catch (e) {
    console.error("Picking release error:", e);
    return res.status(500).json({ success: false, message: "Couldn't release the pick" });
  }
});

// ── the picker's own picks today ────────────────────────────────────
router.get("/mine", PICK, async (req, res) => {
  try {
    const d = await db();
    const [picks, unfinished] = await Promise.all([
      d.collection(PICKS)
        .find({ picker: actor(req), day: melbourneDay(), ...SUBMITTED_Q }, { projection: { lines: 0, device: 0 } })
        .sort({ submittedAt: -1 })
        .limit(50)
        .toArray(),
      // unfinished, any day in the last week — carried on from any PDA
      d.collection(PICKS)
        .find({ picker: actor(req), status: PICKING, startedAt: { $gte: new Date(Date.now() - RESUME_MS) } }, { projection: { lines: 0, device: 0, reopenPrev: 0 } })
        .sort({ startedAt: -1 })
        .limit(20)
        .toArray(),
    ]);
    return res.json({ success: true, picks, unfinished });
  } catch (e) {
    console.error("Picking mine error:", e);
    return res.status(500).json({ success: false, message: "Couldn't load your picks" });
  }
});

// ── Pick Records ─────────────────────────────────────────────────────
router.get("/records", VIEW, async (req, res) => {
  try {
    const d = await db();
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 25, 1), 200);
    const q = {};
    const day = /^\d{4}-\d{2}-\d{2}$/;
    const from = String(req.query.from || "");
    const to = String(req.query.to || "");
    if (day.test(from) || day.test(to)) {
      q.day = {};
      if (day.test(from)) q.day.$gte = from;
      if (day.test(to)) q.day.$lte = to;
    }
    if (req.query.picker) q.picker = String(req.query.picker);
    if (req.query.source === "zoho" || req.query.source === "inflow") q.source = req.query.source;
    // complete / short = submitted picks; picking / discarded = unfinished ones
    if (req.query.status === "complete") Object.assign(q, SUBMITTED_Q, { complete: true });
    if (req.query.status === "short") Object.assign(q, SUBMITTED_Q, { complete: false });
    if (req.query.status === PICKING || req.query.status === DISCARDED) q.status = req.query.status;
    if (req.query.status === "held") Object.assign(q, { status: PICKING, heldAt: { $ne: null } });
    const search = clean(req.query.search);
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      q.$or = [{ orderNumber: rx }, { customer: rx }, { "lines.sku": rx }];
    }
    const [total, records, pickers] = await Promise.all([
      d.collection(PICKS).countDocuments(q),
      // newest first by when the pick was opened (the _id is made then)
      d.collection(PICKS).find(q, { projection: { "lines.scans": 0, device: 0, reopenPrev: 0 } }).sort({ _id: -1 }).skip((page - 1) * pageSize).limit(pageSize).toArray(),
      d.collection(PICKS).aggregate([{ $group: { _id: "$picker" } }, { $sort: { _id: 1 } }]).toArray(),
    ]);
    return res.json({ success: true, page, pageSize, total, records, pickers: pickers.map((p) => p._id).filter(Boolean) });
  } catch (e) {
    console.error("Pick records error:", e);
    return res.status(500).json({ success: false, message: "Failed to load the pick records" });
  }
});

// a supervisor retries a failed (or stuck) Zoho adjustment
router.post("/records/:id/zoho-adjust", ADJUST, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const d = await db();
    const _id = new ObjectId(req.params.id);
    const rec = await d.collection(PICKS).findOne({ _id }, { projection: { source: 1, status: 1, zohoAdjustment: 1 } });
    if (!rec) return res.status(404).json({ success: false, message: "Pick record not found" });
    if (rec.source !== "inflow" || rec.status !== SUBMITTED) return res.status(400).json({ success: false, message: "Only submitted InFlow picks deduct Zoho stock" });
    const a = rec.zohoAdjustment;
    if (a && a.status === "done") return res.status(409).json({ success: false, message: "Zoho stock was already deducted for this pick" });
    if (a && a.status === "skipped") return res.status(409).json({ success: false, message: "Nothing to deduct for this pick" });
    if (a && a.status === "pending" && Date.now() - new Date(a.at) < ADJUST_STALE_MS) {
      return res.status(409).json({ success: false, message: "The Zoho adjustment is still running — try again in a few minutes" });
    }
    await adjustInflowPick(d, _id, actor(req));
    const record = await d.collection(PICKS).findOne({ _id });
    return res.json({ success: true, record });
  } catch (e) {
    console.error("Pick zoho-adjust error:", e);
    return res.status(500).json({ success: false, message: "Couldn't retry the Zoho adjustment" });
  }
});

// a supervisor writes a submitted pick to its dispatch record again (it
// failed, or the record was busy) — changes nothing when it is already there
router.post("/records/:id/dispatch-sync", ADJUST, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const d = await db();
    const _id = new ObjectId(req.params.id);
    const rec = await d.collection(PICKS).findOne({ _id }, { projection: { source: 1, status: 1, dispatchId: 1, zohoAdjustment: 1, submits: 1 } });
    if (!rec) return res.status(404).json({ success: false, message: "Pick record not found" });
    if (!rec.dispatchId || !isSubmitted(rec)) return res.status(400).json({ success: false, message: "Only a submitted pick of an order with a dispatch record is written to Order Dispatch" });
    const out = await syncPickToDispatch(d, _id, actor(req));
    if (out && out.status === "done" && rec.zohoAdjustment) await stampPickBatch(d, rec, rec.zohoAdjustment);
    const record = await d.collection(PICKS).findOne({ _id }, { projection: { reopenPrev: 0 } });
    return res.json({ success: true, record });
  } catch (e) {
    console.error("Pick dispatch-sync error:", e);
    return res.status(500).json({ success: false, message: "Couldn't update the dispatch record" });
  }
});

router.get("/records/:id", VIEW, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Bad id" });
    const d = await db();
    const record = await d.collection(PICKS).findOne({ _id: new ObjectId(req.params.id) }, { projection: { reopenPrev: 0 } });
    if (!record) return res.status(404).json({ success: false, message: "Pick record not found" });
    return res.json({ success: true, record });
  } catch (e) {
    console.error("Pick record error:", e);
    return res.status(500).json({ success: false, message: "Failed to load the pick record" });
  }
});

// tests: a stand-in for the Zoho POST
router.__setZohoPost = (fn) => { zohoPost = fn || handleZohoInventoryPostRequest; };
module.exports = router;
module.exports._internals = { codeKey, binOf, zohoCandidates, inflowCandidates, loadOrder, withLocations, pickLines, totalsOf, SHORT_REASONS, carryCounts, changesOf, planAdjustment, syncPickToDispatch, stampPickBatch };
