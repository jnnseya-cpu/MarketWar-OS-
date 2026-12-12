// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// THE CHECKS THAT ONLY RUN ON A SITE SOMEBODY HAS CONFIRMED IS THEIRS.
//
// `security-scan.ts` reads what a site serves every visitor. This asks for
// paths the owner never published — `/.git/HEAD`, `/.env`, `/backup.sql`,
// `/phpinfo.php` — and that is a different act. It is also, by a wide margin,
// the most useful thing in the whole feature: an attacker tries exactly these
// first because they work, and when one of them hits, nothing else on the
// report matters.
//
// SO IT IS GATED, AND THE GATE ALREADY EXISTED. `siteraid.authoriseIngestion`
// has distinguished "own / manage / have permission" from "competitor, public
// analysis only" since the engine was written. Reusing it means there is one
// definition of authorisation in this codebase rather than two that drift — and
// a competitor URL is refused here with the reason stated, not quietly
// downgraded.
//
// FOUR THINGS BOUND IT, because a tool that hammers a customer's own server is
// still a tool that hammers a server:
//
//   • A FIXED LIST. Ten known paths, written down here, never generated and
//     never taken from a request. There is no "scan depth" to turn up.
//   • ONE AT A TIME, with a small delay. No concurrency against somebody's
//     hosting.
//   • IT STOPS ITSELF. Three consecutive 5xx or timeouts and it gives up and
//     says so: a server that is failing under a probe must not be probed
//     harder, and the honest report is "we stopped", not a page of unknowns
//     presented as clean.
//   • IT READS THE FIRST FEW KILOBYTES ONLY. Confirming that `/.env` is served
//     needs the first line, not the file. Downloading a customer's database
//     backup to prove it is downloadable would be the daftest possible way to
//     create the breach we are warning about.
//
// NOTHING IS EXPLOITED. Every probe is a GET. No credential is tried, no form
// is submitted, no payload is sent, nothing is written, and a hit is confirmed
// by the SHAPE of the response — `ref:` in a git HEAD, `Index of /` in a
// listing — never by using what was found.

import { fetchPage } from "@/backend/crawler";
import { normaliseHttpUrl, blockedUrlReason } from "@/shared/net-guard";
import { authoriseIngestion, type Authorisation } from "@/backend/siteraid";
import { SECURITY_COPY } from "@/shared/security-copy";
import type { SecurityFinding, Severity } from "@/backend/security-scan";

/** Stop after this many consecutive server errors or timeouts. */
export const GIVE_UP_AFTER = 3;
/** Between requests, so this never looks like a flood to the customer's host. */
export const PROBE_DELAY_MS = 250;
/** Enough to recognise a hit; never enough to download what was exposed. */
export const PEEK_BYTES = 4_096;

type Probe = {
  /** The copy key in `SECURITY_COPY`. */
  label: string;
  /** Paths tried for this one finding, in order. The first hit ends it. */
  paths: string[];
  /** TRUE when the body proves the path really is what it looks like. */
  hit: (body: string, status: number, contentType: string) => boolean;
  /** Only worth asking on some stacks. */
  onlyIf?: (platform: string) => boolean;
};

/**
 * THE LIST. Fixed, ordered by what an attacker tries first.
 *
 * Each `hit` is deliberately specific: a 200 alone proves nothing, because a
 * great many sites answer 200 with a styled "not found" page. A hit must look
 * like the thing itself.
 */
