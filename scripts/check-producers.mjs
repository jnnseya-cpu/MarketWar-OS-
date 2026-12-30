#!/usr/bin/env node
// check:producers — FOLLOW THE VALUE, NOT THE ENDS.
//
// WHY THIS GATE EXISTS. `docs/STATE.md` §6 names one defect class that has now
// recurred THIRTY-FOUR times, more than every other class in this repository put
// together: **a value that exists on one side of a boundary and is never carried
// across.** Its purest instance (§165) was `EnrichInput.socialUrl` — a finished,
// tested, driven module whose only input NOTHING IN THE PLATFORM COULD SUPPLY.
// Both sides passed their own tests and the chain did nothing, which is exactly
// why no unit test of either end can see it: each end is correct. STATE states
// the remedy in one line — "the test for this class is to follow the VALUE, not
// to test the ends" — and until now nothing did.
//
// WHAT IT LOOKS FOR. For every field declared on an exported type, the gate
// classifies each occurrence of that name across src/, tests/, scripts/ and
// infra/ by AST NODE KIND, and separates:
//
//   BROKEN CHAIN  read somewhere, produced NOWHERE.  <- enforced
//   DEAD FIELD    neither produced nor read.          <- reported
//   NO CONSUMER   produced, read nowhere.             <- reported
//
// Only the first is enforced, and the reason is precision. A field that is
// produced and never read is usually a value in a JSON response that an HTTP
// client reads — "consumed" outside this repository entirely, so 384 of them are
// reported rather than enforced. A BROKEN CHAIN is different in kind: our own
// code reads it, so our own code depends on a value that nothing here can supply.
//
// WHY SYNTAX AND NOT THE TYPE CHECKER. No `ts.Program` is created: parsing 857
// files takes ~1.4s, where a full type-checked program takes minutes and would
// make `npm run verify` painful. The cost is that two types with a same-named
// field are conflated — which errs toward calling a field PRODUCED, i.e. toward
// FEWER alarms. A gate that cries wolf gets switched off.
//
// THREE OF MY OWN INSTRUMENTS WERE WRONG BEFORE THIS ONE WORKED, each failing
// in the direction of looking finished, and each is why a rule below exists:
//   1. A regex producer-check required `field:` with a colon and so missed ES6
//      SHORTHAND (`return { lines, widestEm, overflowed }`), which is how most
//      of this codebase builds objects: 215 false alarms.
//   2. It also missed DESTRUCTURING as a read.
//   3. Scanning only src/ reported every TEST SEAM as broken — `sleep?`,
//      `sleepFn?`, `lookup?`, `skipDns?` are produced by the tests that inject
//      them, and tests/ was not being read: 40 more false alarms.
// Hence: AST node kinds, and a producer set that spans tests and scripts.

import ts from "typescript";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, extname } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const SRC = join(ROOT, "src");

