import type { Metadata } from "next";
import Link from "next/link";
import { MarketingShell, H2, Prose } from "@/components/marketing";
import SecurityScan from "@/components/SecurityScan";
import { SECURITY_COPY, SCAN_DOCTRINE, type SecurityArea } from "@/shared/security-copy";
import { PROBES } from "@/backend/security-probe";
import { PLATFORM_LABEL } from "@/shared/site-platform";
import { openGraphFor } from "@/shared/site";

// COUNTED, NEVER TYPED. Every number on this page is read from the registry
// that implements the checks, so the page cannot advertise a check that does
// not exist — the defect this repository has caught in its own copy four times.
//
// AND COUNTED OVER THE RIGHT SET, WHICH IS THE FIFTH TIME. This page first
// advertised "25 checks, no account" in its own og:title — derived honestly
// from `SECURITY_COPY`, and false, because that registry holds BOTH tiers and
// the claim is about one of them. Nine of those checks request paths the site
// never published, so they need a signed-in account and a declaration of
// ownership; an anonymous visitor gets sixteen. Deriving a number correctly
// from the wrong source is still a false claim, and the place it landed is the
// one line designed to be quoted when somebody shares the link.
//
// So the tiers are counted apart, and the "no account" number is the free one.
const CHECKS = Object.keys(SECURITY_COPY).length;
const DEEP_CHECKS = new Set(PROBES.map((p) => p.label)).size;
const FREE_CHECKS = CHECKS - DEEP_CHECKS;
const DEEP_PATHS = PROBES.reduce((n, p) => n + p.paths.length, 0);
const WITH_PROMPTS = Object.values(SECURITY_COPY).filter((c) => c.prompt).length;
const STACKS = Object.keys(PLATFORM_LABEL).length - 1; // "unknown" is not a stack

export const metadata: Metadata = {
  title: `Free website security scan — ${FREE_CHECKS} checks, no account · MarketWar OS`,
  description: `Put your website in and see what an attacker would find: ${FREE_CHECKS} checks with no account and no card, what each one lets somebody do, and the fix written for WordPress, Next.js, Shopify or whatever you are on. ${DEEP_CHECKS} deeper checks run once you confirm the site is yours.`,
  alternates: { canonical: "/security" },
  openGraph: openGraphFor({
    title: `Free website security scan — ${FREE_CHECKS} checks, no account`,
    description: "What an attacker would find on your site, what it would cost you, and the exact fix for the platform you are actually using.",
    path: "/security",
  }),
};

// THE SECOND FRONT DOOR.
//
// The free audit answers "is my website any good". This answers "can somebody
// take it", which is a question small businesses already ask themselves and
// almost never get a straight answer to — the honest tools are written for
// engineers, and the ones written for owners are mostly a scare screen with a
// subscribe button.
//
// WHAT MAKES IT SELLABLE, with no customers to quote:
//
//   • THE CATALOGUE IS ON THE PAGE. Every check, every area, each with the
//     sentence that says what somebody does with it. Anybody can write "we
//     check your security"; printing the list is only possible when the list
//     is real.
//   • IT SAYS WHAT IT WILL NOT DO. Nothing is exploited, no form submitted, no
//     password tried, and the checks that request unpublished paths run only
//     on a site the owner confirms is theirs. A security tool that is vague
//     about its own limits is asking to be distrusted.
//   • IT HANDS OVER THE FIX, not a lead-capture form. Including the prompt for
//     whatever AI built the site, which is how a large share of small sites are
//     now maintained.

const AREAS: SecurityArea[] = ["Access", "Transport", "Headers", "Cookies", "Email spoofing", "Dependencies", "Content", "Disclosure"];

