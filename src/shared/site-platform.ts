// WHAT THE SITE IS BUILT WITH — because a fix nobody can apply is not a fix.
//
// "Set a Content-Security-Policy header" is true, useless and the reason
// security reports get filed and forgotten. The same finding needs five
// different instructions:
//
//   WordPress   → a header plugin, or three lines in .htaccess
//   Next.js     → the `headers()` block in next.config
//   Shopify/Wix → you cannot; the platform owns the headers, and what you CAN
//                 do is the honest answer rather than an instruction that will
//                 not work
//   Cloudflare  → a Transform Rule, which beats editing the origin at all
//   plain PHP   → .htaccess or the vhost
//
// So detection comes first, and it is deliberately evidence-based: every
// verdict names the string it was decided by, because "probably WordPress"
// followed by a WordPress-only instruction is worse than saying "unknown".
//
// Pure, in `shared/`, so the scan, the report page and the tests all read the
// same answer. No network: it is handed the HTML and the response headers.

export type Platform =
  | "wordpress" | "shopify" | "wix" | "squarespace" | "webflow"
  | "nextjs" | "react-spa" | "flutter" | "php" | "static" | "unknown";

export type Edge = "cloudflare" | "vercel" | "netlify" | "fastly" | "akamai" | "aws" | "none";

export type Server = "nginx" | "apache" | "litespeed" | "iis" | "cloudflare" | "unknown";

export type PlatformVerdict = {
  platform: Platform;
  /** The exact string this was decided by, so the verdict can be checked. */
  evidence: string;
  /** Lower when several candidates matched and the strongest was taken. */
  certain: boolean;
  edge: Edge;
  server: Server;
  /** A version string the site published about itself, if it did. */
  version: string;
  /** Where the version came from — a meta generator, a header, an asset path. */
  versionFrom: string;
  /** Every platform whose fingerprints appeared, strongest first. */
  candidates: Platform[];
};

/** Human label for a platform, for a report a person reads. */
export const PLATFORM_LABEL: Record<Platform, string> = {
  wordpress: "WordPress",
  shopify: "Shopify",
  wix: "Wix",
  squarespace: "Squarespace",
  webflow: "Webflow",
  nextjs: "Next.js",
  "react-spa": "a JavaScript single-page app",
  flutter: "Flutter web",
  php: "PHP",
  static: "static HTML",
  unknown: "an unrecognised stack",
};

/**
 * TRUE when the site owner can set their own response headers.
 *
 * This decides whether half the findings in a security report are actionable at
 * all. On a hosted builder the platform owns the headers, and telling the
 * customer to "add a CSP" sends them to a support chat that will say no. The
 * honest answer there is different advice, not the same advice louder.
 */
export const CAN_SET_HEADERS: Record<Platform, boolean> = {
  wordpress: true, php: true, nextjs: true, "react-spa": true, static: true, flutter: true,
  // Shopify allows some via theme.liquid meta tags only; Wix/Squarespace/Webflow do not.
  shopify: false, wix: false, squarespace: false, webflow: false,
  unknown: true,
};

const has = (hay: string, needle: string) => hay.toLowerCase().includes(needle.toLowerCase());

/**
 * Identify the stack from one page and its headers.
 *
 * `headers` is a plain object with lower-case keys — the caller flattens
 * whatever its HTTP client gave it, so this stays pure.
 */
