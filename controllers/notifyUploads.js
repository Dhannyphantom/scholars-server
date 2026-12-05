// Images uploaded from the Notify page. They live in Cloudflare R2 for a limited time and are
// removed automatically (R2 object + DB record) once their lifespan is over.
// Each upload gets its own unique key on purpose: every record has its own expiry,
// so two records must never share one object.
const crypto = require("crypto");
const r2 = require("./r2Storage");
const { NotifyUpload } = require("../models/AdminMisc");
const DAY = 864e5;
const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

async function saveUpload({ buffer, mime, days, by }) {
  const ext = EXT[mime];
  if (!ext) throw new Error("Only JPG, PNG, WEBP or GIF images are allowed");
  let body = buffer;
  if (mime !== "image/gif") {
    try {
      const sharp = require("sharp");
      body = await sharp(buffer).rotate().resize({ width: 1600, withoutEnlargement: true })[ext === "jpg" ? "jpeg" : ext](ext === "jpg" ? { quality: 84, mozjpeg: true } : undefined).toBuffer();
    } catch { body = buffer; }
  }
  const key = `notify/${Date.now()}-${crypto.randomBytes(5).toString("hex")}.${ext}`;
  if (!r2.isConfigured()) throw new Error("Image storage is not configured");
  await r2.putObject({ key, body, contentType: mime, cacheControl: "public, max-age=86400" });
  const lifespan = Math.min(Math.max(parseInt(days, 10) || 30, 1), 365);
  try {
    return await NotifyUpload.create({ key, url: r2.publicUrl(key), expiresAt: new Date(Date.now() + lifespan * DAY), by });
  } catch (e) {
    await r2.deleteObject(key).catch(() => {}); // don't leave an untracked file behind
    throw e;
  }
}

/** Keep images alive until (at least) a week after a notification is due to go out. */
async function extendForUrls(urls, runAt) {
  const list = [...new Set(urls.filter(Boolean))];
  if (!list.length) return;
  const min = new Date(new Date(runAt).getTime() + 7 * DAY);
  await NotifyUpload.updateMany({ url: { $in: list }, expiresAt: { $lt: min } }, { expiresAt: min });
}

async function cleanupExpiredUploads() {
  const due = await NotifyUpload.find({ expiresAt: { $lte: new Date() } }).limit(100).lean();
  for (const u of due) {
    try {
      await r2.deleteObject(u.key);
      await NotifyUpload.deleteOne({ _id: u._id });
    } catch (e) { console.error("[notify cleanup]", u.key, e.message); }
  }
  return due.length;
}

module.exports = { saveUpload, extendForUrls, cleanupExpiredUploads };
