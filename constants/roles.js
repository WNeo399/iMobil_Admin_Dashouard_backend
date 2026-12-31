// Role definitions and their permission sets.
//
// Permission strings follow the RuoYi-style "group:resource:action" convention.
// A segment of "*" is a wildcard, so "sqt:*:*" matches any sqt permission and
// "*:*:*" matches everything (super admin).

const ROLES = {
  ADMIN: "admin",
  IMOBILE_ADMIN: "imobile-admin",
  IMOBILE_REPAIR_ADMIN: "imobile-repair-admin",
  // iMobile Repair staff (2026-10-30, user: "they only have access to iMobile
  // Repair") — the iMobile Repair menu and nothing else.
  IMOBILE_REPAIR: "imobile-repair",
  TECHELITE_ADMIN: "techelite-admin",
  // SQT Call Center (2026-10-13): phones every new case's customer to
  // explain the repair process — the SQT → Call Center page and nothing else.
  SQT_CALL_CENTER: "sqt-call-center",
  SHOP_OWNER: "shop-owner",
  REPAIR_SHOP: "repair-shop",
  // Portal login for an InFlow customer — sees only their own statement.
  INFLOW_CUSTOMER: "inflow-customer",
  // Portal login for a Refurbished Device customer (2026-11-09, user: "separate
  // the devices customer into an individual role") — My Devices only: the
  // devices sold to the refurb customer on their user record. Combinable
  // with InFlow Customer, nothing else.
  DEVICES_CUSTOMER: "devices-customer",
  // A shop that sends repairs to iMobile (2026-11-13, user: "allow them to
  // login to the portal to see all their tickets and also enable them to
  // create new tickets") — linked to ONE shop group of iMobile Repair → Shops
  // (users.repairShopGroupId); sees only that group's RepairDesk tickets (no
  // prices), their notes, and replies. An account's only role.
  REPAIR_CUSTOMER: "repair-customer",
  // Supplier login — sees the Refurbished Phones market data + the AI Agent
  // (but not the Agent Skills knowledge base).
  PHONE_SUPPLIER: "phone-supplier",
  // Consignment shop login — sees only its own consigned devices; can mark
  // them received / sold and initiate returns.
  CONSIGNMENT_SHOP: "consignment-shop",
  // Purchasing staff — the Purchase Order page + Special Order triage only.
  IMOBILE_PURCHASE: "imobile-purchase",
  // The spare-parts purchase partner (buys from the factories, ships the
  // batches to iMobile) — Spare Parts Purchase only.
  PARTS_SUPPLIER: "parts-supplier",
  // The supplier's warehouse staff (2026-10-13) — scan the parcels into
  // shipment batches on their phones: the Batches page and nothing else.
  SUPPLIER_WAREHOUSE: "supplier-warehouse",
  IMOBILE_ACCOUNTANT: "imobile-accountant",
  // Warehouse staff — iMobile Spare Parts, Spare Parts Purchase, InFlow and Tools.
  IMOBILE_WAREHOUSE: "imobile-warehouse",
  // Warehouse pickers (2026-11-16) — pick orders on a PDA: the picking page
  // and nothing else.
  IMOBILE_WAREHOUSE_STAFF: "imobile-warehouse-staff",
  // Front desk staff — SQT (like TechElite Admin), InFlow, Refurbished Device and Tools.
  IMOBILE_FRONT_DESK: "imobile-front-desk",
  // Exyon's operations staff — the Exyon Accessories menu (orders, dispatch,
  // pick lists).
  EXYON_OPERATION: "exyon-operation",
  // Exyon's admin (2026-10-20) — Exyon Accessories, SQT (admin side),
  // Blackbelt and ExEngine.
  EXYON_ADMIN: "exyon-admin",
  // Exyon's warehouse staff (2026-10-21) — the Exyon Accessories menu only,
  // for now.
  EXYON_WAREHOUSE: "exyon-warehouse",
};

