/**
 * Media pipeline: multipart (in memory) → validate/normalise (sharp) → Cloudflare R2.
 *
 *  • Nothing touches the local disk — buffers go straight from the request to R2.
 *  • Any image sharp can decode is accepted (JPEG, PNG, WebP, GIF, AVIF, TIFF…).
 *    The format is detected from the file's bytes, never from the client's
 *    filename / mime type, which are unreliable on phones.
 *  • EXIF orientation is applied, big images are scaled down, a thumbnail is made.
 *  • Objects are stored at   <folder>/<ownerId>/<sha256-of-upload>.<ext>
 *    so the same image uploaded again by the same user / instance maps to the
 *    SAME object (no duplicates, retries and double-taps are harmless), and a
 *    changed image replaces the old one.
 *  • Storing and cleaning up never throws raw infrastructure errors at users.
 */
const multer = require("multer");
const sharp = require("sharp");
const crypto = require("crypto");
const r2 = require("../controllers/r2Storage");

/* ───────────────────────── config ───────────────────────── */

const MB = 1024 * 1024;

const LIMITS = {
  fileSize: 15 * MB, // per image (the app sends ~1-3 MB)
  fieldSize: 5 * MB, // JSON "data" field (bulk question uploads are large)
  fields: 30,
};

/** Folders the server will write to, with output sizes. */
const FOLDERS = {
  avatars: { maxDimension: 1024, thumbDimension: 256 },
  subjects: { maxDimension: 1024, thumbDimension: 320 },
  categories: { maxDimension: 1024, thumbDimension: 320 },
  // Question images are often diagrams/charts: keep lossless sources lossless.
  questions: { maxDimension: 1600, thumbDimension: 320, keepLossless: true },
};

const SHARP_OPTIONS = {
  failOn: "none", // tolerate slightly truncated phone JPEGs instead of failing
  limitInputPixels: 100e6, // 100 MP — protects the server's memory
  sequentialRead: true,
};

const BATCH_CONCURRENCY = 3;

const MSG = {
  unsupported:
    "This file isn't a supported image. Please choose a JPG, PNG or WebP photo.",
  tooLarge: "That image is too large. Please choose one under 15 MB.",
  tooManyPixels: "That image's resolution is too high. Please choose a smaller photo.",
  noFile: "No image was received. Please pick an image and try again.",
  badName:
    "The selected image couldn't be read. Please update the app and try again.",
  unavailable: "Image uploads are temporarily unavailable. Please try again shortly.",
  storage: "We couldn't save your image right now. Please try again.",
  generic: "Image upload failed. Please try again.",
  badData: "The upload data was invalid. Please try again.",
};

class MediaError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = "MediaError";
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

/* ───────────────────────── responses ───────────────────────── */

const fail = (res, status, message, extra = {}) =>
  res.status(status).json({ status: "failed", message, ...extra });

const respondError = (res, err) => {
  if (res.headersSent) return;
  if (err instanceof MediaError) {
    return fail(res, err.status, err.message, {
      code: err.code,
      ...(err.file ? { file: err.file } : {}),
    });
  }
  if (err instanceof r2.StorageError) {
    console.error("[media] storage error:", err.message);
    const notConfigured = err.code === "STORAGE_NOT_CONFIGURED";
    return fail(res, notConfigured ? 503 : 502, notConfigured ? MSG.unavailable : MSG.storage, {
      code: err.code,
    });
  }
  console.error("[media] unexpected error:", err);
  return fail(res, 500, MSG.generic, { code: "UPLOAD_FAILED" });
};

/* ───────────────────────── multer (memory only) ───────────────────────── */

const memory = multer({ storage: multer.memoryStorage(), limits: LIMITS });

const multerFail = (res, err) => {
  if (!(err instanceof multer.MulterError)) {
    return fail(res, 400, MSG.badData, { code: "BAD_UPLOAD" });
  }
  switch (err.code) {
    case "LIMIT_FILE_SIZE":
      return fail(res, 413, MSG.tooLarge, { code: err.code });
    case "LIMIT_FIELD_VALUE":
      return fail(res, 413, "The upload is too large. Try uploading fewer items at once.", {
        code: err.code,
      });
    case "LIMIT_FILE_COUNT":
      return fail(res, 400, "Too many images in one upload.", { code: err.code });
    case "LIMIT_UNEXPECTED_FILE":
      return fail(res, 400, MSG.badData, { code: err.code });
    default:
      return fail(res, 400, MSG.badData, { code: err.code });
  }
};

