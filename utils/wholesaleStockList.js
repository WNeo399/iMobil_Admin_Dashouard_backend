// The wholesale stock list workbook (user 2026-11-27: "the up to date stock
// list" in the layout of a wholesaler's price sheet; 2026-12-29: "Allow to
// export a list similar to this one, Can change the color to meet our theme"
// → the Pricing page's Export button, GET /refurbished/pricing/stock-list).
//
// The stock, grades and prices are EXACTLY the customer Stock Chat's
// (utils/stockChat pricedStock): In Stock at iMobile / Assigned To Exyon,
// minus what Exyon shows sold / being picked / unsellable, minus hidden
// models and chat-order holds; a unit at Exyon uses Exyon's grade; grouped
// A+ 100% Battery / A / B / C; priced at the group's grade, AUD ex GST; a
// unit priced below its cost, or with no price, reads "Contact us". Costs
// never reach the sheet. This file only tidies model names for display and
// lays the rows out — it writes nothing.
const ExcelJS = require("exceljs");
const SC = require("./stockChat");

// ── display names (the register itself is not touched) ──
const RENAME = [
  [/^pixel\s*10a$/i, "Pixel 10A"],
  [/^pixel 10p$/i, "Pixel 10 Pro"],
  [/^ipad 7$/i, "iPad 7th Gen"],
  [/^ipad 8( silver 32gb)?$|^ipad 8th gen$/i, "iPad 8th Gen"],
  [/^ipad air 4 space gray 64gb$/i, "iPad Air 4th Gen"],
  [/^se 2$/i, "iPhone SE (2020)"],
  [/^sm-s928u1$/i, "Galaxy S24 Ultra (SM-S928U1)"],
  [/^airpods 3rd$/i, "AirPods 3rd Gen"],
  [/^airpods 4$/i, "AirPods 4"],
  [/^pro1 耳机$/i, "AirPods Pro 1st Gen"],
  [/^pro 2nd generation$/i, "AirPods Pro 2nd Gen"],
  [/^apple pencil 1st$/i, "Apple Pencil 1st Gen"],
  [/^mate 40 pro\+$/i, "Huawei Mate 40 Pro+"],
  // register says 41–54mm (one each); Exyon books all 11 as Series 8 GPS Aluminium 41 Silver
  [/^apple watch series 8 \d+mm gps$/i, "Apple Watch Series 8 41mm GPS"],
];
const displayModel = (m) => {
  const c = SC.clean(m);
  for (const [re, name] of RENAME) if (re.test(c)) return name;
  return c;
};
const SECTIONS = ["IPHONE", "SAMSUNG & GOOGLE PIXEL", "IPAD", "HEADPHONES", "WATCHES", "LAPTOPS", "ACCESSORIES", "OTHER"];
const sectionOf = (name) =>
  /^iphone/i.test(name) ? "IPHONE"
  : /galaxy|pixel/i.test(name) ? "SAMSUNG & GOOGLE PIXEL"
  : /^ipad/i.test(name) ? "IPAD"
  : /airpods/i.test(name) ? "HEADPHONES"
  : /watch/i.test(name) ? "WATCHES"
  : /macbook/i.test(name) ? "LAPTOPS"
  : /pencil/i.test(name) ? "ACCESSORIES"
  : "OTHER";
const GRADE_ORDER = ["A+ 100% Battery", "A", "B", "C", "D", "E", "Ungraded"];
const storageNum = (s) => {
  const m = String(s || "").match(/(\d+(?:\.\d+)?)\s*(TB|GB)?/i);
  return m ? Number(m[1]) * (/tb/i.test(m[2] || "") ? 1024 : 1) : -1;
};