const ROLE_LABELS = {
  [ROLES.ADMIN]: "Admin",
  [ROLES.IMOBILE_ADMIN]: "iMobile Admin",
  [ROLES.IMOBILE_REPAIR_ADMIN]: "iMobile Repair Admin",
  [ROLES.IMOBILE_REPAIR]: "iMobile Repair",
  [ROLES.TECHELITE_ADMIN]: "TechElite Admin",
  [ROLES.SQT_CALL_CENTER]: "SQT Call Center",
  [ROLES.SHOP_OWNER]: "Repair Shop Owner",
  [ROLES.REPAIR_SHOP]: "Repair Shop",
  [ROLES.INFLOW_CUSTOMER]: "InFlow Customer",
  [ROLES.DEVICES_CUSTOMER]: "Devices Customer",
  [ROLES.REPAIR_CUSTOMER]: "Repair Customer",
  [ROLES.PHONE_SUPPLIER]: "Phone Supplier",
  [ROLES.CONSIGNMENT_SHOP]: "Consignment Shop",
  [ROLES.IMOBILE_PURCHASE]: "iMobile Purchase",
  [ROLES.PARTS_SUPPLIER]: "Parts Supplier",
  [ROLES.SUPPLIER_WAREHOUSE]: "Supplier Warehouse",
  [ROLES.IMOBILE_ACCOUNTANT]: "iMobile Accountant",
  [ROLES.IMOBILE_WAREHOUSE]: "iMobile Warehouse",
  [ROLES.IMOBILE_WAREHOUSE_STAFF]: "iMobile Warehouse Staff",
  [ROLES.IMOBILE_FRONT_DESK]: "iMobile Front Desk",
  [ROLES.EXYON_OPERATION]: "Exyon Operation",
  [ROLES.EXYON_ADMIN]: "Exyon Admin",
  [ROLES.EXYON_WAREHOUSE]: "Exyon Warehouse",
};

// UI grouping for the System → Users role-tree panel. Roles inside the
// same group share a parent node in the tree. Pure presentation — has no
// effect on permission checks.
const ROLE_GROUPS = {
  IMOBILE: "imobile",
  TECHELITE: "techelite",
  // the customer portal logins — InFlow Customer, Devices Customer, Repair
  // Customer (user 2026-11-13: "rename the Inflow with customer"; was "InFlow")
  CUSTOMER: "customer",
  CONSIGNMENT: "consignment",
  EXYON: "exyon",
};

const ROLE_GROUP_LABELS = {
  [ROLE_GROUPS.IMOBILE]: "iMobile",
  [ROLE_GROUPS.TECHELITE]: "TechElite",
  [ROLE_GROUPS.CUSTOMER]: "Customer",
  [ROLE_GROUPS.CONSIGNMENT]: "Consignment",
  [ROLE_GROUPS.EXYON]: "Exyon",
};