const wrap = (handler) => (req, res, next) =>
  handler(req, res, (err) => (err ? multerFail(res, err) : next()));

/** One image in the multipart field "file". */
const uploadSingle = wrap(memory.single("file"));

/** Many images in `field` (default "media_file"). */
const uploadMany = (field = "media_file", maxCount = 100) =>
  wrap(memory.array(field, maxCount));

/* ───────────────────────── image processing ───────────────────────── */

const sha256 = (buffer) =>
  crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 32);

/** Keeps ids safe for use as an object-key segment. */
const safeSegment = (value) => {
  const v = String(value ?? "").trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null;
};

const classifySharpError = (err) =>
  /pixel limit|exceeds pixel/i.test(err?.message || "")
    ? new MediaError(413, "TOO_MANY_PIXELS", MSG.tooManyPixels)
    : new MediaError(415, "UNSUPPORTED_IMAGE", MSG.unsupported);

async function renderVariants(buffer, { maxDimension, thumbDimension, keepLossless }) {
  let meta;
  try {
    meta = await sharp(buffer, SHARP_OPTIONS).metadata();
  } catch (err) {
    throw classifySharpError(err);
  }
  if (!meta.format || !meta.width || !meta.height) {
    throw new MediaError(415, "UNSUPPORTED_IMAGE", MSG.unsupported);
  }

  // Keep transparency only when the image really uses it (many screenshots
  // carry a fully-opaque alpha channel and would become huge PNGs).
  let opaque = !meta.hasAlpha;
  if (!opaque) {
    try {
      opaque = (await sharp(buffer, SHARP_OPTIONS).stats()).isOpaque === true;
    } catch {
      opaque = false;
    }
  }
  const asJpeg =
    opaque && !(keepLossless && ["png", "gif", "tiff"].includes(meta.format));
  const ext = asJpeg ? "jpg" : "png";
  const contentType = asJpeg ? "image/jpeg" : "image/png";

  const render = async (dimension, jpegQuality) => {
    const pipeline = sharp(buffer, SHARP_OPTIONS)
      .rotate() // honour EXIF orientation, then drop the tag
      .resize({
        width: dimension,
        height: dimension,
        fit: "inside",
        withoutEnlargement: true,
      })
      .toColourspace("srgb");
    const out = asJpeg
      ? pipeline.jpeg({ quality: jpegQuality, mozjpeg: true })
      : pipeline.png({ compressionLevel: 8 });
    return out.toBuffer({ resolveWithObject: true });
  };

  try {
    const [main, thumb] = await Promise.all([
      render(maxDimension, 80),
      render(thumbDimension, 70),
    ]);
    return {
      ext,
      contentType,
      main: { buffer: main.data, width: main.info.width, height: main.info.height },
      thumb: { buffer: thumb.data, width: thumb.info.width, height: thumb.info.height },
    };
  } catch (err) {
    throw classifySharpError(err);
  }
}

/**
 * Normalise an image and make sure it exists in R2 (uploading only what is
 * missing). Returns the media object saved on documents plus the keys this
 * call actually created (so a failed save can roll them back).
 *
 * `memo` (optional Map) de-duplicates identical files inside one request.
 */