// The chat's groups (Model + Storage + Grade + Colour, priced / Contact us)
// → list rows: display name + storage + grade + price, colours combined.
function listRows(groups) {
  const m = new Map();
  for (const g of groups) {
    const name = displayModel(g.model);
    const storage = SC.storageKey(g.storage);
    const item = storage && !name.toUpperCase().includes(storage) ? `${name} ${storage}` : name;
    const grade = g.grade || "Ungraded";
    const price = g.price == null || g.currency !== "AUD" ? null : g.price;
    const key = [item.toLowerCase(), grade, price == null ? "-" : price].join("|");
    if (!m.has(key)) m.set(key, { section: sectionOf(name), item, name, storage, grade, price, qty: 0 });
    m.get(key).qty += g.qty;
  }
  const rows = [...m.values()];
  const gi = (g) => (GRADE_ORDER.indexOf(g) < 0 ? 50 : GRADE_ORDER.indexOf(g));
  rows.sort((a, b) =>
    SECTIONS.indexOf(a.section) - SECTIONS.indexOf(b.section) ||
    a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" }) ||
    storageNum(a.storage) - storageNum(b.storage) ||
    gi(a.grade) - gi(b.grade) ||
    (a.price == null) - (b.price == null) || (a.price || 0) - (b.price || 0));
  return rows;
}

// ── the dashboard's colours (user 2026-12-29: "meet our theme") ──
// DARK = the side menu, BLUE = the primary colour; the rest are Element's
// own text / border / state colours, the state ones a shade deeper so they
// read on paper.
const DARK = "FF1A1F2E";
const BLUE = "FF1890FF";
const BLUE_TINT = "FFE8F4FF";
const INK = "FF303133";
const MUTED = "FF606266";
const LINE = "FFDCDFE6";
const BAND = "FFF5F7FA";
const WHITE = "FFFFFFFF";
const INPUT = "FFFFF8D6"; // the yellow Order Qty cells (an input, so not a theme colour)
const GRADE_STYLE = {
  "A+ 100% Battery": { fill: "FF52A62C", color: WHITE },
  A: { fill: "FFF0F9EB", color: "FF3F8A22" },
  B: { fill: BLUE_TINT, color: "FF1476D2" },
  C: { fill: "FFFDF6EC", color: "FFB5791A" },
  D: { fill: "FFFEF0F0", color: "FFC94A4A" },
  E: { fill: "FFFEF0F0", color: "FFC94A4A" },
  Ungraded: { fill: "FFF4F4F5", color: "FF73767A" },
};
const LOW_QTY = { fill: "FFFDF6EC", color: "FFB5791A" };

const font = (o = {}) => ({ name: "Arial", size: 10, color: { argb: INK }, ...o });
const solid = (argb) => ({ type: "pattern", pattern: "solid", fgColor: { argb } });
const thinBottom = { bottom: { style: "thin", color: { argb: LINE } } };
const center = { horizontal: "center", vertical: "middle" };
const MONEY0 = '$#,##0;"-$"#,##0;–';
const MONEY2 = '$#,##0.00;"-$"#,##0.00;–';
const gradeRules = (col, firstRow) =>
  Object.entries(GRADE_STYLE).map(([text, s], i) => ({
    type: "expression",
    priority: i + 1,
    formulae: [`$${col}${firstRow}="${text}"`],
    style: { fill: { type: "pattern", pattern: "solid", bgColor: { argb: s.fill } }, font: { bold: true, color: { argb: s.color } } },
  }));

const dateLabelOf = (at) =>
  new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Melbourne", day: "2-digit", month: "short", year: "numeric" }).format(at).toUpperCase();

