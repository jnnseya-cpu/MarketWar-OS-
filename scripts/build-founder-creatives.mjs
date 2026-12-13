// THE FOUR FOUNDER-SET CREATIVES, RENDERED.
//
//   npm run creatives:founder
//
// Section 14 of the ads bundle writes the copy; this writes the pictures,
// because an advert cannot be launched without one and a brief is not a file
// you can upload.
//
// WHY THESE ARE GENERATED AND NOT DRAWN. The brief in section 14 says every
// word in the scan-result creative must be a real check name, so that an image
// which is MEANT to be mistaken for a screenshot is not quietly inventing a
// product. That is only enforceable if the names are read out of the registry
// at build time — the same rule the copy is bound by, applied to pixels, where
// it matters more: a wrong word in a sentence can be edited after it is
// published and a wrong word in a JPEG cannot.
//
// WHY THEY LOOK LIKE THIS. The competitor advert this set answers is a magenta
// gradient with white block capitals, which is the house style of the entire
// category and the reason none of them are distinguishable from each other.
// These use the site's own near-black and gold, its own three typefaces, and
// the shapes of the product's own interface. In a feed where every rival looks
// identical, looking like software instead of like marketing is free
// differentiation.
//
// The typefaces are the REAL ones — Archivo, Instrument Sans and JetBrains Mono
// as served by the site — lifted out of the compiled stylesheet rather than
// re-downloaded, so a creative cannot drift onto a fallback face that merely
// looks close.