const ROLE_GROUP_OF = {
  [ROLES.ADMIN]: ROLE_GROUPS.IMOBILE,
  [ROLES.IMOBILE_ADMIN]: ROLE_GROUPS.IMOBILE,
  [ROLES.IMOBILE_REPAIR_ADMIN]: ROLE_GROUPS.IMOBILE,
  [ROLES.IMOBILE_REPAIR]: ROLE_GROUPS.IMOBILE,
  [ROLES.TECHELITE_ADMIN]: ROLE_GROUPS.TECHELITE,
  [ROLES.SQT_CALL_CENTER]: ROLE_GROUPS.TECHELITE,
  [ROLES.SHOP_OWNER]: ROLE_GROUPS.TECHELITE,
  [ROLES.REPAIR_SHOP]: ROLE_GROUPS.TECHELITE,
  // the Customer group of the Users role tree (was InFlow; user 2026-11-13)
  [ROLES.INFLOW_CUSTOMER]: ROLE_GROUPS.CUSTOMER,
  [ROLES.DEVICES_CUSTOMER]: ROLE_GROUPS.CUSTOMER,
  // a group label only: Repair Customer still combines with nothing
  [ROLES.REPAIR_CUSTOMER]: ROLE_GROUPS.CUSTOMER,
  [ROLES.PHONE_SUPPLIER]: ROLE_GROUPS.IMOBILE,
  [ROLES.CONSIGNMENT_SHOP]: ROLE_GROUPS.CONSIGNMENT,
  [ROLES.IMOBILE_PURCHASE]: ROLE_GROUPS.IMOBILE,
  [ROLES.PARTS_SUPPLIER]: ROLE_GROUPS.IMOBILE,
  [ROLES.SUPPLIER_WAREHOUSE]: ROLE_GROUPS.IMOBILE,
  [ROLES.IMOBILE_ACCOUNTANT]: ROLE_GROUPS.IMOBILE,
  [ROLES.IMOBILE_WAREHOUSE]: ROLE_GROUPS.IMOBILE,
  [ROLES.IMOBILE_WAREHOUSE_STAFF]: ROLE_GROUPS.IMOBILE,
  [ROLES.IMOBILE_FRONT_DESK]: ROLE_GROUPS.IMOBILE,
  [ROLES.EXYON_OPERATION]: ROLE_GROUPS.EXYON,
  [ROLES.EXYON_ADMIN]: ROLE_GROUPS.EXYON,
  [ROLES.EXYON_WAREHOUSE]: ROLE_GROUPS.EXYON,
};

// Shop-side case actions shared by both shop roles. The two roles differ only in
// data scope (an owner has many shopIds, a repair shop has one).
const SHOP_CASE_PERMISSIONS = [
  "sqt:case:list",
  "sqt:case:partsReceived",
  "sqt:case:customerNotified",
  "sqt:case:startRepair",
  "sqt:case:markRepaired",
  "sqt:case:markCollected",
  "sqt:case:markUnrepairable",
  // Raise a request for more parts on an in-progress case.
  "sqt:case:requireExtraParts",
  "sqt:case:note",
  "sqt:case:editDevice",
  // Upload photo attachments to a case (compressed server-side → S3).
  "sqt:case:attachment",
];