async function storeImage(buffer, { folder, owner, memo }) {
  const cfg = FOLDERS[folder];
  const ownerId = safeSegment(owner);
  if (!cfg || !ownerId) {
    throw new MediaError(400, "BAD_TARGET", MSG.badData);
  }

  const hash = sha256(buffer);
  const memoKey = `${folder}/${ownerId}/${hash}`;
  if (memo?.has(memoKey)) {
    const shared = await memo.get(memoKey);
    return { media: { ...shared.media }, created: [] };
  }

  const work = (async () => {
    const v = await renderVariants(buffer, cfg);
    const mainKey = `${folder}/${ownerId}/${hash}.${v.ext}`;
    const thumbKey = `${folder}/${ownerId}/${hash}_thumb.${v.ext}`;

    const [mainHead, thumbHead] = await Promise.all([
      r2.headObject(mainKey),
      r2.headObject(thumbKey),
    ]);

    const created = [];
    const puts = [];
    if (!mainHead) {
      created.push(mainKey);
      puts.push(
        r2.putObject({
          key: mainKey,
          body: v.main.buffer,
          contentType: v.contentType,
          metadata: { width: v.main.width, height: v.main.height },
        }),
      );
    }
    if (!thumbHead) {
      created.push(thumbKey);
      puts.push(
        r2.putObject({
          key: thumbKey,
          body: v.thumb.buffer,
          contentType: v.contentType,
          metadata: { width: v.thumb.width, height: v.thumb.height },
        }),
      );
    }
    if (puts.length) {
      const results = await Promise.allSettled(puts);
      const rejected = results.find((r) => r.status === "rejected");
      if (rejected) {
        await discardUploads(created); // don't leave half an upload behind
        throw rejected.reason;
      }
    }

    return {
      created,
      media: {
        uri: r2.publicUrl(mainKey),
        thumb: r2.publicUrl(thumbKey),
        key: mainKey,
        assetId: hash,
        type: v.contentType,
        width: v.main.width,
        height: v.main.height,
      },
    };
  })();

  memo?.set(memoKey, work);
  try {
    const { media, created } = await work;
    return { media: { ...media }, created };
  } catch (err) {
    memo?.delete(memoKey);
    throw err;
  }
}

/* ───────────────────────── middleware ───────────────────────── */

