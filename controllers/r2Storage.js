/**
 * Cloudflare R2 storage client.
 *
 * R2 speaks the S3 protocol, so we sign requests with `aws4fetch` (a ~6 kB
 * SigV4 signer) instead of the AWS SDK. Nothing is ever written to the local
 * disk: callers hand us a Buffer and it goes straight to the bucket.
 *
 * Required env (see .env.example):
 *   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY,
 *   R2_BUCKET_NAME, R2_PUBLIC_URL
 * Optional:
 *   R2_ENDPOINT   (defaults to https://<account>.r2.cloudflarestorage.com)
 */
const nodeCrypto = require("crypto");

// aws4fetch needs WebCrypto + fetch (Node 18+). Node 18 only exposes
// WebCrypto as a global from v19, so provide it when it is missing.
if (!globalThis.crypto || !globalThis.crypto.subtle) {
  Object.defineProperty(globalThis, "crypto", {
    value: nodeCrypto.webcrypto,
    configurable: true,
  });
}

const { AwsClient } = require("aws4fetch");

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;

/* ───────────────────────── config ───────────────────────── */

const clean = (v) => String(v || "").trim();
const stripSlash = (v) => clean(v).replace(/\/+$/, "");

const readConfig = () => {
  const accountId = clean(process.env.R2_ACCOUNT_ID);
  return {
    accountId,
    accessKeyId: clean(process.env.R2_ACCESS_KEY_ID),
    secretAccessKey: clean(process.env.R2_SECRET_ACCESS_KEY),
    bucket: clean(process.env.R2_BUCKET_NAME),
    publicUrl: stripSlash(process.env.R2_PUBLIC_URL),
    endpoint:
      stripSlash(process.env.R2_ENDPOINT) ||
      (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : ""),
  };
};

const missingKeys = () => {
  const c = readConfig();
  const missing = [];
  if (!c.accessKeyId) missing.push("R2_ACCESS_KEY_ID");
  if (!c.secretAccessKey) missing.push("R2_SECRET_ACCESS_KEY");
  if (!c.bucket) missing.push("R2_BUCKET_NAME");
  if (!c.publicUrl) missing.push("R2_PUBLIC_URL");
  if (!c.endpoint) missing.push("R2_ACCOUNT_ID (or R2_ENDPOINT)");
  return missing;
};

const isConfigured = () => missingKeys().length === 0;

/** Logs once at boot so a missing key is obvious in the deploy logs. */
const warnIfMisconfigured = () => {
  const missing = missingKeys();
  if (missing.length) {
    console.warn(
      `[r2] Media uploads are DISABLED. Missing env: ${missing.join(", ")}`,
    );
  } else {
    console.log("[r2] Cloudflare R2 storage configured");
  }
};

class StorageError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = "StorageError";
    this.status = status;
    this.code = code;
  }
}

let cached; // { signature, client }
const getClient = () => {
  const miss = missingKeys();
  if (miss.length) {
    throw new StorageError(`Media storage is not configured (${miss.join(", ")})`, {
      code: "STORAGE_NOT_CONFIGURED",
    });
  }
  const c = readConfig();
  const signature = `${c.accessKeyId}:${c.secretAccessKey}`;
  if (!cached || cached.signature !== signature) {
    cached = {
      signature,
      client: new AwsClient({
        accessKeyId: c.accessKeyId,
        secretAccessKey: c.secretAccessKey,
        service: "s3",
        region: "auto",
      }),
    };
  }
  return cached.client;
};

/* ───────────────────────── keys & urls ───────────────────────── */

const encodeKey = (key) => key.split("/").map(encodeURIComponent).join("/");

const objectEndpoint = (key) => {
  const c = readConfig();
  return `${c.endpoint}/${encodeURIComponent(c.bucket)}/${encodeKey(key)}`;
};

/** Public (CDN) URL for an object key. */
const publicUrl = (key) => `${readConfig().publicUrl}/${encodeKey(key)}`;

/**
 * Object key for a URL that lives on our public R2 domain.
 * Returns null for anything else (legacy CloudFront/Firebase/Cloudinary URLs,
 * garbage, empty values) so callers never try to delete files they don't own.
 */
const keyFromUrl = (value) => {
  const input = clean(value);
  if (!input) return null;
  const base = readConfig().publicUrl;
  if (!base || !input.startsWith(`${base}/`)) return null;
  const path = input.slice(base.length + 1).split(/[?#]/)[0];
  try {
    return decodeURIComponent(path) || null;
  } catch {
    return null;
  }
};

const isOurUrl = (value) => keyFromUrl(value) !== null;

/* ───────────────────────── requests ───────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const request = async (method, key, { headers, body } = {}) => {
  const client = getClient();
  const url = objectEndpoint(key);
  let lastErr;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await client.fetch(url, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      // Retry transient server-side failures only.
      if (res.status >= 500 && attempt < MAX_ATTEMPTS) {
        await res.arrayBuffer().catch(() => {});
        await sleep(250 * attempt);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_ATTEMPTS) await sleep(250 * attempt);
    }
  }
  throw new StorageError(
    `Storage request failed: ${lastErr?.message || "network error"}`,
    { code: "STORAGE_UNREACHABLE" },
  );
};

const failFrom = async (res, action) => {
  let detail = "";
  try {
    detail = (await res.text()).replace(/\s+/g, " ").slice(0, 300);
  } catch {
    /* ignore */
  }
  throw new StorageError(`R2 ${action} failed (${res.status}) ${detail}`.trim(), {
    status: res.status,
    code: "STORAGE_REJECTED",
  });
};

/**
 * Upload a Buffer. Same key + same bytes is idempotent, which is what makes
 * retries and double-taps harmless.
 * `metadata` values are stored as x-amz-meta-* headers (ASCII only).
 */
const putObject = async ({
  key,
  body,
  contentType = "application/octet-stream",
  cacheControl = "public, max-age=31536000, immutable",
  metadata = {},
}) => {
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
  };
  for (const [k, v] of Object.entries(metadata)) {
    headers[`x-amz-meta-${k.toLowerCase()}`] = String(v);
  }
  const res = await request("PUT", key, { headers, body });
  if (!res.ok) await failFrom(res, "upload");
  await res.arrayBuffer().catch(() => {});
  return { key, url: publicUrl(key) };
};

/** HEAD an object. Returns null when it does not exist. */
const headObject = async (key) => {
  const res = await request("HEAD", key);
  if (res.status === 404) return null;
  if (!res.ok) await failFrom(res, "lookup");
  const meta = {};
  res.headers.forEach((value, name) => {
    if (name.startsWith("x-amz-meta-")) meta[name.slice(11)] = value;
  });
  return {
    size: Number(res.headers.get("content-length")) || 0,
    contentType: res.headers.get("content-type") || "",
    meta,
  };
};

/** Delete by key. A missing object counts as success. */
const deleteObject = async (key) => {
  const res = await request("DELETE", key);
  if (res.ok || res.status === 404) {
    await res.arrayBuffer().catch(() => {});
    return true;
  }
  return failFrom(res, "delete");
};

module.exports = {
  StorageError,
  isConfigured,
  missingKeys,
  warnIfMisconfigured,
  publicUrl,
  keyFromUrl,
  isOurUrl,
  putObject,
  headObject,
  deleteObject,
};
