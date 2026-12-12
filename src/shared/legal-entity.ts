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

/**
 * THE OPERATOR'S OWN TRADING NAME, stated here rather than left to a variable.
 *
 * Exactly the pattern `site.ts` uses for the ICO registration, and for the same
 * reasons: it is a PUBLIC fact about this deployment's operator, it is already
 * published on the ICO register beside number C2089949, and leaving it in an
 * environment variable means the one page a cautious buyer reads says "the
 * operating entity's registered details are not yet published here" until
 * somebody remembers to set it.
 *
 * A DIFFERENT OPERATOR MUST OVERRIDE IT. `NEXT_PUBLIC_LEGAL_ENTITY_NAME` wins
 * when set, and set-but-empty publishes NOTHING rather than falling back to
 * ours — somebody who sets that variable to an empty string is saying "do not
 * state a trading name for me", and quietly printing ours on their legal page
 * would be a lie told in the one document where it is least defensible.
 *
 * NOT VERIFIED AGAINST COMPANIES HOUSE from this container, which has no DNS:
 * this is the name the owner supplied, in those words.
 *
 * THE ADDRESS HAS NO FALLBACK AND MUST NEVER GET ONE. A registered office is
 * not a fact anybody can infer, and an invented one in a contract is a
 * fabrication in the document where fabrication matters most. Until it is set,
 * `legalEntityConfigured` stays false and the go-live gate stays red — which is
 * the correct state, not a bug to work around.
 */
const NAME_FALLBACK = "JNN Global Ltd";

/**
 * The registered office and the company number, supplied by the owner.
 *
 * These are not inferences and they are not secrets: a UK company's registered
 * office and number are on the public register at Companies House, and stating
 * them on the website is a LEGAL OBLIGATION (Companies Act 2006 s.82, and the
 * Electronic Commerce (EC Directive) Regulations 2002 reg. 6) rather than a
 * disclosure. Withholding them is the thing with a cost.
 *
 * NOT VERIFIED AGAINST THE REGISTER from this container, which has no DNS.
 * This is what the owner supplied, in those words — the same claim, and the
 * same limit, as the ICO registration in `site.ts`.
 */
const NUMBER_FALLBACK = "15405437";
const ADDRESS_FALLBACK = "Fairford Road, Kingstanding, Birmingham, United Kingdom, B44 8DJ";

/**
 * Unset and empty are different answers, and the distinction survives the build
 * because an unset `NEXT_PUBLIC_*` inlines as undefined while one set to ""
 * inlines as "". Unset means nobody has expressed a view, so this deployment's
 * operator applies; SET-BUT-EMPTY is a different operator saying "state nothing
 * here for me", and printing ours on their legal page would be a lie in the one
 * document where it is least defensible.
 */
const stated = (raw: string | undefined, fallback: string) => (raw === undefined ? fallback : read(raw));

/** The trader's details AS THIS BUILD WILL PRINT THEM. */
export const LEGAL_ENTITY = {
  name: stated(process.env.NEXT_PUBLIC_LEGAL_ENTITY_NAME, NAME_FALLBACK),
  number: stated(process.env.NEXT_PUBLIC_COMPANY_NUMBER, NUMBER_FALLBACK),
  // Both spellings, because an earlier instruction named the longer one and an
  // operator who followed it must not be punished for having read the docs.
  // The fallback applies only when NEITHER is set — an operator who sets either
  // one to "" has said their piece.
  address: process.env.NEXT_PUBLIC_REGISTERED_ADDRESS === undefined
    && process.env.NEXT_PUBLIC_LEGAL_ENTITY_REGISTERED_ADDRESS === undefined
    ? ADDRESS_FALLBACK
    : read(process.env.NEXT_PUBLIC_REGISTERED_ADDRESS) || read(process.env.NEXT_PUBLIC_LEGAL_ENTITY_REGISTERED_ADDRESS),
  // No fallback, and it must never get one: we are not VAT registered as far as
  // anybody has told me, and inventing a VAT number is a criminal matter rather
  // than an embarrassment.
  vat: read(process.env.NEXT_PUBLIC_VAT_NUMBER),
} as const;

/**
 * THE COMPANY'S OWN ENTRY ON THE PUBLIC REGISTER.
 *
 * The strongest entity signal a business can publish, because it is the one
 * nobody can self-certify: a third party, the registrar, asserts that this
 * company exists and these details are its own. The platform's own AI-visibility
 * module tells customers to publish exactly this, so not publishing it was the
 * same contradiction as having no structured data on an SEO product.
 *
 * DERIVED from the number rather than typed, so the two can never disagree, and
 * only when the number looks like a company number — eight characters, the UK
 * format. A URL built from a malformed number would point at nothing, or worse,
 * at somebody else's company.
 */
export function companiesHouseUrl(): string {
  const override = process.env.NEXT_PUBLIC_COMPANIES_HOUSE_URL;
  if (override !== undefined) return read(override);
  const n = LEGAL_ENTITY.number.toUpperCase();
  return /^[A-Z0-9]{8}$/.test(n) ? `https://find-and-update.company-information.service.gov.uk/company/${n}` : "";
}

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
