// Layer guard: backend modules must never reach the client bundle.
if (typeof window !== "undefined") {
  throw new Error("MarketWar OS layer violation: a backend module was imported in the browser");
}

// Are we actually safe to be public?
//
// /api/health/live already answers "which capabilities are wired", one variable
// at a time, and that list is genuinely useful. It cannot answer the question
// that matters the morning of a launch, because every dangerous state in this
// platform is a COMBINATION — each half looks fine on its own:
//
//   • A live Stripe key is good. No webhook secret is survivable. Together they
//     take a customer's £199 and credit them nothing: charged, and served
//     nothing, with no error anywhere for either side to see.
//   • Firebase Admin configured is good. No encryption key is survivable in
//     demo. Together, every PII write is refused fail-closed — correct, and
//     completely silent, because the callers are fire-and-forget. The customer's
//     agent history simply never exists.
//   • A test Stripe key is right for a rehearsal and wrong for a launch, and
//     nothing distinguishes those two situations except intent.
//
// So this reports CONSEQUENCES, not variables: what breaks, for whom, and what
// to set. A blocker means a real person gets hurt — money taken with nothing
// delivered, data lost, a promise in the Terms that the running code does not
// keep. A warning means something the owner should know before the doors open
// but that harms nobody on its own.
//
// It reads booleans out of process.env and NEVER a value. Nothing here can
// leak a key, and it makes no network calls — /api/health/stripe already probes
// Stripe properly, and a pre-flight that spends money or hangs is not one.

export type Severity = "blocker" | "warning" | "ok";

export type LaunchFinding = {
  id: string;
  severity: Severity;
  title: string;
  /** What actually happens to a real person if this ships as-is. */
  consequence: string;
  /** The exact thing to set or do. */
  fix: string;
};

export type LaunchReport = {
  goPublic: boolean;
  blockers: number;
  warnings: number;
  findings: LaunchFinding[];
  note: string;
};

/** The environment as this process sees it — injectable so the rules are testable. */
export type LaunchEnv = {
  stripeSecretKey: string;
  stripeWebhookSecret: string;
  /**
   * Did the Admin SDK ACTUALLY initialise — not "are the variables present".
   *
   * This was `Boolean(FIREBASE_CLIENT_EMAIL && FIREBASE_PRIVATE_KEY)`, which is
   * a check that passes for a reason unrelated to what it tests. A deployment
   * with all three credentials set and a private key the SDK rejects reported
   * Firebase as configured, raised no finding, and left the owner with a
   * platform where nothing persisted and nobody could stay signed in — while
   * the go-live report said everything about Firebase was fine.
   *
   * Presence is still recorded separately, because the two states need opposite
   * actions: absent means "go and set it", present-but-rejected means "the value
   * you set is wrong", and telling somebody to set a variable they have already
   * set is how a day disappears.
   */
  /**
   * When a real Stripe delivery last VERIFIED against the secret this deployment
   * holds — not whether the variable is set.
   *
   * PRESENT IS NOT CORRECT, and that gap cost this platform its money path. The
   * rule below used to go quiet the moment `STRIPE_WEBHOOK_SECRET` held any
   * string. This account has SEVEN webhook endpoints, each with its own signing
   * secret; the wrong one is present, well-formed, starts `whsec_`, passes every
   * shape check, and fails every delivery. 246 events were sent, nothing landed,
   * and the go-live report said the money path was fine the whole time.
   *
   * Nothing short of a delivery can settle it — Stripe returns a signing secret
   * on create and never on list, so no API call can compare ours against theirs.
   * `null` means nothing has ever verified, which is NOT the same as "broken":
   * a deployment that has taken no payments has nothing to have proved. The rule
   * distinguishes them by whether the key is live.
   */
  stripeWebhookVerifiedAt: string | null;
  firebaseAdminConfigured: boolean;
  /** The credentials exist in the environment, whatever the SDK made of them. */
  firebaseAdminCredsPresent: boolean;
  /** Why the SDK refused them, when it did. */
  firebaseAdminInitError: string;
  fieldEncryptionKey: string;
  platformAdminEmails: string;
  aiKeys: { anthropic: boolean; openai: boolean; gemini: boolean };
  cronSecret: string;
  humanCheckSecret: string;
  aiMonthlyCeilingUsd: string;
  legalEntityName: string;
  legalEntityAddress: string;
  /** "production" | "preview" | "development" | "" */
  vercelEnv: string;
  /** The secret the open/click/unsubscribe tokens are sealed with. */
  emailTrackingSecret: string;
  /** TRUE when this deployment can actually send mail — a pool or SMTP credentials. */
  sendingConfigured: boolean;
};