const ROLE_PERMISSIONS = {
  [ROLES.ADMIN]: ["*:*:*"],
  // Held by Admin alone (through "*:*:*"), by no list below:
  //   inflow:credit:approve — approving an InFlow credit note (2026-12-30);
  //   a credit note made in the dashboard gives no credit until then. Add
  //   the key to a role's list to let that role approve.
  // iMobile Admin owns the iMobile-side modules: Zoho Inventory / Tools, the
  // Repair (RepairDesk) page, and the Apple SVP genuine-parts enquiries.
  // InFlow: iMobile Admin can view orders + customers; recording payments is
  // Admin-only (inflow:order:payment, which only "*:*:*" grants).
  // AI assistant ("Ask the Data") is Admin-only for now — deliberately no
  // ai:* grant here, so only the Admin role ("*:*:*") sees the orb / can query.
  // Add "ai:query:use" (or "ai:*:*") here to open it up to iMobile Admin later.
  [ROLES.IMOBILE_ADMIN]: [
    "zoho:*:*", "repair:*:*", "svp:*:*", "po:*:*", "refurb:*:*", "spp:*:*",
    "inflow:order:view", "inflow:customer:view",
    // iMobile Website (banners for the storefront carousel)
    "web:*:*",
    // iMobile → Screen Buyback: the ABCD grade price list (2026-10-13)
    "buyback:price:view", "buyback:price:manage",
    // iMobile Listing, all of it (user 2026-10-16): Categories, Qualities,
    // New Products, Listing Widget
    "listing:*:*",
    // Listing → New Products (2026-10-21): the products created in the
    // dashboard — review + order. Admin, iMobile Admin and iMobile Warehouse
    // only (user), so NOT inside listing:* (Purchase / Parts Supplier hold that).
    "newproduct:*:*",
    // Picking (2026-11-16): pick orders on the PDA page + the Pick Records page
    "pick:*:*",
  ],
  // iMobile Repair Admin: starts with full Repair access so the role is
  // usable from day one. Other permissions are pending the owner's input.
  [ROLES.IMOBILE_REPAIR_ADMIN]: ["repair:*:*"],
  // iMobile Repair (2026-10-30): the iMobile Repair menu only — Tickets
  // (list, detail, change a status, assign, add notes — all pushed to
  // RepairDesk) and Shops to view. Managing the shop groups
  // (repair:shop:manage) stays with iMobile Repair Admin and above.
  [ROLES.IMOBILE_REPAIR]: [
    "repair:ticket:list",
    "repair:ticket:detail",
    "repair:ticket:status",
    "repair:ticket:note",
    "repair:shop:view",
  ],
  // Repair Customer (2026-11-13): the shop portal only — its own group's
  // tickets (no prices), notes / replies on them, and new tickets for its shops. NONE of the
  // staff repair:ticket:* / repair:shop:* permissions. (repair:*:* staff can
  // open the portal routes too, but have no shop group linked.)
  [ROLES.REPAIR_CUSTOMER]: ["repair:portal:view", "repair:portal:create", "repair:portal:note"],
  // TechElite Admin owns the SQT domain. User management (System tab) was
  // revoked 2026-08 — system:user:manage is Admin-only now.
  [ROLES.TECHELITE_ADMIN]: ["sqt:*:*"],
  // SQT Call Center: the Call Center page only — see the cases to call
  // with the customer's details, mark a customer as contacted, leave a
  // note. No Cases page, no shops / models. (Admin, TechElite Admin and
  // iMobile Front Desk reach the page through their sqt wildcards.)
  [ROLES.SQT_CALL_CENTER]: ["sqt:callcenter:view", "sqt:callcenter:contact"],
  [ROLES.SHOP_OWNER]: [...SHOP_CASE_PERMISSIONS],
  [ROLES.REPAIR_SHOP]: [...SHOP_CASE_PERMISSIONS],
  // InFlow Customer — a portal login for a customer; sees only their statement.
  [ROLES.INFLOW_CUSTOMER]: ["inflow:statement:view"],
  // Devices Customer — My Devices: the refurb customer's confirmed sales
  // orders, devices and Blackbelt reports (/inflow/statement/devices*).
  [ROLES.DEVICES_CUSTOMER]: ["refurb:portal:view"],
  // Phone Supplier — Refurbished Phones market data + the AI Agent chat.
  // Deliberately NOT ai:skills:manage, so the Agent Skills knowledge base
  // stays hidden from suppliers.
  // Suppliers also hold the Stock page — but devices.js narrows every read
  // and write to the stock source on their user record, so the permission
  // only ever reaches their own shelf.
  [ROLES.PHONE_SUPPLIER]: [
    "refurb:offer:view",
    "ai:query:use",
    "refurb:stock:view",
    "refurb:stock:manage",
    "refurb:supply:view",
    "refurb:supply:manage",
    // Pending Stock 待入库 (2026-10-20): their devices listed before Blackbelt / Stock,
    // scoped to their stock source like the Stock page
    "refurb:precheck:view",
    "refurb:precheck:manage",
  ],
  // Consignment Shop — scoped to the shop on the user record (consignShopId).
  [ROLES.CONSIGNMENT_SHOP]: [
    "consign:device:view",
    "consign:device:receive",
    "consign:device:sell",
    "consign:device:return",
  ],
  // iMobile Purchase — Spare Parts Purchase (the whole module: the Tencent
  // sheet's Purchase Order page it used was retired 2026-09-23); its iMobile →
  // Special Order page was removed 2026-10-07. Deliberately NOT
  // zoho:salesOrder:create, which would also unlock the Credit Note page.
  // + iMobile Listing (2026-10-16): Categories, New Products, Listing Widget
  [ROLES.IMOBILE_PURCHASE]: ["po:*:*", "spp:*:*", "listing:*:*"],
  // Parts Supplier — Spare Parts Purchase: sees every order, quotes / places
  // / flags shortages, ships batches. Editing / deleting orders and receiving
  // batches stay with iMobile (spp:order:create / spp:order:receive). Since
  // 2026-09-28 also Missing Images: the parts with no image, and uploading
  // images for them (not archiving — that is a stock-edit action). Since
  // 2026-10-07 also adding lines (spp:order:add): Add Item and Order New
  // Product — not Special Orders, which are iMobile's own.
  // 2026-10-14 (user): everything in Spare Parts Purchase except receiving —
  // Special Orders, line edits, the New Products page and "Create in Zoho"
  // included. Only spp:order:receive (receive a batch) stays with iMobile;
  // since 2026-10-15 "Mark as completed" on a line is its own permission,
  // spp:order:complete, which the supplier holds. Since 2026-10-16 the New
  // Products page lives under iMobile Listing; spp:product:create still opens
  // "Create in Zoho" on New Product lines. The same day (user) the supplier
  // got the whole of iMobile Listing, like iMobile Purchase — store category
  // edits and the Qualities lists included.
  [ROLES.PARTS_SUPPLIER]: [
    "listing:*:*",
    "spp:order:complete",
    "spp:order:view",
    "spp:order:create",
    "spp:order:add",
    "spp:order:supply",
    "spp:batch:view",
    "spp:batch:create",
    "spp:batch:manage",
    "spp:image:view",
    "spp:image:upload",
    "spp:product:view",
    "spp:product:create",
  ],
  // Supplier Warehouse (2026-10-13): builds and saves the batches (drafts,
  // scanning, the price sheet) — the Batches page only. No order view, no
  // receiving, no batch management (Zoho retry / cancel).
  [ROLES.SUPPLIER_WAREHOUSE]: ["spp:batch:view", "spp:batch:create"],
  // iMobile Accountant (2026-09-30): the iMobile Accountant menu — what
  // customers owe, from Zoho Inventory. Nobody else holds acct:* (admin
  // sees it through *:*:*). Since 2026-10-05 also InFlow — view orders and
  // customers, and record payments (inflow:order:payment, otherwise
  // Admin-only); no creating orders, no customer portal logins — and the
  // whole Refurbished Device menu: stock, sales, supply batches, repairs
  // (view + manage) and Consignment. Not refurb:offer:view (the ExEngine
  // scraper data) and not refurb:incoming:manage (Incoming Stocks stays
  // Admin / iMobile Admin).
  [ROLES.IMOBILE_ACCOUNTANT]: [
    "acct:*:*",
    "inflow:order:view", "inflow:customer:view", "inflow:order:payment",
    "refurb:stock:view", "refurb:stock:manage",
    "refurb:sale:view", "refurb:sale:manage",
    "refurb:supply:view", "refurb:supply:manage",
    "refurb:repair:view", "refurb:repair:manage",
    "consign:*:*",
  ],
  // iMobile Warehouse (2026-10-05): full access inside four menus —
  // iMobile Spare Parts (stock + price monitoring, collections, catalogue,
  // edits included), Spare Parts Purchase (the whole module), InFlow orders
  // (view + create) and customers, and Tools. Tools' backend needs
  // zoho:salesOrder:create, which also opens iMobile → Credit Note and
  // Special Order (the user agreed). InFlow payments (inflow:order:payment)
  // and customer portal logins (inflow:portal:manage) stay Admin-only. The
  // Tools menu itself is role-gated in the frontend router (meta.roles).
  // zoho:purchaseOrder:create is the Create Purchase Order tool (2026-10-05)
  // — every role with Tools gets it, so no card on that page is a dead end.
  // svp:*:* is Serials Lookup (2026-10-06): the genuine-serial list and the
  // customer enquiries, which moved into the iMobile Spare Parts menu.
  // parts:browse:view is the Browse Items page (2026-10-07) with its price
  // columns — Admin (*:*:*) and iMobile Warehouse only (the user's choice).
  // Since 2026-10-08 also the whole Refurbished Device menu, like iMobile
  // Accountant / Front Desk: stock, sales, supply batches, repairs (view +
  // manage), Consignment and, since 2026-10-09, Incoming Stocks (the user:
  // full Refurbished Device) — not the ExEngine scraper data (refurb:offer:view).
  [ROLES.IMOBILE_WAREHOUSE]: [
    "zoho:stock:*", "zoho:collection:*", "zoho:salesOrder:create", "zoho:purchaseOrder:create",
    "svp:*:*",
    "parts:browse:view",
    "spp:*:*",
    // iMobile Listing (2026-10-16): Categories, New Products, Listing Widget
    "listing:*:*",
    // Listing → New Products (2026-10-21): review + order the products created in the dashboard
    "newproduct:*:*",
    "inflow:order:view", "inflow:order:create", "inflow:customer:view",
    "refurb:stock:view", "refurb:stock:manage",
    "refurb:sale:view", "refurb:sale:manage",
    "refurb:supply:view", "refurb:supply:manage",
    "refurb:repair:view", "refurb:repair:manage",
    "refurb:incoming:manage",   // Incoming Stocks too (2026-10-09, user: full Refurbished Device)
    "consign:*:*",
    // iMobile → Screen Buyback: the ABCD grade price list (2026-10-13)
    "buyback:price:view", "buyback:price:manage",
    // Exyon Accessories (user 2026-10-21): as the Exyon Warehouse role —
    // Orders, Dispatch (incl. AusPost labels), Pick Lists (incl. Confirm dispatch)
    "exyon:accessory:view", "exyon:accessory:picklist",
    // Picking (2026-11-16): pick orders on the PDA page + the Pick Records page
    "pick:*:*",
  ],
  // iMobile Warehouse Staff (2026-11-16): the PDA picking page only — find a
  // Zoho / InFlow order, pick it, submit the pick record. Not Pick Records.
  [ROLES.IMOBILE_WAREHOUSE_STAFF]: ["pick:order:pick"],
  // iMobile Front Desk (2026-10-05): SQT like TechElite Admin (every action,
  // and the admin-side view the frontend / the group filter give by role:
  // SQT_ADMIN_SIDE_ROLES in sqt/cases, GROUP_FILTER_ROLES in sqtRoutes/cases;
  // not the Admin-only Service Report or Shops → Users), InFlow view +
  // create orders + record payments (portal logins stay Admin-only), the
  // whole Refurbished Device menu like iMobile Accountant (not the ExEngine
  // scraper data or Incoming Stocks), and Tools (zoho:salesOrder:create —
  // also opens Credit Note / Special Order; the user agreed). The Tools menu
  // itself is role-gated in the frontend router (meta.roles). Tools also
  // brings zoho:purchaseOrder:create (the Create Purchase Order tool).
  [ROLES.IMOBILE_FRONT_DESK]: [
    "sqt:*:*",
    "inflow:order:view", "inflow:customer:view", "inflow:order:create", "inflow:order:payment",
    "refurb:stock:view", "refurb:stock:manage",
    "refurb:sale:view", "refurb:sale:manage",
    "refurb:supply:view", "refurb:supply:manage",
    "refurb:repair:view", "refurb:repair:manage",
    "consign:*:*",
    "zoho:salesOrder:create", "zoho:purchaseOrder:create",
    // iMobile → Screen Buyback: the ABCD grade price list (2026-10-13)
    "buyback:price:view", "buyback:price:manage",
    // iMobile → Repair (2026-10-28, user: "full access to this page"): the
    // RepairDesk ticket list + Detail, changing a ticket's status and adding
    // notes — like iMobile Admin / iMobile Repair Admin
    "repair:*:*",
    // Picking → Pick Records (2026-12-16, user): view only — no Release,
    // no picking on the PDA
    "pick:record:view",
  ],
  // Exyon Operation (2026-10-08): the Exyon Accessories menu — Orders,
  // Dispatch (processing orders: tracking numbers, shipping labels) and Pick
  // Lists. Only Admin (*:*:*), Exyon Admin (exyon:*:*), this role and
  // Exyon Warehouse hold exyon:accessory:*.
  [ROLES.EXYON_OPERATION]: [
    "exyon:accessory:view",
    "exyon:accessory:picklist",
    // cancelling an order in Neto (2026-10-29) — not the warehouse roles
    "exyon:accessory:cancel",
  ],
  // Exyon Warehouse (2026-10-21, user: "only have access to Exyon Accessories
  // for now"): the same as Exyon Operation — Orders, Dispatch (process,
  // tracking, labels), Pick Lists incl. Confirm dispatch.
  [ROLES.EXYON_WAREHOUSE]: [
    "exyon:accessory:view",
    "exyon:accessory:picklist",
  ],
  // Exyon Admin (2026-10-20, user): the Exyon Accessories menu (all of it —
  // Confirm dispatch included), SQT like TechElite Admin / Front Desk (every
  // action, and the admin-side view by role: SQT_ADMIN_SIDE_ROLES in
  // sqt/cases + utils/notify, GROUP_FILTER_ROLES / UNREPAIRABLE_REVIEW_ROLES in
  // sqtRoutes/cases; not Shops → Users), Blackbelt (accounts, invoices) and
  // ExEngine (insights, accessories, and the Scraper pages — refurb:offer:view,
  // none of the rest of Refurbished Device).
  [ROLES.EXYON_ADMIN]: [
    "exyon:*:*",
    "sqt:*:*",
    "blackbelt:*:*",
    "exengine:*:*",
    "refurb:offer:view",
  ],
};

