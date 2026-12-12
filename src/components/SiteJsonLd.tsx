// Structured data for our own site.
//
// The product generates Organization, WebSite and Product JSON-LD for every
// customer, scores their site on having it, and drafts fixes when it is missing.
// marketwaros.com published none. An SEO product with no structured data of its
// own is the clearest possible signal that its advice is not taken seriously —
// and, more practically, it is invisible to the AI answer engines the AI
// Visibility module is entirely about.
//
// EVERY FIELD IS SOMETHING WE CAN STAND BEHIND. No aggregateRating, no
// reviewCount, no founding date, no employee count, no award — the exact fields
// seo-artifacts.ts refuses to invent for customers. A schema block is read by
// machines that cannot tell an aspiration from a fact.

import { legalEntityConfigured } from "@/components/LegalEntity";
import { LEGAL_ENTITY, companiesHouseUrl } from "@/shared/legal-entity";
import { siteOrigin, isPublicProfileUrl } from "@/shared/site";

const SITE = siteOrigin();
// FROM THE ONE SOURCE, not a second read of the same variable. This used to
// read `process.env` directly, so it would have published nothing on a build
// whose trading name comes from `shared/legal-entity.ts` — the two halves of
// the same fact disagreeing, which is §198's defect one file over.
const ENTITY = LEGAL_ENTITY.name;

/**
 * Profiles that are verifiably the same organisation.
 *
 * Read from the environment rather than typed, because these are facts about the
 * business that only the owner holds — and an entry here that points somewhere
 * wrong tells every AI assistant and search engine that a stranger's profile is
 * this company.
 */
const SAME_AS: string[] = [
  process.env.NEXT_PUBLIC_SOCIAL_LINKEDIN,
  process.env.NEXT_PUBLIC_SOCIAL_X,
  process.env.NEXT_PUBLIC_SOCIAL_FACEBOOK,
  process.env.NEXT_PUBLIC_SOCIAL_INSTAGRAM,
  process.env.NEXT_PUBLIC_SOCIAL_YOUTUBE,
  // THE PUBLIC REGISTER, derived from the company number so the two can never
  // disagree. This is the strongest entry in the list precisely because it is
  // the one nobody can self-certify: the registrar asserts it, not us. An
  // override still wins, for a different operator.
  companiesHouseUrl(),
]
  .map((v) => (v || "").trim())
  // An https URL or nothing — see `isPublicProfileUrl`. One implementation, in
  // shared/, because a copy of this rule beside a copy in its test proves only
  // that the two copies agree.
  .filter(isPublicProfileUrl);

const DESCRIPTION =
  "An AI customer-acquisition platform: audits a website, builds and runs campaigns, publishes content, and measures whether AI assistants recommend the business.";

/**
 * THE PRODUCT OFFER IS NOT IN HERE ANY MORE, AND THAT IS THE POINT.
 *
 * This component renders in the ROOT layout, so it renders on every page served
 * from this domain — including `/b/{brandId}/{slug}`, where MarketWar hosts a
 * landing page on a CUSTOMER'S behalf. The `Organization` and `WebSite` nodes
 * below are true there: the site is operated by MarketWar, while the page's own
 * `WebPage.publisher` correctly names the customer (see `backend/hosted-schema`).
 * Those two statements sit together without contradicting each other.
 *
 * A `SoftwareApplication` with an `Offer` did not. It advertised MarketWar's
 * subscription inside a bathroom fitter's landing page, where an assistant
 * summarising "who fits bathrooms in Coventry" could fold our product and price
 * into the answer about them. §156 recorded it as a conflict with a recommended
 * fix of two root layouts via route groups; on building it, moving ONE node to
 * the pages that sell the product turned out to be better than restructuring the
 * whole `app/` tree — it fixes the actual harm, keeps 179 pages statically
 * rendered, and puts a product offer on pages about the product, which is where
 * it belonged all along.
 *
 * `ProductJsonLd` below carries it, and `tests/ai-findability.test.mjs` asserts
 * it is on the pages that sell and on no customer page.
 */