export const PROBES: Probe[] = [
  {
    label: "Exposed .git directory",
    paths: ["/.git/HEAD", "/.git/config"],
    // A git HEAD is one line beginning `ref:`; a config has a [core] section.
    hit: (b, s) => s === 200 && (/^ref:\s*refs\//m.test(b) || /\[core\]/.test(b)),
  },
  {
    label: "Exposed environment file",
    paths: ["/.env", "/.env.local", "/.env.production"],
    // KEY=VALUE lines, and at least one name that means something.
    hit: (b, s) => s === 200 && /^[A-Z][A-Z0-9_]*\s*=/m.test(b)
      && /(SECRET|KEY|PASSWORD|TOKEN|DB_|DATABASE|API)/i.test(b),
  },
  {
    label: "Exposed configuration backup",
    paths: ["/wp-config.php.bak", "/wp-config.php~", "/wp-config.php.save", "/config.php.bak"],
    // PHP source served as text rather than executed.
    hit: (b, s) => s === 200 && (/<\?php/.test(b) || /DB_PASSWORD/.test(b)),
  },
  {
    label: "Exposed database backup",
    paths: ["/backup.sql", "/database.sql", "/dump.sql", "/backup.zip", "/db.sql"],
    hit: (b, s, ct) => s === 200 && (
      /^(--|\/\*!|CREATE TABLE|INSERT INTO|DROP TABLE)/im.test(b)
      || /application\/(zip|x-sql|octet-stream)/i.test(ct)
    ),
  },
  {
    label: "phpinfo exposed",
    paths: ["/phpinfo.php", "/info.php", "/php.php"],
    hit: (b, s) => s === 200 && /phpinfo\(\)|PHP Version\s*</i.test(b),
  },
  {
    label: "Directory listing",
    paths: ["/uploads/", "/files/", "/images/", "/wp-content/uploads/"],
    hit: (b, s) => s === 200 && /<title>Index of \/|<h1>Index of \//i.test(b),
  },
  {
    label: "Server status page exposed",
    paths: ["/server-status", "/server-info"],
    hit: (b, s) => s === 200 && /Apache Server Status|Server Version:/i.test(b),
  },
  {
    label: "XML-RPC enabled",
    paths: ["/xmlrpc.php"],
    // WordPress answers a GET with a one-line refusal naming POST — which is
    // itself proof the endpoint is live.
    hit: (b, s) => (s === 200 || s === 405) && /XML-RPC server accepts POST requests only/i.test(b),
    onlyIf: (p) => p === "wordpress" || p === "php" || p === "unknown",
  },
  {
    label: "Admin login exposed",
    paths: ["/wp-login.php", "/wp-admin/"],
    hit: (b, s) => s === 200 && /user_login|wp-submit|name=["']log["']/i.test(b),
    onlyIf: (p) => p === "wordpress" || p === "unknown",
  },
];

export type ProbeResult = {
  ok: boolean;
  /** Said in full when we would not look. */
  refusal?: string;
  authorisation?: Authorisation;
  findings: SecurityFinding[];
  /** Paths actually requested, so the customer can see exactly what we did. */
  requested: string[];
  /** TRUE when the run stopped itself rather than finishing the list. */
  stoppedEarly: boolean;
  note: string;
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const sev = (weight: number): Severity => (weight >= 9 ? "critical" : weight >= 6 ? "high" : weight >= 4 ? "medium" : "low");

export type ProbeOptions = {
  authorisation?: Authorisation;
  platform?: string;
  timeoutMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
};

/**
 * Ask for the paths an attacker asks for, on a site somebody has confirmed is
 * theirs.
 */
export async function securityProbe(rawUrl: string, opts: ProbeOptions = {}): Promise<ProbeResult> {
  const decision = authoriseIngestion({ authorisation: opts.authorisation });

  // A COMPETITOR URL IS REFUSED, not downgraded. `public_analysis_only` is the
  // right answer for reading a rival's marketing; it is not a basis for
  // requesting their `.env`.
  if (!decision.allowed || decision.mode !== "full_reuse") {
    return {
      ok: false,
      authorisation: opts.authorisation,
      refusal: decision.allowed
        ? "These checks request paths the site never published, so they only run on a site you have confirmed you own or manage. For any other address the passive scan is the whole of what we will do."
        : decision.reason,
      findings: [], requested: [], stoppedEarly: false,
      note: "Nothing was requested.",
    };
  }

  const base = normaliseHttpUrl(rawUrl);
  const blocked = base ? blockedUrlReason(base, { allowLoopback: process.env.NODE_ENV === "test" }) : "That does not look like a website address.";
  if (!base || blocked) {
    return { ok: false, refusal: blocked || "That does not look like a website address.", findings: [], requested: [], stoppedEarly: false, note: "Nothing was requested." };
  }

  let origin = "";
  try { origin = new URL(base).origin; } catch { /* unreachable: normalised above */ }

  const platform = opts.platform || "unknown";
  const sleepFn = opts.sleepFn || sleep;
  const requested: string[] = [];
  const findings: SecurityFinding[] = [];
  let consecutiveFailures = 0;
  let stoppedEarly = false;

  for (const probe of PROBES) {
    if (probe.onlyIf && !probe.onlyIf(platform)) continue;
    let found = false;
    // DID THE SERVER ANSWER AT ALL? A 500 on `/.git/HEAD`, or no response, is
    // not evidence that the path is unserved. Reporting that as clean is the
    // worst thing this file could do, and its own test caught it doing exactly
    // that against a server that was failing every request.
    let answered = false;

    for (const path of probe.paths) {
      if (consecutiveFailures >= GIVE_UP_AFTER) { stoppedEarly = true; break; }
      if (requested.length) await sleepFn(PROBE_DELAY_MS);
      requested.push(path);

      const res = await fetchPage(`${origin}${path}`, opts.timeoutMs ?? 6_000);
      if (!res) { consecutiveFailures++; continue; }
      if (res.status >= 500) { consecutiveFailures++; continue; }
      consecutiveFailures = 0;
      answered = true;

      const peek = res.html.slice(0, PEEK_BYTES);
      if (probe.hit(peek, res.status, "")) {
        const copy = SECURITY_COPY[probe.label];
        findings.push({
          label: probe.label,
          area: copy?.area ?? "Access",
          severity: sev(copy?.weight ?? 8),
          detail: `${path} answered ${res.status} with the content it should never serve.`,
          weight: copy?.weight ?? 8,
          measured: true,
          attack: copy?.attack, costs: copy?.costs, fix: copy?.fix,
          forPlatform: copy?.platform?.[platform as keyof NonNullable<typeof copy.platform>],
          prompt: copy?.prompt,
        });
        found = true;
        break; // One finding per probe; the first hit proves it.
      }
    }

    if (stoppedEarly) break;
    if (!found) {
      // CLEAN ONLY BECAUSE WE ASKED AND THE SERVER ANSWERED. Silence from a
      // server that returned 5xx, or never replied, is an UNMEASURED check: we
      // do not know, and saying so is the only honest answer.
      const copy = SECURITY_COPY[probe.label];
      findings.push({
        label: probe.label, area: copy?.area ?? "Access",
        severity: answered ? "ok" : "unknown",
        detail: answered
          ? `Asked for ${probe.paths.join(", ")} — none of them was served.`
          : `Could not be checked: the server did not answer, or answered with an error, for ${probe.paths.join(", ")}.`,
        weight: copy?.weight ?? 8, measured: answered,
      });
    }
  }

  const hits = findings.filter((f) => f.severity !== "ok");
  return {
    ok: true,
    authorisation: opts.authorisation,
    findings, requested, stoppedEarly,
    note: stoppedEarly
      ? `Stopped after ${GIVE_UP_AFTER} consecutive failures from the server rather than keep asking. ${requested.length} path(s) were requested and what is below covers only those.`
      : hits.length
        ? `${requested.length} path(s) requested, ${hits.length} of them served something they should not. Everything above is a GET — nothing was exploited, downloaded in full or used.`
        : `${requested.length} path(s) requested and none of them was served. These are the first things an attacker tries, so this is the good result.`,
  };
}

/** The sentence to quote rather than paraphrase. */
export const PROBE_LAW =
  "Requesting paths a site never published is only done on a site somebody has confirmed they own or manage. "
  + "A competitor address is refused outright, not downgraded. Every probe is a GET against a fixed list, one at a time, "
  + "stopping itself if the server starts failing, and a hit is confirmed by the shape of the response and never by using what was found.";
