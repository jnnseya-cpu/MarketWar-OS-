// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// TURNING A SCENE'S NARRATION INTO AUDIO.
//
// The director has always ACCEPTED narration audio — `narrationPaths` — and
// nothing in the platform produced any. That was fine while there was no voice
// key to produce it with, and stopped being fine the moment there was: an input
// nothing ever fills is a feature in the type system and nowhere else.
//
// It is a separate module rather than four more branches inside the director
// because it owns three decisions the director should not:
//
//   1. WHEN NOT TO CALL THE PROVIDER AT ALL. The same sentence, in the same
//      voice, with the same model, is the same audio. A production re-run after
//      one scene was edited must not re-synthesise the other thirty-nine —
//      that is §14, and here it is real money rather than CPU.
//   2. HOW TO SAY SOMETHING TOO LONG TO SAY AT ONCE. ElevenLabs takes 5,000
//      characters a request. The effort law is explicit that "a truncated
//      completion is not a result", so a longer narration is SPLIT at sentence
//      boundaries and the pieces joined — never cut off at 5,000.
//   3. WHAT HAPPENS WHEN THERE IS NO KEY. Not a failure: the scene is rendered
//      silent and its length is estimated from the words instead of measured
//      from the audio. The production still finishes, and says which it did.
//
// THE MONEY. `voice` is already a priced action, already metered per 1,000
// characters by `billableUnits`, and that is exactly what is charged here —
// `billableUnits x ACTION_COST_ACU.voice`, the same arithmetic `estimateScene`
// quotes the customer, so the price shown and the price taken cannot drift.
//
// It goes through `spendAcus`, which is the door for an ENGINE that holds a
// brand and a caller rather than a request: the same one the render queue, the
// video gateway and the SEO autopilot use. That matters beyond tidiness —
// `spendAcus` asks `meteringExempt`, so staff are exempt here for the same
// reason they are exempt everywhere else, instead of this becoming the fifth
// place that had its own answer. A cache hit reaches no provider and therefore
// costs nothing; a call that was paid for and then produced nothing is refunded.

import { createHash } from "node:crypto";
import { writeFile, readFile, mkdir, access, constants } from "node:fs/promises";
import { join } from "node:path";

import { textToSpeech, voiceConfigured, billableUnits, MAX_TTS_CHARS } from "@/backend/voice";
import { spendAcus, creditAcus, ACTION_COST_ACU, type Spender } from "@/backend/wallet";
import { walletIdForBrand } from "@/backend/brand-access";
import { renderTo, probeFile } from "@/backend/video-render-local";
import { concatListFile, concatCopyArgs } from "@/backend/video-compose";

/** The voice and model a production speaks in, unless it says otherwise. */
export const DEFAULT_NARRATION_VOICE = process.env.MW_NARRATION_VOICE_ID || "";
export const DEFAULT_NARRATION_MODEL = process.env.MW_NARRATION_MODEL_ID || "";

export type NarrationSettings = {
  voiceId?: string;
  modelId?: string;
  speed?: number;
  stability?: number;
};

/**
 * The identity of a piece of narration: its text AND the settings that shape it.
 *
 * The settings are in the key on purpose. Keying on the text alone would serve
 * yesterday's voice for today's production the moment a customer changes voice,
 * and the bug would look like the cache working.
 */
