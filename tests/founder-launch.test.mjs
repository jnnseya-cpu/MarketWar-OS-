import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

// ---------------------------------------------------------------------------
// THE LAUNCH PACK IS WHAT GETS PASTED INTO A REAL AD ACCOUNT.
//
// `docs/FOUNDER-ADS-LAUNCH.md` is generated from section 14 of the campaign
// bundle, which means the copy exists in two files. That is normally how this
// repository's oldest defect arrives — a value on one side of a boundary that
// never crosses — and here it would arrive with money attached: the bundle
// gets edited, the launch pack does not, and the stale half is the half that
// reaches Meta.
//
// Generation makes drift impossible by construction. HAND-EDITING THE OUTPUT
// PUTS IT STRAIGHT BACK, and the file says "do not edit" in its own header,
// which is worth exactly nothing on its own. So the copy is compared.
// ---------------------------------------------------------------------------

const { DOC } = await import("../scripts/ads-content.mjs");
const { SECURITY_CHECKS_FREE, SECURITY_CHECKS_DEEP, ROUTES } = await import("../scripts/ads-facts.mjs");

const pack = readFileSync(new URL("../docs/FOUNDER-ADS-LAUNCH.md", import.meta.url), "utf8");
const section = DOC.sections.find((s) => /^14\./.test(s.h));

test("every word of advert copy in the launch pack is the bundle's word", () => {
  assert.ok(section, "section 14 is gone from the bundle, but the launch pack still exists");

  const copyBlocks = section.blocks.filter((b) => b.copy);
  const adverts = section.blocks.filter((b) => b.h2 && /^Advert [A-D]/.test(b.h2));
  assert.equal(adverts.length, 4, `section 14 has ${adverts.length} adverts; the launch pack is built for 4`);
  assert.equal(copyBlocks.length, 12, `expected 12 copy blocks for 4 adverts, found ${copyBlocks.length}`);

  for (const b of copyBlocks) {
    assert.ok(pack.includes(b.copy),
      `the launch pack does not carry this ${b.label} verbatim — it has been hand-edited or the bundle moved on without regenerating it:\n${b.copy.slice(0, 120)}…`);
  }
  for (const a of adverts) {
    assert.ok(pack.includes(a.h2), `the launch pack is missing "${a.h2}"`);
  }
});

test("each advert is paired with a picture that exists at the size Meta accepts", () => {
  // Pairing by eye is one upload away from running the admission copy under
  // the scan-result picture, so the pack names a file per advert and this
  // checks each one is really there and really the right shape. A PNG of the
  // wrong size is rejected at upload; a missing one is a launch that stops.
  const named = [...pack.matchAll(/docs\/creatives\/founder\/([A-Za-z0-9-]+)\.png/g)].map((m) => m[1]);
  assert.ok(named.length >= 8, `the pack names ${named.length} creatives; 4 adverts x 2 shapes is 8`);

  const want = { "1x1": [1080, 1080], "4x5": [1080, 1350] };
  for (const name of new Set(named)) {
    const file = new URL(`../docs/creatives/founder/${name}.png`, import.meta.url);
    assert.ok(existsSync(file), `${name}.png is named in the launch pack and does not exist — run npm run creatives:founder`);

    const b = readFileSync(file);
    assert.equal(b.readUInt32BE(0), 0x89504e47, `${name}.png is not a PNG`);
    const size = [b.readUInt32BE(16), b.readUInt32BE(20)];
    const shape = name.endsWith("4x5") ? "4x5" : "1x1";
    assert.deepEqual(size, want[shape], `${name}.png is ${size.join("x")}, which Meta will refuse for a ${shape} placement`);
  }

  for (const letter of ["A-admission", "B-scan-result", "C-prompt", "D-the-box"]) {
    assert.ok(named.some((n) => n.startsWith(letter)), `no creative for ${letter} is named in the launch pack`);
  }
});

test("every destination is the free scan, tagged, and no two adverts share a tag", () => {
  const urls = [...pack.matchAll(/https:\/\/www\.marketwaros\.com[^\s`)]*/g)].map((m) => m[0]);
  const destinations = urls.filter((u) => u.includes("utm_"));
  assert.equal(destinations.length, 4, `expected one tagged destination per advert, found ${destinations.length}`);

  const tags = new Set();
  for (const u of destinations) {
    const url = new URL(u);
    assert.equal(url.pathname, ROUTES.security,
      `an advert points at ${url.pathname}; this set sells the free scan`);
    assert.equal(url.searchParams.get("utm_source"), "facebook");
    assert.equal(url.searchParams.get("utm_medium"), "paid");
    assert.equal(url.searchParams.get("utm_campaign"), "founders-security");
    const content = url.searchParams.get("utm_content");
    assert.ok(content, `${u} has no utm_content, so its clicks cannot be told from the other three adverts'`);
    assert.ok(!tags.has(content), `two adverts share utm_content=${content} — their results would be indistinguishable`);
    tags.add(content);
  }
});

test("THE PACK PROMISES THE FREE TIER, AND NAMES A COMMIT THE GATE CAN BE CHECKED AGAINST", () => {
  // The page these adverts point at advertised the whole catalogue as free
  // until 13-12. The gate at the top of the pack exists so that money is not
  // spent sending people to a page that contradicts the advert — and a gate
  // saying "the commit that fixed it" is not one anybody can actually check.
  assert.match(pack, new RegExp(`promise \\*\\*${SECURITY_CHECKS_FREE}\\*\\*`),
    `the launch pack does not promise ${SECURITY_CHECKS_FREE} checks`);
  assert.match(pack, new RegExp(`\\b${SECURITY_CHECKS_DEEP} of\\b`),
    `the pack does not say how many checks are held back (${SECURITY_CHECKS_DEEP})`);
  assert.match(pack, /It must be `[0-9a-f]{7,40}` or newer/,
    "the deploy gate names no commit, so nobody can check the live build against it");
  assert.match(pack, /api\/health\/live/, "the gate does not say where to read the deployed commit");

  // And it must still say plainly what it did not do. A launch pack that reads
  // as though the campaign is live is worse than no launch pack.
  assert.match(pack, /could not create the campaign/i,
    "the pack no longer states that it did not create the campaign");
});
