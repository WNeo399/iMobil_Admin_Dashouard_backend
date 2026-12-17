// Display settings of the website banner carousel (Mongo: imb_web_settings,
// one doc keyed "bannerCarousel"). Set on the dashboard's Banner page,
// served to the widget with the banners, so the website never needs its
// embed code touched to change them.
//
//   maxHeight  px — the carousel stops growing taller; on wider screens the
//              image is trimmed equally at top and bottom. null = follow the
//              image's shape at any width.
//   maxWidth   px — the carousel stops growing wider and sits centred.
//              null = the full width of its spot on the page.
//   standard   the standard image size per device (fixed, not stored).

const SETTINGS = "imb_web_settings";
const ID = "bannerCarousel";

// The standard banner image size per device — the sizes of the
// "Aftermarket Screen Notice" banner (user 2026-11-18: "take the current
// size … as the standard size"; also the team's 网页海报 templates). The
// carousel always takes this shape, rather than the first banner's, so it
// no longer changes with the banner order or when a scheduled banner
// starts; an image of another shape is cropped to fit (object-fit: cover)
// and the Banner page warns about it.
const STANDARD_SIZES = Object.freeze({
  desktop: Object.freeze({ width: 1920, height: 720 }),
  tablet: Object.freeze({ width: 850, height: 450 }),
  mobile: Object.freeze({ width: 420, height: 380 }),
});

async function getCarouselSettings(db) {
  const doc = await db.collection(SETTINGS).findOne({ _id: ID });
  return {
    maxHeight: (doc && doc.maxHeight) || null,
    maxWidth: (doc && doc.maxWidth) || null,
    standard: STANDARD_SIZES,
  };
}

// A size in px, or null for "no limit". Throws a 400-flagged error.
function sizeOrNull(v, label) {
  if (v === null || v === undefined || v === "") return null;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 200 || n > 4000) {
    const err = new Error(`${label} must be between 200 and 4000 px, or empty for no limit`);
    err.status = 400;
    throw err;
  }
  return n;
}

async function saveCarouselSettings(db, body, user) {
  const set = {
    maxHeight: sizeOrNull(body && body.maxHeight, "Max height"),
    maxWidth: sizeOrNull(body && body.maxWidth, "Max width"),
    updatedAt: new Date(),
    updatedBy: user || null,
  };
  await db.collection(SETTINGS).updateOne({ _id: ID }, { $set: set }, { upsert: true });
  return { maxHeight: set.maxHeight, maxWidth: set.maxWidth, standard: STANDARD_SIZES };
}

module.exports = { getCarouselSettings, saveCarouselSettings, STANDARD_SIZES };