// Roles whose data is scoped to the shops listed on their user record.
const SHOP_SCOPED_ROLES = [ROLES.SHOP_OWNER, ROLES.REPAIR_SHOP];

// Roles one account may hold TOGETHER (user 2026-10-05): the roles under
// iMobile in the Users page's role tree — Admin, iMobile Admin, iMobile
// Repair Admin, Phone Supplier, iMobile Purchase, Parts Supplier, iMobile
// Accountant, iMobile Warehouse, iMobile Front Desk — with each other. An
// account's roles live in `roles` on the user record, main role first;
// `role` stays as that main role, and a record without `roles` simply
// holds `[role]` — so nothing had to be migrated. The roles of the other
// groups (TechElite, InFlow, Consignment) stay an account's ONLY role: the
// shop / customer ones narrow the account to its own shops or customer, and
// code checks them with `req.user.role === …`.
// SQT Call Center combines too (user 2026-11-05: "allow a user to have both
// SQT Call Center and Exyon roles"): it is the one TechElite role that is not
// shop-scoped, and nothing checks it by name — only its sqt:callcenter:*
// permissions, which simply add up with the other roles'.
const COMBINABLE_ROLES = Object.values(ROLES).filter(
  (r) => ROLE_GROUP_OF[r] === ROLE_GROUPS.IMOBILE || ROLE_GROUP_OF[r] === ROLE_GROUPS.EXYON || r === ROLES.SQT_CALL_CENTER,
);
// The two customer portal roles combine with EACH OTHER only (user
// 2026-11-09: "users can have both inflow customer and devices customer
// role") — a customer account never mixes with a staff role.
const CUSTOMER_COMBINABLE_ROLES = [ROLES.INFLOW_CUSTOMER, ROLES.DEVICES_CUSTOMER];

