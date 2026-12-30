"use client";

// THE VIDEO STUDIO SCREEN.
//
// The engine behind this shipped with no surface at all, which is the same
// mistake Market Listening made for months: a capability nothing can reach is
// not a capability. This is the vertical's last segment — brief, storyboard,
// price, authorisation, production, finished file — and it is deliberately the
// whole flow on one page, because a production that spends money across four
// screens is a production nobody can see the cost of.
//
// THE ONE THING THIS PAGE DOES BEFORE ANYTHING ELSE: it asks the server what
// this deployment can actually render. There is no ffmpeg on Vercel and a
// 60-second ceiling, so on a web deployment the honest answer is that rendering
// happens on the worker container. The Produce button is not shown as a button
// that will fail — the page says what is missing, in the server's own words.
// §43: do not present placeholder buttons as completed features.
//
// THREE MORE THINGS IT DELIBERATELY DOES NOT HAVE:
//
//   • No timeline EDITOR with drag-to-trim. The timeline is real and is shown,
//     but dragging a clip is Phase 3 and nothing here renders it. A drag handle
//     that moved a clip the renderer then ignored would be worse than no handle.
//     Transitions ARE editable (§214) and framing IS keyframed (§220) — each
//     line here was deleted the moment the renderer caught up, because a comment
//     that still disclaims a shipped feature is as misleading as a button that
//     does nothing.
//   • No mode the build cannot produce. Seven of the twelve are listed with the
//     phase they are planned for and cannot be selected — the server refuses
//     them anyway, and a disabled option that explains itself is better than an
//     enabled one that returns an error.
//   • No "estimated savings". The instrument exists; the claim does not.

import { useCallback, useEffect, useState } from "react";
import { PageHeader, HowToUse, StatCard, Pill } from "@/components/ui";
import {
  AlertTriangle, CheckCircle2, Clapperboard, Coins, Film, Loader2,
  PlayCircle, Plus, RefreshCw, Trash2, Wand2,
} from "lucide-react";
import { useActiveBrand } from "@/frontend/brand-context";
import { authedFetch } from "@/frontend/api-client";

// ---------------------------------------------------------------- the shapes
type Capability = {
  canRender: boolean;
  /** Where a production would actually be finished. */
  renderVia?: "local" | "worker" | "none";
  /** Whether pressing Produce leads anywhere — locally OR on a worker. */
  canProduce?: boolean;
  why: string;
  modes: {
    mode: string; available: boolean; phase: string;
    /** What this mode IS. Absent for one that has no shape yet. */
    purpose?: string;
    structured?: boolean;
    minSeconds?: number; maxSeconds?: number; idealSeconds?: number;
    narration?: "required" | "expected" | "optional";
    pacing?: "calm" | "punchy";
    beats?: { name: string; purpose: string }[];
  }[];
  executableMethods: string[];
  prices: { acu: { image: number; llmCall: number; voicePer1000Chars: number; renderPerProcessingMinute: number } };
  narration: { available: boolean; why: string; acuPer1000Chars: number };
  /** Whether generated footage can run at all, and why — read, never assumed. */
  premium?: { available: boolean; why: string };
  presenter?: { available: boolean; why: string };
};

type ShapeResult = {
  ok: boolean; mode: string; purpose: string; seconds: number; scenes: number; summary: string;
  beats: { objective: string; purpose: string; seconds: number }[];
};

type RepurposeResult = {
  sourceSeconds: number;
  cuts: number[];
  scenes: number;
  summary: string;
};

type Budget = {
  estimatedAcu: number; authorisedAcu: number; reservedAcu: number;
  actualAcu: number; savedByReuseAcu: number;
};

type Project = {
  id: string; title: string; mode: string; state: string; brief: string;
  aspect: string; quality: string; fps: number; targetSeconds: number;
  qualityMode: string; premiumAuthorised: boolean; sceneCount: number; captions?: boolean; musicUrl?: string; autoApprove?: boolean;
  revision: number; exportUrls: string[]; error?: string;
  budget: Budget; createdAt: string;
};

type Scene = {
  id: string; order: number; objective: string; narration: string;
  visualPrompt: string; cameraMove?: string; targetSeconds: number;
  actualSeconds?: number; status: string; animationMethod?: string;
  segmentUrl?: string; error?: string;
};

type PlanResult = {
  routing: {
    byMethod: Record<string, number>; premiumShare: number;
    blocked: number; awaitingApproval: number;
    decisions: { sceneId?: string; outcome: string; method: string | null; costAcu: number; why: string }[];
  };
  estimate: { totalAcu: number; totalSeconds: number; acuPerFinishedMinute: number; explanation: string[] };
  fits: { fits: boolean; shortfall: number; message: string };
  spent: string;
};

type NarrationReport = { spoken: number; cached: number; acu: number; notes: { sceneId: string; reason: string; error: string }[] };
type QcFinding = { check: string; severity: string; message: string; measured?: string; expected?: string };
type ProduceResult = {
  status: string; message: string;
  done?: number; remaining?: number; shortfallAcu?: number;
  outputPath?: string; seconds?: number;
  qc?: { pass: boolean; findings: QcFinding[]; summary: string };
  narration?: NarrationReport;
  budget?: Record<string, unknown>;
};

const CAMERA_MOVES = [
  "ken_burns", "zoom_in", "zoom_out", "pan_left", "pan_right",
  "tilt_up", "tilt_down", "dolly_in", "dolly_out", "shake", "cinematic_crop", "hold",
];

// The six the renderer can actually make. Kept in step with TRANSITION_KINDS by
// a test, because a picker offering a seventh is a promise the renderer breaks.
const TRANSITIONS = ["cut", "crossfade", "fade-through-black", "dip-to-white", "wipe", "slide"];

