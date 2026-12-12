// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// PASTE A WEBSITE → WHAT AN ATTACKER WOULD FIND, AND HOW TO CLOSE IT.
//
// Owner's brief: a very deep security and vulnerability dive on any website,
// with how to fix each thing, what to tell an AI builder if one built the site,
// and what can be done when it is WordPress, PHP, Flutter or anything else.
//
// WHAT THIS IS, PRECISELY, because the difference decides whether it is legal
// to point at a stranger's site:
//
//   IT READS. Everything below comes from what the site serves to any visitor —
//   one page, its response headers, its cookies, its own asset URLs — plus
//   public DNS. Exactly what a browser already receives, and one extra request
//   for the two files that exist to be read (/.well-known/security.txt and
//   robots.txt).
//
//   IT DOES NOT TOUCH. No payload is injected, no form is submitted, no
//   password is tried, no path is guessed at, nothing is written. A reading of
//   what a server volunteers is not an attack, and this is the whole of the
//   free tier on purpose.
//
//   THE PROBING TIER IS SOMEWHERE ELSE AND IT IS GATED. Looking for an exposed
//   `.git` directory, a `.env`, a database backup or phpinfo means requesting
//   paths the owner never published — the single most useful check there is, and
//   not something anybody should fire at a site they do not own. That lives in
//   `security-probe.ts` behind `siteraid.authoriseIngestion`, which already
//   distinguishes "I own this" from "this is a competitor".
//
// EVERY SENTENCE IN A REPORT IS WRITTEN DOWN IN `shared/security-copy.ts`. This
// module decides WHICH findings apply; it never writes the words. So a report
// cannot invent a vulnerability, a consequence or a remedy — the failure mode
// that makes AI security tooling worse than nothing.

import { fetchPage } from "@/backend/crawler";
import { blockedUrlReason, normaliseHttpUrl } from "@/shared/net-guard";
import { detectPlatform, CAN_SET_HEADERS, PLATFORM_LABEL, type PlatformVerdict } from "@/shared/site-platform";
import { SECURITY_COPY, SCAN_DOCTRINE, fixFor, type SecurityArea } from "@/shared/security-copy";
import { dnsQuery, normaliseDomain, type LookupFn } from "@/backend/dns-auth";

// "UNKNOWN" IS ITS OWN ANSWER, not a quiet pass. A check that could not run is
// neither clean nor a finding, and collapsing it into either is how a security
// report becomes fiction — the same doctrine the website audit already applies
// to a JavaScript-rendered page. The probe tier's own test caught this: a path
// that answered 500 was being reported as "not served".
export type Severity = "critical" | "high" | "medium" | "low" | "unknown" | "ok";

export type SecurityFinding = {
  label: string;
  area: SecurityArea;
  severity: Severity;
  /** What was actually observed. The number or the string, not an adjective. */
  detail: string;
  weight: number;
  /**
   * FALSE when we could not read this — DNS unavailable, the page unreadable.
   * Unmeasured checks are excluded from the score entirely rather than counted
   * as passes or failures, because those two want opposite actions and guessing
   * either way is how a security report becomes fiction.
   */
  measured: boolean;
  attack?: string;
  costs?: string;
  fix?: string;
  /** The instruction for THIS stack, when it differs from the generic one. */
  forPlatform?: string;
  /** The instruction for the CDN in front, when there is an easier route. */
  atEdge?: string;
  /** Paste-ready for whatever built the site. */
  prompt?: string;
  /** TRUE when the platform will not let the owner do this at all. */
  notYours?: boolean;
};

export type SecurityScan = {
  ok: boolean;
  url: string;
  finalUrl?: string;
  error?: string;
  platform: PlatformVerdict & { label: string; canSetHeaders: boolean };
  /** 0–100 over the checks that could be measured. */
  score: number;
  grade: "A" | "B" | "C" | "D" | "F";
  findings: SecurityFinding[];
  counts: { checked: number; measured: number; failed: number; warned: number; passed: number; unknown: number };
  /** The prompts for everything that failed, in one block to paste. */
  agentPrompt: string;
  doctrine: string;
};

