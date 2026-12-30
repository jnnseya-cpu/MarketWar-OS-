#!/usr/bin/env node
/**
 * preflight-storage — does the render node's bucket actually work?
 *
 * WHY THIS EXISTS. Everything about the Video Studio's upload has been proved
 * against a stand-in Google Cloud Storage: the multipart envelope, the crc32c
 * the client computes over the bytes it sent, the download-token URL, the
 * rollback when a checksum disagrees. A stand-in proves OUR side of the
 * contract and can never prove Google's — not the bucket's existence, not
 * uniform bucket-level access, and above all not IAM.
 *
 * And the production path is DELIBERATELY SILENT about all of it:
 * `uploadPublicMedia` ends in `catch { return null }` so that a storage outage
 * never breaks generation. That is right for a customer and useless for an
 * operator — a missing IAM permission and an empty bucket name look identical
 * from the outside. This command is where the swallowed error is spoken aloud.
 *
 * It runs on the OWNER's machine, with the owner's own credentials. It is not
 * part of `npm run verify`, because nothing in CI has a bucket.
 *
 *   FIREBASE_STORAGE_BUCKET=your-bucket.appspot.com \
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json \
 *   npm run preflight:storage
 *
 * WHAT IT WRITES, exactly, because a diagnostic that misreports its own side
 * effects is the thing it is supposed to catch:
 *
 *   • one small object under `preflight/`, read back, checked through the public
 *     URL, and DELETED again;
 *   • and, at step 6, whatever `probeStorage()` writes — today that is
 *     `health/storage-probe.txt`, which it overwrites in place and does NOT
 *     remove. That is the platform's own liveness probe, included here because
 *     the point of step 6 is to show what the health report will say; it writes
 *     to the same fixed path every time, so it never accumulates.
 *
 * Nothing else in the bucket is touched, listed or read.
 *
 * NO CREDENTIAL IS EVER PRINTED. The report names variables, buckets, paths and
 * permissions — never a key, a token or a signed URL's signature.
 */

import { randomUUID, createHash } from "node:crypto";

let failures = 0;
let warnings = 0;
const step = (n, t) => console.log(`\n${n}. ${t}`);
const pass = (m, d = "") => console.log(`   ok      ${m}${d ? ` — ${d}` : ""}`);
const fail = (m, remedy) => { failures++; console.log(`   FAILED  ${m}\n           WHAT TO DO: ${remedy}`); };
const warn = (m, d = "") => { warnings++; console.log(`   note    ${m}${d ? ` — ${d}` : ""}`); };

/**
 * The permissions THIS CODEBASE actually uses, each tied to the call that needs
 * it, so a missing one names the feature it breaks rather than a role.
 */
const NEEDED = [
  ["storage.objects.create", "file.save() — writing a finished video or a creative"],
  ["storage.objects.get", "reading an object back, and every probe that verifies an upload"],
  ["storage.objects.delete", "the rollback when a checksum disagrees, and replacing an existing object"],
  ["storage.objects.list", "probeStorage(), which the health report uses to say storage is alive"],
];