// ── The frozen baseline ──────────────────────────────────────────────────────
// Every broken chain that existed when this gate was written. The gate's value
// is that anything NEW fails immediately; freezing what is already here is what
// makes that possible without a 41-item refactor first.
//
// Entries carry a reason ONLY where that reason was actually established by
// reading the code. The rest say "not yet triaged" rather than carrying a
// plausible-sounding guess — a comment that asserts what the code does not do is
// worse than no comment, because it stops the next reader looking (§155).
const BASELINE = {
  // VERIFIED (§229). `routingInputFor` in video-director.ts is the ONLY producer
  // of SceneAssets in production, and it supplies exactly stillImageId,
  // canGenerateStill and presenterProvider. So four router methods can never be
  // selected, however the customer configures a scene:
  //   EXISTING_VIDEO   needs existingVideoId     — there is no footage library
  //   REUSED_ANIMATION needs reusableAnimationId — nothing stores rendered loops
  //   LAYERED_2_5D     needs depthLayers         — tier 2, and §227 now produces
  //                                                exactly this separation at tier 5
  //   RIGGED_CHARACTER needs riggedCharacterIds  — there is no Character Studio
  // Each method's own `unblockedBy` text names the missing feature, so these are
  // declared futures rather than oversights — but REUSED_ANIMATION was also being
  // ADVERTISED as executable, which §229 fixes.
  "/shared/animation-router.ts SceneAssets.existingVideoId?": "no footage library exists to pick a clip from; EXISTING_VIDEO is a declared future and says so in unblockedBy",
  "/shared/animation-router.ts SceneAssets.reusableAnimationId?": "nothing stores a rendered animation loop for reuse; REUSED_ANIMATION is a declared future",
  "/shared/animation-router.ts SceneAssets.depthLayers?": "tier-2 LAYERED_2_5D has no renderer; §227 delivers the same depth separation at tier 5 instead",
  "/shared/animation-router.ts SceneAssets.riggedCharacterIds?": "there is no Character Studio to rig a character in; RIGGED_CHARACTER is a declared future",

  // FROZEN, NOT YET TRIAGED. Each of these is a real broken chain by this gate's
  // definition and none has been investigated. They are frozen so the gate can
  // protect against new ones; clearing them is ordinary work, one at a time.
  "/backend/ad-canvas.ts Edit.toIndex": "not yet triaged — likely populated from a parsed request body, which has no in-repo producer by design",
  "/backend/audit-log.ts Query.sinceMs?": "not yet triaged",
  "/backend/commission-ledger.ts AccrueInput.renewalPolicy?": "not yet triaged",
  "/backend/comms-events.ts Brand.logoText?": "not yet triaged",
  "/backend/dkim.ts DkimOptions.headerNames?": "not yet triaged",
  "/backend/engagement.ts CampaignInput.preferredLocalHour?": "not yet triaged",
  "/backend/enrichment-provider.ts PersonCandidate.profileUrl?": "not yet triaged",
  "/backend/lead-harvest.ts CampaignContext.optInWording?": "not yet triaged",
  "/backend/local-marketplace.ts DiscoveryFilters.minReviews?": "not yet triaged",
  "/backend/local-marketplace.ts DiscoveryFilters.maxPriceTier?": "not yet triaged",
  "/backend/local-marketplace.ts DiscoveryFilters.bookableOnly?": "not yet triaged",
  "/backend/programmatic-seo.ts BatchInput.industries?": "not yet triaged",
  "/backend/programmatic-seo.ts BatchInput.comparisons?": "not yet triaged",
  "/backend/roi-engine.ts ReadinessInput.hasLandingPage?": "not yet triaged",
  "/backend/roi-engine.ts ReadinessInput.audienceSpecific?": "not yet triaged",
  // VERIFIED (§232). `SearchOpportunity` is declared in search-dominance.ts and
  // referenced by NOTHING — not the route, not the page, not a test. It is a
  // blueprint shape for the opportunity records the engine will store once there
  // is a store, alongside ENGINE_MODULES' own "blueprint" status. It stays under
  // the additive-only law: a declared intent is not a defect, and deleting it
  // would discard a specification nobody has replaced. It becomes a real broken
  // chain the day something reads it without writing it.
  "/backend/search-dominance.ts SearchOpportunity.currentUrl?": "blueprint type, referenced by nothing yet — kept as a declared intent, not deleted",
  // VERIFIED (§230). These two are read by `upgradeRecommendation` and there is
  // no counter for either in this build — no storage metering, no campaign
  // registry. `countableUsage` deliberately OMITS them rather than inventing a
  // denominator, and the verdict reports them as not measured, so the page
  // never implies a limit was checked that nothing can check.
  "/backend/subscription.ts Usage.storagePct?": "no storage meter exists; reported as not measured rather than guessed",
  "/backend/subscription.ts Usage.campaignsUsed?": "no campaign registry exists; reported as not measured rather than guessed",
  "/backend/video-budget.ts SceneCostInput.premiumProvider?": "not yet triaged",
  "/backend/video-director.ts ProduceOptions.musicVolume?": "not yet triaged",
  "/backend/video-qc.ts QcInput.loudnessStderr?": "not yet triaged",
  "/frontend/clip-render.ts RenderOptions.captionStyle?": "not yet triaged",
  "/frontend/clip-render.ts RenderOptions.fontPx?": "not yet triaged",
  "/frontend/clip-render.ts RenderOptions.bottomPad?": "not yet triaged",
  "/shared/brand-identity.ts BrandIdentity.marketLanguage?": "not yet triaged",
  "/shared/creative.ts ImageRoutingFactors.maximumProviderCost?": "not yet triaged",
  "/shared/defect-triage.ts StructuralSignal.providerRefused?": "not yet triaged",
  "/shared/market-exit.ts CountedDemand.recordedEnquiriesPerMonth?": "not yet triaged",
  // VERIFIED (§230). Both are read ONLY by `validateTimeline`, which checks a
  // timeline parsed from stored or posted JSON. A field whose job is to be
  // validated on the way in has no in-repo producer BY DESIGN — the producer is
  // the client. This is the fourth false-positive shape the gate has, and it is
  // why the baseline exists rather than a hard rule.
  "/shared/video-timeline.ts Clip.sourceStartFrame?": "wire input — read only by validateTimeline, which validates JSON arriving from outside",
  "/shared/video-timeline.ts Clip.transform?": "wire input — read only by validateTimeline, which validates JSON arriving from outside",
};

function walk(d, a = []) {
  let entries;
  try { entries = readdirSync(d); } catch { return a; }
  for (const e of entries) {
    const p = join(d, e);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) walk(p, a);
    else if ([".ts", ".tsx", ".mjs", ".js"].includes(extname(p))) a.push(p);
  }
  return a;
}

