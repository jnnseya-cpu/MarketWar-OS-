// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// API request guards — authentication, role authorisation and rate limiting.
//
// Demo-safe by construction: when the Firebase Admin SDK is NOT configured
// (zero-config demo / CI), auth is not enforced so every module keeps working
// with no keys. When Admin IS configured (production), sensitive routes require
// a valid Firebase ID token and, where specified, a role claim — closing the
// "unauthenticated admin/financial endpoint" hole.
//
// Rate limiting is ALWAYS on (in-memory token bucket per IP+route) so a single
// caller can never trigger a denial-of-wallet on the AI endpoints, even in demo.

import { timingSafeEqual } from "crypto";
import { adminAuth, adminConfigured } from "@/backend/firebase-admin";
import { record as recordSecurityEvent } from "@/backend/sentinel";
import type { Role, Scope } from "@/shared/roles";
import { hasScope } from "@/shared/roles";

// Bootstrap-admin allowlist: any signed-in user whose (Firebase-verified) email
// is listed in PLATFORM_ADMIN_EMAILS is treated as an `executive` (full admin) —
// WITHOUT needing a custom claim set out-of-band. The owner controls this env
// var, and Firebase already verified the email, so it's a safe, reliable way to
// grant the first admin. Comma-separated, case-insensitive.
const ADMIN_EMAILS = new Set(
  (process.env.PLATFORM_ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
);

// ---------------------------------------------------------------------------
// Rate limiting — now in its own module, and re-exported here.
//
// `rateLimit` and `clientKey` are pure arithmetic over a Map, and they lived in
// this file, which imports firebase-admin for `requireAuth`. So every route that
// only wanted a rate limit pulled the whole Admin SDK into its module graph and
// paid to initialise it on each cold start — worst of all on /api/auth/human,
// the door everybody comes through BEFORE they have an account, which needs no
// database and no identity at all.
//
// Re-exported rather than moved, so every existing import of rateLimit or
// clientKey from "@/backend/guard" keeps working. Routes that want the light
// path import from "@/backend/rate-limit" directly.
//
// The limiter itself is a BURST guard and stays per-instance by design: it has
// to answer synchronously before every handler, and a database round-trip in
// front of that would add latency to everything and fail open when the store is
// slow. Per-instance counting means N instances allow N x limit bursts, which is
// worth accepting for a burst guard and is NOT worth accepting for money — so
// the money protection was moved instead. ai-spend.ts keeps the platform's
// monthly ceiling in a SHARED total, and the customer's own ACU wallet was
// always durable. Denial-of-wallet is stopped by the things that count pounds,
// not by the thing that counts requests.
// ---------------------------------------------------------------------------
export { rateLimit, clientKey, ipHash, __resetRateLimits } from "@/backend/rate-limit";
import { ipHash } from "@/backend/rate-limit";

// ---------------------------------------------------------------------------
// Authentication + role authorisation
// ---------------------------------------------------------------------------
function noteAuthFailure(req: Request, detail: string): void {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "local";
  recordSecurityEvent({ at: new Date().toISOString(), kind: "auth_failed", actor: `ip:${ipHash(ip)}`, detail });
}

export type AuthResult =
  | {
      ok: true; enforced: boolean; uid: string | null; role: Role | null;
      // Carried so a route can tell a real mailbox from a made-up one without a
      // second round trip to Firebase. Both are null when auth is not enforced.
      email?: string | null;
      emailVerified?: boolean;
    }
  | { ok: false; status: 401 | 403; error: string };

/**
 * Who is calling, and may they do this?
 *
 * `ok` DOES NOT MEAN THE SCOPE WAS CHECKED. Read `enforced` too.
 *
 * With Firebase Admin unconfigured this returns `{ ok: true, enforced: false }`
 * from the first line — deliberately, because zero-config demo mode must keep
 * working — and that return is ABOVE the scope check, so `{ scope: … }` is not
 * applied at all. A caller that reads only `ok` therefore treats "nobody could
 * be identified" as "an authorised admin asked". Twenty-one call sites pass a
 * scope, and the shape reads as safe at every one of them.
 *
 * That is fine for a surface whose demo state is demo data — which is most of
 * them, since no Admin also means no Firestore. It is NOT fine for a surface
 * that reads or changes real customer data the moment credentials do arrive:
 * `/api/email/suppression-repair` answered 200 to an anonymous GET for exactly
 * this reason, and now requires `ok && enforced`. `/api/email-events` takes the
 * same posture by refusing with 503 when isolation cannot be enforced.
 *
 * The rule when adding a caller: if being wrong would expose or alter somebody
 * else's data, require `enforced` as well, and refuse with 503 rather than
 * answering an unidentified request.
 */
/**
 * TRUE when an unidentified caller could still be treated as authorised.
 *
 * With Firebase Admin unconfigured there are no verified identities, so
 * `requireAuth` returns `{ ok: true, enforced: false }` from its first line and
 * never reaches the scope check. That is correct for zero-config demo mode and
 * it is NOT correct for a production deployment, where it means a stranger is
 * indistinguishable from an admin. `resolveBrandAccess` has refused on exactly
 * this condition since ISO2; this is the same rule, named once so every caller
 * that needs it asks the same question.
 */
export function isolationUnavailable(): boolean {
  return process.env.NODE_ENV === "production" && (!adminConfigured || !adminAuth);
}

/** The refusal to send when it is. 503, because it is a missing setting, not a bad request. */
export const ISOLATION_REFUSAL =
  "Isolation unavailable — Firebase Admin is not configured on this deployment, so no caller can be identified. "
  + "This action changes or sends real things, so it is refused rather than performed for an unidentified request. "
  + "Set the FIREBASE_* admin credentials.";

/**
 * `requireAuth` for a surface where being wrong SENDS SOMETHING OR SPENDS
 * SOMETHING — mail leaving on our authenticated domain, credits minted, money
 * taken. It applies the rule the doc comment above already states: require
 * `enforced` too, and refuse with 503 rather than answer an unidentified
 * request.
 *
 * THE DEFECT THIS CLOSES, FOUND BY DRIVING THE ROUTE. `/api/email` with
 * `action: "send"` accepted an anonymous POST and returned a send result. Its
 * own comment says "Real send — MUST be authenticated. Unauthenticated send
 * would turn the platform's authenticated sending domain into an open phishing
 * relay." It was authenticated by a function that passes everybody through when
 * Admin is unconfigured, so on any production deployment where the Firebase
 * credential is missing — or fails to load, which has taken this platform down
 * twice — that comment stopped being true and nothing said so. The campaign
 * path next to it was already safe, because it goes through
 * `resolveBrandAccess`, which fails closed.
 */
export async function requireAuthEnforced(req: Request, opts?: { scope?: Scope }): Promise<AuthResult> {
  if (isolationUnavailable()) return { ok: false, status: 403, error: ISOLATION_REFUSAL };
  return requireAuth(req, opts);
}

export async function requireAuth(req: Request, opts?: { scope?: Scope }): Promise<AuthResult> {
  // Demo / CI: Admin not configured → do not enforce (keeps zero-config working).
  // NOTE: this returns BEFORE `opts.scope` is looked at — see the doc comment.
  if (!adminConfigured || !adminAuth) {
    return { ok: true, enforced: false, uid: null, role: null, email: null, emailVerified: false };
  }
  const header = req.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) {
    noteAuthFailure(req, "no bearer token");
    return { ok: false, status: 401, error: "Authentication required" };
  }
  let decoded;
  try {
    decoded = await adminAuth.verifyIdToken(token);
  } catch {
    noteAuthFailure(req, "invalid or expired token");
    return { ok: false, status: 401, error: "Invalid or expired session" };
  }
  let role = (decoded.role as Role | undefined) ?? null;
  // Bootstrap admin by verified-email allowlist — grants executive even without
  // a custom claim. Owner-controlled env var; never widens access on its own.
  //
  // email_verified IS PART OF THE CHECK, not decoration. Firebase will happily
  // mint a token for an email/password account created with an address the
  // registrant has never proved they can read. If the owner's address were on
  // this list before the owner had signed up with it, whoever registered it
  // first would be handed `executive` — which reads every org's admin surface
  // AND skips metering entirely, so it also spends the owner's provider keys
  // without limit. An address nobody has proved they own grants nothing.
  if (decoded.email && decoded.email_verified && ADMIN_EMAILS.has(String(decoded.email).toLowerCase())) {
    role = "executive";
  }
  if (opts?.scope) {
    if (!role || !hasScope(role, opts.scope)) {
      return { ok: false, status: 403, error: `Insufficient permission (requires ${opts.scope})` };
    }
  }
  return {
    ok: true, enforced: true, uid: decoded.uid, role,
    email: decoded.email ? String(decoded.email).toLowerCase() : null,
    // Firebase's own verification, read off the signed token — not something the
    // client can assert about itself.
    emailVerified: Boolean(decoded.email_verified),
  };
}