import { LEGAL_ENTITY } from "@/shared/legal-entity";

export function readLaunchEnv(
  env: NodeJS.ProcessEnv = process.env,
  /**
   * The Admin SDK's real state, when the caller can see it. Optional so this
   * stays a pure function of the environment for every existing caller; when it
   * is omitted the presence of the credentials is the best available answer and
   * is used, exactly as before.
   */
  runtime?: {
    adminConfigured: boolean;
    adminInitError?: string | null;
    /** When a Stripe delivery last verified here. Omitted by callers that cannot read it. */
    stripeWebhookVerifiedAt?: string | null;
  },
  /**
   * WHAT THIS BUILD WILL DISPLAY, as opposed to what the process happens to
   * hold. Defaults to the values `shared/legal-entity.ts` captured, which are
   * the same literal reads the Terms page renders from.
   *
   * A parameter rather than a direct read so the boundary itself is testable:
   * the gate must stay red when the variables are in the ENVIRONMENT and not in
   * the BUILD, which is what a dashboard change without a redeploy looks like —
   * and which used to turn it green while the page still named nobody.
   */
  build: { legalEntityName: string; legalEntityAddress: string } = {
    legalEntityName: LEGAL_ENTITY.name,
    legalEntityAddress: LEGAL_ENTITY.address,
  },
): LaunchEnv {
  const s = (k: string) => (env[k] || "").trim();
  const credsPresent = Boolean(s("FIREBASE_CLIENT_EMAIL") && s("FIREBASE_PRIVATE_KEY"));
  return {
    stripeSecretKey: s("STRIPE_SECRET_KEY"),
    stripeWebhookSecret: s("STRIPE_WEBHOOK_SECRET"),
    stripeWebhookVerifiedAt: runtime?.stripeWebhookVerifiedAt ?? null,
    // Both halves of the Admin credential are needed; one alone configures
    // nothing, and reporting "Firebase is on" from a lone client email would
    // send the owner looking in the wrong place.
    firebaseAdminConfigured: runtime ? runtime.adminConfigured : credsPresent,
    firebaseAdminCredsPresent: credsPresent,
    firebaseAdminInitError: (runtime?.adminInitError || "").trim(),
    fieldEncryptionKey: s("FIELD_ENCRYPTION_MASTER_KEY"),
    platformAdminEmails: s("PLATFORM_ADMIN_EMAILS"),
    aiKeys: { anthropic: Boolean(s("ANTHROPIC_API_KEY")), openai: Boolean(s("OPENAI_API_KEY")), gemini: Boolean(s("GEMINI_API_KEY")) },
    cronSecret: s("CRON_SECRET"),
    humanCheckSecret: s("HUMAN_CHECK_SECRET"),
    aiMonthlyCeilingUsd: s("AI_MONTHLY_CEILING_USD"),
    // FROM THE BUILD, NOT THE REQUEST. `s()` is a computed-key lookup, which
    // Next cannot inline, so this reported whatever the running process held —
    // while `/terms` printed what the BUILD held. Driven on a production server
    // with the values in the environment and absent from the build, this
    // blocker went green while the page still said the trader is not named: a
    // go-live check passing for a reason unrelated to what it tests, on the one
    // finding that exists because of a legal obligation. The comment below
    // records the PREVIOUS version of the same defect, when this read a
    // variable name the page did not use.
    legalEntityName: build.legalEntityName,
    // READ THE NAME THE PAGE READS.
    //
    // This checked NEXT_PUBLIC_LEGAL_ENTITY_REGISTERED_ADDRESS and told the
    // owner to set it, while `components/LegalEntity.tsx` — the thing that
    // actually prints the trader's details — reads NEXT_PUBLIC_REGISTERED_ADDRESS.
    // Following the instruction exactly would have turned this blocker green
    // while the footer still said the trader is not named: a go-live check
    // passing for a reason unrelated to what it tests, on the one finding whose
    // whole point is a legal obligation. The rendered name comes first; the
    // longer spelling is still accepted so anyone who already set it is not
    // punished for having read the old instruction.
    legalEntityAddress: build.legalEntityAddress,
    vercelEnv: s("VERCEL_ENV"),
    // WHAT THE TRACKING TOKENS ARE SEALED WITH, and whether anything is
    // configured to send in the first place. Read together because the finding
    // only exists in the combination — see `tracking-secret-default` below.
    emailTrackingSecret: s("EMAIL_TRACKING_SECRET"),
    sendingConfigured: Boolean(s("MW_SENDING_POOL") || (s("SMTP_HOST") && s("SMTP_USER"))),
  };
}

