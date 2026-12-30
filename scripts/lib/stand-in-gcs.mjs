/**
 * A stand-in Google Cloud Storage, good enough to be worth failing against.
 *
 * It was written inline inside `drive-render-node` §8 and is shared now because
 * a second caller needs it — `preflight-storage` is a diagnostic, and an
 * UNTESTED DIAGNOSTIC is the worst thing in this repository: it reports success
 * for reasons unrelated to what it checks. Testing it needs a bucket that
 * behaves, which is this.
 *
 * WHAT IT DOES NOT PROVE, said plainly: Google's side. Not a real bucket, not
 * uniform bucket-level access, and above all not IAM. It proves OUR half of the
 * contract — the envelope we send, the checksum we compute, the URL we build,
 * the rollback we honour. `preflight-storage` is what proves the other half, on
 * the owner's machine with the owner's credentials.
 *
 * THE ONE THING IT REFUSES TO WAVE THROUGH is the checksum. The GCS client
 * computes crc32c (Castagnoli) over the bytes it sent and compares it with what
 * the server reports; on a mismatch it DELETES the object and rolls back. A
 * stand-in that returns a plausible-looking hash makes every upload test
 * meaningless, so this one hashes what it actually received.
 */

import { createServer } from "node:https";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** CRC-32C (Castagnoli, 0x82F63B78) — what the GCS client validates uploads with. */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32c(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  const out = Buffer.alloc(4);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return out;
}

/** Pull the file body out of a multipart upload envelope. */
export function filePart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType || "");
  if (!m) return Buffer.alloc(0);
  const parts = buf.toString("binary").split(`--${(m[1] || m[2]).trim()}`);
  for (let i = parts.length - 1; i >= 0; i--) {
    const sep = parts[i].indexOf("\r\n\r\n");
    if (sep === -1) continue;
    if (/content-type:\s*application\/json/i.test(parts[i].slice(0, sep))) continue;
    return Buffer.from(parts[i].slice(sep + 4).replace(/\r\n$/, ""), "binary");
  }
  return Buffer.alloc(0);
}

/**
 * A throwaway TLS cert for 127.0.0.1 (the GCS client forces https to the
 * emulator host) and a throwaway RSA key, so firebase-admin's `cert()` parser is
 * satisfied. Both live in a temp directory, are never written to the repository,
 * and authorise nothing anywhere.
 */