// ---------------------------------------------------------------------------
// Is this request the scheduler?
//
// WHY THIS EXISTS AS ONE FUNCTION. Five cron routes each answered this question
// their own way, and the three answers were not equivalent:
//
//   • `x-cron-secret` only — correct, but Vercel does not send that header, so
//     the job 401s on every real firing. The route is armed and never fires.
//   • `user-agent` contains "vercel-cron" — a header anyone can set. On a route
//     that runs agents for every due brand, that is an anonymous button for
//     spending the platform's provider budget.
//   • `Authorization: Bearer $CRON_SECRET` — what Vercel actually sends when
//     CRON_SECRET is set on the project, and the only one of the three that is
//     both correct and unforgeable.
//
// So: the bearer, or the explicit header for a non-Vercel scheduler. Nothing
// else. FAILS CLOSED when CRON_SECRET is unset — a scheduled route with no
// secret configured is not "open to the scheduler", it is open.
/**
 * Equality that does not leak the answer through how long it took.
 *
 * `===` on strings in V8 compares byte by byte and returns at the first
 * difference, so the time it takes reveals how many leading characters were
 * right. Against a credential an attacker can submit repeatedly — and the cron
 * routes have no rate limit, by design, because the scheduler calls them — that
 * turns a 2^256 guess into a few hundred requests per character. The bearer
 * compare below had the same shape, so both go through here.
 *
 * Length is compared first and separately: `timingSafeEqual` THROWS on unequal
 * lengths rather than returning false, which would be a 500 instead of a 401.
 * Length is not the secret; its content is.
 */
function constantTimeEqual(given: string, expected: string): boolean {
  try {
    const a = Buffer.from(given, "utf8");
    const b = Buffer.from(expected, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  } catch { return false; }
}

export function cronAuthorised(req: Request): { ok: boolean; reason: string } {
  const secret = process.env.CRON_SECRET || "";
  if (!secret) {
    return { ok: false, reason: "CRON_SECRET is not set on this deployment, so no caller can be recognised as the scheduler." };
  }
  const bearer = (req.headers.get("authorization") || "").trim();
  if (constantTimeEqual(bearer, `Bearer ${secret}`)) return { ok: true, reason: "vercel cron bearer" };
  if (constantTimeEqual(req.headers.get("x-cron-secret") || "", secret)) return { ok: true, reason: "x-cron-secret header" };
  return { ok: false, reason: "no valid scheduler credential on the request" };
}