export function analyse() {
  const srcFiles = walk(SRC).filter((f) => [".ts", ".tsx"].includes(extname(f)));
  // Producers and consumers also live outside src/: a test seam is produced by
  // the test that injects it, and a driver script by the driver.
  const otherFiles = ["tests", "scripts", "infra"].flatMap((d) => walk(join(ROOT, d)));

  const produced = new Map();
  const consumed = new Map();
  const declared = [];
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);

  for (const file of [...srcFiles, ...otherFiles]) {
    let src;
    try { src = readFileSync(file, "utf8"); } catch { continue; }
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

    const visit = (node, typeName) => {
      if (ts.isPropertySignature(node) && node.name && ts.isIdentifier(node.name)) {
        if (typeName && file.startsWith(SRC)) {
          declared.push({ file: file.slice(SRC.length), type: typeName, name: node.name.text, optional: Boolean(node.questionToken) });
        }
        return ts.forEachChild(node, (c) => visit(c, typeName));
      }
      // Producers: `{ x: v }`, `{ x }` (shorthand — the one my first instrument
      // missed), and `obj.x = v`.
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) bump(produced, node.name.text);
      if (ts.isShorthandPropertyAssignment(node)) bump(produced, node.name.text);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
          && ts.isPropertyAccessExpression(node.left) && ts.isIdentifier(node.left.name)) {
        bump(produced, node.left.name.text);
      }
      // Consumers: `obj.x` read, `const { x } = obj`, `obj["x"]`.
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
        const isWrite = node.parent && ts.isBinaryExpression(node.parent)
          && node.parent.left === node && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
        if (!isWrite) bump(consumed, node.name.text);
      }
      if (ts.isBindingElement(node) && node.name && ts.isIdentifier(node.name)) {
        bump(consumed, node.propertyName && ts.isIdentifier(node.propertyName) ? node.propertyName.text : node.name.text);
      }
      if (ts.isElementAccessExpression(node) && node.argumentExpression && ts.isStringLiteral(node.argumentExpression)) {
        bump(consumed, node.argumentExpression.text);
      }
      return ts.forEachChild(node, (c) => visit(c, typeName));
    };

    ts.forEachChild(sf, (node) => {
      let name = null;
      if (ts.isInterfaceDeclaration(node) && node.name) name = node.name.text;
      if (ts.isTypeAliasDeclaration(node) && node.name) name = node.name.text;
      const exported = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      visit(node, name && exported ? name : null);
    });
  }

  const key = (d) => `${d.file} ${d.type}.${d.name}${d.optional ? "?" : ""}`;
  const seen = new Set();
  const broken = [], dead = [], noConsumer = [];
  for (const d of declared) {
    const k = key(d);
    if (seen.has(k)) continue;
    seen.add(k);
    const p = produced.has(d.name), c = consumed.has(d.name);
    if (!p && c) broken.push(k);
    else if (!p && !c) dead.push(k);
    else if (p && !c) noConsumer.push(k);
  }
  return { fields: seen.size, broken, dead, noConsumer, files: srcFiles.length };
}

function main() {
  const t0 = Date.now();
  const r = analyse();
  const fail = [];

  const newBroken = r.broken.filter((b) => !(b in BASELINE));
  for (const b of newBroken) {
    fail.push(`BROKEN CHAIN: \`${b}\` is read by this codebase and produced by NOTHING in it.\n    This is the defect class STATE §6 records thirty-four times: both ends pass their own tests and the chain does nothing.\n    Either give it a producer, or — if the value legitimately arrives from outside the repository (a parsed request body) or the feature is a declared future — add it to BASELINE in scripts/check-producers.mjs with the reason.`);
  }
  const goneBroken = Object.keys(BASELINE).filter((b) => !r.broken.includes(b));
  for (const b of goneBroken) {
    fail.push(`\`${b}\` is in BASELINE but is no longer a broken chain — it has a producer now, or the field is gone. Remove the BASELINE entry so the list keeps describing the code as it is.`);
  }

  const untriaged = Object.values(BASELINE).filter((v) => v.startsWith("not yet triaged")).length;
  console.log(`  ${r.fields} fields on exported types across ${r.files} src files, parsed in ${Date.now() - t0}ms.`);
  console.log(`  ${r.broken.length} broken chains, all in the frozen baseline (${untriaged} of them not yet triaged).`);
  console.log(`  ${r.dead.length} dead fields (neither produced nor read) and ${r.noConsumer.length} produced-but-unread — reported, not enforced.`);

  if (fail.length) {
    console.error("\ncheck:producers FAILED\n");
    for (const f of fail) console.error(`  ✗ ${f}\n`);
    process.exit(1);
  }
  console.log(`\ncheck:producers passed — no value is read that nothing produces, beyond the ${r.broken.length} frozen.`);
}

if (process.argv[1] && process.argv[1].endsWith("check-producers.mjs")) main();