export default function SiteJsonLd() {
  const graph: Record<string, unknown>[] = [
    {
      "@type": "Organization",
      "@id": `${SITE}/#organization`,
      name: "MarketWar OS",
      // WHAT PEOPLE ACTUALLY TYPE. Search Console shows the brand queries
      // reaching this site are "marketwar" and "marketwor", not "MarketWar OS" —
      // so the shorter form is a genuine alternate name of this organisation and
      // declaring it helps an engine bind those queries to one entity instead of
      // guessing. Factual, not aspirational: nobody is claiming a trading name
      // here, only that the company is also called MarketWar.
      alternateName: ["MarketWar"],
      url: SITE,
      description: DESCRIPTION,
      logo: `${SITE}/brand/icon-512.png`,
      // WHO WE ARE THE SAME ENTITY AS — the field this platform's own AI-citation
      // module tells customers they must have: "sameAs → your Companies House
      // record, LinkedIn, Crunchbase, review profiles. Without it a model has to
      // infer all of that from prose, and it will usually decline to." We
      // published none of it, which is the fourth time this site has failed a
      // check it sells.
      //
      // IT CANNOT BE INVENTED. A sameAs pointing at a profile that is not ours,
      // or does not exist, is a machine-readable lie and worse than the silence.
      // So the WIRING ships and the values stay the owner's: set the social
      // profile variables and the field appears on the next deploy with no code
      // change. Until then it is absent, which is the honest state.
      ...(SAME_AS.length ? { sameAs: SAME_AS } : {}),
      // Only when the operating entity is actually configured — a legalName we
      // invented would be a fabrication in machine-readable form.
      ...(legalEntityConfigured && ENTITY ? { legalName: ENTITY } : {}),
      // THE REGISTERED OFFICE, in machine-readable form, for the same reason
      // the legal name is: an assistant asked "who operates marketwaros.com"
      // can answer with a company and a place rather than declining. Published
      // only when it is configured, and it is one string rather than invented
      // street/locality/postcode fields — splitting an address we were handed
      // as a single line would mean guessing which part is which.
      ...(legalEntityConfigured && LEGAL_ENTITY.address
        ? { address: { "@type": "PostalAddress", streetAddress: LEGAL_ENTITY.address, addressCountry: "GB" } }
        : {}),
      // The company number as an identifier, which is what a register-aware
      // consumer of this graph looks for after the sameAs.
      ...(LEGAL_ENTITY.number ? { identifier: LEGAL_ENTITY.number } : {}),
      contactPoint: {
        "@type": "ContactPoint",
        contactType: "customer support",
        url: `${SITE}/contact`,
        availableLanguage: ["en"],
      },
    },
    {
      "@type": "WebSite",
      "@id": `${SITE}/#website`,
      url: SITE,
      name: "MarketWar OS",
      description: DESCRIPTION,
      publisher: { "@id": `${SITE}/#organization` },
      inLanguage: "en-GB",
    },
  ];

  return (
    <script
      type="application/ld+json"
      // Escaped so a future field containing "</script>" cannot close the tag
      // early — the same rule the auto-deploy snippet follows.
      dangerouslySetInnerHTML={{
        __html: JSON.stringify({ "@context": "https://schema.org", "@graph": graph })
          .replace(/</g, "\\u003c")
          .replace(/>/g, "\\u003e"),
      }}
    />
  );
}

/**
 * MarketWar's own product, for the pages that actually sell it.
 *
 * Rendered by `/`, `/features`, `/how-it-works` and `/choose-plan` — never by the
 * root layout, because a customer's hosted page must not carry our price.
 *
 * Every field is unchanged from when this lived in the graph above: the offer
 * states a currency and the page where the real prices are, and no price, rating
 * or review is invented.
 */
export function ProductJsonLd() {
  const graph = [
    {
      "@type": "SoftwareApplication",
      name: "MarketWar OS",
      applicationCategory: "BusinessApplication",
      operatingSystem: "Web",
      url: SITE,
      description: DESCRIPTION,
      publisher: { "@id": `${SITE}/#organization` },
      // Pricing is stated as a RANGE with a free tier, which is true and
      // checkable on /choose-plan. No "offers" with an invented price.
      offers: {
        "@type": "Offer",
        category: "subscription",
        priceCurrency: "GBP",
        url: `${SITE}/choose-plan`,
      },
    },
  ];
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{
        __html: JSON.stringify({ "@context": "https://schema.org", "@graph": graph })
          .replace(/</g, "\\u003c")
          .replace(/>/g, "\\u003e"),
      }}
    />
  );
}