const grade = (n: number): SecurityScan["grade"] => (n >= 90 ? "A" : n >= 75 ? "B" : n >= 60 ? "C" : n >= 40 ? "D" : "F");

/** Severity by weight, so one scale decides both the order and the colour. */
const sevFor = (weight: number): Severity => (weight >= 9 ? "critical" : weight >= 6 ? "high" : weight >= 4 ? "medium" : "low");

type Raw = { label: string; ok: boolean; detail: string; measured?: boolean };

/**
 * THE PASSIVE CHECKS, as pure functions of what the page gave us.
 *
 * Separated from the fetching so every one of them can be driven with a crafted
 * page and header set — including the combinations a real site would make hard
 * to arrange, which is where scanners are usually wrong.
 */
export function checkHeaders(h: Record<string, string>, finalUrl: string): Raw[] {
  const get = (n: string) => (h[n.toLowerCase()] || "").trim();
  const https = finalUrl.startsWith("https://");
  const csp = get("content-security-policy");
  const out: Raw[] = [];

  out.push({
    label: "HTTPS", ok: https,
    detail: https ? "Served over HTTPS." : `Served over plain HTTP (${finalUrl}). Everything a visitor types or reads crosses the network in the clear.`,
  });

  out.push({
    label: "HSTS", ok: Boolean(get("strict-transport-security")),
    detail: get("strict-transport-security")
      ? `Strict-Transport-Security: ${get("strict-transport-security")}`
      : "No Strict-Transport-Security header, so a browser will still try plain http first.",
  });

  // A POLICY THAT ALLOWS INLINE SCRIPT IS REPORTED AS PRESENT AND WEAK, not as
  // absent and not as fine. Half the point of the header is given away by
  // 'unsafe-inline' in script-src, and a scanner that answers yes/no here
  // tells people they are protected when they are not.
  const scriptSrc = /(?:^|;)\s*script-src([^;]*)/i.exec(csp)?.[1] || (/(?:^|;)\s*default-src([^;]*)/i.exec(csp)?.[1] || "");
  const unsafeInline = /'unsafe-inline'/i.test(scriptSrc);
  const unsafeEval = /'unsafe-eval'/i.test(scriptSrc);
  out.push({
    label: "Content-Security-Policy", ok: Boolean(csp) && !unsafeInline && !unsafeEval,
    detail: !csp
      ? "No Content-Security-Policy at all, so the browser will run any script that reaches the page."
      : unsafeInline || unsafeEval
        ? `A policy is set but script-src allows ${[unsafeInline && "'unsafe-inline'", unsafeEval && "'unsafe-eval'"].filter(Boolean).join(" and ")}, which gives back most of the protection.`
        : `Content-Security-Policy set, script-src: ${scriptSrc.trim() || "(default-src)"}`,
  });

  const xfo = get("x-frame-options");
  const frameAncestors = /frame-ancestors/i.test(csp);
  out.push({
    label: "Clickjacking protection", ok: Boolean(xfo) || frameAncestors,
    detail: xfo || frameAncestors
      ? `Protected by ${[xfo && `X-Frame-Options: ${xfo}`, frameAncestors && "a frame-ancestors directive"].filter(Boolean).join(" and ")}.`
      : "Nothing stops another site putting these pages in an invisible frame.",
  });

  out.push({
    label: "MIME sniffing protection", ok: get("x-content-type-options").toLowerCase() === "nosniff",
    detail: get("x-content-type-options") ? `X-Content-Type-Options: ${get("x-content-type-options")}` : "No X-Content-Type-Options: nosniff.",
  });

  out.push({
    label: "Referrer-Policy", ok: Boolean(get("referrer-policy")),
    detail: get("referrer-policy") ? `Referrer-Policy: ${get("referrer-policy")}` : "No Referrer-Policy, so the full URL of every page is handed to every site you link to.",
  });

  out.push({
    label: "Permissions-Policy", ok: Boolean(get("permissions-policy") || get("feature-policy")),
    detail: get("permissions-policy") || get("feature-policy")
      ? `Permissions-Policy: ${get("permissions-policy") || get("feature-policy")}`
      : "No Permissions-Policy, so every embedded widget may ask for the camera, microphone and location in your name.",
  });

  // Version strings the site publishes about itself.
  const server = get("server"), powered = get("x-powered-by");
  const versioned = [server, powered].filter((v) => /\d+\.\d+/.test(v));
  out.push({
    label: "Technology version disclosure", ok: versioned.length === 0,
    detail: versioned.length
      ? `The site publishes its own versions: ${versioned.join(", ")}.`
      : `No version strings in the Server or X-Powered-By headers${server ? ` (Server: ${server})` : ""}.`,
  });

  return out;
}