export default function SecurityPage() {
  const byArea = AREAS.map((area) => ({
    area,
    checks: Object.entries(SECURITY_COPY)
      .filter(([, c]) => c.area === area)
      .sort((a, b) => b[1].weight - a[1].weight)
      .map(([label, c]) => ({ label, costs: c.costs, attack: c.attack })),
  })).filter((g) => g.checks.length > 0);

  return (
    <MarketingShell
      title="What an attacker would find on your website"
      kicker="Free security scan"
      subtitle={`${FREE_CHECKS} checks on the site you actually have, with no account and no card, in about twenty seconds — and ${DEEP_CHECKS} more once you confirm it is yours. What each one lets somebody do, what it would cost you, and the fix written for the platform you are on — not generic advice you cannot act on.`}
    >
      <Prose>
        <SecurityScan />

        <H2>What this reads, and what it refuses to do</H2>
        <p>{SCAN_DOCTRINE}</p>
        <p>
          The free scan runs {FREE_CHECKS} of the {CHECKS} checks, and it reads only what your site already serves
          every visitor — one page, its response headers, its cookies, the addresses of its own scripts — plus public
          DNS, which is where the email-spoofing answer lives.
          That is the same information your customers&rsquo; browsers receive, read carefully.
        </p>
        <p>
          <strong>The other {DEEP_CHECKS} are a second tier, and it is off until you say the site is yours.</strong>{" "}
          They ask for {DEEP_PATHS} specific paths that an attacker tries first and that nobody should ever have published — an
          exposed <code>.git</code> directory, a readable <code>.env</code>, a database backup sitting in the web
          root, a configuration file served as plain text, directory listing, <code>phpinfo</code>. When one of those
          is open, nothing else on the list matters. They are also requests that have no business being fired at a
          website somebody else owns, so they run for a signed-in account that has confirmed ownership, one request at
          a time, and they stop themselves if your server starts struggling.
        </p>

        <H2>The fix is written for what you are actually using</H2>
        <p>
          &ldquo;Set a Content-Security-Policy header&rdquo; is true, useless, and the reason security reports get
          filed and forgotten. On WordPress that is a header plugin or three lines in <code>.htaccess</code>; on
          Next.js it is the <code>headers()</code> block; behind Cloudflare it is a Transform Rule that needs no
          deployment at all; and on Wix or Squarespace <em>you cannot do it</em> — so the report says so and tells you
          what you can do instead, rather than sending you to a support chat that will say no.
        </p>
        <p>
          We identify the stack from the evidence your site publishes about itself and show you that evidence, because
          a confident guess followed by the wrong instruction is worse than no guess. {STACKS} platforms are
          recognised, with the CDN or host in front of them named separately.
        </p>
        <p>
          <strong>And if an AI built your site, {WITH_PROMPTS} of the {CHECKS} checks come with a prompt you can paste
          straight into it</strong> — Claude Code, Cursor, Lovable, v0, Replit. It names your stack, lists only what we
          found, and tells the model not to touch anything else.
        </p>

        <H2>Every check, by what it protects</H2>
        <p>
          The whole list, because printing it is only possible when it is real. Each one carries the sentence that says
          what somebody does with it — that is what you are reading in the report, not a severity colour.
        </p>
        {byArea.map((g) => (
          <div key={g.area} className="not-prose mt-5 rounded-xl border border-white/10 bg-ink-900/40 p-4">
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">{g.area}</p>
            <ul className="mt-2 space-y-2.5">
              {g.checks.map((c) => (
                <li key={c.label}>
                  <p className="text-[13px] font-semibold text-slate-100">{c.label}</p>
                  <p className="mt-0.5 text-xs leading-relaxed text-slate-400">{c.costs}</p>
                </li>
              ))}
            </ul>
          </div>
        ))}

        <H2>After the scan</H2>
        <p>
          Fix what it found — the report tells you how, and the prompt does most of the typing. Nothing here is a trial
          and nothing expires. If you would rather the platform watched it for you, the{" "}
          <Link href="/audit">free website audit</Link> covers what the site is losing you commercially, and{" "}
          <Link href="/choose-plan">a subscription</Link> re-checks both on a schedule and tells you the day something
          changes, rather than you finding out from a customer.
        </p>
      </Prose>
    </MarketingShell>
  );
}
