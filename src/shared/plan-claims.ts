// WHAT THE PUBLIC PAGES ARE ALLOWED TO SAY ABOUT A PLAN — client-safe, pure data.
//
// In `shared/` rather than in the subscription engine because the pricing pages
// are public and one of them is a CLIENT component, which may not import
// backend code. The layer gate caught that the moment this was wired, and the
// gate is right: a backend module must never reach the browser bundle.

import { AGENT_LIST } from "@/shared/agents";

// ---------------------------------------------------------------------------
// WHAT THE PUBLIC PAGES ARE ALLOWED TO SAY ABOUT A PLAN.
//
// THE DEFECT THIS CLOSES, and it was live on the two most-read pages on the
// site. The landing page and `/choose-plan` each kept their OWN hand-written
// list of selling points for the same eight plans, so they had drifted — and
// one of the places they had drifted to was false:
//
//   • BOTH pages published "White-label included" for the Business plan, while
//     `ADDONS.whiteLabelGbp.business` is 149. A customer reads "included",
//     buys at £399, and is charged £149 a month for the thing they were
//     promised. That is not a stale adjective; it is a mis-sold feature on a
//     pricing page.
//   • The landing page sold "API access + SSO" on Enterprise. There is no SAML
//     or OIDC anywhere in this codebase. Email-and-password and Google
//     sign-in exist; neither is what an enterprise buyer means by SSO, and
//     naming it on a pricing page is the claim that gets tested in procurement.
//   • Meanwhile the Business plan's API package IS genuinely included
//     (`apiPackageGbp.business === 0`) and no page said so. The same drift that
//     over-promises in one row under-sells in another.
//
// SO THE WORD COMES FROM THE NUMBER. `addonClaim` reads the add-on table and
// writes the sentence: zero means "included", a price means "add-on, £N/mo",
// and a plan with no entry gets nothing at all. The copy cannot claim an
// inclusion the billing code does not grant, because the claim is derived from
// the same table that charges.
// ---------------------------------------------------------------------------

export type AddonId = "whiteLabel" | "apiPackage";

const ADDON_LABEL: Record<AddonId, string> = {
  whiteLabel: "White-label",
  apiPackage: "API package",
};

/**
 * THE ADD-ON PRICES, AND THIS IS THEIR HOME.
 *
 * They were in `backend/subscription.ts`, which a public CLIENT page may not
 * import — the layer gate caught it immediately, and it was right to: backend
 * modules must never reach the browser bundle. These are pure data with no
 * server dependency, so they belong here, where both a server page and a client
 * page can read them.
 *
 * `backend/subscription.ts` re-exports them inside `ADDONS`, so every existing
 * importer is unchanged and there is still exactly ONE table — which is the
 * whole point: the sentence a customer reads is derived from the number that
 * bills them.
 */
export const WHITE_LABEL_GBP: Readonly<Record<string, number>> = { scale: 99, business: 149, enterprise: 0 };
/**
 * THE API PACKAGE IS NOT SOLD, AND THIS EMPTY TABLE IS WHY.
 *
 * It was priced at £49/mo on Growth, £99/mo on Scale and included on Business
 * — and there is no public API documented anywhere. `/developers` describes
 * internal architecture (ModelGate, request ids, idempotency keys, ACU
 * reservation): credible engineering, not customer endpoints, authentication or
 * an SDK. There is no `/api/v1` and no customer-facing API keys.
 *
 * So the platform was selling, on its pricing page, a product whose
 * documentation did not exist. Owner's decision (2026-12-04): remove the price
 * until the product does.
 *
 * EMPTY RATHER THAN DELETED, deliberately. `addonClaim` returns "" for a plan
 * with no entry, so every API-package line disappears from every public page
 * from this one table — no page edits, nothing to miss. And when the API
 * genuinely exists, putting the prices back here publishes the claims again, in
 * one line, with the wording still derived from the number.
 *
 * `/developers` keeps its "Request API access" button, which points at
 * `/contact`. That is a conversation rather than a sold product, and it is
 * honest: somebody who needs an API can ask for one.
 */
export const API_PACKAGE_GBP: Readonly<Record<string, number>> = {};

