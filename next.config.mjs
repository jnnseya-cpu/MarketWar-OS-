/** @type {import('next').NextConfig} */
// §233: the hash that lets the enforced policy drop `'unsafe-inline'`. Computed
// from the script the layout actually renders, never typed — see the header of
// `src/shared/theme-boot.mjs` for why a hash and not a nonce.
import { themeBootHash } from "./src/shared/theme-boot.mjs";

// Transport-security posture (docs/ai-os/08 §B.4a: TLS 1.3 mandatory, HSTS
// so browsers can never downgrade; clickjacking/MIME/referrer hardening).
// Content-Security-Policy: self by default; inline styles/scripts allowed for
// Next's hydration; images/fonts from self + data/blob; XHR/fetch to self + any
// HTTPS (Firebase, Stripe, AI providers via the server, analytics). A nonce-based
// script-src is the hardening follow-up. clickjacking closed via frame-ancestors.
// Google Tag Manager / Analytics hosts — allowed so the site's own analytics
// actually loads (previously the CSP blocked gtm.js on every page).
const GA = "https://www.googletagmanager.com https://www.google-analytics.com https://*.google-analytics.com";
// Firebase Storage / Google user-content hosts — so hosted images AND rendered
// video actually DISPLAY inline (previously blocked by default-src, so a hosted
// MP4/image only opened via a direct link, not in the on-page player).
const MEDIA = "https://firebasestorage.googleapis.com https://storage.googleapis.com https://*.googleusercontent.com";
// META PIXEL — BLOCKED BY THIS VERY HEADER ON EVERY PAGE UNTIL NOW.
//
// `CookieConsent.tsx` injects the standard pixel snippet, which loads
// connect.facebook.net/en_US/fbevents.js. That host was never in `script-src`,
// so the browser refused it on every route — a console error on all 92 pages
// and a pixel that could never fire. NEXT_PUBLIC_META_PIXEL_ID could be set
// correctly, consent could be granted, and Meta would still record nothing,
// because the site was blocking its own measurement.
//
// This is the same shape of fault as the camera Permissions-Policy noted below:
// a hardening header written once, and a feature added later that it silently
// forbids. The pixel still only runs after consent — this changes what the
// browser PERMITS, not when it fires.
const META = "https://connect.facebook.net";
const META_IMG = "https://www.facebook.com";

// 'unsafe-eval' IN DEVELOPMENT ONLY — and this is the THIRD time this file has
// recorded the same fault.
//
// Next's dev runtime evaluates code at runtime, so this very header refused it:
// the dev server served every dashboard page, React never hydrated, no client
// effect ever ran, and the screen sat on its server HTML with every panel that
// depends on client state missing. The visible symptom was a sidebar reading
// "Add your first brand" for a brand that was sitting in localStorage.
//
// The consequence is worse than an inconvenience. It means NO dashboard screen
// could be opened in a real browser locally and watched to work — which is
// precisely how this platform has repeatedly shipped a correct engine behind
// six missing inches of screen (§144: the Email Command Center printed
// fabricated figures for its whole life because nobody could look at it).
//
// PRODUCTION IS UNCHANGED, byte for byte: the production bundle needs no eval,
// and a build serves the identical header it served before. Guarded on
// NODE_ENV, which `next dev` sets to "development" and `next start` never does.
const DEV_EVAL = process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : "";

