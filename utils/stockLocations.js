// Shelf locations out of the stock register (imb_stock_items.location), for
// everything that sends someone to the shelves: the PDA pick
// (routes/pickingRoutes) and the printed pick sheet of an InFlow order
// (routes/inflowRoutes, 2026-12-30).

// The shelf bin inside a register location: "A1-C2-L3", "A3-A-L3-18", also
// out of "Discontinue A4-G1-L2" or "A2-C2-L5-07 , A2-C2-L7-07" (the first
// one). "N/A", "Discontinue", "New", "Display shelf" carry none.
const binOf = (loc) => {
  const m = String(loc || "").match(/(?:^|[^A-Z0-9])([A-Z]\d+(?:-[A-Z0-9]+)+)/i);
  return m ? m[1].toUpperCase() : "";
};

// Lines ({ bin, location, order }) in shelf order: lines with a bin by the
// bin, then other notes ("N/A", "Discontinue"), then no location at all; the
// order's own line order breaks ties. Sorts the array it is given.
function sortByShelf(lines) {
  const rank = (l) => (l.bin ? 0 : l.location ? 1 : 2);
  const cmp = (x, y) => String(x || "").localeCompare(String(y || ""), "en", { numeric: true, sensitivity: "base" });
  return lines.sort((a, b) =>
    rank(a) - rank(b) ||
    cmp(a.bin, b.bin) ||
    cmp(a.location, b.location) ||
    a.order - b.order,
  );
}

module.exports = { binOf, sortByShelf };