async function main() {
  console.log("preflight-storage — the render node's bucket, checked for real");
  console.log("Writes one object under preflight/ (removed again) and the platform's own health/storage-probe.txt.\n");

  // -------------------------------------------------------------- 1. config
  step(1, "Configuration");
  const { storageConfigured, uploadPublicMedia, probeStorage } = await import("../src/backend/storage.ts");
  const { adminStorage } = await import("../src/backend/firebase-admin.ts");

  const bucketName =
    process.env.FIREBASE_STORAGE_BUCKET ||
    process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ||
    "";

  if (!bucketName) {
    fail("FIREBASE_STORAGE_BUCKET is not set",
      "Set it to the bucket's name, e.g. your-project.appspot.com (Firebase console → Storage → the name under the file list). " +
      "Without it the Video Studio renders a video and has nowhere to put it, and the job fails after the work is done.");
  } else {
    pass("FIREBASE_STORAGE_BUCKET is set", bucketName);
  }

  if (!adminStorage) {
    fail("Firebase Admin has no credentials, so there is no storage client at all",
      "Set GOOGLE_APPLICATION_CREDENTIALS to a service-account JSON file, or FIREBASE_SERVICE_ACCOUNT to its contents. " +
      "On Cloud Run the attached service account is used automatically and neither is needed.");
  } else {
    pass("Firebase Admin has credentials", "a storage client was created");
  }
  if (!storageConfigured()) {
    warn("storageConfigured() says no", "every upload will return null and callers will fall back to a preview");
  }
  if (failures) return finish();

  const bucket = adminStorage.bucket(bucketName);

  // ------------------------------------------------------- 2. does it exist
  step(2, "The bucket itself");
  try {
    const [exists] = await bucket.exists();
    if (exists) pass("the bucket exists and this account can see it", bucket.name);
    else {
      fail(`the bucket "${bucket.name}" does not exist, or this account cannot see it`,
        "Check the name for a typo first — `my-project.appspot.com`, not `my-project`. " +
        "If the name is right, the service account is in a different project or has no role on this one.");
      return finish();
    }
  } catch (e) {
    fail(`asking whether the bucket exists failed: ${(e).message}`,
      "A 403 here means the service account has no role on the bucket at all — grant it Storage Object Admin " +
      "(roles/storage.objectAdmin) on this bucket, not on the whole project. A network error means egress is blocked.");
    return finish();
  }

  // ----------------------------------------------------------------- 3. IAM
  step(3, "IAM — the permissions this codebase actually uses");
  try {
    const [granted] = await bucket.iam.testPermissions(NEEDED.map(([p]) => p));
    const have = new Set(Array.isArray(granted) ? granted : Object.keys(granted || {}).filter((k) => granted[k]));
    for (const [perm, why] of NEEDED) {
      if (have.has(perm)) pass(perm, why);
      else {
        fail(`${perm} is NOT granted — ${why}`,
          "Grant roles/storage.objectAdmin on this bucket to the service account. " +
          "roles/storage.objectViewer is not enough: it cannot write, and it cannot roll back a bad upload.");
      }
    }
  } catch (e) {
    warn(`the permission test itself could not run: ${(e).message}`,
      "Not necessarily a problem — testIamPermissions needs storage.buckets.getIamPolicy, which an object-only role " +
      "does not include. The upload below is the check that counts.");
  }

  // ------------------------------------------- 4. uniform bucket-level access
  step(4, "Access model");
  try {
    const [md] = await bucket.getMetadata();
    const uniform = Boolean(md?.iamConfiguration?.uniformBucketLevelAccess?.enabled);
    if (uniform) {
      pass("uniform bucket-level access is ON", "the default on modern buckets, and what this code is built for");
      warn("per-object ACLs are therefore refused", "makePublic() will fail and is already ignored — the download-token URL is what we return");
    } else {
      pass("uniform bucket-level access is OFF", "legacy fine-grained ACLs; the token URL works either way");
    }
  } catch {
    warn("the bucket's access model could not be read", "harmless: the token URL does not depend on it");
  }

  // ------------------------------------------------- 5. a real round trip
  step(5, "A real upload, read back, and removed");
  const marker = randomUUID();
  const payload = Buffer.from(`marketwar-preflight ${marker}\n`);
  const seed = `preflight-${marker}`;
  let url = null;
  let objectPath = null;
  try {
    url = await uploadPublicMedia(payload, {
      contentType: "text/plain",
      ext: "txt",
      keyPrefix: "preflight",
      nameSeed: seed,
    });
  } catch (e) {
    fail(`the upload threw: ${(e).message}`, "Read the message above — it is Google's own.");
  }

  if (!url) {
    // THE WHOLE REASON THIS COMMAND EXISTS. The production path swallows the
    // cause; this reproduces the same call with the error allowed through.
    fail("uploadPublicMedia returned null — the production path swallowed the reason, so here it is",
      "The raw error follows. Most often it is one of: no storage.objects.create on the bucket; " +
      "a bucket in another project; or egress to storage.googleapis.com blocked.");
    try {
      const probe = bucket.file(`preflight/raw-${marker}.txt`);
      await probe.save(payload, { contentType: "text/plain", resumable: false });
      warn("but a direct save SUCCEEDED", "so the failure is inside uploadPublicMedia, not in IAM — report this");
      await probe.delete().catch(() => {});
    } catch (e) {
      console.log(`           GOOGLE SAID: ${(e).message}`);
    }
  } else {
    pass("the upload returned a URL", url.replace(/token=[^&]+/, "token=<redacted>"));
    objectPath = decodeURIComponent((/\/o\/([^?]+)/.exec(url) || [, ""])[1]);

    // Read it back through the API.
    try {
      const [back] = await bucket.file(objectPath).download();
      const same = Buffer.compare(back, payload) === 0;
      if (same) pass("and the bytes read back are identical", `${back.length} bytes`);
      else fail(`the bytes read back DIFFER (${back.length} vs ${payload.length})`,
        "A length mismatch usually means something re-encoded the object. Report this — it is not a configuration problem.");
    } catch (e) {
      fail(`the object could not be read back: ${(e).message}`,
        "storage.objects.get is missing, or the object was never written despite the upload reporting success.");
    }

    // And through the PUBLIC URL, which is what a customer's browser fetches.
    try {
      const res = await fetch(url);
      if (res.ok) {
        const text = Buffer.from(await res.arrayBuffer());
        if (Buffer.compare(text, payload) === 0) {
          pass("THE PUBLIC URL SERVES THE OBJECT", `${res.status} and the bytes match`);
        } else {
          fail(`the public URL answered ${res.status} but served different bytes`,
            "Report this. The download token is deterministic, so a mismatch means something else is at that path.");
        }
      } else {
        fail(`the public URL answered ${res.status}`,
          res.status === 403
            ? "A 403 on a download-token URL means the token was not stored with the object. Firebase Storage must be ENABLED on the project (Firebase console → Storage → Get started); a bare GCS bucket serves no token URLs."
            : "Check that the bucket belongs to a project with Firebase Storage enabled.");
      }
    } catch (e) {
      fail(`fetching the public URL failed: ${(e).message}`,
        "This machine could not reach firebasestorage.googleapis.com. A customer's browser would; check this machine's egress before blaming the bucket.");
    }

    // Clean up after ourselves.
    try {
      await bucket.file(objectPath).delete();
      pass("the preflight object was deleted", objectPath);
    } catch (e) {
      warn(`the preflight object could NOT be deleted: ${(e).message}`,
        `delete it by hand: gs://${bucket.name}/${objectPath}`);
    }
  }

  // --------------------------------------------------- 6. the health report
  step(6, "What the platform's own health report will now say");
  try {
    const p = await probeStorage();
    if (p?.ok) pass("probeStorage() agrees storage is alive", p.note || "");
    else warn("probeStorage() is not satisfied", p?.note || p?.error || "no reason given");
  } catch (e) {
    warn(`probeStorage() threw: ${(e).message}`);
  }

  finish();
}

function finish() {
  console.log("");
  if (failures === 0) {
    console.log(`STORAGE IS READY — ${warnings} note(s), no failures.`);
    console.log("The render node can store a finished video and the URL it returns really serves it.");
  } else {
    console.log(`${failures} FAILURE(S) and ${warnings} note(s). Each failure above says what to do.`);
    console.log("Until these pass, a production will render in full and then fail at the upload — the work is");
    console.log("done and the customer is refunded, which is correct and still a wasted render.");
  }
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error("PREFLIGHT CRASHED:", e); process.exit(1); });