const csp = (themeHash) => [
  "default-src 'self'",
  // MEASURED, §233: NO HASH HERE, AND THAT IS NOT AN OVERSIGHT.
  //
  // A hash or nonce in `script-src` makes a browser IGNORE `'unsafe-inline'` — CSP
  // level 2 onward, by design, so an old fallback cannot weaken a modern policy.
  // So adding the theme hash alongside `'unsafe-inline'` READS as "allow inline,
  // and also this one script" and MEANS "allow only this one script". Driven in a
  // real Chromium against a production build, that combination refused every
  // inline script on the page and the site never hydrated.
  //
  // The hash belongs in the report-only policy below, which is a preview of a
  // world that has no `'unsafe-inline'` at all. `tests/csp.test.mjs` fails if a
  // hash or nonce ever appears in this enforced directive.
  `script-src 'self' 'unsafe-inline'${DEV_EVAL} https://www.googletagmanager.com ${META}`,
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: ${GA} ${MEDIA} ${META_IMG}`,
  "font-src 'self' data:",
  `media-src 'self' blob: data: ${MEDIA}`,
  `connect-src 'self' https: ${GA}`,
  "frame-src 'self' https://www.googletagmanager.com https://www.youtube.com https://www.youtube-nocookie.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

// THE POLICY WE WANT, SHIPPED WHERE IT CANNOT BREAK ANYTHING YET.
//
// Our own security scanner reports the enforced policy above as CRITICAL, and
// it is right: `'unsafe-inline'` in `script-src` gives away most of what the
// header is for. The remedy our own report prints — a per-request nonce — is
// NOT a free change here, and saying so is better than quietly making it:
//
//   A nonce must appear inside the HTML on every script tag. In the App Router
//   that means `headers()`, and a layout calling `headers()` is dynamically
//   rendered. The two JSON-LD components that need it sit in the ROOT layout,
//   so all 96 statically rendered pages would become dynamic — latency,
//   hosting cost and cacheability traded for the header. That is the owner's
//   decision, and it should be made on measurements.
//
// So the strict policy ships as REPORT-ONLY first, exactly as the remedy in
// `shared/security-copy.ts` tells our own customers to do it. It blocks
// nothing. Browsers post what it WOULD have blocked to `/api/csp-report`, and
// `GET /api/csp-report` answers "could we enforce this today?" from those
// reports rather than from an argument.
//
// It differs from the enforced policy in exactly one directive — no
// `'unsafe-inline'` in `script-src` — because a report-only policy that
// differs in several ways cannot tell you which difference caused a report.
const cspReportOnly = (themeHash) => [
  "default-src 'self'",
  `script-src 'self' ${themeHash}${DEV_EVAL} https://www.googletagmanager.com ${META}`,
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: ${GA} ${MEDIA} ${META_IMG}`,
  "font-src 'self' data:",
  `media-src 'self' blob: data: ${MEDIA}`,
  `connect-src 'self' https: ${GA}`,
  "frame-src 'self' https://www.googletagmanager.com https://www.youtube.com https://www.youtube-nocookie.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
  "report-uri /api/csp-report",
].join("; ");

const securityHeaders = (themeHash) => [
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // camera=(self), NOT camera=().
  //
  // An empty allowlist denies the feature to EVERY origin — including this one.
  // So the Screen & Presentation Recorder's camera and microphone were refused
  // by the browser before any permission dialog could appear, and getUserMedia
  // rejected with NotAllowedError no matter what the person set in Edge or in
  // Windows. Every word of help this platform printed about padlock icons and
  // privacy settings was advice about a cause that did not exist: the site was
  // blocking itself, and had been since the header was written.
  //
  // `self` is the narrow form — this origin only, still denied to every iframe
  // and third party. geolocation stays fully off: nothing here asks for it.
  { key: "Permissions-Policy", value: "camera=(self), microphone=(self), geolocation=()" },
  { key: "X-DNS-Prefetch-Control", value: "on" },
  { key: "Content-Security-Policy", value: csp(themeHash) },
  { key: "Content-Security-Policy-Report-Only", value: cspReportOnly(themeHash) },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  // Launch audit D-07: without this, any other origin may embed our responses
  // as a subresource. `same-site` rather than `same-origin` because the app is
  // served from `www.` while assets and the apex share the registrable domain.
  { key: "Cross-Origin-Resource-Policy", value: "same-site" },
];

const nextConfig = {
  reactStrictMode: true,
  // WHEN THIS BUILD WAS MADE — the fact that settles "I set the variable and it
  // still does not work".
  //
  // Vercel applies an environment change only to deployments created AFTER it,
  // so a variable saved without a redeploy leaves the OLD value running and every
  // health endpoint truthfully reports a failure caused by a password nobody is
  // using any more. `/api/health/email` said exactly that in prose and gave no
  // way to check it — the platform knew when it was built and never told anybody.
  //
  // Evaluated at BUILD time (this file runs once, during the build), so it is the
  // deployment's own age rather than the cold start's. Compare it with the
  // "Updated" timestamp beside the variable in the dashboard: if the build is
  // older, the running code has never seen the new value.
  env: { MW_BUILD_TIME: new Date().toISOString() },
  // firebase-admin (and its native/gRPC deps: gRPC, protobufjs, farmhash) must
  // NOT be bundled by Next's server compiler. Bundling builds green but then
  // fails to load at runtime cold-start on Vercel's serverless runtime — every
  // route that imports firebase-admin 500s with a bare "Internal Server Error".
  // Marking it external makes Next load it as a normal node_module at runtime,
  // which is how the Admin SDK is designed to be consumed. Graduated out of
  // `experimental` in Next 15 — same behaviour, top-level key.
  serverExternalPackages: ["firebase-admin"],
  // Launch audit D-06: `X-Powered-By: Next.js` shipped on every response, which
  // hands a scanner the framework for free and buys us nothing. Version
  // disclosure is not a vulnerability on its own; it is the first line of
  // somebody else's exploit-selection script.
  poweredByHeader: false,
  async headers() {
    const themeHash = await themeBootHash();
    return [{ source: "/:path*", headers: securityHeaders(themeHash) }];
  },
};

export default nextConfig;