export function narrationCacheKey(text: string, s: NarrationSettings = {}): string {
  const canonical = JSON.stringify({
    t: String(text || "").trim(),
    v: s.voiceId || DEFAULT_NARRATION_VOICE,
    m: s.modelId || DEFAULT_NARRATION_MODEL,
    sp: typeof s.speed === "number" ? s.speed : 1,
    st: typeof s.stability === "number" ? s.stability : 0.4,
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

/**
 * Split narration into pieces the provider will accept, at sentence boundaries.
 *
 * NEVER mid-word and never mid-sentence if it can be helped: a join heard in the
 * middle of a clause is audible, and a join between sentences is not. A single
 * sentence longer than the limit is split on whitespace as a last resort, which
 * is rare enough to be worth the seam and better than refusing.
 */
export function splitForSpeech(text: string, limit = MAX_TTS_CHARS): string[] {
  const whole = String(text || "").trim();
  if (!whole) return [];
  if (whole.length <= limit) return [whole];

  const sentences = whole.match(/[^.!?]+[.!?]+[\s]*|[^.!?]+$/g) || [whole];
  const parts: string[] = [];
  let current = "";

  for (const raw of sentences) {
    const sentence = raw;
    if (sentence.length > limit) {
      // One enormous sentence. Flush what we have, then break it on spaces.
      if (current.trim()) { parts.push(current.trim()); current = ""; }
      let rest = sentence.trim();
      while (rest.length > limit) {
        const cut = rest.lastIndexOf(" ", limit);
        const at = cut > limit * 0.5 ? cut : limit;
        parts.push(rest.slice(0, at).trim());
        rest = rest.slice(at).trim();
      }
      if (rest) current = rest;
      continue;
    }
    if ((current + sentence).length > limit) {
      if (current.trim()) parts.push(current.trim());
      current = sentence;
    } else {
      current += sentence;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts.filter(Boolean);
}

export type NarrationOutcome =
  | { ok: true; path: string; seconds: number; chars: number; acu: number; cached: boolean; pieces: number }
  | { ok: false; reason: "no_key" | "no_text" | "insufficient_acus" | "provider"; error: string; acu: 0 };

async function exists(p: string): Promise<boolean> {
  try { await access(p, constants.R_OK); return true; } catch { return false; }
}

/**
 * Say one scene's narration, or explain why not.
 *
 * `cacheDir` is where synthesised audio is kept BETWEEN runs — give it a
 * directory that survives the invocation and the second production of the same
 * script costs nothing. Give it the work directory and it is a within-run cache
 * only, which still stops a retry paying twice.
 */
export async function narrateScene(input: {
  /** Who is asking, for the staff-exemption rule. */
  spender: Spender | null;
  /** Whose wallet pays. */
  brandId: string;
  text: string;
  outDir: string;
  cacheDir?: string;
  settings?: NarrationSettings;
}): Promise<NarrationOutcome> {
  const text = String(input.text || "").trim();
  if (!text) return { ok: false, reason: "no_text", error: "This scene has no narration to say.", acu: 0 };

  if (!voiceConfigured()) {
    return {
      ok: false,
      reason: "no_key",
      // Named precisely, because the production continues without it and the
      // customer should know what they are not getting rather than wonder why
      // the video is silent.
      error: "There is no voice key on this deployment, so this scene is rendered silent and its length is estimated from the words rather than measured from the audio. Set ELEVENLABS_API_KEY for real narration.",
      acu: 0,
    };
  }

  const settings = input.settings || {};
  const key = narrationCacheKey(text, settings);
  const cacheDir = input.cacheDir || input.outDir;
  await mkdir(cacheDir, { recursive: true }).catch(() => {});
  const cachedPath = join(cacheDir, `nar_${key}.mp3`);

  // ---- 1. HAVE WE ALREADY SAID THIS? No provider call, no charge.
  if (await exists(cachedPath)) {
    const probe = await probeFile(cachedPath);
    if (probe && probe.durationSec > 0) {
      return { ok: true, path: cachedPath, seconds: probe.durationSec, chars: text.length, acu: 0, cached: true, pieces: 1 };
    }
    // A cached file that cannot be read is not a cache hit. Fall through and
    // synthesise rather than hand the renderer a corrupt file.
  }

  // ---- 2. CAN THIS BE PAID FOR? The charge is per 1,000 characters, exactly as
  // the provider bills and exactly as every other voice caller is charged.
  const pieces = splitForSpeech(text);
  const units = pieces.reduce((n, p) => n + billableUnits(p), 0);
  const cost = units * ACTION_COST_ACU.voice;
  const walletId = await walletIdForBrand(input.brandId);
  const debit = await spendAcus(input.spender ?? null, walletId, cost, { agent: "video-studio", kind: "voice" });
  if (!debit.ok) {
    // NOT a failure. The money law: a pass that cannot be paid for does not run
    // and the job WAITS — nothing charged, no attempt counted, a top-up
    // continues it.
    return { ok: false, reason: "insufficient_acus", error: debit.error || "There are not enough ACUs to narrate this scene. Nothing has been charged — top up and the production continues from here.", acu: 0 };
  }
  // WHAT WAS ACTUALLY TAKEN, never the price computed above. A staff caller is
  // exempt and `charged` is 0; refunding `cost` on a later failure would MINT
  // ACUs into a wallet that paid nothing — the same defect `video-jobs.ts`
  // warns about in its own refund path.
  const charged = debit.charged;

  // ---- 3. SAY IT.
  const written: string[] = [];
  for (let i = 0; i < pieces.length; i++) {
    const r = await textToSpeech({
      text: pieces[i],
      voiceId: settings.voiceId || DEFAULT_NARRATION_VOICE || undefined,
      modelId: settings.modelId || DEFAULT_NARRATION_MODEL || undefined,
      speed: settings.speed,
      stability: settings.stability,
    });
    if (!r.ok || !r.audio) {
      // The provider refused or failed. What was charged is given back — a pass
      // that produced nothing is not billable, whichever piece it died on.
      await refundVoice(walletId, charged);
      return { ok: false, reason: "provider", error: r.error || "The voice provider returned no audio.", acu: 0 };
    }
    const part = join(input.outDir, `nar_${key}_${i}.mp3`);
    await writeFile(part, Buffer.from(r.audio));
    written.push(part);
  }

  // ---- 4. JOIN THE PIECES, if there were several.
  let finalPath = written[0];
  if (written.length > 1) {
    const listPath = join(input.outDir, `nar_${key}.txt`);
    await writeFile(listPath, concatListFile(written));
    // MP3 pieces from one provider, one voice and one model share a format, so a
    // stream copy is correct here — there is nothing to normalise between them.
    const joined = join(input.outDir, `nar_${key}_joined.mp3`);
    const out = await renderTo(concatCopyArgs(listPath, joined), joined);
    if (!out.ok) {
      await refundVoice(walletId, charged);
      return { ok: false, reason: "provider", error: `The narration pieces could not be joined: ${out.error}`, acu: 0 };
    }
    finalPath = joined;
  }

  // ---- 5. PROVE IT. Audio that cannot be read back is not narration, and the
  // scene's whole length is about to be computed from its duration.
  const probe = await probeFile(finalPath);
  if (!probe || probe.durationSec <= 0) {
    await refundVoice(walletId, charged);
    return { ok: false, reason: "provider", error: "The narration audio could not be read back, so its length is unknown.", acu: 0 };
  }

  // Keep it for next time, under the content key.
  if (finalPath !== cachedPath) {
    await writeFile(cachedPath, await readFile(finalPath)).catch(() => {});
  }

  return { ok: true, path: finalPath, seconds: probe.durationSec, chars: text.length, acu: charged, cached: false, pieces: pieces.length };
}

/**
 * Give back ACUs for a voice call that produced nothing.
 *
 * Swallows its own failure deliberately: a refund that cannot be written must
 * not turn "the provider failed" into "the request crashed", which would lose
 * the real reason. The wallet's own ledger is the record either way.
 */
async function refundVoice(walletId: string, acu: number): Promise<void> {
  if (!walletId || acu <= 0) return;
  // `creditAcus` is how every other refund in this platform is paid, including
  // the render queue's. The amount is what `spendAcus` reported charging.
  try { await creditAcus(walletId, acu); } catch { /* the error above is what matters */ }
}

/**
 * Narrate a whole storyboard, reporting every outcome.
 *
 * Returns a path per scene that got audio and a note per scene that did not —
 * the director renders those silent rather than stopping, because one scene
 * without a voice is a quieter video and not a failed production.
 */
export async function narrateScenes(input: {
  spender: Spender | null;
  brandId: string;
  scenes: { id: string; narration: string }[];
  outDir: string;
  cacheDir?: string;
  settings?: NarrationSettings;
}): Promise<{
  paths: Record<string, string>;
  seconds: Record<string, number>;
  acu: number;
  cachedCount: number;
  spokenCount: number;
  notes: { sceneId: string; reason: string; error: string }[];
  /** True when the whole pass stopped for want of ACUs. */
  waitingForFunds: boolean;
}> {
  const paths: Record<string, string> = {};
  const seconds: Record<string, number> = {};
  const notes: { sceneId: string; reason: string; error: string }[] = [];
  let acu = 0, cachedCount = 0, spokenCount = 0, waitingForFunds = false;

  for (const scene of input.scenes) {
    if (!scene.narration?.trim()) continue;
    const r = await narrateScene({
      spender: input.spender, brandId: input.brandId, text: scene.narration,
      outDir: input.outDir, cacheDir: input.cacheDir, settings: input.settings,
    });
    if (r.ok) {
      paths[scene.id] = r.path;
      seconds[scene.id] = r.seconds;
      acu += r.acu;
      if (r.cached) cachedCount += 1; else spokenCount += 1;
      continue;
    }
    notes.push({ sceneId: scene.id, reason: r.reason, error: r.error });
    if (r.reason === "insufficient_acus") {
      // STOP ASKING. Every further scene would fail the same way, and each
      // attempt is a wasted round trip that tells the customer nothing new.
      waitingForFunds = true;
      break;
    }
    if (r.reason === "no_key") break; // Likewise: the key will not appear mid-loop.
  }

  return { paths, seconds, acu, cachedCount, spokenCount, notes, waitingForFunds };
}