// Which family a role combines within: "staff", "customer", or null (an
// account's only role).
function combineFamilyOf(role) {
  if (COMBINABLE_ROLES.includes(role)) return "staff";
  if (CUSTOMER_COMBINABLE_ROLES.includes(role)) return "customer";
  return null;
}

function isValidRole(role) {
  return Object.values(ROLES).includes(role);
}

function isCombinableRole(role) {
  return combineFamilyOf(role) !== null;
}

// Every role of the list from one family (staff with staff, customer with customer).
function rolesCombine(roles) {
  const families = new Set(roles.map(combineFamilyOf));
  return !families.has(null) && families.size === 1;
}

// Why this list of roles can't be saved on one account, or null when it can.
function roleSetError(roles) {
  if (!Array.isArray(roles) || roles.length === 0) return "Invalid role";
  if (!roles.every(isValidRole)) return "Invalid role";
  if (roles.length > 1) {
    const single = roles.filter((r) => !isCombinableRole(r));
    if (single.length) {
      return `${single.map((r) => ROLE_LABELS[r] || r).join(", ")} can't be combined with other roles — only the roles under iMobile and Exyon, and SQT Call Center, can (and InFlow Customer with Devices Customer)`;
    }
    if (!rolesCombine(roles)) {
      return "InFlow Customer and Devices Customer combine only with each other, not with staff roles";
    }
  }
  return null;
}