function buildWorkbook(rows, at = new Date()) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "iMobile";
  const ws = wb.addWorksheet("Wholesale Price List", { views: [{ showGridLines: false, state: "frozen", ySplit: 7 }] });
  ws.columns = [53.9, 17, 7.9, 14.9, 12, 14.9].map((width) => ({ width }));
  ws.pageSetup = { paperSize: 9, orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0, horizontalCentered: true, margins: { left: 0.5, right: 0.5, top: 0.75, bottom: 0.75, header: 0.3, footer: 0.3 } };

  ws.getRow(1).height = 37.5;
  ws.getCell("A1").value = "iMobile";
  ws.getCell("A1").font = font({ bold: true, size: 22, color: { argb: DARK } });
  ws.getCell("A1").alignment = { vertical: "middle" };
  ws.mergeCells("B1:F1");
  ws.getCell("B1").value = "WHOLESALE PRICE LIST";
  ws.getCell("B1").font = font({ bold: true, size: 20, color: { argb: DARK } });
  ws.getCell("B1").alignment = { horizontal: "right", vertical: "middle" };
  ws.mergeCells("A2:F2");
  ws.getCell("A2").value = "REFURBISHED DEVICES • WHOLESALE";
  ws.getCell("A2").font = font({ bold: true, size: 11, color: { argb: BLUE } });
  ws.getCell("A2").alignment = { horizontal: "right", vertical: "middle" };
  ws.mergeCells("A3:F3");
  ws.getCell("A3").value = `UPDATED ${dateLabelOf(at)} • ALL PRICES AUD EX. GST • WHOLESALE ONLY`;
  ws.getCell("A3").font = font({ size: 9, color: { argb: MUTED } });
  ws.getCell("A3").alignment = { horizontal: "right", vertical: "middle" };
  ws.getCell("A4").value = "sales@imobilestore.com.au";
  ws.mergeCells("B4:D4");
  ws.mergeCells("E4:F4");
  ws.getCell("E4").value = "imobilestore.com.au";
  for (const c of ["A4", "B4", "E4"]) {
    ws.getCell(c).font = font({ size: 9, color: { argb: DARK } });
    ws.getCell(c).alignment = { horizontal: c === "A4" ? "left" : c === "B4" ? "center" : "right", vertical: "middle" };
  }
  for (const col of "ABCDEF") ws.getCell(col + "4").border = { bottom: { style: "medium", color: { argb: BLUE } } };
  ws.getRow(5).height = 6;

  // order summary (prices are ex GST: GST on top)
  ws.getRow(6).height = 15.75;
  ws.getRow(7).height = 25.5;
  ws.mergeCells("A6:A7");
  ws.getCell("A6").value = "YOUR ORDER SUMMARY\nEnter quantities in the yellow Order Qty column";
  ws.getCell("A6").font = font({ bold: true, size: 9, color: { argb: DARK } });
  ws.getCell("A6").alignment = { vertical: "middle", wrapText: true };
  ws.mergeCells("B6:C6");
  ws.mergeCells("B7:C7");
  [["B6", "UNITS"], ["D6", "EX GST"], ["E6", "GST"], ["F6", "TOTAL INC GST"]].forEach(([a, v]) => {
    ws.getCell(a).value = v;
    ws.getCell(a).font = font({ bold: true, size: 8, color: { argb: WHITE } });
    ws.getCell(a).fill = solid(BLUE);
    ws.getCell(a).alignment = center;
  });
  ws.getCell("C6").fill = solid(BLUE);

  let r = 9;
  const totals = [];
  const dataRefs = []; // for the Find a Product sheet
  for (const section of SECTIONS) {
    const list = rows.filter((x) => x.section === section);
    if (!list.length) continue;
    ws.mergeCells(`A${r}:F${r}`);
    const h = ws.getCell(`A${r}`);
    h.value = section;
    h.font = font({ bold: true, size: 14, color: { argb: WHITE } });
    h.fill = solid(DARK);
    h.alignment = { vertical: "middle", indent: 1 };
    ws.getRow(r).height = 25.5;
    r++;
    ["Item", "Grade", "Qty", "Price", "Order Qty", "Line Total"].forEach((v, i) => {
      const c = ws.getRow(r).getCell(i + 1);
      c.value = v;
      c.font = font({ bold: true, color: { argb: WHITE } });
      c.fill = solid(BLUE);
      c.alignment = i === 0 ? { horizontal: "left", vertical: "middle", indent: 1 } : center;
    });
    ws.getRow(r).height = 27.75;
    r++;
    const first = r;
    list.forEach((x, i) => {
      const row = ws.getRow(r);
      row.height = 19.5;
      const band = solid(i % 2 ? WHITE : BAND);
      const a = row.getCell(1); a.value = x.item; a.font = font(); a.fill = band; a.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
      const b = row.getCell(2); b.value = x.grade; b.font = font({ bold: true, size: 9 }); b.alignment = center;
      const c = row.getCell(3); c.value = x.qty; c.font = font(); c.fill = band; c.alignment = center;
      const d = row.getCell(4);
      if (x.price == null) { d.value = "Contact us"; d.font = font({ bold: true, size: 9, color: { argb: MUTED } }); d.fill = band; }
      else { d.value = x.price; d.numFmt = Number.isInteger(x.price) ? MONEY0 : MONEY2; d.font = font({ bold: true, color: { argb: WHITE } }); d.fill = solid(DARK); }
      d.alignment = center;
      const e = row.getCell(5); e.font = font({ bold: true, color: { argb: "FF0000FF" } }); e.fill = solid(INPUT); e.alignment = center;
      e.dataValidation = { type: "whole", operator: "between", allowBlank: true, formulae: [0, x.qty], showErrorMessage: true, errorTitle: "Order Qty", error: `Enter a whole number from 0 to ${x.qty} (the quantity in stock).` };
      const f = row.getCell(6); f.value = { formula: `IF(ISNUMBER(D${r}),E${r}*D${r},0)`, result: 0 }; f.numFmt = MONEY2; f.font = font({ bold: true, color: { argb: BLUE } }); f.fill = band; f.alignment = center;
      for (let k = 1; k <= 6; k++) row.getCell(k).border = thinBottom;
      dataRefs.push({ section, r, x });
      r++;
    });
    const last = r - 1;
    const t = ws.getRow(r);
    t.height = 21.75;
    t.getCell(1).value = "Total:";
    t.getCell(1).alignment = { horizontal: "right", vertical: "middle" };
    t.getCell(3).value = { formula: `SUM(C${first}:C${last})`, result: list.reduce((s, x) => s + x.qty, 0) };
    t.getCell(5).value = { formula: `SUM(E${first}:E${last})`, result: 0 };
    t.getCell(5).numFmt = "0;-0;–";
    t.getCell(6).value = { formula: `SUM(F${first}:F${last})`, result: 0 };
    t.getCell(6).numFmt = MONEY2;
    for (const k of [1, 3, 5, 6]) { t.getCell(k).font = font({ bold: true, color: { argb: DARK } }); if (k > 1) t.getCell(k).alignment = center; }
    totals.push(r);
    r += 2;
  }
  // no stock at all: the summary still has to be a formula Excel accepts
  const sumOf = (col) => (totals.length ? totals.map((t) => col + t).join("+") : "0");
  ws.getCell("B7").value = { formula: sumOf("E"), result: 0 };
  ws.getCell("B7").numFmt = "0;-0;–";
  ws.getCell("D7").value = { formula: sumOf("F"), result: 0 };
  ws.getCell("E7").value = { formula: "ROUND(D7*0.1,2)", result: 0 };
  ws.getCell("F7").value = { formula: "D7+E7", result: 0 };
  for (const a of ["B7", "D7", "E7", "F7"]) {
    ws.getCell(a).font = font({ bold: true, size: a === "F7" ? 13 : 12, color: { argb: DARK } });
    ws.getCell(a).fill = solid(BLUE_TINT);
    ws.getCell(a).alignment = center;
    if (a !== "B7") ws.getCell(a).numFmt = MONEY2;
  }
  const notes = [
    "Amber Qty = last few units. Prices are AUD ex. GST and subject to stock availability. \"Contact us\" = ask us for a price.",
    "Grades: A+ 100% Battery = A+ or better with 100% battery health • A = A / A+ / A++ • B = B / B+ • C = C / C+ • Ungraded = not graded yet.",
    "To order: fill the yellow Order Qty column and send this sheet to sales@imobilestore.com.au.",
  ];
  if (totals.length) r--;
  for (const n of notes) { ws.getCell(`A${r}`).value = n; ws.getCell(`A${r}`).font = font({ size: 8, color: { argb: MUTED } }); r++; }
  ws.pageSetup.printArea = `A1:F${r - 1}`;

  // grade colours + amber low quantity
  ws.addConditionalFormatting({ ref: `B9:B${r}`, rules: gradeRules("B", 9) });
  ws.addConditionalFormatting({ ref: `C9:C${r}`, rules: [{ type: "expression", priority: 20, formulae: ['AND(ISNUMBER($C9),$C9>0,$C9<=3,$A9<>"Total:")'], style: { fill: { type: "pattern", pattern: "solid", bgColor: { argb: LOW_QTY.fill } }, font: { bold: true, color: { argb: LOW_QTY.color } } } }] });

  // Find a Product
  const fp = wb.addWorksheet("Find a Product", { views: [{ showGridLines: false, state: "frozen", ySplit: 1 }] });
  fp.columns = [23.9, 56, 17, 7.9, 16].map((width) => ({ width }));
  ["Category", "Item", "Grade", "Qty", "Price Ex. GST"].forEach((v, i) => {
    const c = fp.getRow(1).getCell(i + 1);
    c.value = v;
    c.font = font({ bold: true, color: { argb: WHITE } });
    c.fill = solid(DARK);
    c.alignment = i < 2 ? { horizontal: "left", vertical: "middle", indent: 1 } : center;
  });
  fp.getRow(1).height = 24;
  const title = (s) => s.toLowerCase().replace(/(^|[\s&])(\w)/g, (m) => m.toUpperCase()).replace("Iphone", "iPhone").replace("Ipad", "iPad");
  dataRefs.forEach(({ section, r: src, x }, i) => {
    const row = fp.getRow(i + 2);
    row.height = 18;
    const P = "'Wholesale Price List'!";
    row.getCell(1).value = title(section);
    row.getCell(2).value = { formula: `${P}A${src}`, result: x.item };
    row.getCell(3).value = { formula: `${P}B${src}`, result: x.grade };
    row.getCell(4).value = { formula: `${P}C${src}`, result: x.qty };
    row.getCell(5).value = { formula: `${P}D${src}`, result: x.price == null ? "Contact us" : x.price };
    row.getCell(5).numFmt = MONEY0;
    for (let k = 1; k <= 5; k++) {
      const c = row.getCell(k);
      c.font = k === 3 ? font({ bold: true, size: 9 }) : k === 5 ? font({ bold: true, color: { argb: BLUE } }) : font();
      c.alignment = k < 3 ? { horizontal: "left", vertical: "middle", indent: 1 } : center;
      c.border = thinBottom;
    }
  });
  if (dataRefs.length) {
    fp.autoFilter = { from: "A1", to: `E${dataRefs.length + 1}` };
    fp.addConditionalFormatting({ ref: `C2:C${dataRefs.length + 1}`, rules: gradeRules("C", 2) });
  }
  return wb;
}

// The workbook of the stock as it is now, with what went into it.
async function stockListWorkbook({ fresh = false } = {}) {
  const s = await SC.pricedStock({ fresh });
  const rows = listRows(s.groups);
  const at = new Date();
  const units = rows.reduce((n, x) => n + x.qty, 0);
  return {
    wb: buildWorkbook(rows, at),
    at,
    rows: rows.length,
    units,
    contactUnits: rows.reduce((n, x) => n + (x.price == null ? x.qty : 0), 0),
    filename: `iMobile Wholesale Stock List ${new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Melbourne", day: "2-digit", month: "short", year: "numeric" }).format(at)}.xlsx`,
  };
}

module.exports = { listRows, buildWorkbook, stockListWorkbook, GRADE_STYLE };