import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHROME } from "./doc-render.mjs";
import { execFileSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const root = (...p) => join(here, "..", ...p);
const OUT = root("docs", "creatives", "founder");

// ---------------------------------------------------------------- the facts

const { SECURITY_COPY } = await import("../src/shared/security-copy.ts");
const { PROBES } = await import("../src/backend/security-probe.ts");

const deepLabels = new Set(PROBES.map((p) => p.label));
const freeLabels = Object.keys(SECURITY_COPY).filter((l) => !deepLabels.has(l));
const FREE = freeLabels.length;

/**
 * Every check named in a picture, checked against the registry.
 *
 * A creative built to be mistaken for a screenshot has to be one. This throws
 * rather than warning: a picture is the one artefact in this repository that
 * cannot be corrected after it has been published to an ad account.
 */
const check = (label) => {
  if (!SECURITY_COPY[label]) {
    throw new Error(`creatives: "${label}" is not a check this platform runs — a creative may not name one. Known: ${Object.keys(SECURITY_COPY).join(", ")}`);
  }
  if (deepLabels.has(label)) {
    throw new Error(`creatives: "${label}" is a DEEP check and these adverts promise the free tier — naming it in a picture promises something an anonymous visitor does not get`);
  }
  return label;
};

// ---------------------------------------------------------------- typefaces
//
// Pulled out of the built stylesheet, with the font URLs rewritten to absolute
// file:// paths. If the build has not been run there is nothing to pull, and
// that is a hard stop rather than a silent fallback to whatever Chromium has
// lying around — the failure mode this guards against is a creative that looks
// almost right and is off-brand in a way nobody notices until it is live.

function fontCss() {
  const cssDir = root(".next", "static", "css");
  if (!existsSync(cssDir)) {
    throw new Error("creatives: no .next/static/css — run `npm run build` first; these creatives use the site's own typefaces and will not silently fall back");
  }
  const sheets = readdirSync(cssDir).filter((f) => f.endsWith(".css"));
  const faces = [];
  for (const f of sheets) {
    const css = readFileSync(join(cssDir, f), "utf8");
    for (const m of css.matchAll(/@font-face\{[^}]*\}/g)) faces.push(m[0]);
  }
  if (!faces.length) throw new Error("creatives: the built stylesheets carry no @font-face rules — the font pipeline changed, fix this rather than the creative");

  const media = root(".next", "static", "media");
  const resolved = faces.map((f) => f.replace(/url\(([^)]*)\)/g, (_, u) => {
    const file = u.replace(/^["']|["']$/g, "").split("/").pop();
    return `url("file://${join(media, file)}")`;
  }));

  const families = [...new Set(faces.flatMap((f) => [...f.matchAll(/font-family:\s*['"]?([^;'"]+)/g)].map((m) => m[1].trim())))];
  for (const want of ["Archivo", "Instrument Sans", "JetBrains Mono"]) {
    if (!families.some((f) => f.startsWith(want))) {
      throw new Error(`creatives: the built CSS has no @font-face for ${want} — a creative would render in a fallback face that is not the brand`);
    }
  }
  return resolved.join("\n");
}

// ---------------------------------------------------------------- the look

const C = {
  bg: "#0a0a0b",       // ink-950
  panel: "#101011",    // ink-900
  line: "rgba(255,255,255,0.10)",
  text: "#efefed",     // slate-100
  muted: "#9c9c97",    // slate-400
  gold: "#cda75e",     // the brand accent
  warn: "#ce8b52",
  bad: "#cc6e63",
  ok: "#5F9455",
};

const SHELL = (body, w, h, extra = "") => `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<style>
${fontCss()}
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:${w}px;height:${h}px;background:${C.bg};color:${C.text};
  font-family:"Instrument Sans",system-ui,sans-serif;-webkit-font-smoothing:antialiased;overflow:hidden}
.display{font-family:Archivo,system-ui,sans-serif;letter-spacing:-0.025em;text-wrap:balance}
.mono{font-family:"JetBrains Mono",ui-monospace,monospace;font-variant-ligatures:none}
.frame{width:${w}px;height:${h}px;display:flex;flex-direction:column;padding:64px}
.brand{display:flex;align-items:center;gap:14px;font-size:24px;color:${C.muted}}
.dot{width:12px;height:12px;border-radius:999px;background:${C.gold}}
${extra}
</style></head><body><div class="frame">${body}</div></body></html>`;

// ---------------------------------------------------------------- creative B
//
// THE LEAD. It should be mistaken for a scan result at a glance, which is why
// every row below is a real check and the one in red is the finding most sites
// fail and almost nobody has heard of.

const B_ROWS = [
  [check("HTTPS"), "ok", "Served over TLS"],
  [check("HSTS"), "warn", "Not set"],
  [check("Content-Security-Policy"), "warn", "Allows inline script"],
  [check("Cookie flags"), "ok", "HttpOnly, Secure"],
  [check("Technology version disclosure"), "warn", "WordPress 5.2.1 announced"],
  [check("DMARC"), "bad", "Anyone can send email as you"],
];

const sev = { ok: C.ok, warn: C.warn, bad: C.bad };
const sevWord = { ok: "PASS", warn: "WEAK", bad: "CRITICAL" };

const creativeB = (w, h) => SHELL(`
  <div class="brand"><span class="dot"></span><span class="mono">marketwaros.com/security</span></div>
  <div class="main">
  <div class="panel">
    <div class="head">
      <span class="mono" style="font-size:26px;color:${C.muted}">yourbusiness.co.uk</span>
      <span class="score">68<span style="font-size:22px;color:${C.muted}">/100</span></span>
    </div>
    ${B_ROWS.map(([label, s, detail]) => `
      <div class="row">
        <div>
          <div class="label">${label}</div>
          <div class="detail">${detail}</div>
        </div>
        <div class="sev mono" style="color:${sev[s]};border-color:${sev[s]}55">${sevWord[s]}</div>
      </div>`).join("")}
  </div>
  <div class="foot display">${FREE} checks. No account. About twenty seconds.</div>
  </div>
`, w, h, `
  .main{flex:1;display:flex;flex-direction:column;justify-content:center;gap:${h > 1100 ? 54 : 44}px}
  .panel{border:1px solid ${C.line};border-radius:24px;background:${C.panel};overflow:hidden}
  .head{display:flex;align-items:center;justify-content:space-between;padding:${h > 1100 ? 30 : 24}px 32px;border-bottom:1px solid ${C.line}}
  .score{font-family:Archivo,sans-serif;font-size:40px;font-weight:700;color:${C.warn};font-variant-numeric:tabular-nums}
  .row{display:flex;align-items:center;justify-content:space-between;gap:20px;padding:${h > 1100 ? 22 : 17}px 32px;border-bottom:1px solid ${C.line}}
  .row:last-child{border-bottom:0;background:rgba(204,110,99,0.07)}
  .label{font-size:${h > 1100 ? 29 : 27}px;font-weight:600}
  .detail{font-size:${h > 1100 ? 22 : 21}px;color:${C.muted};margin-top:3px}
  .sev{font-size:18px;font-weight:700;letter-spacing:0.08em;border:1px solid;border-radius:999px;padding:7px 14px;white-space:nowrap}
  .foot{font-size:${h > 1100 ? 46 : 42}px;font-weight:700;line-height:1.25}
`);

// ---------------------------------------------------------------- creative C
//
// The artefact, not a report. This is what the scan hands somebody whose site
// was built by an AI, and it is the only creative in the set that shows the
// product's actual output rather than describing it.

const C_PROMPT = `The website yourbusiness.co.uk was security-scanned
and 3 issues were found. It is built with WordPress
behind Cloudflare. Fix them in this order, smallest
change first, and show me the diff for each.

1. Publish a DMARC record so strangers cannot send
   email that appears to come from this domain.
2. Add a Content-Security-Policy header.
3. Stop announcing the WordPress version.

Do not change anything that is not on this list.`;

const creativeC = (w, h) => SHELL(`
  <div class="brand"><span class="dot"></span><span class="mono">marketwaros.com/security</span></div>
  <div class="main"><div class="editor">
    <div class="bar">
      <span class="tl" style="background:${C.bad}"></span>
      <span class="tl" style="background:${C.warn}"></span>
      <span class="tl" style="background:${C.ok}"></span>
      <span class="mono" style="margin-left:14px;font-size:20px;color:${C.muted}">paste into your AI builder</span>
    </div>
    <pre class="mono code">${C_PROMPT.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>
  </div>
  <div class="foot display">It writes the prompt.<br><span style="color:${C.gold}">You paste it back in.</span></div>
  </div>
`, w, h, `
  .main{flex:1;display:flex;flex-direction:column;justify-content:center;gap:${h > 1100 ? 52 : 42}px}
  .editor{border:1px solid ${C.line};border-radius:24px;background:${C.panel};overflow:hidden}
  .bar{display:flex;align-items:center;gap:9px;padding:20px 26px;border-bottom:1px solid ${C.line}}
  .tl{width:13px;height:13px;border-radius:999px;display:inline-block}
  .code{padding:${h > 1100 ? 34 : 28}px 30px;font-size:${h > 1100 ? 23.5 : 22}px;line-height:1.62;color:${C.text};white-space:pre}
  .foot{font-size:${h > 1100 ? 50 : 45}px;font-weight:700;line-height:1.2}
`);

// ---------------------------------------------------------------- creative A
//
// Text only, flat, no device. An advert that admits something should not look
// produced — the moment it does, the admission reads as a technique.

const creativeA = (w, h) => SHELL(`
  <div class="brand"><span class="dot"></span><span class="mono">marketwaros.com</span></div>
  <div style="flex:1;display:flex;flex-direction:column;justify-content:center">
    <p class="display huge">We have no paying customers yet.</p>
    <p class="sub">Eight months building it. Almost none spent selling it.
      That is my mistake, not a product problem — and I would rather say so than
      fake a wall of five-star reviews.</p>
    <p class="rule"></p>
    <p class="cta display">Use the free half anyway:<br>
      <span style="color:${C.gold}">${FREE} security checks on your own site.</span></p>
  </div>
`, w, h, `
  .huge{font-size:${h > 1100 ? 92 : 80}px;font-weight:800;line-height:1.04}
  .sub{font-size:${h > 1100 ? 31 : 28}px;line-height:1.5;color:${C.muted};margin-top:36px;max-width:${w - 180}px}
  .rule{height:1px;background:${C.line};margin:${h > 1100 ? 52 : 42}px 0}
  .cta{font-size:${h > 1100 ? 44 : 39}px;font-weight:700;line-height:1.3}
`);

// ---------------------------------------------------------------- creative D
//
// The whole creative is the thing being asked for. No argument, no claim, just
// the box with a cursor in it.

const creativeD = (w, h) => SHELL(`
  <div class="brand"><span class="dot"></span><span class="mono">marketwaros.com/security</span></div>
  <div style="flex:1;display:flex;flex-direction:column;justify-content:center">
    <p class="display q">What would an attacker<br>find on your website?</p>
    <div class="box">
      <span class="mono url">https://yourbusiness.co.uk<span class="caret"></span></span>
      <span class="btn display">Scan it</span>
    </div>
    <p class="note mono">${FREE} checks &nbsp;·&nbsp; no account &nbsp;·&nbsp; no card &nbsp;·&nbsp; ~20 seconds</p>
  </div>
`, w, h, `
  .q{font-size:${h > 1100 ? 72 : 62}px;font-weight:800;line-height:1.1;margin-bottom:${h > 1100 ? 56 : 46}px}
  .box{display:flex;align-items:center;gap:18px;border:1px solid ${C.gold}66;border-radius:20px;
    background:${C.panel};padding:${h > 1100 ? 26 : 22}px 26px}
  .url{font-size:${h > 1100 ? 30 : 27}px;color:${C.text};flex:1;white-space:nowrap;overflow:hidden}
  .caret{display:inline-block;width:3px;height:${h > 1100 ? 32 : 29}px;background:${C.gold};margin-left:4px;vertical-align:-6px}
  .btn{background:${C.gold};color:${C.bg};font-weight:700;font-size:${h > 1100 ? 30 : 27}px;
    border-radius:14px;padding:${h > 1100 ? 16 : 13}px 28px;white-space:nowrap}
  .note{font-size:${h > 1100 ? 24 : 22}px;color:${C.muted};margin-top:${h > 1100 ? 36 : 30}px;text-align:center}
`);

// ---------------------------------------------------------------- render

const SIZES = [
  { id: "1x1", w: 1080, h: 1080, note: "Feed square — Facebook and Instagram feed" },
  { id: "4x5", w: 1080, h: 1350, note: "Feed portrait — more vertical space for the same scroll" },
];

const ADS = [
  { id: "A-admission", make: creativeA },
  { id: "B-scan-result", make: creativeB },
  { id: "C-prompt", make: creativeC },
  { id: "D-the-box", make: creativeD },
];

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const made = [];
for (const ad of ADS) {
  for (const s of SIZES) {
    const html = join(OUT, `${ad.id}-${s.id}.html`);
    const png = join(OUT, `${ad.id}-${s.id}.png`);
    writeFileSync(html, ad.make(s.w, s.h));
    execFileSync(CHROME, [
      "--headless", "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
      "--force-device-scale-factor=1", `--window-size=${s.w},${s.h}`,
      `--screenshot=${png}`, `file://${html}`,
    ], { stdio: "pipe" });
    rmSync(html);

    // A PNG that is not the size Meta asked for is rejected at upload, and a
    // zero-byte one is a renderer that failed quietly.
    const { width, height } = pngSize(png);
    if (width !== s.w || height !== s.h) {
      throw new Error(`creatives: ${ad.id}-${s.id} rendered ${width}x${height}, expected ${s.w}x${s.h}`);
    }
    made.push({ file: `${ad.id}-${s.id}.png`, w: width, h: height, note: s.note });
  }
}

function pngSize(file) {
  const b = readFileSync(file);
  if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47) throw new Error(`creatives: ${file} is not a PNG — the renderer produced nothing`);
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

for (const m of made) console.log(`  ${m.file.padEnd(24)} ${String(m.w).padStart(4)}x${String(m.h)}  ${m.note}`);
console.log(`\n${made.length} creatives in docs/creatives/founder — every check named in them is one the free tier actually runs (${FREE} of ${Object.keys(SECURITY_COPY).length}).`);