const isLiveKey = (k: string) => /^(sk|rk)_live/.test(k);
const isTestKey = (k: string) => /^(sk|rk)_test/.test(k);

export function launchReport(env: LaunchEnv): LaunchReport {
  const f: LaunchFinding[] = [];
  const publicLaunch = env.vercelEnv === "production";

  // --- Money ---------------------------------------------------------------

  if (!env.stripeSecretKey) {
    f.push({
      id: "stripe-missing", severity: publicLaunch ? "blocker" : "warning",
      title: "No Stripe key — nothing can be sold",
      consequence: "Choosing a paid plan returns 503 and no subscription is ever created. On a production deployment that is a shop with the till removed: visitors can browse and sign up free, and every attempt to pay fails.",
      fix: "Set STRIPE_SECRET_KEY in Vercel → Settings → Environment Variables (Production), then redeploy.",
    });
  } else if (isTestKey(env.stripeSecretKey) && publicLaunch) {
    f.push({
      id: "stripe-test-in-production", severity: "blocker",
      title: "Stripe is in TEST mode on a production deployment",
      consequence: "Checkout looks completely normal and takes no money. Real customers enter real card details on a page that will never charge them, then get a plan they never paid for — and the first anyone notices is when the bank statement is empty.",
      fix: "Replace STRIPE_SECRET_KEY with the live key (sk_live_…) from Stripe → Developers → API keys, and redeploy.",
    });
  }

  if (env.stripeSecretKey && !env.stripeWebhookSecret) {
    f.push({
      id: "stripe-webhook-missing", severity: "blocker",
      title: "Payments are taken but nothing is credited",
      consequence: "Stripe charges the card, the webhook that credits ACUs and activates the plan is refused (production fails closed on an unsigned event), and the customer is left paid-up with a Free-plan wallet. They have been charged and served nothing, and neither side gets an error.",
      fix: "Stripe → Developers → Webhooks → add endpoint https://marketwaros.com/api/webhooks/stripe → copy its signing secret into STRIPE_WEBHOOK_SECRET, then redeploy.",
    });
  }

  // A SIGNING SECRET THAT IS PRESENT AND WRONG IS THE SAME OUTCOME AS NO SECRET,
  // and until this rule existed the report could not tell them apart.
  //
  // The finding above fires when the variable is EMPTY. It then went silent on
  // any string at all — and this account has SEVEN webhook endpoints, each with
  // its own signing secret. The wrong one is present, starts `whsec_`, is the
  // right length, and fails every delivery with a signature mismatch. 246 events
  // were sent, nothing landed, and the go-live answer was "no blockers".
  //
  // ONLY ON A LIVE KEY, and that distinction is the whole design. A deployment
  // that has never taken a payment has nothing to have proved, so demanding
  // proof from it would be a permanent red light nobody can clear — the kind of
  // check people learn to ignore. A LIVE key means real cards can be charged
  // right now, and on that deployment "no delivery has ever verified" is the
  // difference between a working money path and a customer paying for nothing.
  if (publicLaunch && isLiveKey(env.stripeSecretKey) && env.stripeWebhookSecret && !env.stripeWebhookVerifiedAt) {
    f.push({
      id: "stripe-webhook-never-verified", severity: "blocker",
      title: "The webhook secret is set and has never verified a real delivery",
      consequence: "Present is not correct. This account has several webhook endpoints and each has its own signing secret, so the wrong one passes every shape check and fails every delivery with a signature mismatch — the card is charged, the event is refused at the door, and the customer is left paid-up with a Free-plan wallet. Nothing here has ever recorded a delivery verifying, so on a live key that possibility is open.",
      // THE FIX NO LONGER ENDS IN A CLICK.
      //
      // It used to read "…then use Stripe's 'Send test webhook' on it" — a
      // person, a browser, a button. That is the one instruction this platform
      // has a standing rule against giving: never tell the owner to do by hand
      // what the platform should do for them. When the answer is "go and click",
      // the defect is that nothing is clicking.
      //
      // `npm run drive:commerce` now makes Stripe itself emit a real event and
      // deliver it, then reads back whether it verified — and on a test key it
      // pays a real invoice, so the wallet credit is measured rather than
      // assumed. It refuses to create anything billable on a live key.
      fix: "Run `npm run drive:commerce`. It asks Stripe to emit a real event, waits for Stripe to deliver it here, "
        + "and reports whether the signature verified — which is the single fact that clears this and the one thing no "
        + "amount of checking from inside this process can establish. If it verifies, this blocker is gone "
        + "permanently. If it does not, the run names which of the two causes it is (an address Stripe cannot reach, "
        + "or the wrong signing secret) and what to do about that one. See docs/PROVE-THE-MONEY-PATH.md.",
    });
  }

  // --- Data ----------------------------------------------------------------

  // THE TOKENS ARE ONLY AS OPAQUE AS THE SECRET THAT SEALS THEM.
  //
  // Open, click and unsubscribe tokens no longer carry the recipient's address
  // in cleartext — they are AES-256-GCM sealed. But with EMAIL_TRACKING_SECRET
  // unset the key is derived from CRON_SECRET or, failing that, a default
  // written in this repository, and a token sealed under a published default is
  // opaque to somebody reading a log and not to somebody reading the source.
  //
  // ONLY WHERE MAIL ACTUALLY LEAVES. A deployment with no sending configured
  // mints no tokens and puts no addresses anywhere, so demanding the variable
  // there would be a permanent red light nobody can clear — the kind of check
  // people learn to ignore. A WARNING rather than a blocker: nothing is broken
  // and nobody is charged for nothing, but personal data is less protected in
  // transit than the Terms' encryption claim implies.
  if (env.sendingConfigured && env.emailTrackingSecret.length < 16) {
    f.push({
      id: "tracking-secret-default", severity: "warning",
      title: "Tracking links are sealed with a fallback secret",
      consequence: "This deployment sends mail, so every message carries open, click and unsubscribe links sealed with a key derived from CRON_SECRET or a default published in this repository. The recipient's address is inside that token. It is unreadable to anyone watching logs or proxies, which is the point — but not to anyone who knows the fallback, so the protection is weaker than the per-tenant field encryption applied to the same addresses at rest.",
      fix: "Set EMAIL_TRACKING_SECRET to a long random string (32+ characters) and redeploy. Links already delivered keep working; new ones are sealed with the new key. Rotating it later invalidates outstanding links, so set it before a large send rather than after.",
    });
  }

  if (env.firebaseAdminConfigured && env.fieldEncryptionKey.length < 32) {
    f.push({
      id: "encryption-key-missing", severity: "blocker",
      title: "Personal data cannot be stored, and nothing says so",
      consequence: "Persistence is live, so writes are real, and the encryption layer refuses every PII write rather than store contact details in plaintext against what the Terms promise. That refusal is correct — but the callers are fire-and-forget, so it is completely silent: agent history and audit reports simply never appear, and the first sign is a customer asking where their work went.",
      fix: "Set FIELD_ENCRYPTION_MASTER_KEY to 32+ random characters (openssl rand -hex 32) and redeploy. Choose it once — rotating it makes existing encrypted fields unreadable.",
    });
  }

  if (env.firebaseAdminConfigured && !env.platformAdminEmails) {
    f.push({
      id: "no-admin", severity: "warning",
      title: "Nobody can reach the admin surfaces",
      consequence: "Accounts are enforced and no bootstrap admin is named, so the owner's own sign-in has no role. The billing, economics and invite screens will refuse them from their own platform until a custom claim is set out of band.",
      fix: "Set PLATFORM_ADMIN_EMAILS to the owner's address (comma-separated for more). It only takes effect on an address Firebase has verified.",
    });
  }

  // --- The product itself --------------------------------------------------

  // CREDENTIALS SET AND THE SDK STILL REFUSED THEM.
  //
  // The worst state a dependency can be in, because it looks configured from
  // every angle: the variables are present, the dashboard shows them, and the
  // only symptom is that nothing works. Without Admin there is no persistence
  // and no session — no sign-in, no brand, every dashboard empty, saved work
  // lost — so this is a blocker rather than a warning, and it is deliberately
  // ranked above a missing key, which at least announces itself.
  if (env.firebaseAdminCredsPresent && !env.firebaseAdminConfigured) {
    f.push({
      id: "firebase-admin-rejected", severity: "blocker",
      title: "Firebase credentials are set and the Admin SDK rejected them",
      consequence:
        "Nothing persists and nobody stays signed in. Brands do not load, dashboards are empty, and anything saved is lost on the next request — which is indistinguishable from the whole platform being broken. The variables ARE present, so nothing about the environment looks wrong."
        + (env.firebaseAdminInitError ? ` The SDK's own reason: ${env.firebaseAdminInitError}` : ""),
      fix: "Do NOT set the variables again — they are already there. The value is what is wrong. Open /api/health/live and read `firebaseAdmin`: it gives the exact reason, which variable supplied the credentials, whether the private key is a well-formed PEM, the length of each value as this deployment sees it, and a fingerprint so you can confirm a redeploy actually changed it. The most common cause by far is the private key's newlines: paste the WHOLE service-account JSON into FIREBASE_PRIVATE_KEY, unquoted, and redeploy.",
    });
  }

  const anyAi = env.aiKeys.anthropic || env.aiKeys.openai || env.aiKeys.gemini;
  if (!anyAi) {
    f.push({
      id: "no-ai", severity: "blocker",
      title: "No AI provider — the agents cannot run",
      consequence: "Every generative surface returns the honest failure instead of work. The deterministic engines still calculate, but the thing customers are paying for does not exist on this deployment.",
      fix: "Set at least one of ANTHROPIC_API_KEY, OPENAI_API_KEY or GEMINI_API_KEY. Two or more also buys failover when one provider is slow.",
    });
  } else if ([env.aiKeys.anthropic, env.aiKeys.openai, env.aiKeys.gemini].filter(Boolean).length === 1) {
    f.push({
      id: "single-ai-provider", severity: "warning",
      title: "One AI provider, no failover",
      consequence: "The gateway falls back across providers when one is slow or down. With a single key there is nothing to fall back to, so that provider having a bad afternoon reads to the customer as the product being broken.",
      fix: "Add a second provider key. The gateway uses the cheapest-first order and only reaches the others on failure, so a spare key costs nothing while it is not needed.",
    });
  }

  // --- Scheduled work ------------------------------------------------------

  if (!env.cronSecret) {
    f.push({
      id: "no-cron-secret", severity: "warning",
      title: "Scheduled work is not running",
      consequence: "The nightly autopilot, the daily blog, the weekly trend watch and the AI-visibility sweep all check CRON_SECRET (or a Vercel cron header) before doing anything. Without it they refuse every call, so the recurring value the plans promise quietly never happens.",
      fix: "Set CRON_SECRET to a random string and configure it on the scheduler. Vercel Cron entries in vercel.json are also accepted via their own header.",
    });
  }

  if (!env.humanCheckSecret) {
    f.push({
      id: "no-human-check-secret", severity: "warning",
      title: "Signup challenges break across instances",
      consequence: "Challenges are signed with a per-process key, so a customer served by one serverless instance and answering on another is told their correct answer did not match — and cannot claim the free allowance. It looks like a broken signup, at the worst possible moment.",
      fix: "Set HUMAN_CHECK_SECRET to a random string so every instance signs the same way.",
    });
  }

  // --- The platform's own spend -------------------------------------------

  if (!(Number(env.aiMonthlyCeilingUsd) > 0)) {
    f.push({
      id: "no-spend-ceiling", severity: "warning",
      title: "No ceiling on the platform's own AI spend",
      consequence: "Customer work is covered by their ACUs. Everything else — crons, demo traffic, the owner's testing, a loop that misbehaves at 3am — bills to the owner with nothing stopping it. One quiet month already reached $33 on one provider against no revenue.",
      fix: "Set AI_MONTHLY_CEILING_USD (e.g. 50). It only ever stops UNPAID work; a paying customer's run is exempt and always goes through.",
    });
  }

  // --- Who are we, legally -------------------------------------------------

  if (publicLaunch && !(env.legalEntityName && env.legalEntityAddress)) {
    f.push({
      id: "no-legal-entity", severity: "blocker",
      title: "The trader behind the site is not named",
      consequence: "A UK site selling to the public must identify the trader — legal name, geographic address, company number where one exists — before the customer is bound. The Terms currently say those details are not published here, which is honest but is not compliance, and it is also the first thing a cautious buyer looks for before entering a card.",
      fix: "Set NEXT_PUBLIC_LEGAL_ENTITY_NAME and NEXT_PUBLIC_REGISTERED_ADDRESS (plus NEXT_PUBLIC_COMPANY_NUMBER and NEXT_PUBLIC_VAT_NUMBER if they apply), THEN REDEPLOY — they are baked into the build, so setting them in the dashboard alone changes nothing on the page, and this check will keep saying so until the next deployment. They are the exact names shared/legal-entity.ts reads; any other spelling satisfies nothing.",
    });
  }

  const blockers = f.filter((x) => x.severity === "blocker").length;
  const warnings = f.filter((x) => x.severity === "warning").length;

  return {
    goPublic: blockers === 0,
    blockers, warnings,
    findings: f,
    note: blockers === 0
      ? (warnings === 0
          ? "Nothing found that takes money without delivering, loses data, or breaks a promise the Terms make. Safe to open the doors."
          : `No blockers. ${warnings} thing(s) worth knowing before the doors open — none of them harms a customer on its own.`)
      : `${blockers} blocker(s). Each one means a real person gets charged with nothing delivered, loses data, or is told something the running code does not do. Fix these before going public.`,
  };
}