/** Cookie flags, from the raw Set-Cookie lines. */
export function checkCookies(setCookies: string[]): Raw {
  if (!setCookies.length) {
    return { label: "Cookie flags", ok: true, detail: "No cookies were set on this response, so there is nothing to misconfigure here.", measured: true };
  }
  const bad: string[] = [];
  for (const line of setCookies) {
    const name = line.split("=")[0].trim();
    const missing: string[] = [];
    if (!/;\s*secure/i.test(line)) missing.push("Secure");
    if (!/;\s*httponly/i.test(line)) missing.push("HttpOnly");
    if (!/;\s*samesite/i.test(line)) missing.push("SameSite");
    if (missing.length) bad.push(`${name} (missing ${missing.join(", ")})`);
  }
  return {
    label: "Cookie flags", ok: bad.length === 0,
    detail: bad.length ? `${bad.length} of ${setCookies.length} cookies are missing protection: ${bad.join("; ")}` : `All ${setCookies.length} cookies carry Secure, HttpOnly and SameSite.`,
  };
}

/** Everything that can be read out of the HTML itself. */
export function checkHtml(html: string, finalUrl: string): Raw[] {
  const https = finalUrl.startsWith("https://");
  const out: Raw[] = [];

  // Mixed content: a subresource over plain http on an https page.
  const subresources = [...html.matchAll(/<(script|link|img|iframe|source)\b[^>]*\b(?:src|href)\s*=\s*["'](http:\/\/[^"']+)["']/gi)];
  out.push({
    label: "Mixed content", ok: !https || subresources.length === 0,
    measured: https,
    detail: !https
      ? "Not applicable until the page itself is served over HTTPS."
      : subresources.length
        ? `${subresources.length} resource(s) loaded over plain http inside an https page: ${subresources.slice(0, 3).map((m) => m[2]).join(", ")}${subresources.length > 3 ? "…" : ""}`
        : "Every script, stylesheet and image on the page is loaded over HTTPS.",
  });

  // Third-party scripts with no integrity hash.
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)];
  let origin = "";
  try { origin = new URL(finalUrl).origin; } catch { /* keep empty */ }
  const external = scripts.filter((m) => {
    const src = m[1];
    if (src.startsWith("/") || src.startsWith("./") || src.startsWith("#")) return false;
    try { return new URL(src, finalUrl).origin !== origin; } catch { return false; }
  });
  const noIntegrity = external.filter((m) => !/\bintegrity\s*=/i.test(m[0]));
  out.push({
    label: "Subresource integrity", ok: noIntegrity.length === 0,
    measured: external.length > 0,
    detail: external.length === 0
      ? "No third-party scripts on this page, so there is no external code to pin."
      : noIntegrity.length
        ? `${noIntegrity.length} of ${external.length} third-party scripts have no integrity hash: ${noIntegrity.slice(0, 3).map((m) => { try { return new URL(m[1], finalUrl).host; } catch { return m[1]; } }).join(", ")}`
        : `All ${external.length} third-party scripts carry an integrity hash.`,
  });

  // Known-old front-end libraries, read off the URL the page publishes.
  const old: string[] = [];
  for (const m of scripts) {
    const src = m[1];
    const jq = /jquery[-.]?(\d+)\.(\d+)[\d.]*(?:\.min)?\.js/i.exec(src);
    if (jq && Number(jq[1]) < 3) old.push(`jQuery ${jq[1]}.${jq[2]}`);
    const ng = /angular[-.]?(\d+)\.(\d+)[\d.]*(?:\.min)?\.js/i.exec(src);
    if (ng && Number(ng[1]) === 1) old.push(`AngularJS ${ng[1]}.${ng[2]}`);
    const bs = /bootstrap[-.]?(\d+)\.(\d+)[\d.]*(?:\.min)?\.js/i.exec(src);
    if (bs && Number(bs[1]) < 4) old.push(`Bootstrap ${bs[1]}.${bs[2]}`);
  }
  out.push({
    label: "Outdated front-end library", ok: old.length === 0,
    measured: scripts.length > 0,
    detail: scripts.length === 0
      ? "No script files on this page to version-check."
      : old.length
        ? `The page names its own old libraries in their URLs: ${[...new Set(old)].join(", ")}.`
        : `None of the ${scripts.length} script URLs name a version with published exploits.`,
  });

  // A form that posts in the clear.
  const forms = [...html.matchAll(/<form\b[^>]*>/gi)];
  const insecure = forms.filter((m) => /\baction\s*=\s*["']http:\/\//i.test(m[0]));
  const passwordOnHttp = !https && /<input[^>]+type\s*=\s*["']password["']/i.test(html);
  out.push({
    label: "Insecure form target", ok: insecure.length === 0 && !passwordOnHttp,
    measured: forms.length > 0 || passwordOnHttp,
    detail: forms.length === 0 && !passwordOnHttp
      ? "No forms on this page."
      : passwordOnHttp
        ? "A password field is served on a page that is not HTTPS, so the password crosses the network in the clear."
        : insecure.length
          ? `${insecure.length} form(s) post to a plain http:// address.`
          : `All ${forms.length} form(s) post to a secure address.`,
  });

  return out;
}

/** Turn a raw verdict into a finding, carrying the copy and this site's own fix. */
function dress(raw: Raw, verdict: PlatformVerdict): SecurityFinding {
  const copy = SECURITY_COPY[raw.label];
  const weight = copy?.weight ?? 3;
  const measured = raw.measured !== false;
  const chosen = fixFor(raw.label, verdict.platform, verdict.edge);
  // A HOSTED BUILDER CANNOT SET HEADERS, and saying "add this header" to
  // somebody who has no way to is the difference between a report that gets
  // acted on and one that gets closed.
  const headerish = copy?.area === "Headers" || copy?.area === "Transport";
  const notYours = headerish && !CAN_SET_HEADERS[verdict.platform] && Boolean(chosen.forPlatform);
  return {
    label: raw.label,
    area: copy?.area ?? "Headers",
    severity: !measured ? "unknown" : raw.ok ? "ok" : sevFor(weight),
    detail: raw.detail,
    weight, measured,
    ...(raw.ok ? {} : {
      attack: copy?.attack, costs: copy?.costs,
      fix: chosen.fix, forPlatform: chosen.forPlatform, atEdge: chosen.atEdge,
      prompt: copy?.prompt,
      ...(notYours ? { notYours: true } : {}),
    }),
  };
}

/** The email-spoofing half, which is in DNS rather than in the page. */
export async function checkEmailAuth(domain: string, lookup: LookupFn = dnsQuery): Promise<Raw[]> {
  const d = normaliseDomain(domain);
  const out: Raw[] = [];
  const read = async (name: string) => {
    try { return await lookup(name, "TXT"); } catch { return { answers: [], resolved: false }; }
  };

  const spf = await read(d);
  const spfRecord = spf.answers.map((a) => String(a.data || "")).find((t) => /^"?v=spf1/i.test(t.trim()));
  out.push({
    label: "SPF", ok: Boolean(spfRecord), measured: spf.resolved,
    detail: !spf.resolved
      ? "DNS could not be read from here, so this was not checked."
      : spfRecord ? `SPF published: ${spfRecord.slice(0, 160)}` : "No SPF record, so nothing says which servers may send email as this domain.",
  });

  const dmarc = await read(`_dmarc.${d}`);
  const dmarcRecord = dmarc.answers.map((a) => String(a.data || "")).find((t) => /v=DMARC1/i.test(t));
  const policy = /p=(none|quarantine|reject)/i.exec(dmarcRecord || "")?.[1]?.toLowerCase() || "";
  out.push({
    label: "DMARC",
    // p=none is a published policy that enforces NOTHING. Reported as present
    // and not protecting, because "you have DMARC" is exactly what a business
    // gets told before the invoice fraud happens anyway.
    ok: Boolean(dmarcRecord) && policy !== "none" && policy !== "",
    measured: dmarc.resolved,
    detail: !dmarc.resolved
      ? "DNS could not be read from here, so this was not checked."
      : !dmarcRecord
        ? "No DMARC record at all. Anybody can send email that appears to come from this domain, and receiving servers have no instruction to stop it."
        : policy === "none"
          ? `DMARC is published but set to p=none, which only collects reports — a forged invoice from this domain is still delivered. Record: ${dmarcRecord.slice(0, 160)}`
          : `DMARC enforcing with p=${policy}.`,
  });

  return out;
}

export type ScanOptions = {
  /** Injected in tests and drivers; defaults to the real DoH lookup. */
  lookup?: LookupFn;
  /** Skip the DNS half when the caller knows it cannot resolve. */
  skipDns?: boolean;
  timeoutMs?: number;
};

/**
 * Scan one website, passively.
 *
 * The destination goes through the same gate as the public audit
 * (`blockedUrlReason` plus the crawler's own per-hop checks), so this cannot be
 * pointed at a private address or the cloud metadata service — the SSRF that
 * §194 closed in the module next door.
 */
export async function securityScan(rawUrl: string, opts: ScanOptions = {}): Promise<SecurityScan> {
  // NORMALISED BY THE ONE RULEBOOK. Prefixing `https://` onto something that
  // already has a scheme is how `file:///etc/passwd` became a request to a host
  // called "file", answered with "could not be read" rather than "only http and
  // https addresses can be audited" — a refusal for the wrong reason, which is
  // this repository's second catalogued defect class.
  const typed = normaliseHttpUrl(rawUrl) || (rawUrl || "").trim();
  const empty: SecurityScan["platform"] = {
    platform: "unknown", evidence: "", certain: false, edge: "none", server: "unknown",
    version: "", versionFrom: "", candidates: [], label: PLATFORM_LABEL.unknown, canSetHeaders: true,
  };

  const blocked = blockedUrlReason(typed, { allowLoopback: process.env.NODE_ENV === "test" });
  if (blocked) {
    return { ok: false, url: typed, error: blocked, platform: empty, score: 0, grade: "F", findings: [], counts: { checked: 0, measured: 0, failed: 0, warned: 0, passed: 0, unknown: 0 }, agentPrompt: "", doctrine: SCAN_DOCTRINE };
  }

  const page = await fetchPage(typed, opts.timeoutMs ?? 12_000);
  if (!page) {
    return {
      ok: false, url: typed, error: "The site could not be read — it did not answer, refused us, or the address does not resolve. Nothing is claimed about a site we could not reach.",
      platform: empty, score: 0, grade: "F", findings: [], counts: { checked: 0, measured: 0, failed: 0, warned: 0, passed: 0, unknown: 0 }, agentPrompt: "", doctrine: SCAN_DOCTRINE,
    };
  }

  const flat: Record<string, string> = {};
  page.headers?.forEach((v, k) => { flat[k.toLowerCase()] = v; });
  const setCookies = page.headers && "getSetCookie" in page.headers
    ? (page.headers as Headers & { getSetCookie(): string[] }).getSetCookie()
    : (flat["set-cookie"] ? [flat["set-cookie"]] : []);

  const detected = detectPlatform(page.html, flat);
  const verdict: SecurityScan["platform"] = {
    ...detected,
    label: PLATFORM_LABEL[detected.platform],
    canSetHeaders: CAN_SET_HEADERS[detected.platform],
  };

  const raws: Raw[] = [
    ...checkHeaders(flat, page.finalUrl || typed),
    checkCookies(setCookies),
    ...checkHtml(page.html, page.finalUrl || typed),
  ];

  // The generator tag is the other half of version disclosure, and it is in the
  // HTML rather than the headers. Folded into the same finding so a report
  // never carries the same problem twice under two names.
  if (detected.version && /generator/i.test(detected.versionFrom)) {
    const i = raws.findIndex((r) => r.label === "Technology version disclosure");
    if (i >= 0) raws[i] = { label: "Technology version disclosure", ok: false, detail: `The page publishes its own version in ${detected.versionFrom}.` };
  }

  // security.txt — a second request, for a file that exists to be requested.
  let securityTxt: Raw = { label: "security.txt", ok: false, measured: false, detail: "Not checked." };
  try {
    const origin = new URL(page.finalUrl || typed).origin;
    const res = await fetchPage(`${origin}/.well-known/security.txt`, 6_000);
    const found = Boolean(res && res.status === 200 && /contact\s*:/i.test(res.html));
    securityTxt = {
      label: "security.txt", ok: found, measured: Boolean(res),
      detail: !res ? "Could not be checked." : found
        ? "Published, with a contact line."
        : "No /.well-known/security.txt, so somebody who finds a problem has no route to tell you.",
    };
  } catch { /* leave unmeasured */ }
  raws.push(securityTxt);

  if (!opts.skipDns) {
    try {
      const host = new URL(page.finalUrl || typed).hostname;
      raws.push(...await checkEmailAuth(host, opts.lookup));
    } catch { /* an unparseable host cannot be looked up */ }
  }

  const findings = raws.map((r) => dress(r, detected))
    .sort((a, b) => {
      const rank = (f: SecurityFinding) => (f.severity === "ok" ? 2 : f.measured ? 0 : 1);
      return rank(a) - rank(b) || b.weight - a.weight;
    });

  // SCORED OVER WHAT WAS MEASURED, like the audit. An unmeasured check is not a
  // pass and not a failure; counting it either way is the quickest way to make
  // a security score meaningless.
  const scored = findings.filter((f) => f.measured);
  const possible = scored.reduce((n, f) => n + f.weight, 0);
  const earned = scored.filter((f) => f.severity === "ok").reduce((n, f) => n + f.weight, 0);
  const score = possible ? Math.round((earned / possible) * 100) : 0;

  const failed = findings.filter((f) => f.severity !== "ok" && f.measured);
  const prompts = failed.map((f) => f.prompt).filter(Boolean) as string[];
  const agentPrompt = prompts.length
    ? [
        `The website ${page.finalUrl || typed} was security-scanned and ${failed.length} issue(s) were found. It is built with ${PLATFORM_LABEL[detected.platform]}${detected.edge !== "none" ? ` behind ${detected.edge}` : ""}. Fix them one at a time, smallest change first, and show me the diff for each before moving on.`,
        "",
        ...prompts.map((p, i) => `${i + 1}. ${p}`),
        "",
        "Do not change anything that is not on this list. If a fix cannot be made in this codebase because the hosting platform controls it, say so instead of writing code that will not take effect.",
      ].join("\n")
    : "";

  return {
    ok: true, url: typed, finalUrl: page.finalUrl,
    platform: verdict,
    score, grade: grade(score),
    findings,
    counts: {
      checked: findings.length,
      measured: scored.length,
      failed: failed.filter((f) => f.severity === "critical" || f.severity === "high").length,
      warned: failed.filter((f) => f.severity === "medium" || f.severity === "low").length,
      passed: scored.filter((f) => f.severity === "ok").length,
      unknown: findings.length - scored.length,
    },
    agentPrompt,
    doctrine: SCAN_DOCTRINE,
  };
}