// The roles a user record holds, main role first. A stored list that breaks
// the rules (it can only get there by hand) falls back to the main role
// alone, so a shop / customer role is never widened.
function rolesOfUser(user) {
  if (!user) return [];
  const extra = Array.isArray(user.roles) ? user.roles : [];
  const all = [...new Set([user.role, ...extra].filter(Boolean))];
  if (all.length > 1 && !rolesCombine(all)) return [all[0]];
  return all;
}

function getPermissionsForRole(role) {
  return ROLE_PERMISSIONS[role] ? [...ROLE_PERMISSIONS[role]] : [];
}

// Everything any of the roles allows.
function getPermissionsForRoles(roles) {
  return [...new Set((roles || []).flatMap((r) => ROLE_PERMISSIONS[r] || []))];
}

// Does the user (req.user, or a user record) hold this role — as its main
// role or any other?
function userHasRole(user, role) {
  return rolesOfUser(user).includes(role);
}

// Is the user working as a PHONE SUPPLIER on the Refurbished Device pages —
// narrowed to the stock source on their record, with the supplier's view of
// a device? Yes when they hold that role and none of their OTHER roles opens
// the stock register by itself: an account's roles add up, so a Phone
// Supplier who is also Admin / iMobile Admin / Accountant / Front Desk / Warehouse works
// the whole register like any staff member, while Phone Supplier + Parts
// Supplier (or Purchase…) stays on its own shelf.
function actsAsPhoneSupplier(user) {
  const roles = rolesOfUser(user);
  if (!roles.includes(ROLES.PHONE_SUPPLIER)) return false;
  return !roles.some(
    (r) => r !== ROLES.PHONE_SUPPLIER && hasPermission(ROLE_PERMISSIONS[r] || [], "refurb:stock:view"),
  );
}

