// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// WHERE A SIGNING OR ENCRYPTION KEY COMES FROM — and what happens when there
// is not one.
//
// THE VULNERABILITY THIS CLOSES, AND IT WAS THE WORST ONE IN THE PLATFORM.
//
// Three modules resolved their key like this:
//
//   const secret = process.env.CONNECTIONS_SECRET
//     || process.env.EMAIL_TRACKING_SECRET
//     || "mw-dev-connections-secret";
//
// The last term is a string literal in a repository. With the environment
// variables unset — which is the default, and was the state of every
// deployment that had not been told otherwise — the platform's keys were
// PUBLIC KNOWLEDGE. What that bought an attacker who could read the source:
//
//   • `connections.ts` — the AES-256-GCM key protecting every customer's
//     integration credentials AT REST: WhatsApp tokens, ad-platform OAuth
//     tokens. The database rows are labelled "ENCRYPTED at rest" in
//     `firestore.rules`, and they were encrypted with a key anybody could read.
//     A copy of the collection plus this file is every customer's tokens.
//   • `email-events.ts` — the key signing tracking and UNSUBSCRIBE tokens. Mint
//     a token for any brand and any address: forge opens and clicks, poison the
//     deliverability figures the owner reads, unsubscribe anybody from anybody.
//   • `reply-routing.ts` — the key signing VERP bounce addresses. Forge a bounce
//     address and a delivery notice sent to it suppresses that recipient — and
//     a bounce or complaint suppresses GLOBALLY, across every tenant on the
//     sending pool (§191). One forged address per competitor's customer list.
//
// A dev convenience that silently becomes the production key is the same shape
// of fault as a guard that passes everybody through when it cannot check: it
// works, nothing complains, and the protection was never there.
//
// SO THIS FAILS CLOSED, AND IT FAILS CLOSED WHERE IT MATTERS. The platform
// already has this doctrine twice — `cronAuthorised` refuses when CRON_SECRET
// is unset rather than treating an unconfigured deployment as an open one, and
// `isolationUnavailable()` refuses in PRODUCTION only, so zero-config demo mode
// keeps working. This follows both:
//
//   • production + no key  → REFUSED. Nothing is signed, nothing is verified,
//     nothing is encrypted. The caller is told which variable to set.
//   • development + no key → a per-process RANDOM key, not a constant.
//
// THE DEV KEY IS RANDOM RATHER THAN A LITERAL, and that is the point of the
// whole file. A literal — however obviously named — is a key that works in
// production the moment somebody deploys without the variable set, which is
// exactly what happened here. A random key cannot leak from the repository,
// cannot be shared between deployments, and breaks loudly at a restart in the
// one environment where breaking loudly is free.

import { randomBytes } from "crypto";

/** The variables an operator may set, and what each one protects. */
export const SECRET_SOURCES = [
  {
    name: "EMAIL_TRACKING_SECRET",
    protects: "Tracking and unsubscribe tokens, and the VERP bounce addresses that attribute a delivery failure to one recipient.",
    consequence: "Without it, in production, opens and clicks are not recorded, unsubscribe links cannot be verified, and a bounce cannot be attributed.",
  },
  {
    name: "CONNECTIONS_SECRET",
    protects: "Integration credentials at rest: WhatsApp tokens, ad-platform OAuth tokens.",
    consequence: "Without it, in production, a connection cannot be saved or read — rather than being stored under a key that is not secret.",
  },
] as const;

export type SecretName = (typeof SECRET_SOURCES)[number]["name"];

/**
 * TRUE when a missing key must refuse rather than improvise.
 *
 * Deliberately the same test `isolationUnavailable()` uses, for the same
 * reason: a demo deployment with no configuration has to keep working, and a
 * production deployment has to refuse. Anything else and the two states are
 * indistinguishable, which is how this defect existed in the first place.
 */
export const mustHaveKeys = (): boolean => process.env.NODE_ENV === "production";

/**
 * A random key per process, minted once per name.
 *
 * Non-production only. It is NOT a fallback in the old sense — nothing derived
 * from it survives a restart, so it cannot quietly become the thing production
 * relies on. A token signed before a restart simply stops verifying, locally,
 * where that costs nothing and is noticed immediately.
 */
const ephemeral = new Map<string, string>();
function ephemeralKey(name: string): string {
  const held = ephemeral.get(name);
  if (held) return held;
  const made = `ephemeral:${name}:${randomBytes(32).toString("hex")}`;
  ephemeral.set(name, made);
  return made;
}

export type SecretResult =
  | { ok: true; key: string; source: "env" | "ephemeral"; name: string }
  | { ok: false; reason: string; name: string };

/**
 * Resolve a key, or refuse.
 *
 * `fallbackTo` lets one variable stand in for another where that was already
 * the published behaviour — `CONNECTIONS_SECRET` has always accepted
 * `EMAIL_TRACKING_SECRET`, and removing that would silently drop a key an
 * operator has already set. What is gone is only the string literal at the end.
 */
export function secretFor(name: SecretName, fallbackTo: SecretName[] = []): SecretResult {
  for (const candidate of [name, ...fallbackTo]) {
    const value = (process.env[candidate] || "").trim();
    // A SHORT KEY IS NOT A KEY. An operator who sets `SECRET=changeme` has
    // configured nothing, and accepting it would reproduce the defect with an
    // extra step. 16 characters is the floor; the catalogue asks for 32+.
    if (value.length >= 16) return { ok: true, key: value, source: "env", name: candidate };
  }

  if (mustHaveKeys()) {
    const spec = SECRET_SOURCES.find((s) => s.name === name);
    return {
      ok: false,
      name,
      reason:
        `${name} is not set on this deployment (or is shorter than 16 characters), so this operation is refused rather than performed with a key that is not secret. `
        + `${spec?.protects ?? ""} ${spec?.consequence ?? ""} `
        + `Set ${name} to 32+ random characters — \`openssl rand -hex 32\` — and the feature returns on the next deployment.`,
    };
  }

  return { ok: true, key: ephemeralKey(name), source: "ephemeral", name };
}

/**
 * The key, or "" when there is none.
 *
 * For callers whose contract is already "no key means do nothing" — a verifier
 * that returns null, a signer whose output is optional. A caller that must
 * EXPLAIN the refusal to a person uses `secretFor` and reads `reason`.
 */
export function secretOrEmpty(name: SecretName, fallbackTo: SecretName[] = []): string {
  const r = secretFor(name, fallbackTo);
  return r.ok ? r.key : "";
}

/** For the health report: which keys are configured, never their values. */
export function secretStatus(): { name: string; configured: boolean; source: string; protects: string }[] {
  return SECRET_SOURCES.map((s) => {
    const r = secretFor(s.name);
    return {
      name: s.name,
      configured: r.ok && r.source === "env",
      source: r.ok ? r.source : "missing",
      protects: s.protects,
    };
  });
}

/** The sentence to quote rather than paraphrase. */
export const SECRET_LAW =
  "A key is read from the environment or the operation is refused. There is no literal fallback: "
  + "a key printed in the repository is not a key, and a dev convenience that survives into production is a published secret.";