const STATE_TONE: Record<string, "good" | "bad" | "warn" | "info" | "neutral"> = {
  COMPLETED: "good", FAILED: "bad", CANCELLED: "bad",
  PAUSED: "warn", AWAITING_APPROVAL: "warn",
  DRAFT: "neutral", PLANNING: "info", QUEUED: "info",
  GENERATING_ASSETS: "info", GENERATING_AUDIO: "info", ANIMATING: "info",
  RENDERING_SCENES: "info", ASSEMBLING: "info", QUALITY_CHECK: "info",
};

const prettyMode = (m: string) => m.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

/** One blank scene, so "add a scene" never produces an invalid row. */
const blankScene = (order: number) => ({
  order, objective: "", narration: "", visualPrompt: "",
  cameraMove: "ken_burns", cameraMoveWanted: true, motion: "camera",
  // How this scene joins the NEXT one. A cut by default: a transition on every
  // join is the look of a template, and the last scene's is ignored anyway.
  transition: "cut",
  // Framing as a PERCENTAGE of the delivered frame: 100 is the whole picture,
  // 130 is pushed 30% in. Equal values mean no keyframes at all and the camera
  // preset above is used instead — one mechanism per scene, never both.
  fromPct: 100, toPct: 100, ease: "ease-out",
  // Off by default, always. Premium is the only thing in this studio that costs
  // money per second of output, so it is never on because nobody looked.
  premiumWanted: false,
  presenterWanted: false,
  characters: 0, speaks: false, graphics: false, physicalInteraction: false,
  targetSeconds: 4, assetIds: [] as string[],
});

type Draft = ReturnType<typeof blankScene>;

