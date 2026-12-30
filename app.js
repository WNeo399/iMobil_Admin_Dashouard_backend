var createError = require('http-errors');
var express = require('express');
require('dotenv').config();
var path = require('path');
var cookieParser = require('cookie-parser');
var logger = require('morgan');

const cors = require("cors");

var indexRouter = require('./routes/index');
var usersRouter = require('./routes/users');
var zohoRouter = require('./routes/zohoRoutes/index');
var sqtRouter = require('./routes/sqtRoutes/index');
var dashboardRouter = require('./routes/dashboardRoutes/index');
var authRouter = require('./routes/authRoutes/index');
// iMobile Repair — proxies the iMobile RepairDesk org (separate API key,
// see routes/repairRoutes/index.js for the key-name distinction).
var repairRouter = require('./routes/repairRoutes/index');
// Credit Note OCR submission — forwards PDFs to HandwritingOCR using
// the bearer token kept in .env, so credentials stay server-side.
var creditNoteRouter = require('./routes/creditNoteRoutes/index');
var screenBuybackRouter = require('./routes/screenBuybackRoutes/index');   // iMobile → Screen Buyback (2026-10-13)
// Admin-side endpoints for reviewing widget Special Order
// submissions. Same gate as Credit Note (zoho:salesOrder:create) so
// the same role can triage what came in via the embedded widget.
// Admin CRUD for the per-widget origin allowlist that the public
// /widget/* endpoints consult on every submission. Gated by
// system:user:manage — system-tier admins manage who can talk to
// the public widget endpoints.
var widgetOriginRouter = require('./routes/widgetOriginRoutes/index');
// IMB parts catalogue — reference data (brand/category/model/quality)
// + the imb_products SKU catalogue CRUD + the Oz matcher endpoint.
// Gated by the collection permissions (reused — same admins manage
// iMobile product data).
var catalogueRouter = require('./routes/catalogueRoutes/index');
var svpEnquiryRouter = require('./routes/svpEnquiryRoutes/index');
var svpSerialRouter = require('./routes/svpSerialRoutes/index');
var svpPublicRouter = require('./routes/svpPublicRoutes/index');
// Per-user in-app notifications (bell + toast). Scoped to the caller inside
// the router, so it only needs `authenticate` — no per-permission gate.
var notificationRouter = require('./routes/notificationRoutes/index');
// Spare Parts Purchase — the in-app purchase process that replaces the sheet.
var sparePartsPurchaseRouter = require('./routes/sparePartsPurchaseRoutes/index');
// Refurbished Phones — read-only views over the external scraper MySQL DB.
var refurbishedRouter = require('./routes/refurbishedRoutes/index');
// Stock Monitoring — reads the daily snapshot bin/stockSnapshot.js writes,
// so the dashboard never waits on Zoho.
var stockMonitorRouter = require('./routes/stockMonitorRoutes/index');
// Ask the Data — agentic Claude chat that answers questions by running
// read-only SQL over the scraper MySQL (see utils/aiSql.js for the guardrails).
var aiQueryRouter = require('./routes/aiQueryRoutes/index');
// InFlow — sales orders + customers. Authenticated read/payment API here;
// the public ingestion webhook is inflowWebhookRoutes (mounted below).
var inflowRouter = require('./routes/inflowRoutes/index');
var inflowWebhookRouter = require('./routes/inflowWebhookRoutes/index');
var exengineRouter = require('./routes/exengineRoutes/index');
// Exyon Accessories — Exyon's accessory orders (their exyon.accessory_orders table, read-only).
var exyonAccessoryRouter = require('./routes/exyonAccessoryRoutes/index');
// Defective devices for sale — one-off listings with AI-drafted text, photos and video (2026-10-09).
var defectiveRouter = require('./routes/defectiveRoutes/index');
var consignmentRouter = require('./routes/consignmentRoutes/index');
var blackbeltRouter = require('./routes/blackbeltRoutes/index');
var explodedRouter = require('./routes/explodedRoutes/index');
// iMobile Website — storefront content (banners for the carousel widget).
var websiteRouter = require('./routes/websiteRoutes/index');
// iMobile Accountant — money owed to iMobile (unpaid Zoho invoices).
var accountantRouter = require('./routes/accountantRoutes/index');
var embedOrderingRouter = require('./routes/embedOrderingRoutes/index');
// Public daily-cron trigger for the Purchase Order UPDATE sync (Tencent → DB).
var purchaseOrderSyncRouter = require('./routes/purchaseOrderSyncRoutes/index');
// Public cron trigger for the stock register's Zoho syncs: the hourly
// incremental pass (default) and the full nightly refresh (?mode=full).
// Same shared-secret scheme as the PO sync.
var stockSyncRouter = require('./routes/stockSyncRoutes/index');
// Email campaign drafts from another agent — POST/GET /integration/campaigns,
// shared-secret auth (CAMPAIGN_AGENT_KEY); can't send — a person reviews and
// sends on iMobile Website → Campaign.
var campaignAgentRouter = require('./routes/campaignAgentRoutes/index');
var sqtEmailIngestRouter = require('./routes/sqtEmailIngestRoutes/index');
// Public webhook endpoint that HandwritingOCR posts to when extraction
// finishes. Mounted outside the authenticated chain (OCR doesn't hold
// our JWT) — security is via the body's ocrId matching our own row.
var creditNoteWebhookRouter = require('./routes/creditNoteRoutes/webhook');
// Twilio WhatsApp webhook router. Exposes:
//   POST /webhook/twilio/whatsapp           inbound messages
//   POST /webhook/twilio/whatsapp/fallback  primary-down fallback
//   POST /webhook/twilio/whatsapp/status    outbound delivery receipts
// Mounted outside the auth chain (Twilio's servers can't carry our
// JWT) — integrity via X-Twilio-Signature, verified per-route.
// Replaces the earlier Meta Cloud API webhook now that we route
// WhatsApp through Twilio's Business Sender.
var twilioRouter = require('./routes/twilioRoutes/index');
// Public widget submission endpoints — receive form submissions from
// the embeddable widgets shipped out of the iMobile_Widget repo.
// Mounted outside the auth chain (third-party sites can't carry our
// JWT); security via CORS allowlist + origin check + rate limit +
// honeypot, all configured inside the router.
var widgetRouter = require('./routes/widgetRoutes/index');
// Inbound shipment webhook from Zoho Flow — attaches delivery method +
// tracking number to the matching sales order on an SQT case. Public (Zoho
// Flow can't carry our JWT); optional shared secret inside the router.
var shipmentWebhookRouter = require('./routes/shipmentWebhookRoutes/index');
// Customer stock chat — GET /stock-chat/:token, POST /stock-chat/:token/ask.
// Public: the random per-customer token in the link is the credential
// (staff send it on WhatsApp); rate-limited per link inside the router.
var stockChatPublicRouter = require('./routes/stockChatPublicRoutes/index');
// Shared price links — GET /parts-prices/:token?q=. Public: the token made on
// Price Monitoring is the credential; rate-limited per link inside the router.
var partsPricePublicRouter = require('./routes/partsPricePublicRoutes/index');
// Warehouse picking on the PDA + Pick Records (2026-11-16).
var pickingRouter = require('./routes/pickingRoutes/index');
var { authenticate } = require('./middleware/auth');