const parseJson = (value) => {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

/** The JSON sent next to the file(s): either `data` (FormData) or the body. */
const bodyData = (req) => {
  const raw = req.body?.data;
  if (typeof raw === "string" && raw.trim()) return parseJson(raw);
  return req.body && typeof req.body === "object" ? req.body : null;
};

const ownerFrom = (req, owner) => {
  const picked = typeof owner === "function" ? owner(req) : owner;
  return safeSegment(picked) || safeSegment(req.user?.userId);
};

/**
 * Lets the app upload one image as JSON ({ image: <base64>, fileName, mimeType })
 * instead of a multipart file. Mobile networks / file-path quirks make multipart
 * file parts fail on some Android phones; plain JSON always goes through.
 * Place it between uploadSingle and processAndUpload.
 */
const acceptBase64Image = (req, res, next) => {
  if (req.file || !req.is("application/json")) return next();
  const raw = req.body?.image;
  if (typeof raw !== "string" || !raw) return next();
  const buffer = Buffer.from(raw.replace(/^data:[^;]+;base64,/, ""), "base64");
  if (!buffer.length) return fail(res, 400, MSG.noFile, { code: "NO_FILE" });
  if (buffer.length > LIMITS.fileSize) return fail(res, 413, MSG.tooLarge, { code: "LIMIT_FILE_SIZE" });
  req.file = {
    buffer,
    originalname: String(req.body.fileName || "image"),
    mimetype: String(req.body.mimeType || ""),
  };
  delete req.body.image; // free the big string
  next();
};

/**
 * Single image (field "file") → R2. On success `req.body.file` holds the media
 * object and `req.uploadedKeys` the objects created by this request.
 *
 *   processAndUpload("avatars")
 *   processAndUpload("subjects", { owner: (req) => bodyData(req)?._id })
 *
 * `owner` defaults to the signed-in user. Requests without a file pass straight
 * through so the route can decide what to do.
 */
const processAndUpload =
  (folder, { owner } = {}) =>
  async (req, res, next) => {
    try {
      if (!req.file) {
        const sent = req.body?.file;
        // A "file" that arrived as plain text means the client sent no file name.
        if (sent !== undefined && typeof sent !== "object") {
          return fail(res, 400, MSG.badName, { code: "FILE_NOT_PARSED" });
        }
        return next();
      }
      if (!r2.isConfigured()) throw new r2.StorageError("not configured", { code: "STORAGE_NOT_CONFIGURED" });

      const { media, created } = await storeImage(req.file.buffer, {
        folder,
        owner: ownerFrom(req, owner),
      });
      req.body.file = media;
      req.uploadedKeys = created;
      req.file.buffer = undefined; // release memory early
      next();
    } catch (err) {
      respondError(res, err);
    }
  };

/**
 * Many images (from uploadMany) → R2 for bulk create routes.
 * Sets:  req.data   – the parsed JSON that came with the upload
 *        req.media  – [{ uri, thumb, key, assetId, type, width, height, clientName }]
 *                     `clientName` is the file name the app sent; the route uses
 *                     it to match each image to its item (item.image.assetId).
 *        req.uploadedKeys – objects created by this request (for rollback)
 */
const processAndUploadMany =
  (folder, { owner } = {}) =>
  async (req, res, next) => {
    try {
      const data = bodyData(req);
      if (!data) return fail(res, 422, MSG.badData, { code: "BAD_DATA" });
      req.data = data;

      const files = Array.isArray(req.files) ? req.files : [];
      req.media = [];
      req.uploadedKeys = [];
      if (data.media === false || files.length === 0) return next();
      if (!r2.isConfigured()) throw new r2.StorageError("not configured", { code: "STORAGE_NOT_CONFIGURED" });

      const ownerId = ownerFrom(req, owner);
      const memo = new Map();
      const results = new Array(files.length);
      const created = [];
      let cursor = 0;
      let failure = null;

      const worker = async () => {
        while (!failure) {
          const i = cursor++;
          if (i >= files.length) return;
          const file = files[i];
          try {
            const out = await storeImage(file.buffer, { folder, owner: ownerId, memo });
            created.push(...out.created);
            results[i] = { ...out.media, clientName: file.originalname };
            file.buffer = undefined;
          } catch (err) {
            failure = err;
            if (err instanceof MediaError) err.file = file.originalname;
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(BATCH_CONCURRENCY, files.length) }, worker),
      );

      if (failure) {
        await discardUploads(created);
        return respondError(res, failure);
      }
      req.media = results;
      req.uploadedKeys = created;
      next();
    } catch (err) {
      respondError(res, err);
    }
  };

/* ───────────────────────── deletion ───────────────────────── */

const ownKeyFrom = (ref) => {
  const fromUrl = r2.keyFromUrl(ref);
  if (fromUrl) return fromUrl;
  const raw = String(ref || "").trim();
  const [top] = raw.split("/");
  // Raw keys are only honoured inside folders this module writes to.
  return raw.includes("/") && (FOLDERS[top] || top === "notify") ? raw : null;
};

/**
 * Best-effort delete of a file we own (URL or key). Never throws: a cleanup
 * problem must not break the user's action. Legacy files on other hosts are
 * left alone.
 */
async function deleteFile(ref) {
  const key = ownKeyFrom(ref);
  if (!key || !r2.isConfigured()) return false;
  try {
    await r2.deleteObject(key);
    return true;
  } catch (err) {
    console.error("[media] delete failed:", key, err.message);
    return false;
  }
}

/** Remove objects this request created (used when saving the document failed). */
async function discardUploads(keys = []) {
  await Promise.all([...new Set(keys)].map((k) => deleteFile(k)));
}

/**
 * After a document switched from `oldMedia` to `newMedia`, delete the old
 * objects — unless they are the same objects as the new ones (same image
 * re-selected) or another document still references them (`inUse(url)`).
 */
async function removeReplacedMedia(oldMedia, newMedia, { inUse } = {}) {
  if (!oldMedia) return;
  const keep = new Set(
    [newMedia?.uri, newMedia?.thumb].map((u) => r2.keyFromUrl(u)).filter(Boolean),
  );
  for (const url of [oldMedia.uri, oldMedia.thumb]) {
    const key = r2.keyFromUrl(url);
    if (!key || keep.has(key)) continue;
    if (inUse && (await inUse(url).catch(() => true))) continue;
    await deleteFile(key);
  }
}

module.exports = {
  FOLDERS,
  MediaError,
  uploadSingle,
  uploadMany,
  acceptBase64Image,
  processAndUpload,
  processAndUploadMany,
  storeImage,
  bodyData,
  deleteFile,
  discardUploads,
  removeReplacedMedia,
};