export default function VideoStudioPage() {
  const { activeId: brandId } = useActiveBrand();

  const [cap, setCap] = useState<Capability | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [active, setActive] = useState<Project | null>(null);
  const [scenes, setScenes] = useState<Scene[]>([]);
  const [drafts, setDrafts] = useState<Draft[]>([blankScene(0), blankScene(1), blankScene(2)]);
  const [plan, setPlan] = useState<PlanResult | null>(null);
  const [run, setRun] = useState<ProduceResult | null>(null);

  const [title, setTitle] = useState("");
  const [brief, setBrief] = useState("");
  const [mode, setMode] = useState("marketing_video");
  const [aspect, setAspect] = useState("16:9");
  const [quality, setQuality] = useState("1080p");
  // ON by default, because a marketing video is watched muted in a feed more
  // often than not and captions cost nothing to burn in.
  const [captions, setCaptions] = useState(true);
  // OFF by default, unlike captions: a bed under a corporate explainer that did
  // not ask for one is a defect, and the platform ships no track to default to.
  const [musicUrl, setMusicUrl] = useState("");
  const [repurposed, setRepurposed] = useState<RepurposeResult | null>(null);
  const [shaped, setShaped] = useState<ShapeResult | null>(null);
  const [musicName, setMusicName] = useState("");
  const [authoriseAcu, setAuthoriseAcu] = useState("");

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");

  const call = useCallback(async (action: string, extra: Record<string, unknown> = {}) => {
    const res = await authedFetch("/api/video/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, brandId, ...extra }),
    });
    const body: unknown = await res.json().catch(() => ({}));
    const data = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    // A 202 is a HAND-OFF, not a failure: more scenes to render. A 402 is the
    // production waiting for budget, which is also not an error. Treating every
    // non-200 as broken is how "it is still working" becomes "it crashed".
    if (!res.ok && res.status !== 202 && res.status !== 402) {
      throw new Error(typeof data.error === "string" ? data.error : `Request failed (${res.status}).`);
    }
    return data;
  }, [brandId]);

  const refreshList = useCallback(async () => {
    const d = await call("list");
    setProjects(Array.isArray(d.projects) ? (d.projects as Project[]) : []);
  }, [call]);

  const openProject = useCallback(async (projectId: string) => {
    const d = await call("get", { projectId });
    setActive((d.project as Project) || null);
    setScenes(Array.isArray(d.scenes) ? (d.scenes as Scene[]) : []);
    setPlan(null);
    setRun(null);
  }, [call]);

  // Capability first, projects second. The order matters: what this page is
  // allowed to offer depends on the answer.
  useEffect(() => {
    if (!brandId) return;
    let cancelled = false;
    (async () => {
      try {
        const c = await call("capability");
        if (!cancelled) setCap(c as unknown as Capability);
        await refreshList();
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    })();
    return () => { cancelled = true; };
  }, [brandId, call, refreshList]);

  const guard = async (key: string, fn: () => Promise<void>) => {
    setBusy(key); setError("");
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };

  // Uploaded through the EXISTING brand-assets route, which already
  // authenticates the brand, caps the size and hosts the result. No second
  // upload path — the studio spec forbids a duplicate asset system.
  const uploadMusic = (file: File) => guard("music", async () => {
    if (file.size > 8 * 1024 * 1024) throw new Error("A music track has to be under 8 MB. Trim it or export at a lower bitrate.");
    const dataUrl = await new Promise<string>((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result));
      r.onerror = () => rej(new Error("That file could not be read."));
      r.readAsDataURL(file);
    });
    const res = await authedFetch("/api/brand-assets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brandId, assetType: "music", dataUrl, fileName: file.name }),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(String(body.error || "That track could not be uploaded."));
    const hosted = typeof body.hostedUrl === "string" ? body.hostedUrl : "";
    if (!hosted) throw new Error("The track uploaded but storage is not configured, so there is no hosted URL to use.");
    setMusicUrl(hosted);
    setMusicName(file.name);
  });

  const createProduction = () => guard("create", async () => {
    const d = await call("create", {
      title, brief, mode, aspect, quality, fps: 30,
      qualityMode: "economy", targetSeconds: 45, captions,
      musicUrl: musicUrl || undefined,
    });
    const p = d.project as Project;
    await refreshList();
    await openProject(p.id);
    setTitle(""); setBrief(""); setMusicUrl(""); setMusicName("");
  });

  // THE PANEL THAT WAS MISSING. The `settings` action has accepted a title,
  // captions and a music bed all along and THIS PAGE NEVER CALLED IT — nine
  // actions wired and not that one — so a production, once created, was frozen:
  // a customer who wanted captions off, or wanted to add their track afterwards,
  // had to delete the production and start again. Having just spent four
  // sections on capabilities the product could not reach, leaving two of them
  // reachable only at the moment of creation would have been the same defect in
  // my own work.
  const saveSettings = (patch: Record<string, unknown>) => guard("settings", async () => {
    if (!active) return;
    await call("settings", { projectId: active.id, ...patch });
    await refreshList();
    await openProject(active.id);
  });

  const uploadMusicFor = (file: File) => guard("settings", async () => {
    if (!active) return;
    if (file.size > 8 * 1024 * 1024) throw new Error("A music track has to be under 8 MB. Trim it or export at a lower bitrate.");
    const dataUrl = await new Promise<string>((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result));
      r.onerror = () => rej(new Error("That file could not be read."));
      r.readAsDataURL(file);
    });
    const res = await authedFetch("/api/brand-assets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brandId, assetType: "music", dataUrl, fileName: file.name }),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(String(body.error || "That track could not be uploaded."));
    const hosted = typeof body.hostedUrl === "string" ? body.hostedUrl : "";
    if (!hosted) throw new Error("The track uploaded but storage is not configured, so there is no hosted URL to use.");
    await call("settings", { projectId: active.id, musicUrl: hosted });
    await refreshList();
    await openProject(active.id);
  });

  // ---- THE REPURPOSE PASS. Upload the customer's own video, find its shot
  //      changes, and write a storyboard from them. The cuts are measured with
  //      ffmpeg and nothing else: no AI, no provider, no charge beyond CPU.
  const repurpose = (file: File) => guard("repurpose", async () => {
    if (!active) return;
    if (file.size > 24 * 1024 * 1024) {
      throw new Error("That video is over 24 MB. Trim it or export it smaller — a longer source needs the upload path on the render host.");
    }
    const dataUrl = await new Promise<string>((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result));
      r.onerror = () => rej(new Error("That file could not be read."));
      r.readAsDataURL(file);
    });
    const up = await authedFetch("/api/brand-assets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brandId, assetType: "source-video", dataUrl, fileName: file.name }),
    });
    const upBody = (await up.json().catch(() => ({}))) as Record<string, unknown>;
    if (!up.ok) throw new Error(String(upBody.error || "That video could not be uploaded."));
    const hosted = typeof upBody.hostedUrl === "string" ? upBody.hostedUrl : "";
    if (!hosted) throw new Error("The video uploaded but storage is not configured, so there is no hosted URL to re-cut from.");

    const found = (await call("repurpose", { projectId: active.id, sourceUrl: hosted })) as unknown as RepurposeResult;
    setRepurposed(found);
    await openProject(active.id);
  });

  // Start from the mode's own structure. The beats come from the server, which
  // owns the shape — the page does not keep a second copy of what an advert is.
  const startFromShape = (replace: boolean) => guard("shape", async () => {
    if (!active) return;
    const r = await call("shape", { projectId: active.id, targetSeconds: active.targetSeconds, replace });
    setShaped(r as ShapeResult);
    await openProject(active.id);
  });

  const saveStoryboard = () => guard("storyboard", async () => {
    if (!active) return;
    const usable = drafts.filter((d) => d.narration.trim() || d.objective.trim());
    if (!usable.length) throw new Error("A storyboard needs at least one scene with something in it.");
    // THE PERCENTAGES BECOME KEYFRAMES HERE, and nowhere else. The two numbers
    // are the control a person can actually use; `keyframes` is what the schema,
    // the store and the renderer all speak. Equal values send NO keyframes, so
    // the scene falls back to its camera-move preset rather than being pinned
    // still by a curve that goes nowhere.
    const fps = active.fps || 30;
    await call("storyboard", {
      projectId: active.id,
      scenes: usable.map((d, i) => {
        const from = Math.min(400, Math.max(100, Number(d.fromPct) || 100));
        const to = Math.min(400, Math.max(100, Number(d.toPct) || 100));
        const last = Math.max(1, Math.round((Number(d.targetSeconds) || 4) * fps) - 1);
        const keyframes = from === to ? undefined : [
          { frame: 0, property: "scale", value: from / 100 },
          { frame: last, property: "scale", value: to / 100, ease: d.ease },
        ];
        return { ...d, order: i, keyframes };
      }),
    });
    await openProject(active.id);
  });

  const planProduction = () => guard("plan", async () => {
    if (!active) return;
    setPlan((await call("plan", { projectId: active.id })) as unknown as PlanResult);
  });

  const authorise = () => guard("authorise", async () => {
    if (!active) return;
    const acu = Math.round(Number(authoriseAcu));
    if (!Number.isFinite(acu) || acu < 0) throw new Error("Type the number of ACUs this production may spend.");
    await call("authorise", { projectId: active.id, acu });
    await openProject(active.id);
  });

  const produce = () => guard("produce", async () => {
    if (!active) return;
    const d = await call("produce", { projectId: active.id, maxScenes: 8 });
    // A 202 with status "queued" is what a worker deployment returns: the
    // production is on the render queue, not finished and not failed. The page
    // has to be able to say that, or a customer whose video is being made is
    // shown nothing and assumes it broke.
    setRun(d as unknown as ProduceResult);
    await openProject(active.id);
  });

  const removeProduction = (projectId: string) => guard(`del_${projectId}`, async () => {
    await call("delete", { projectId });
    if (active?.id === projectId) { setActive(null); setScenes([]); }
    await refreshList();
  });

  if (!brandId) {
    return (
      <div className="p-6">
        <PageHeader kicker="Video" title="Video Studio" subtitle="Pick a brand to start a production." />
      </div>
    );
  }

  // THE THREE-WAY ANSWER, not the two-way one. A serverless web node has no
  // ffmpeg and never will; with a render worker connected the production still
  // finishes, just not here. Reading `canRender` alone told a customer their
  // video was impossible when it was merely elsewhere.
  const canProduce = Boolean(cap?.canProduce ?? cap?.canRender);
  const rendersOnWorker = cap?.renderVia === "worker";
  const buildable = cap?.modes.filter((m) => m.available) ?? [];
  const chosenShape = cap?.modes.find((m) => m.mode === mode);
  const activeShape = active ? cap?.modes.find((m) => m.mode === active.mode) : undefined;
  const planned = cap?.modes.filter((m) => !m.available) ?? [];

  return (
    <div className="p-6">
      <PageHeader
        kicker="Video"
        title="Video Studio"
        subtitle="A production is a thing you keep: a brief, a storyboard, a price you see before you pay it, and a file at the end. It renders scene by scene, so a long video is finished by continuing rather than by one long wait."
        actions={
          <button type="button" onClick={() => guard("refresh", refreshList)} className="btn-ghost inline-flex items-center gap-2 text-sm" disabled={busy === "refresh"}>
            {busy === "refresh" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} Refresh
          </button>
        }
      />

      <HowToUse
        does="Turn a brief into a finished MP4, with the cost shown before anything is spent."
        steps={[
          "Write the brief and start a production.",
          "Write the storyboard — one line of narration per scene.",
          "Press Plan: it prices the whole thing and spends nothing. Then authorise, then produce.",
        ]}
        connector={cap?.narration.why || "A voice key gives real narration. Without one, scene length is estimated from the words rather than measured from the audio."}
      />

      {/* THE CAPABILITY STRIP — the first thing on the page, because it decides
          what the rest of the page is allowed to offer. */}
      {cap && (
        <div className={`mb-6 rounded-xl border p-4 ${canProduce ? "border-emerald-500/25 bg-emerald-500/[0.04]" : "border-amber-500/30 bg-amber-500/[0.05]"}`}>
          <div className="flex flex-wrap items-start gap-3">
            {canProduce ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" /> : <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />}
            <div className="min-w-0">
              <p className="text-xs font-semibold text-white">
                {rendersOnWorker
                  ? "Productions are finished on your render worker."
                  : canProduce
                    ? "This deployment can render video."
                    : "This deployment cannot render video here."}
              </p>
              <p className="mt-1 text-[11px] text-slate-400">{cap.why}</p>
              <p className={`mt-1.5 text-[11px] ${cap.narration.available ? "text-emerald-300/80" : "text-amber-300/80"}`}>
                {cap.narration.why}
              </p>
              <p className="mt-1.5 text-[11px] text-slate-500">
                Rendering methods available: {cap.executableMethods.join(", ")}. Image {cap.prices.acu.image} ACU · narration {cap.prices.acu.voicePer1000Chars} ACU per 1,000 characters · rendering {cap.prices.acu.renderPerProcessingMinute} ACU per processing minute.
              </p>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="mb-6 flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/[0.05] p-4 text-xs text-rose-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {error}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[320px_1fr]">
        {/* ------------------------------------------------ left: productions */}
        <div className="space-y-4">
          <div className="card p-4">
            <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-white"><Plus className="h-4 w-4 text-emerald-400" /> New production</h2>
            <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-slate-500" htmlFor="vs-title">Title</label>
            <input id="vs-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Founder explainer" className="input mb-3 w-full text-sm" />

            <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-slate-500" htmlFor="vs-brief">What is this video for?</label>
            <textarea id="vs-brief" value={brief} onChange={(e) => setBrief(e.target.value)} rows={3} placeholder="Explain to a founder why this replaces five hours of manual outreach a week." className="input mb-3 w-full text-sm" />

            <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-slate-500" htmlFor="vs-mode">Kind of video</label>
            <select id="vs-mode" value={mode} onChange={(e) => setMode(e.target.value)} className="input mb-1 w-full text-sm">
              {buildable.map((m) => <option key={m.mode} value={m.mode}>{prettyMode(m.mode)}</option>)}
            </select>
            {chosenShape?.purpose ? (
              <p className="mb-1 text-[11px] text-slate-600 dark:text-slate-300">{chosenShape.purpose}</p>
            ) : null}
            {chosenShape?.structured && chosenShape.beats?.length ? (
              <p className="mb-3 text-[11px] text-slate-500 dark:text-slate-400">
                {chosenShape.beats.length} beats, {chosenShape.minSeconds}–{chosenShape.maxSeconds}s
                {chosenShape.narration === "required" ? ", narration needed" : ""}
                {chosenShape.pacing === "punchy" ? ", paced tight" : ""}
                {" — "}{chosenShape.beats.map((b) => b.name).join(" · ")}.
              </p>
            ) : null}
            {planned.length > 0 && (
              <p className="mb-3 text-[11px] text-slate-500">
                Not yet available: {planned.map((m) => `${prettyMode(m.mode)} (${m.phase})`).join(", ")}.
              </p>
            )}

            <div className="mb-3 grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-slate-500" htmlFor="vs-aspect">Shape</label>
                <select id="vs-aspect" value={aspect} onChange={(e) => setAspect(e.target.value)} className="input w-full text-sm">
                  {["16:9", "9:16", "1:1", "4:5", "21:9"].map((a) => <option key={a} value={a}>{a}</option>)}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-slate-500" htmlFor="vs-quality">Size</label>
                <select id="vs-quality" value={quality} onChange={(e) => setQuality(e.target.value)} className="input w-full text-sm">
                  {["720p", "1080p", "1440p", "2160p"].map((q) => <option key={q} value={q}>{q}</option>)}
                </select>
              </div>
            </div>

            <label className="mt-3 flex items-start gap-2 text-xs text-slate-600 dark:text-slate-300">
              <input
                type="checkbox"
                checked={captions}
                onChange={(e) => setCaptions(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
              />
              <span>
                <span className="font-semibold">Burn in captions</span>
                <span className="block text-[11px] text-slate-500 dark:text-slate-400">
                  The narration is written into the picture, so the words are read even with the sound off. No extra cost.
                </span>
              </span>
            </label>

            <div className="mt-3">
              <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-slate-500" htmlFor="vs-music">
                Music bed <span className="font-normal normal-case tracking-normal text-slate-400">— your own licensed track, optional</span>
              </label>
              <input
                id="vs-music"
                type="file"
                accept="audio/mpeg,audio/mp4,audio/aac,audio/wav,audio/ogg,.mp3,.m4a,.wav,.ogg"
                disabled={busy === "music"}
                onChange={(e) => { const f = e.target.files?.[0]; if (f) void uploadMusic(f); }}
                className="block w-full text-xs text-slate-600 file:mr-3 file:rounded-md file:border-0 file:bg-slate-100 file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-slate-700 hover:file:bg-slate-200 dark:text-slate-300 dark:file:bg-slate-700 dark:file:text-slate-100"
              />
              <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                {busy === "music"
                  ? "Uploading…"
                  : musicName
                    ? `${musicName} will sit under the voice and duck when anyone speaks.`
                    : "Leave empty for no music. We host your track; we never supply one, because we have no licence to pass music on."}
              </p>
            </div>

            <button type="button" onClick={createProduction} disabled={busy === "create" || !brief.trim()} className="btn-primary inline-flex w-full items-center justify-center gap-2 text-sm disabled:opacity-40">
              {busy === "create" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Clapperboard className="h-4 w-4" />} Start production
            </button>
          </div>

          <div className="card p-4">
            <h2 className="mb-3 text-sm font-semibold text-white">Your productions</h2>
            {projects.length === 0 ? (
              <p className="text-xs text-slate-500">Nothing yet. The first one starts above.</p>
            ) : (
              <ul className="space-y-2">
                {projects.map((p) => (
                  <li key={p.id}>
                    <div className={`flex items-start gap-2 rounded-lg border p-2.5 ${active?.id === p.id ? "border-emerald-500/40 bg-emerald-500/[0.05]" : "border-white/[0.06]"}`}>
                      <button type="button" onClick={() => guard(`open_${p.id}`, () => openProject(p.id))} className="min-w-0 flex-1 text-left">
                        <p className="truncate text-xs font-semibold text-white">{p.title}</p>
                        <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-500">
                          <Pill tone={STATE_TONE[p.state] || "neutral"}>{p.state.replace(/_/g, " ")}</Pill>
                          <span>{p.sceneCount} scene{p.sceneCount === 1 ? "" : "s"}</span>
                          <span>· {p.aspect} {p.quality}</span>
                        </p>
                      </button>
                      <button type="button" onClick={() => removeProduction(p.id)} disabled={busy === `del_${p.id}`} aria-label={`Delete ${p.title}`} className="btn-ghost p-1.5 text-slate-500 hover:text-rose-400">
                        {busy === `del_${p.id}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* ----------------------------------------------- right: the production */}
        <div className="space-y-6">
          {!active ? (
            <div className="card flex min-h-[220px] items-center justify-center p-6 text-center">
              <p className="max-w-sm text-sm text-slate-500">Start a production on the left, or open one, and its storyboard, price and finished file appear here.</p>
            </div>
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-4">
                <StatCard label="State" value={active.state.replace(/_/g, " ")} tone={active.state === "COMPLETED" ? "good" : active.state === "FAILED" ? "bad" : "neutral"} />
                <StatCard label="Scenes" value={String(active.sceneCount)} sub={`${active.aspect} · ${active.quality} · ${active.fps}fps`} />
                <StatCard label="Authorised" value={`${active.budget.authorisedAcu} ACU`} sub={`${active.budget.actualAcu} spent · ${active.budget.reservedAcu} held`} tone={active.budget.authorisedAcu > 0 ? "neutral" : "warn"} />
                {/* READ, NOT ASSUMED. §219 replaced "Off · nothing is billed per
                    second" — true, and reading as though the customer merely had
                    not switched it on — with a flat "Not available yet". That was
                    honest for one section: §221 joined the studio to the video
                    gateway that had been in the codebase all along, so whether
                    premium can run is now a real capability and this card reports
                    it. Hardcoding either answer would be wrong again. */}
                <StatCard
                  label="Premium footage"
                  value={cap?.premium?.available === false ? "Not available yet" : active.premiumAuthorised ? "Authorised" : "Off"}
                  sub={cap?.premium?.available === false
                    ? cap.premium.why
                    : active.premiumAuthorised
                      ? "Generated footage is billed per second of output."
                      : "Every scene is rendered locally and nothing is billed per second."}
                  tone={cap?.premium?.available === false ? "neutral" : active.premiumAuthorised ? "warn" : "good"}
                />
              </div>

              {activeShape?.structured ? (
                <div className="mb-4 rounded-xl border border-slate-200/60 p-4 dark:border-slate-700/60">
                  <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    The {prettyMode(active.mode).toLowerCase()} structure
                  </h3>
                  <p className="mb-3 text-[11px] text-slate-500 dark:text-slate-400">
                    {activeShape.purpose} Start from its beats and you get a scene per beat, each with what it is
                    for and how long it runs — the words are yours to write.
                  </p>
                  <ol className="mb-3 space-y-1">
                    {(activeShape.beats ?? []).map((b, i) => (
                      <li key={b.name} className="text-[11px] text-slate-600 dark:text-slate-300">
                        <span className="font-semibold">{i + 1}. {b.name}</span>
                        <span className="text-slate-500 dark:text-slate-400"> — {b.purpose}</span>
                      </li>
                    ))}
                  </ol>
                  <button
                    type="button"
                    onClick={() => startFromShape(scenes.some((sc) => sc.narration.trim() || sc.visualPrompt.trim()))}
                    disabled={busy === "shape"}
                    className="btn-secondary inline-flex items-center gap-2 text-xs disabled:opacity-40"
                  >
                    {busy === "shape" ? "Laying out the beats…" : "Start from this structure"}
                  </button>
                  {shaped ? (
                    <p className="mt-2 text-[11px] text-slate-500 dark:text-slate-400">{shaped.summary}</p>
                  ) : null}
                </div>
              ) : null}

              {active.mode === "repurpose_video" ? (
                <div className="rounded-xl border border-slate-200/60 p-4 dark:border-slate-700/60">
                  <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-500">Your own video, re-cut</h3>
                  <p className="mb-3 text-[11px] text-slate-500 dark:text-slate-400">
                    Upload it and we find its shot changes, then turn each shot into a scene you can caption, reorder and re-brand.
                    The shots are measured, not guessed, and finding them costs nothing.
                  </p>
                  <input
                    type="file"
                    accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov"
                    disabled={busy === "repurpose"}
                    onChange={(e) => { const f = e.target.files?.[0]; if (f) void repurpose(f); }}
                    className="block w-full text-xs text-slate-600 file:mr-3 file:rounded-md file:border-0 file:bg-slate-100 file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-slate-700 hover:file:bg-slate-200 dark:text-slate-300 dark:file:bg-slate-700 dark:file:text-slate-100"
                  />
                  {busy === "repurpose" ? (
                    <p className="mt-2 text-[11px] text-slate-500">Reading the video and measuring its shots…</p>
                  ) : null}
                  {repurposed ? (
                    <p className="mt-2 text-xs font-semibold text-emerald-600 dark:text-emerald-400">{repurposed.summary}</p>
                  ) : null}
                </div>
              ) : null}

              <div className="rounded-xl border border-slate-200/60 p-4 dark:border-slate-700/60">
                <h3 className="mb-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">How this production is finished</h3>
                <label className="flex items-start gap-2 text-xs text-slate-600 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={active.captions !== false}
                    disabled={busy === "settings"}
                    onChange={(e) => void saveSettings({ captions: e.target.checked })}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                  />
                  <span>
                    <span className="font-semibold">Burn in captions</span>
                    <span className="block text-[11px] text-slate-500 dark:text-slate-400">
                      The narration is written into the picture, so the words are read with the sound off. No extra cost.
                    </span>
                  </span>
                </label>

                <div className="mt-3">
                  <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-slate-500">Music bed</span>
                  {active.musicUrl ? (
                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                      <span>A track is set — it sits under the voice and ducks when anyone speaks.</span>
                      <button
                        type="button"
                        disabled={busy === "settings"}
                        onClick={() => void saveSettings({ musicUrl: "" })}
                        className="rounded-md border border-slate-300 px-2 py-1 text-[11px] font-semibold hover:bg-slate-100 disabled:opacity-40 dark:border-slate-600 dark:hover:bg-slate-700"
                      >
                        Remove
                      </button>
                    </div>
                  ) : (
                    <input
                      type="file"
                      accept="audio/mpeg,audio/mp4,audio/aac,audio/wav,audio/ogg,.mp3,.m4a,.wav,.ogg"
                      disabled={busy === "settings"}
                      onChange={(e) => { const f = e.target.files?.[0]; if (f) void uploadMusicFor(f); }}
                      className="block w-full text-xs text-slate-600 file:mr-3 file:rounded-md file:border-0 file:bg-slate-100 file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-slate-700 hover:file:bg-slate-200 dark:text-slate-300 dark:file:bg-slate-700 dark:file:text-slate-100"
                    />
                  )}
                  <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                    Your own licensed track. We host it; we never supply one, because we have no licence to pass music on.
                  </p>
                </div>

                <label className="mt-3 flex items-start gap-2 text-xs text-slate-600 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={active.autoApprove === true}
                    disabled={busy === "settings"}
                    onChange={(e) => void saveSettings({ autoApprove: e.target.checked })}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                  />
                  <span>
                    <span className="font-semibold">Produce as soon as the plan is costed</span>
                    <span className="block text-[11px] text-slate-500 dark:text-slate-400">
                      Off means the production stops after planning and waits for you to authorise the budget.
                    </span>
                  </span>
                </label>
              </div>

              {active.error && (
                <div className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/[0.05] p-4 text-xs text-rose-300">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {active.error}
                </div>
              )}

              {/* ---- the storyboard */}
              <div className="card p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="flex items-center gap-2 text-sm font-semibold text-white"><Film className="h-4 w-4 text-emerald-400" /> Storyboard</h2>
                  <p className="text-[11px] text-slate-500">One line of narration per scene. Scene length is measured from the narration, not guessed.</p>
                </div>

                {scenes.length > 0 ? (
                  <ul className="mb-4 space-y-2">
                    {scenes.map((s, i) => (
                      <li key={s.id} className="rounded-lg border border-white/[0.06] p-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-white/[0.06] text-[10px] font-bold text-slate-300">{i + 1}</span>
                          <p className="text-xs font-semibold text-white">{s.objective || "Untitled scene"}</p>
                          <Pill tone={s.status === "rendered" ? "good" : s.status === "failed" ? "bad" : "neutral"}>{s.status}</Pill>
                          {s.animationMethod && <Pill tone="info">{s.animationMethod.replace(/_/g, " ").toLowerCase()}</Pill>}
                          <span className="text-[10px] text-slate-500">
                            {s.actualSeconds ? `${s.actualSeconds.toFixed(2)}s measured` : `${s.targetSeconds.toFixed(1)}s planned`}
                            {s.cameraMove ? ` · ${s.cameraMove.replace(/_/g, " ")}` : ""}
                          </span>
                        </div>
                        {s.narration && <p className="mt-1.5 text-xs text-slate-400">{s.narration}</p>}
                        {s.error && <p className="mt-1.5 text-[11px] text-rose-400">{s.error}</p>}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mb-4 text-xs text-slate-500">No scenes yet. Write them below and save.</p>
                )}

                <div className="space-y-2">
                  {drafts.map((d, i) => (
                    <div key={i} className="grid gap-2 rounded-lg border border-white/[0.06] p-3 sm:grid-cols-[1fr_2fr_140px]">
                      <input
                        value={d.objective}
                        onChange={(e) => setDrafts((prev) => prev.map((x, j) => (j === i ? { ...x, objective: e.target.value } : x)))}
                        placeholder={`Scene ${i + 1} — what it is for`}
                        aria-label={`Scene ${i + 1} purpose`}
                        className="input w-full text-xs"
                      />
                      <input
                        value={d.narration}
                        onChange={(e) => setDrafts((prev) => prev.map((x, j) => (j === i ? { ...x, narration: e.target.value } : x)))}
                        placeholder="What the voice says in this scene"
                        aria-label={`Scene ${i + 1} narration`}
                        className="input w-full text-xs"
                      />
                      <select
                        value={d.cameraMove}
                        onChange={(e) => setDrafts((prev) => prev.map((x, j) => (j === i ? { ...x, cameraMove: e.target.value } : x)))}
                        aria-label={`Scene ${i + 1} camera move`}
                        className="input w-full text-xs"
                      >
                        {CAMERA_MOVES.map((m) => <option key={m} value={m}>{m.replace(/_/g, " ")}</option>)}
                      </select>
                      <div className="flex items-center gap-1">
                        <label className="sr-only" htmlFor={`kf-from-${i}`}>Scene {i + 1} start framing, percent</label>
                        <input
                          id={`kf-from-${i}`}
                          type="number" min={100} max={400} step={5}
                          value={d.fromPct}
                          onChange={(e) => setDrafts((prev) => prev.map((x, j) => (j === i ? { ...x, fromPct: Number(e.target.value) || 100 } : x)))}
                          className="input w-full text-xs"
                          title="Start framing: 100% is the whole picture, 130% is pushed in."
                        />
                        <span aria-hidden="true" className="text-xs text-slate-400">→</span>
                        <label className="sr-only" htmlFor={`kf-to-${i}`}>Scene {i + 1} end framing, percent</label>
                        <input
                          id={`kf-to-${i}`}
                          type="number" min={100} max={400} step={5}
                          value={d.toPct}
                          onChange={(e) => setDrafts((prev) => prev.map((x, j) => (j === i ? { ...x, toPct: Number(e.target.value) || 100 } : x)))}
                          className="input w-full text-xs"
                          title="End framing. Leave both at 100% to use the camera move above instead."
                        />
                      </div>
                      {cap?.presenter?.available ? (
                        <label className="flex items-center gap-1 text-[11px] text-slate-600 dark:text-slate-300" title="A presenter says this scene's script on camera. Billed per minute of script, and a real person's face needs their consent on record first.">
                          <input
                            type="checkbox"
                            checked={d.presenterWanted === true}
                            onChange={(e) => setDrafts((prev) => prev.map((x, j) => (j === i ? { ...x, presenterWanted: e.target.checked } : x)))}
                            aria-label={`Put a presenter on scene ${i + 1}`}
                            className="h-4 w-4 rounded border-slate-300 text-amber-600 focus:ring-amber-500"
                          />
                          <span>Presenter</span>
                        </label>
                      ) : null}
                      {cap?.premium?.available ? (
                        <label className="flex items-center gap-1 text-[11px] text-slate-600 dark:text-slate-300" title="Generate this one shot as real footage. Billed per second of output.">
                          <input
                            type="checkbox"
                            checked={d.premiumWanted === true}
                            onChange={(e) => setDrafts((prev) => prev.map((x, j) => (j === i ? { ...x, premiumWanted: e.target.checked } : x)))}
                            aria-label={`Generate scene ${i + 1} as real footage`}
                            className="h-4 w-4 rounded border-slate-300 text-amber-600 focus:ring-amber-500"
                          />
                          <span>Generate</span>
                        </label>
                      ) : null}
                      <select
                        value={d.transition}
                        onChange={(e) => setDrafts((prev) => prev.map((x, j) => (j === i ? { ...x, transition: e.target.value } : x)))}
                        aria-label={`How scene ${i + 1} joins the next`}
                        className="input w-full text-xs"
                        disabled={i === drafts.length - 1}
                        title={i === drafts.length - 1 ? "The last scene has nothing to join to." : "How this scene joins the next one."}
                      >
                        {TRANSITIONS.map((t) => (
                          <option key={t} value={t}>{t === "cut" ? "cut to next" : t.replace(/-/g, " ")}</option>
                        ))}
                      </select>
                    </div>
                  ))}
                </div>

                <div className="mt-3 flex flex-wrap gap-2">
                  <button type="button" onClick={() => setDrafts((p) => [...p, blankScene(p.length)])} className="btn-ghost inline-flex items-center gap-2 text-xs">
                    <Plus className="h-3.5 w-3.5" /> Add a scene
                  </button>
                  <button type="button" onClick={saveStoryboard} disabled={busy === "storyboard"} className="btn-primary inline-flex items-center gap-2 text-xs disabled:opacity-40">
                    {busy === "storyboard" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Film className="h-3.5 w-3.5" />} Save storyboard
                  </button>
                </div>
              </div>

              {/* ---- the price, before any money moves */}
              <div className="card p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="flex items-center gap-2 text-sm font-semibold text-white"><Coins className="h-4 w-4 text-emerald-400" /> What it costs</h2>
                  <button type="button" onClick={planProduction} disabled={busy === "plan" || scenes.length === 0} className="btn-ghost inline-flex items-center gap-2 text-xs disabled:opacity-40">
                    {busy === "plan" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Wand2 className="h-3.5 w-3.5" />} Plan this production
                  </button>
                </div>

                {!plan ? (
                  <p className="text-xs text-slate-500">Press Plan. It works out how every scene will be rendered and what the whole thing costs, and spends nothing doing it.</p>
                ) : (
                  <>
                    <div className="mb-3 grid gap-3 sm:grid-cols-3">
                      <StatCard label="Whole production" value={`${plan.estimate.totalAcu} ACU`} sub={`${plan.estimate.totalSeconds.toFixed(1)}s of video`} />
                      <StatCard label="Per finished minute" value={`${plan.estimate.acuPerFinishedMinute} ACU`} />
                      <StatCard label="Premium footage" value={`${(plan.routing.premiumShare * 100).toFixed(0)}%`} sub="Measured from the plan, not assumed" tone={plan.routing.premiumShare > 0 ? "warn" : "good"} />
                    </div>

                    <ul className="mb-3 space-y-1">
                      {plan.estimate.explanation.map((line, i) => (
                        <li key={i} className="text-[11px] text-slate-400">· {line}</li>
                      ))}
                    </ul>

                    <p className="mb-3 text-[11px] text-emerald-300/80">{plan.spent}</p>

                    {plan.routing.awaitingApproval > 0 && (
                      <p className="mb-3 text-[11px] text-amber-300">{plan.routing.awaitingApproval} scene(s) need a decision before they can be made — see the reasons below.</p>
                    )}
                    {plan.routing.decisions.filter((d) => d.outcome !== "routed").slice(0, 4).map((d, i) => (
                      <p key={i} className="mb-1 text-[11px] text-amber-300/80">· {d.why}</p>
                    ))}

                    <div className={`mt-3 rounded-lg border p-3 text-[11px] ${plan.fits.fits ? "border-emerald-500/25 text-emerald-300" : "border-amber-500/30 text-amber-300"}`}>
                      {plan.fits.message}
                    </div>
                  </>
                )}
              </div>

              {/* ---- authorise, then produce */}
              <div className="card p-4">
                <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-white"><PlayCircle className="h-4 w-4 text-emerald-400" /> Authorise and produce</h2>

                <div className="mb-4 flex flex-wrap items-end gap-2">
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-slate-500" htmlFor="vs-acu">This production may spend (ACU)</label>
                    <input id="vs-acu" value={authoriseAcu} onChange={(e) => setAuthoriseAcu(e.target.value)} inputMode="numeric" placeholder={plan ? String(plan.estimate.totalAcu) : "0"} className="input w-40 text-sm" />
                  </div>
                  <button type="button" onClick={authorise} disabled={busy === "authorise"} className="btn-ghost inline-flex items-center gap-2 text-xs disabled:opacity-40">
                    {busy === "authorise" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Coins className="h-3.5 w-3.5" />} Set the ceiling
                  </button>
                </div>
                <p className="mb-4 text-[11px] text-slate-500">
                  Nothing is charged until a scene actually renders, and never past this ceiling. With nothing authorised the production simply waits.
                </p>

                {canProduce ? (
                  <button type="button" onClick={produce} disabled={busy === "produce" || scenes.length === 0 || active.budget.authorisedAcu === 0} className="btn-primary inline-flex items-center gap-2 text-sm disabled:opacity-40">
                    {busy === "produce" ? <Loader2 className="h-4 w-4 animate-spin" /> : <PlayCircle className="h-4 w-4" />}
                    {active.state === "COMPLETED" ? "Produce again" : scenes.some((s) => s.status === "rendered") ? "Continue producing" : "Produce"}
                  </button>
                ) : (
                  // NOT a disabled button with a tooltip. The reason is the control.
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/[0.05] p-3 text-[11px] text-amber-300">
                    Producing is not possible from this deployment: {cap?.why} The storyboard, the plan and the price above are all real and are saved — the render runs where the renderer is.
                  </div>
                )}

                {run && (
                  <div className="mt-4 rounded-lg border border-white/[0.06] p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      {/* A QUEUED PRODUCTION IS NOT A FAILURE. This mapping fell
                          through to "bad" for any status it did not name, so a
                          video successfully handed to the render worker was shown
                          to the customer in red — a false statement about their
                          video, of exactly the kind this screen exists to avoid. */}
                      <Pill tone={
                        run.status === "completed" ? "good"
                          : run.status === "rendered_scenes" || run.status === "queued" ? "info"
                          : run.status === "paused_for_funds" ? "warn"
                          : "bad"
                      }>
                        {run.status.replace(/_/g, " ")}
                      </Pill>
                      {typeof run.seconds === "number" && <span className="text-[11px] text-slate-400">{run.seconds.toFixed(2)}s of video</span>}
                    </div>
                    <p className="mt-2 text-xs text-slate-300">{run.message}</p>

                    {run.narration && (
                      <div className="mt-3 border-t border-white/[0.06] pt-3">
                        <p className="text-[11px] font-semibold text-white">
                          Narration: {run.narration.spoken} spoken, {run.narration.cached} reused, {run.narration.acu} ACU.
                        </p>
                        {run.narration.cached > 0 && (
                          <p className="mt-1 text-[11px] text-emerald-300/80">Reused narration cost nothing — the same sentence in the same voice is the same audio.</p>
                        )}
                        {run.narration.notes.map((nt, i) => (
                          <p key={i} className="mt-1 text-[11px] text-amber-300/80">· {nt.error}</p>
                        ))}
                      </div>
                    )}

                    {run.qc && (
                      <div className="mt-3 border-t border-white/[0.06] pt-3">
                        <p className="text-[11px] font-semibold text-white">Quality check: {run.qc.summary}</p>
                        {run.qc.findings.map((f, i) => (
                          <p key={i} className={`mt-1 text-[11px] ${f.severity === "fail" ? "text-rose-400" : f.severity === "warn" ? "text-amber-300/80" : "text-slate-500"}`}>
                            · {f.message}{f.measured ? ` (measured ${f.measured}${f.expected ? `, expected ${f.expected}` : ""})` : ""}
                          </p>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {active.exportUrls.length > 0 && (
                  <p className="mt-3 text-[11px] text-emerald-300/80">
                    Finished file: <span className="font-mono">{active.exportUrls[active.exportUrls.length - 1].split("/").pop()}</span>
                  </p>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