var app = express();

app.use(cors());

// view engine setup
app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'jade');

app.use(logger('dev'));
// Plain express.json — the rawBody-capture verify callback was only
// here for Meta's WhatsApp HMAC (which signs raw bytes); Twilio
// signs the URL + sorted form params instead, so we don't need to
// hold onto the original buffer anymore.
// The AI assistant ("Ask the Data") accepts image / spreadsheet attachments as
// base64 image blocks that can exceed the default limit — parse /aiQuery bodies
// with a larger cap first; the global parser below then skips it (body-parser
// sets req._body after the first parse, so it isn't re-read at 2mb).
app.use('/aiQuery', express.json({ limit: '15mb' }));
// Blackbelt invoice emails upload the client-rendered PDF as base64 (~2-3mb).
app.use('/blackbelt', express.json({ limit: '10mb' }));
// InFlow → Email Invoice posts the browser-drawn invoice PDF the same way.
app.use('/inflow/salesorders', express.json({ limit: '12mb' }));
// 2mb limit so the SVP serial-list import (a few thousand serials posted as a
// JSON array) fits; default 100kb is too small. Still bounded.
// campaign drafts may arrive as JSON with a base64 zip
app.use('/integration/campaigns', express.json({ limit: '20mb' }));
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

app.use('/', indexRouter);
app.use('/auth', authRouter);
// Zoho Flow shipment webhook — GET/POST /integration/shipment. Public.
app.use('/integration/shipment', shipmentWebhookRouter);
// InFlow sales-order ingestion webhook — GET/POST /integration/inflow. Public
// (optional INFLOW_WEBHOOK_SECRET shared secret inside the router).
app.use('/integration/inflow', inflowWebhookRouter);
// Purchase Order daily update sync — GET/POST /integration/purchaseOrderSync.
// Retired with the Tencent sheet (2026-09-23): answers "retired", syncs nothing.
app.use('/integration/purchaseOrderSync', purchaseOrderSyncRouter);
app.use('/integration/stockSync', stockSyncRouter);
app.use('/integration/campaigns', campaignAgentRouter);
// SQT follow-up emails from the user's pickup automation (SQT_INGEST_KEY).
app.use('/integration/sqt-emails', sqtEmailIngestRouter);
// HandwritingOCR webhook — public POST endpoint mounted before the
// authenticated routers because OCR doesn't carry our JWT.
app.use('/webhook', creditNoteWebhookRouter);
// Twilio WhatsApp webhook router — see twilioRoutes/index.js for the
// list of sub-routes. Mounted public-side; X-Twilio-Signature is
// verified inside each handler.
app.use('/webhook/twilio', twilioRouter);
// Widget submission endpoints — POST /widget/<name>. Public; CORS +
// origin allowlist + rate limit + honeypot live inside the router.
app.use('/widget', widgetRouter);
// Public Apple SVP serial lookup — GET /svp/lookup. Read-only; rate-limited
// inside the router (trusted lookup server bypasses via the shared secret).
app.use('/svp', svpPublicRouter);
app.use('/stock-chat', stockChatPublicRouter);
app.use('/parts-prices', partsPricePublicRouter);
// Static serve for the built widget bundles produced by
// `npm run build:to-backend` in the iMobile_Widget repo. Each bundle
// lands at public/widgets/<widget-name>/v<N>.js and is served from
// /widget-assets/<widget-name>/v<N>.js. The path differs from the
// on-disk one because /widgets/ would collide with the API
// router above. Cached briefly so customers see updates promptly;
// once we move hosting to Cloudflare, this whole mount goes away.
//
// Pre-compressed files first: where "<name>.js.gz" sits next to "<name>.js"
// (the 3D viewer's three.js bundle, public/widgets/vendor/) a browser that
// takes gzip gets the .gz (583 KB → 151 KB). vendor/ files carry their
// version in the name, so they are cached for a year.
var WIDGETS_DIR = path.join(__dirname, 'public', 'widgets');
app.use('/widget-assets', function (req, res, next) {
  if ((req.method !== 'GET' && req.method !== 'HEAD') || !/\.js$/.test(req.path) || !req.acceptsEncodings('gzip')) return next();
  var file = path.join(WIDGETS_DIR, req.path);
  if (file.indexOf(WIDGETS_DIR + path.sep) !== 0) return next();
  require('fs').stat(file + '.gz', function (err, st) {
    if (err || !st.isFile()) return next();
    var vendor = req.path.indexOf('/vendor/') === 0;
    res.set({
      'Content-Type': 'application/javascript; charset=UTF-8',
      'Content-Encoding': 'gzip',
      Vary: 'Accept-Encoding',
      'Access-Control-Allow-Origin': '*',
    });
    res.sendFile(file + '.gz', { maxAge: vendor ? '365d' : '5m', immutable: vendor }, function (e) {
      if (e && !res.headersSent) next();
    });
  });
});
app.use(
  '/widget-assets',
  express.static(path.join(__dirname, 'public', 'widgets'), {
    maxAge: '5m',
    immutable: false,
    setHeaders: (res) => {
      // Embeds run cross-origin. Static assets need permissive CORS
      // so the host page can fetch + parse them without complaints.
      res.setHeader('Access-Control-Allow-Origin', '*');
    },
  })
);
// All zoho/sqt/users routes require a valid login; per-permission checks are
// applied inside the routers.
app.use('/zoho', authenticate, zohoRouter);
app.use('/sqt', authenticate, sqtRouter);
app.use('/dashboard', authenticate, dashboardRouter);
app.use('/users', authenticate, usersRouter);
app.use('/repair', authenticate, repairRouter);
app.use('/creditNote', authenticate, creditNoteRouter);
app.use('/screen-buyback', authenticate, screenBuybackRouter);
// (/specialOrder — the iMobile → Special Order review page's API — was
// removed on 2026-10-07 with the page; the public form POST /widget/specialOrder
// and the WhatsApp flow still store requests in imb_special_orders.)
app.use('/widgetOrigin', authenticate, widgetOriginRouter);
app.use('/catalogue', authenticate, catalogueRouter);
app.use('/svpEnquiry', authenticate, svpEnquiryRouter);
app.use('/svpSerial', authenticate, svpSerialRouter);
app.use('/notifications', authenticate, notificationRouter);
// (/purchaseOrder — the Tencent-sheet Purchase Order page's API — was
// unmounted on 2026-09-23 when the sheet was retired; its records stay in
// imb_purchase_order as history.)
app.use('/sparePartsPurchase', authenticate, sparePartsPurchaseRouter);
app.use('/refurbished', authenticate, refurbishedRouter);
app.use('/stock-monitor', authenticate, stockMonitorRouter);
app.use('/aiQuery', authenticate, aiQueryRouter);
app.use('/inflow', authenticate, inflowRouter);
app.use('/exengine', authenticate, exengineRouter);
app.use('/exyon-accessories', authenticate, exyonAccessoryRouter);
app.use('/defective', authenticate, defectiveRouter);
app.use('/consignment', authenticate, consignmentRouter);
app.use('/blackbelt', authenticate, blackbeltRouter);
app.use('/exploded', authenticate, explodedRouter);
app.use('/website', authenticate, websiteRouter);
app.use('/accountant', authenticate, accountantRouter);
app.use('/embed-ordering', authenticate, embedOrderingRouter);
app.use('/picking', authenticate, pickingRouter);

// catch 404 and forward to error handler
app.use(function(req, res, next) {
  next(createError(404));
});

// error handler
app.use(function(err, req, res, next) {
  // set locals, only providing error in development
  res.locals.message = err.message;
  res.locals.error = req.app.get('env') === 'development' ? err : {};

  // render the error page
  res.status(err.status || 500);
  res.render('error');
});



module.exports = app;