export function detectPlatform(html: string, headers: Record<string, string> = {}): PlatformVerdict {
  const h = html || "";
  const low = h.toLowerCase();
  const hdr = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v || "")]));
  const header = (n: string) => hdr[n] || "";
  const generator = /<meta[^>]+name=["']generator["'][^>]+content=["']([^"']+)["']/i.exec(h)?.[1] || "";

  const candidates: { platform: Platform; evidence: string; weight: number }[] = [];
  const say = (platform: Platform, evidence: string, weight: number) => candidates.push({ platform, evidence, weight });

  // WordPress — several independent fingerprints, strongest first.
  if (/wordpress/i.test(generator)) say("wordpress", `meta generator "${generator}"`, 10);
  if (has(low, "/wp-content/")) say("wordpress", "asset paths under /wp-content/", 9);
  if (has(low, "/wp-includes/")) say("wordpress", "asset paths under /wp-includes/", 9);
  if (has(low, "wp-json")) say("wordpress", "a wp-json REST link", 7);
  if (/<link[^>]+rel=["']https:\/\/api\.w\.org\//i.test(h)) say("wordpress", "the api.w.org REST discovery link", 8);

  // Hosted builders — they announce themselves, which is why their findings
  // need different advice rather than the same advice.
  if (has(low, "cdn.shopify.com") || header("x-shopid")) say("shopify", header("x-shopid") ? "an x-shopid response header" : "assets on cdn.shopify.com", 10);
  if (has(low, "static.parastorage.com") || has(low, "wix.com")) say("wix", "Wix static assets (parastorage)", 9);
  if (/squarespace/i.test(generator) || has(low, "static1.squarespace.com")) say("squarespace", "Squarespace assets or generator", 9);
  if (has(low, ".webflow.io") || /webflow/i.test(generator) || has(low, "assets.website-files.com")) say("webflow", "Webflow assets or generator", 9);

  // Frameworks.
  if (has(low, "__next_data__") || has(low, "/_next/static/")) say("nextjs", "the /_next/ asset namespace", 10);
  if (has(low, "main.dart.js") || has(low, "flutter_service_worker.js") || has(low, "flutter_bootstrap.js")) say("flutter", "main.dart.js / flutter_service_worker.js", 10);
  if (/<div[^>]+id=["']root["'][^>]*>\s*<\/div>/i.test(h) || has(low, "react-dom")) say("react-spa", "an empty #root div served to the browser", 4);

  // Plain PHP, when nothing more specific matched.
  if (/php/i.test(header("x-powered-by"))) say("php", `an x-powered-by header naming PHP (${header("x-powered-by")})`, 8);
  if (/\.php(\?|"|')/i.test(h)) say("php", "links to .php URLs", 4);
  if (header("set-cookie").toLowerCase().includes("phpsessid")) say("php", "a PHPSESSID cookie", 7);

  candidates.sort((a, b) => b.weight - a.weight);
  const top = candidates[0];

  // A STATIC PAGE IS A VERDICT, NOT A FAILURE TO DECIDE — but only when there
  // is actually HTML to look at. No HTML and no fingerprints is "unknown".
  const platform: Platform = top ? top.platform : (h.trim().length > 200 ? "static" : "unknown");
  const evidence = top ? top.evidence : (platform === "static" ? "HTML with no framework or CMS fingerprints" : "no HTML to inspect");

  // The distinct platforms that matched at all, strongest first.
  const seen: Platform[] = [];
  for (const c of candidates) if (!seen.includes(c.platform)) seen.push(c.platform);

  // Version, when the site publishes one. A version in a meta generator is how
  // an attacker picks which exploit to try, so it is both a finding and a
  // useful fact for the report.
  let version = "", versionFrom = "";
  const genVer = /([0-9]+\.[0-9]+(?:\.[0-9]+)?)/.exec(generator);
  if (genVer) { version = genVer[1]; versionFrom = `meta generator "${generator}"`; }
  else if (/php\/([0-9.]+)/i.test(header("x-powered-by"))) {
    version = /php\/([0-9.]+)/i.exec(header("x-powered-by"))![1];
    versionFrom = "the x-powered-by header";
  } else if (/\/([0-9]+\.[0-9]+(?:\.[0-9]+)?)/.test(header("server"))) {
    version = /\/([0-9]+\.[0-9]+(?:\.[0-9]+)?)/.exec(header("server"))![1];
    versionFrom = `the server header "${header("server")}"`;
  }

  const serverHeader = header("server").toLowerCase();
  const server: Server =
    serverHeader.includes("nginx") ? "nginx"
    : serverHeader.includes("apache") ? "apache"
    : serverHeader.includes("litespeed") ? "litespeed"
    : serverHeader.includes("microsoft-iis") ? "iis"
    : serverHeader.includes("cloudflare") ? "cloudflare"
    : "unknown";

  const edge: Edge =
    header("cf-ray") || serverHeader.includes("cloudflare") ? "cloudflare"
    : header("x-vercel-id") || header("x-vercel-cache") ? "vercel"
    : header("x-nf-request-id") ? "netlify"
    : header("x-served-by").includes("cache") || header("x-fastly-request-id") ? "fastly"
    : header("x-akamai-transformed") ? "akamai"
    : header("x-amz-cf-id") || serverHeader.includes("amazons3") ? "aws"
    : "none";

  return {
    platform, evidence,
    // Certain when one fingerprint is clearly strongest. Two strong, different
    // platforms means something is proxying something else, and a confident
    // instruction then sends the owner to the wrong dashboard.
    certain: Boolean(top && top.weight >= 7 && !(candidates[1] && candidates[1].weight >= 7 && candidates[1].platform !== top.platform)),
    edge, server, version, versionFrom, candidates: seen,
  };
}