function isShopScopedRole(role) {
  return SHOP_SCOPED_ROLES.includes(role);
}

// Does `granted` (a single permission string, possibly with wildcards) cover
// the `required` permission? Compares segment-by-segment.
function permissionMatches(granted, required) {
  if (granted === required) return true;
  const g = String(granted).split(":");
  const r = String(required).split(":");
  if (g.length !== r.length) return false;
  return g.every((seg, i) => seg === "*" || seg === r[i]);
}

// Does the user's permission list satisfy the required permission?
function hasPermission(userPermissions, required) {
  if (!Array.isArray(userPermissions)) return false;
  if (!required) return true;
  return userPermissions.some((p) => permissionMatches(p, required));
}

module.exports = {
  ROLES,
  ROLE_LABELS,
  ROLE_GROUPS,
  ROLE_GROUP_LABELS,
  ROLE_GROUP_OF,
  ROLE_PERMISSIONS,
  SHOP_SCOPED_ROLES,
  COMBINABLE_ROLES,
  CUSTOMER_COMBINABLE_ROLES,
  combineFamilyOf,
  isValidRole,
  isCombinableRole,
  roleSetError,
  rolesOfUser,
  userHasRole,
  actsAsPhoneSupplier,
  getPermissionsForRole,
  getPermissionsForRoles,
  isShopScopedRole,
  permissionMatches,
  hasPermission,
};
