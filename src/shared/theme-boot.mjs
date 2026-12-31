// THE ONE COPY OF THE THEME BOOT SCRIPT, AND THE HASH THAT ALLOWS IT.
//
// WHY THIS FILE IS .mjs AND NOT .ts. `next.config.mjs` is plain ESM evaluated
// before any TypeScript exists, so it cannot import from `@/shared/*.ts`. The root
// layout CAN import a `.mjs` (`allowJs` is on). So this is the one file both sides
// can read, which is the whole requirement: the script that runs and the hash that
// permits it must come from the SAME string, or the header allows a script that is
// not the one in the page and the page silently loses its theme.
//
// WHAT THIS IS FOR (§233). Our own security scanner reports this site's enforced
// Content-Security-Policy as CRITICAL because `script-src` carries
// `'unsafe-inline'`, and it is right — that one token gives away most of what the
// header is for. `next.config.mjs` recorded the remedy as a per-request nonce and
// correctly judged it expensive: a nonce must appear on every script tag, in the
// App Router that means `headers()`, and a layout calling `headers()` is rendered
// dynamically — so all 96 static pages would become dynamic.
//
// But a nonce is not the only remedy CSP offers, and for THIS script it is the
// wrong one. The script is a fixed literal: it never varies by request, by user or
// by deployment. A `'sha256-...'` source expression allows exactly that string and
// nothing else, needs no per-request header, no `headers()` call, and leaves every
// page as static as it was. A nonce is for content that changes per request. A
// hash is for content that does not. This does not.

/**
 * Stamps the stored theme choice before the first paint.
 *
 * Runs synchronously in `<head>`, before the body exists, so the document is
 * already stamped when it is painted — reading the choice in React means the first
 * frame is always the default and a light-theme user sees a black flash on every
 * navigation.
 *
 * Deliberately tiny and dependency-free: anything in here blocks the page. Wrapped
 * in try/catch because localStorage throws outright in some privacy modes, and a
 * theme preference must never be able to stop a page rendering. Dark is the
 * default — the app has always been dark and this identity is dark-first, so light
 * is opt-in rather than something that flips under people who never asked.
 *
 * CHANGING THIS STRING CHANGES THE HASH. That is the point, and it is safe: both
 * the page and the header read this constant, so they move together. What is NOT
 * safe is copying this text anywhere else — a second copy is a second hash, and
 * the one the header does not know about is the one that stops running.
 */
export const THEME_BOOT_SCRIPT =
  `try{if(localStorage.getItem('mw-theme')==='light')document.documentElement.setAttribute('data-theme','light')}catch(e){}`;

/**
 * The CSP `script-src` source expression that allows exactly the script above.
 *
 * Computed from the constant, never written down: a typed hash is a hash that
 * stops matching the first time the script is edited, and the failure is silent —
 * the header keeps allowing a string that is no longer in the page, and the theme
 * flash comes back with nothing in the console to explain it. This repository has
 * published a typed count that drifted from its code three times (§151, §231,
 * §232); a typed hash is the same defect with a worse symptom.
 *
 * Node's `crypto` is imported lazily so this module stays importable from the
 * browser bundle, where the layout needs the script text and nothing needs the
 * hash.
 */
export async function themeBootHash() {
  const { createHash } = await import("node:crypto");
  return `'sha256-${createHash("sha256").update(THEME_BOOT_SCRIPT, "utf8").digest("base64")}'`;
}
