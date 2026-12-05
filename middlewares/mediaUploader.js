// DEPRECATED — the old Firebase/disk uploader was replaced by ./mediaStorage
// (uploadMany + processAndUploadMany, Cloudflare R2, no local files).
// Safe to delete; nothing in the server imports this any more.
module.exports = (req, res, next) =>
  next(
    new Error(
      "middlewares/mediaUploader was replaced by middlewares/mediaStorage",
    ),
  );