const ADDON_TABLE: Record<AddonId, Readonly<Record<string, number>>> = {
  whiteLabel: WHITE_LABEL_GBP,
  apiPackage: API_PACKAGE_GBP,
};

/**
 * The honest public sentence for one add-on on one plan, or "" when the plan
 * has no entry for it.
 *
 * A price of 0 is the ONLY thing that may be described as included. Anything
 * else is named as an add-on with its price, because a buyer comparing plans is
 * entitled to know which of the words in a feature list cost extra.
 */
export function addonClaim(addon: AddonId, planId: string): string {
  const row = ADDON_TABLE[addon];
  if (!row || !Object.hasOwn(row, planId)) return "";
  const price = Number(row[planId as keyof typeof row]);
  if (!Number.isFinite(price)) return "";
  return price === 0
    ? `${ADDON_LABEL[addon]} included`
    : `${ADDON_LABEL[addon]} — £${price % 1 === 0 ? price : price.toFixed(2)}/mo add-on`;
}

/**
 * The differentiating selling points per plan — ONE list, read by every public
 * page.
 *
 * Deliberately excludes anything derived elsewhere: the price, the limits and
 * the ACU allowance are computed from `PLANS` and the wallet, and the add-ons
 * come from `addonClaim`. What is left here is the genuine editorial claim, and
 * every line of it must be a thing the platform does today.
 */
export const PLAN_HIGHLIGHTS: Record<string, string[]> = {
  free: ["Every module + AI agent to explore", "Business DNA + Marketing Audit", "1 campaign + 1 landing page", "Real output before you pay"],
  starter: ["First-Customer sprint to real sales", "Email from your own domain", "WhatsApp funnel + on-brand content"],
  // The agent count is INTERPOLATED, never typed, and it lives HERE rather than
  // on one page: /choose-plan lost this selling point entirely when the two
  // lists were merged, and a test caught it. A claim removed from a public page
  // is a downgrade whether or not anybody meant it to be.
  growth: [`Full ${AGENT_LIST.length}-agent AI workforce`, "Search Dominance + SEO workbench", "Competitor intel + lead recovery", "Revenue Autopilot + own email sending"],
  scale: ["Approvals + collaboration workflow", "Per-brand wallets + budget control", "OMNIRANK + dedicated sending domains"],
  business: ["ROI + revenue-attribution ledger", "Priority support", "Agency + franchise hierarchy"],
  // "API access + SSO" used to sit here. SSO is gone because it does not exist;
  // Enterprise pricing is negotiated, so the API is named without a figure
  // rather than promised as an inclusion the add-on table does not grant.
  // "API access, scoped to your contract" came out with the price. The
  // instruction was to stop selling the API package until it exists, and an
  // unpriced API line on the enterprise card sells the same undocumented thing
  // — arguably worse, because there is no figure to negotiate against. If it is
  // wanted back as an opener for a bespoke contract, this is the line to
  // restore; nothing else needs touching.
  // NOTHING INVENTED TO FILL THE GAP. Taking the API line out left two claims
  // here, and the first replacement written for the third slot was "Named
  // account team + quarterly reviews" — a service promise with nothing behind
  // it in the code or the contract. That is the exact fault this file exists to
  // prevent, committed while fixing it. Two true claims beat three with a
  // guess in them; the white-label inclusion is real and makes the third line.
  enterprise: ["Controlled wallets + org hierarchy", "Onboarding, training + integrations"],
  corporate: ["Enterprise power at group scale", "Full controlled-wallet governance", "Dedicated onboarding + throughput"],
  global: ["Dedicated infrastructure", "White-glove implementation + bespoke SLAs", "Custom brands, users + channels"],
};

/**
 * Everything a public pricing card should list for a plan, after the price,
 * the limits and the allowance: the add-ons it includes or offers, then the
 * editorial claims.
 */
export function planClaims(planId: string): string[] {
  const addons = (["whiteLabel", "apiPackage"] as AddonId[])
    .map((a) => addonClaim(a, planId))
    .filter(Boolean);
  return [...addons, ...(PLAN_HIGHLIGHTS[planId] ?? [])];
}
