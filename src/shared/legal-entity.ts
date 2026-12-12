// WHO THE CUSTOMER IS CONTRACTING WITH — one source, read the way the page
// reads it.
//
// THE DEFECT THIS CLOSES, measured rather than reasoned about. The Terms page
// renders `NEXT_PUBLIC_LEGAL_ENTITY_NAME` through a module-scope constant, which
// Next bakes into the build. `launch-check.ts` read the same name through a
// helper with a computed key — `s("NEXT_PUBLIC_LEGAL_ENTITY_NAME")` — which is a
// RUNTIME lookup that Next cannot inline. Driven on a production server with the
// variables present in the environment but absent from the build, the two
// disagreed in the worst possible direction:
//
//   /api/health/live  →  the trading-identity blocker GONE, goPublic clear
//   /terms            →  "The operating entity's registered details are not yet
//                         published here."
//
// So an owner who pastes the values into the hosting dashboard and does not
// redeploy is told the legal blocker is cleared while the site still names
// nobody. The gate passes for a reason unrelated to what it tests, on the one
// finding that exists because of a legal obligation — and the comment beside
// that finding already records the PREVIOUS version of the same defect, when it
// checked a variable name the page did not read.
//
// Captured at module load, from literal `process.env.NEXT_PUBLIC_*` reads, so
// what this module says is what the build will display. A dashboard change with
// no redeploy correctly changes nothing here.

const read = (v: string | undefined) => (v || "").trim();

/** The trader's details AS THIS BUILD WILL PRINT THEM. */
export const LEGAL_ENTITY = {
  name: read(process.env.NEXT_PUBLIC_LEGAL_ENTITY_NAME),
  number: read(process.env.NEXT_PUBLIC_COMPANY_NUMBER),
  // Both spellings, because an earlier instruction named the longer one and an
  // operator who followed it must not be punished for having read the docs.
  address: read(process.env.NEXT_PUBLIC_REGISTERED_ADDRESS)
    || read(process.env.NEXT_PUBLIC_LEGAL_ENTITY_REGISTERED_ADDRESS),
  vat: read(process.env.NEXT_PUBLIC_VAT_NUMBER),
} as const;

/**
 * True only when the page will actually name the trader.
 *
 * Name AND address, because that is the pair the obligation turns on and the
 * pair the component requires before it renders anything.
 */
export const legalEntityConfigured = Boolean(LEGAL_ENTITY.name && LEGAL_ENTITY.address);

/** The sentence to quote rather than paraphrase. */
export const LEGAL_IDENTITY_LAW =
  "The trading identity is baked into the build. Setting it in the hosting dashboard changes nothing until a redeploy, "
  + "so the go-live check reads what the build will display and never what the environment happens to hold.";