export async function makeCerts() {
  const dir = await mkdtemp(join(tmpdir(), "mw-gcs-"));
  const sh = (args) => new Promise((res, rej) => {
    const c = spawn("openssl", args, { stdio: ["ignore", "ignore", "ignore"] });
    c.on("error", rej);
    c.on("close", (code) => (code === 0 ? res() : rej(new Error(`openssl ${args[0]} exited ${code}`))));
  });
  await sh(["req", "-x509", "-newkey", "rsa:2048", "-keyout", join(dir, "k.pem"),
    "-out", join(dir, "c.pem"), "-days", "2", "-nodes",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"]);
  await sh(["genrsa", "-out", join(dir, "sa.pem"), "2048"]);
  return {
    dir,
    caPath: join(dir, "c.pem"),
    key: await readFile(join(dir, "k.pem")),
    cert: await readFile(join(dir, "c.pem")),
    /** A service-account private key, JSON-escaped, for FIREBASE_SERVICE_ACCOUNT. */
    saKeyEscaped: (await readFile(join(dir, "sa.pem"), "utf8")).replace(/\n/g, "\\n"),
  };
}

/**
 * Start the stand-in. Returns the server, its port, and the object store so a
 * caller can assert on what was really written.
 *
 * `grant` is the set of IAM permissions to report as held — the point of making
 * it a parameter is that a preflight which cannot tell a granted permission from
 * a denied one is not a preflight.
 */
export async function startStandInGcs(opts = {}) {
  const bucketName = opts.bucket || "mw-stand-in-bucket";
  const certs = opts.certs || (await makeCerts());
  const objects = new Map(); // path → { body, contentType, metadata }
  const log = { uploads: 0, downloads: 0, deletes: 0, iamChecks: 0, lastPath: "", paths: [], deleted: [] };
  const grant = opts.grant === undefined ? null : new Set(opts.grant);

  const server = createServer({ key: certs.key, cert: certs.cert }, (rq, rs) => {
    const chunks = [];
    rq.on("data", (d) => chunks.push(d));
    rq.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(rq.url, "https://127.0.0.1");
      const p = url.pathname;
      const json = (o, code = 200) => { rs.writeHead(code, { "content-type": "application/json" }); rs.end(JSON.stringify(o)); };
      const objMeta = (name, buf, contentType, metadata) => ({
        kind: "storage#object", bucket: bucketName, name,
        size: String(buf.length), contentType: contentType || "application/octet-stream",
        md5Hash: createHash("md5").update(buf).digest("base64"),
        crc32c: crc32c(buf).toString("base64"),
        generation: "1", metageneration: "1",
        ...(metadata ? { metadata } : {}),
      });

      // ---- upload
      if (rq.method === "POST" && p.includes("/upload/")) {
        const name = decodeURIComponent(url.searchParams.get("name") || "");
        const file = filePart(body, String(rq.headers["content-type"] || ""));
        // The download token travels in the JSON part of the envelope.
        let metadata;
        const tm = /"firebaseStorageDownloadTokens"\s*:\s*"([^"]+)"/.exec(body.toString("binary"));
        if (tm) metadata = { firebaseStorageDownloadTokens: tm[1] };
        objects.set(name, { body: file, contentType: "application/octet-stream", metadata });
        log.uploads++; log.lastPath = name; log.paths.push(name);
        return json(objMeta(name, file, undefined, metadata));
      }

      // ---- IAM permission test
      if (p.endsWith("/iam/testPermissions")) {
        log.iamChecks++;
        const asked = url.searchParams.getAll("permissions");
        const held = grant === null ? asked : asked.filter((x) => grant.has(x));
        return json({ kind: "storage#testIamPermissionsResponse", permissions: held });
      }

      // ---- object download
      const dl = /\/b\/[^/]+\/o\/(.+)$/.exec(p);
      if (rq.method === "GET" && dl && url.searchParams.get("alt") === "media") {
        const name = decodeURIComponent(dl[1]);
        const o = objects.get(name);
        if (!o) return json({ error: { code: 404, message: "No such object." } }, 404);
        log.downloads++;
        rs.writeHead(200, { "content-type": o.contentType, "content-length": String(o.body.length) });
        return rs.end(o.body);
      }

      // ---- object delete
      if (rq.method === "DELETE" && dl) {
        const name = decodeURIComponent(dl[1]);
        if (!objects.delete(name)) return json({ error: { code: 404, message: "No such object." } }, 404);
        log.deletes++; log.deleted.push(name);
        rs.writeHead(204); return rs.end();
      }

      // ---- object metadata
      if (rq.method === "GET" && dl) {
        const name = decodeURIComponent(dl[1]);
        const o = objects.get(name);
        if (!o) return json({ error: { code: 404, message: "No such object." } }, 404);
        return json(objMeta(name, o.body, o.contentType, o.metadata));
      }

      // ---- object list (probeStorage)
      if (rq.method === "GET" && /\/b\/[^/]+\/o\/?$/.test(p)) {
        return json({
          kind: "storage#objects",
          items: [...objects.entries()].map(([n, o]) => objMeta(n, o.body, o.contentType, o.metadata)),
        });
      }

      // ---- the bucket itself (exists / getMetadata)
      if (rq.method === "GET" && /\/b\/[^/]+$/.test(p)) {
        return json({
          kind: "storage#bucket", id: bucketName, name: bucketName,
          location: "EU", storageClass: "STANDARD",
          iamConfiguration: { uniformBucketLevelAccess: { enabled: opts.uniform !== false } },
        });
      }

      return json({ kind: "storage#object", bucket: bucketName, name: log.lastPath || "x" });
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return {
    server, port, objects, log, certs, bucketName,
    host: `https://127.0.0.1:${port}`,
    /** The environment a child process needs to talk to this instead of Google. */
    env: {
      NODE_EXTRA_CA_CERTS: certs.caPath,
      STORAGE_EMULATOR_HOST: `https://127.0.0.1:${port}`,
      FIREBASE_STORAGE_BUCKET: bucketName,
    },
    close: () => new Promise((r) => server.close(r)),
  };
}
