// WHAT EACH WEAKNESS LETS SOMEBODY DO, AND HOW TO CLOSE IT ON *THIS* SITE.
//
// The same shape as `audit-copy.ts`, for the same reason: a finding is worthless
// without the sentence that says what it costs, and this platform's one proven
// acquisition asset is an audit whose findings each carry that sentence.
//
// Four things per check, and the last two are the ones no free scanner gives:
//
//   attack   — what somebody actually DOES with it. Not "this is a risk":
//              the move, in a sentence a non-technical owner can picture.
//   costs    — what it costs the business when they do it.
//   fix      — the generic correction, for a reader who runs their own server.
//   platform — the correction for WordPress, or Next.js, or Shopify, or behind
//              Cloudflare, because "set a header" is an instruction a Wix
//              customer cannot carry out, and telling them to anyway is how a
//              security report gets filed and forgotten.
//   prompt   — a ready-to-paste instruction for an AI builder (Claude Code,
//              Cursor, Lovable, v0, Replit). Most small sites are now partly
//              written by one, and the fastest route from "finding" to "fixed"
//              is a prompt the owner can hand to the thing that built it.
//
// NOTHING HERE IS GENERATED AT RUNTIME. Every sentence is written, reviewed and
// fixed in the repository, so a report cannot hallucinate a vulnerability, a
// consequence or a remedy. The scanner decides WHICH of these apply; it never
// writes the words.

import type { Platform, Edge } from "@/shared/site-platform";

export type SecurityArea =
  | "Transport" | "Headers" | "Cookies" | "Disclosure"
  | "Dependencies" | "Email spoofing" | "Access" | "Content";

export type SecurityCopy = {
  area: SecurityArea;
  /** Heaviest first when the report is ordered. */
  weight: number;
  attack: string;
  costs: string;
  fix: string;
  /** The instruction for a specific stack, where it differs from `fix`. */
  platform?: Partial<Record<Platform, string>>;
  /** Better done at the edge than at the origin, where that is true. */
  edge?: Partial<Record<Edge, string>>;
  /** Paste-ready for whatever built the site. */
  prompt?: string;
};

/** Said once rather than per finding. */
export const SCAN_DOCTRINE =
  "Everything here was read from what your site serves to any visitor, or from public DNS. "
  + "Nothing was exploited, no password was guessed, no form was submitted and no data was touched. "
  + "A finding is a door left open, not evidence that anybody has walked through it.";

export const SECURITY_COPY: Record<string, SecurityCopy> = {
  // --- Transport -----------------------------------------------------------
  "HTTPS": {
    area: "Transport", weight: 10,
    attack: "On any shared wifi — a cafe, a hotel, an airport — somebody between your customer and your site can read every page they load and change it on the way through. Injecting a fake card form into your checkout needs no access to your server at all.",
    costs: "Browsers mark the site “Not secure” in the address bar. On a trades or services site that reads as abandoned or fraudulent, and Google has ranked http pages below https ones for years.",
    fix: "Install a TLS certificate and redirect every http:// URL to its https:// equivalent with a 301. Certificates are free from Let's Encrypt and automatic on every major host.",
    platform: {
      wordpress: "Install the certificate in your host's panel, set both the WordPress Address and Site Address to https:// under Settings → General, then force the redirect in .htaccess. A plugin like Really Simple SSL will also rewrite old http:// asset links, which is the step most people miss.",
      php: "Issue the certificate (certbot does it in one command), then redirect in .htaccess or the vhost: RewriteCond %{HTTPS} off / RewriteRule (.*) https://%{HTTP_HOST}%{REQUEST_URI} [R=301,L].",
      nextjs: "Hosted on Vercel or Netlify this is already done and redirected; if you see it, the site is being served from somewhere else. On your own server, terminate TLS at nginx and redirect port 80.",
      shopify: "Shopify serves HTTPS on every store. If this is flagged, a custom domain is pointing somewhere else — check the DNS and re-enable SSL in Settings → Domains.",
      wix: "Wix serves HTTPS automatically. If this is flagged, the domain is pointing away from Wix — fix the DNS.",
      static: "Put the files behind any CDN (Cloudflare's free tier, Netlify, Vercel); all of them terminate TLS and redirect for you.",
    },
    edge: { cloudflare: "Turn on SSL/TLS → Overview → Full (strict), then SSL/TLS → Edge Certificates → Always Use HTTPS. Two switches, no server change." },
    prompt: "Force HTTPS everywhere on this site. Add a permanent 301 redirect from http:// to https:// for every path, rewrite any hardcoded http:// asset or link URLs in the codebase to https:// (or protocol-relative), and make sure cookies are set with the Secure attribute. Show me every file you changed.",
  },
  "HSTS": {
    area: "Transport", weight: 7,
    attack: "Somebody typing your address, or clicking an old link, makes one request over plain http before the redirect. That one request is enough to hijack the session on a hostile network — the attacker simply answers it first and never lets the browser upgrade.",
    costs: "It is the difference between “we redirect to https” and “a browser will refuse to speak http to us at all”. Without it the redirect is a courtesy an attacker can skip.",
    fix: "Send Strict-Transport-Security: max-age=31536000; includeSubDomains. Start with a shorter max-age if you are not certain every subdomain has a certificate, because the browser will remember this and refuse http for that long.",
    platform: {
      wordpress: "Add it in .htaccess: Header always set Strict-Transport-Security \"max-age=31536000; includeSubDomains\" — or use a headers plugin if you cannot edit the file.",
      php: "Header always set Strict-Transport-Security \"max-age=31536000; includeSubDomains\" in .htaccess or the nginx server block (add_header).",
      nextjs: "In next.config.js, add a headers() entry for source '/(.*)' with key 'Strict-Transport-Security' and the max-age value.",
      shopify: "Shopify sets HSTS on its own domains. Nothing for you to do beyond keeping the custom domain pointed at Shopify.",
      wix: "Not configurable on Wix. Wix serves HSTS on its own infrastructure; this is one you can stop worrying about.",
    },
    edge: { cloudflare: "SSL/TLS → Edge Certificates → HTTP Strict Transport Security (HSTS) → Enable. Read the warning first: it is remembered by browsers and hard to undo quickly." },
    prompt: "Add a Strict-Transport-Security response header to every route of this site with max-age=31536000 and includeSubDomains. Put it wherever this project already sets response headers, and add a short comment explaining that browsers remember it so it must not be enabled before every subdomain has a valid certificate.",
  },

  // --- Headers -------------------------------------------------------------
  "Content-Security-Policy": {
    area: "Headers", weight: 9,
    attack: "If anything on your site ever echoes back something a visitor typed — a search box, a review, a contact form confirmation, a comment — an attacker can get a line of JavaScript onto the page and it will run with your site's permissions: reading your customers' session cookies, rewriting your bank details on the invoice page, redirecting the checkout. A policy is what stops the browser running a script that did not come from you.",
    costs: "This is the single header that turns “somebody found an input bug” into “nothing happened”. It is also the one every insurer and enterprise security questionnaire asks about, so its absence costs deals as well as safety.",
    fix: "Send a Content-Security-Policy. Start in report-only mode with default-src 'self' and the handful of hosts you really use, read the violation reports for a week, then enforce. Avoid 'unsafe-inline' for scripts — use a nonce or hash instead.",
    platform: {
      wordpress: "Themes and plugins inline a lot of script, so go in two stages: add Content-Security-Policy-Report-Only first (via .htaccess or a headers plugin), see what breaks, then enforce. Expect to allow your own domain, your analytics host and your payment provider.",
      php: "Set the header in .htaccess or nginx. If your pages inline script, generate a nonce per request in PHP and add it to both the header and every <script> tag rather than allowing 'unsafe-inline'.",
      nextjs: "next.config headers() for the static parts, or middleware.ts when you need a per-request nonce. Next's own docs describe the nonce pattern, and it is worth doing properly because 'unsafe-inline' gives most of the protection away.",
      shopify: "Shopify controls the response headers, so you cannot set a full policy. What you CAN do is remove third-party scripts you no longer use from theme.liquid and the Apps list — every one of them can run anything on your checkout-adjacent pages.",
      wix: "Not settable on Wix. The useful version of this finding for you: audit the custom-code embeds in Settings → Custom Code and delete anything you no longer recognise.",
      squarespace: "Not settable. Review Code Injection under Settings → Advanced and remove anything you did not add deliberately.",
      flutter: "The app shell is one HTML file — set the policy on the server or CDN serving it. Flutter web loads main.dart.js from your own origin, so default-src 'self' plus your API host is usually enough.",
    },
    edge: { cloudflare: "Rules → Transform Rules → Modify Response Header → Set static → Content-Security-Policy. Doing it here means you can change the policy without redeploying the site." },
    prompt: "Add a Content-Security-Policy to this site. First audit every inline <script> and every external script host actually used, then write a policy with default-src 'self', explicit host allowances for the ones we really need, and a per-request nonce for inline scripts instead of 'unsafe-inline'. Ship it as Content-Security-Policy-Report-Only first and tell me how to read the violations before we enforce it.",
  },
  "Clickjacking protection": {
    area: "Headers", weight: 6,
    attack: "An attacker puts your real site in an invisible frame on their page, lays their own buttons over yours, and the visitor clicks “Confirm” on something they cannot see. On a page with a saved card or an admin session it is as good as doing it themselves.",
    costs: "Low effort to exploit and impossible to detect afterwards: your logs show the customer's own browser doing it. It is also one of the first things a payment processor's security review looks for.",
    fix: "Send Content-Security-Policy: frame-ancestors 'none' (or the specific hosts allowed to embed you). X-Frame-Options: DENY is the older header and still worth sending for old browsers.",
    platform: {
      wordpress: "Add both headers in .htaccess, or use a headers plugin. If you deliberately embed your own booking page elsewhere, use frame-ancestors with that host instead of 'none'.",
      nextjs: "Add X-Frame-Options and a frame-ancestors directive in the next.config headers() block.",
      shopify: "Shopify already sends X-Frame-Options on storefront pages. Nothing to do.",
      wix: "Handled by Wix.",
    },
    edge: { cloudflare: "Transform Rules → Modify Response Header, same as the policy above." },
    prompt: "Protect this site from clickjacking: send X-Frame-Options: DENY and include frame-ancestors 'none' in the Content-Security-Policy, on every route. If any page is meant to be embedded elsewhere, list it for me instead of allowing it blindly.",
  },
  "MIME sniffing protection": {
    area: "Headers", weight: 4,
    attack: "If visitors can upload files — a CV, a photo, a proof of address — a browser without this header may decide an uploaded file is HTML and run it, on your domain, in your customer's session.",
    costs: "It turns an upload form into a script-hosting service. One header, no side effects, nothing to test.",
    fix: "Send X-Content-Type-Options: nosniff on every response, and serve uploads from a separate domain with a correct Content-Type.",
    platform: {
      wordpress: "Header always set X-Content-Type-Options \"nosniff\" in .htaccess. If you accept uploads, also check that the uploads directory cannot execute PHP.",
      nextjs: "One line in the next.config headers() block.",
    },
    prompt: "Add X-Content-Type-Options: nosniff to every response from this site. If the project accepts file uploads, also show me where uploaded files are served from and whether they are served with an explicit Content-Type.",
  },
  "Referrer-Policy": {
    area: "Headers", weight: 3,
    attack: "Every link out of your site hands the destination the full URL the visitor came from. On a members area, a basket or a password-reset page, that URL often carries an email address, an order number or a token — and it ends up in a third party's logs.",
    costs: "A quiet leak of customer data to companies you have no contract with, which is also a GDPR problem the first time anybody asks about it.",
    fix: "Send Referrer-Policy: strict-origin-when-cross-origin. It keeps analytics working while sending only your domain, not the path, to other sites.",
    platform: { wordpress: "One line in .htaccess or a headers plugin.", nextjs: "One entry in next.config headers()." },
    prompt: "Add Referrer-Policy: strict-origin-when-cross-origin to every response from this site, and check whether any URL in the app carries a token or an email address in its query string — those should move to a POST body or a path segment.",
  },
  "Permissions-Policy": {
    area: "Headers", weight: 3,
    attack: "Anything embedded in your pages — a chat widget, a map, an ad tag, an analytics script — inherits permission to ask for the camera, the microphone and the visitor's location, in your name.",
    costs: "A permission prompt that appears to come from you destroys trust instantly, and you will never know which embed asked for it.",
    fix: "Send Permissions-Policy: camera=(), microphone=(), geolocation=(), and add back only what a page genuinely needs.",
    platform: { wordpress: "One line in .htaccess or a headers plugin.", nextjs: "One entry in next.config headers()." },
    prompt: "Add a Permissions-Policy header denying camera, microphone, geolocation, payment and USB by default on this site, then tell me which pages genuinely need any of them so we can allow those individually.",
  },

  // --- Cookies -------------------------------------------------------------
  "Cookie flags": {
    area: "Cookies", weight: 8,
    attack: "A session cookie without HttpOnly can be read by any JavaScript on the page, so one injected script hands over logged-in sessions. Without Secure it is sent over plain http and can be grabbed on a shared network. Without SameSite another site can make a visitor's browser act as them on yours.",
    costs: "These three attributes are what stand between a small bug and somebody logged in as your customers or as you. They cost nothing and break nothing.",
    fix: "Set every session or authentication cookie with Secure, HttpOnly and SameSite=Lax (or Strict for admin sessions). Cookies that genuinely need reading from JavaScript should not be the ones carrying the session.",
    platform: {
      wordpress: "WordPress sets its own auth cookies correctly when the site is https and the addresses in Settings → General use https. If this is flagged, something else — a plugin, a cache, a custom snippet — is setting the cookie, so find it before changing anything global.",
      php: "session_set_cookie_params(['secure' => true, 'httponly' => true, 'samesite' => 'Lax']) before session_start(), and the same flags on every setcookie() call.",
      nextjs: "Set the flags where the cookie is created — cookies().set with { secure: true, httpOnly: true, sameSite: 'lax' }.",
    },
    prompt: "Audit every cookie this project sets. Session and authentication cookies must have Secure, HttpOnly and SameSite (Strict for anything admin). List each cookie, what it is for, and the flags before and after your change.",
  },

  // --- Content -------------------------------------------------------------
  "Mixed content": {
    area: "Content", weight: 7,
    attack: "The page is https but it loads a script, stylesheet or image over plain http. An attacker on the network replaces that one file and now runs their code inside your secure page — the padlock stays shut while it happens.",
    costs: "Browsers block some of it and warn about the rest, so parts of the site silently stop working, and the padlock the customer is told to look for no longer means anything.",
    fix: "Change every http:// subresource to https://. If a third party genuinely has no https version, remove it: there is no safe way to keep it.",
    platform: {
      wordpress: "Run a search-and-replace across the database for http://yourdomain to https://yourdomain (WP-CLI or Better Search Replace), and re-save any widget or theme option holding a hardcoded http URL.",
      php: "Grep the codebase and the templates for http:// and fix each one; the ones in the database need a query.",
      static: "Grep the HTML and CSS for http:// and fix each reference.",
    },
    edge: { cloudflare: "SSL/TLS → Edge Certificates → Automatic HTTPS Rewrites will paper over it immediately, but fix the source as well — the rewrite only covers what Cloudflare can see." },
    prompt: "Find every subresource this site loads over plain http:// — scripts, stylesheets, images, iframes, fonts — and change them to https://. If a third-party host has no https version, tell me which and recommend a replacement rather than keeping it.",
  },
  "Subresource integrity": {
    area: "Dependencies", weight: 5,
    attack: "You load a script from somebody else's CDN. The day that CDN is compromised — or the account on it is — their new file runs on every page of your site, including the one with the payment form. This is how several large card-skimming campaigns worked.",
    costs: "You inherit the security of every third party you load code from, with no way to notice a change. Integrity hashes make the browser refuse a file that is not byte-for-byte the one you approved.",
    fix: "Add integrity=\"sha384-…\" and crossorigin=\"anonymous\" to every third-party <script> and <link rel=stylesheet>, or self-host the file. Pin an exact version — a hash cannot be computed for a URL whose contents change.",
    platform: {
      wordpress: "Plugins often enqueue CDN scripts for you, so the practical fix is usually to self-host them: download the file into the theme and enqueue it locally.",
      nextjs: "Self-host via npm and import it, which removes the CDN from the trust chain entirely. For a genuine CDN tag, add the integrity attribute.",
      static: "Add the integrity and crossorigin attributes to each tag, with an exact pinned version in the URL.",
    },
    prompt: "List every third-party script and stylesheet this site loads from another origin. For each one, either self-host it through the package manager or add an integrity hash with a pinned exact version and crossorigin=anonymous. Never leave a floating version like @latest or @3 on a tag with an integrity hash.",
  },
  "Outdated front-end library": {
    area: "Dependencies", weight: 6,
    attack: "The version is in the URL of the file you load, so anybody can read which one you use and look up the published exploits for it. Old jQuery versions in particular have well-known holes that turn any page echoing user input into a script-injection point.",
    costs: "It is the cheapest possible reconnaissance: no scanning, no guessing, just reading your page source. Upgrading is usually a version bump.",
    fix: "Upgrade to a current major version and re-test the pages that use it. If a plugin pins the old version, the plugin is the thing to replace.",
    platform: {
      wordpress: "Usually a plugin or theme enqueuing its own copy. Find which with a search for the filename in wp-content, then update or replace that plugin rather than editing its files.",
      nextjs: "Upgrade the package and remove the CDN tag if one is left over from an earlier version of the site.",
    },
    prompt: "Find every front-end library this project loads and report its version against the current release. Upgrade the ones that are behind, starting with any that have published security advisories, and tell me which pages you need me to re-test.",
  },
  "Insecure form target": {
    area: "Content", weight: 9,
    attack: "The form posts to a plain http address, so everything typed into it — name, phone, message, sometimes a password — crosses the network in the clear and can be read or altered by anyone between the customer and you.",
    costs: "Browsers now warn on these outright, and a warning on the one form that generates your enquiries is the most expensive possible place for one.",
    fix: "Change the form's action to https://, and make sure the page serving the form is https too. A secure page with an insecure form is the worse of the two.",
    platform: {
      wordpress: "Check the form plugin's settings for a hardcoded http action URL, and any raw <form> in the theme templates.",
      static: "Edit the action attribute in the HTML.",
    },
    prompt: "Find every <form> in this project whose action is an http:// URL, or which posts to a different origin, and list them with the page they are on. Change each action to https:// and tell me if any of them post customer data to a third party.",
  },

  // --- Disclosure ----------------------------------------------------------
  "Technology version disclosure": {
    area: "Disclosure", weight: 5,
    attack: "The site announces its own version numbers — in a header, or a meta generator tag. An attacker reads them and goes straight to the exploit list for that exact release, skipping every step where they might have been noticed.",
    costs: "It does not open a door; it tells somebody which doors to try. Removing it is free and loses you nothing.",
    fix: "Remove or blank the Server and X-Powered-By version strings, and strip the meta generator tag.",
    platform: {
      wordpress: "remove_action('wp_head', 'wp_generator') in the theme's functions.php, and remove the ?ver= query string from enqueued assets. Also turn off the readme.html file your host may still serve.",
      php: "expose_php = Off in php.ini, and server_tokens off in nginx (or ServerTokens Prod in Apache).",
      nextjs: "poweredByHeader: false in next.config.",
    },
    edge: { cloudflare: "Transform Rules → Modify Response Header → Remove → Server and X-Powered-By." },
    prompt: "Stop this site announcing its own versions: remove the X-Powered-By header, blank or minimise the Server header, delete any meta generator tag, and strip version query strings from asset URLs. Tell me which of these the hosting layer controls rather than the code.",
  },
  "security.txt": {
    area: "Access", weight: 2,
    attack: "Not an attack — the reverse. Somebody who finds a hole in your site has no way to tell you, so the choices are to give up, to post it publicly, or to sell it.",
    costs: "The cheapest security improvement there is: a text file that turns a stranger finding a problem into an email instead of an incident.",
    fix: "Publish /.well-known/security.txt with a Contact: line (an email or a form) and an Expires: date. Four lines.",
    platform: {
      wordpress: "Create the file in the webroot under .well-known/ — not inside the theme, which gets replaced on update.",
      nextjs: "Put it in public/.well-known/security.txt.",
      static: "Add the file to the deployed directory.",
      wix: "Hosted builders usually will not serve this path. Publish a clear security contact on your contact page instead and say that is the route.",
    },
    prompt: "Add a /.well-known/security.txt to this project with Contact, Expires and Preferred-Languages fields, served as text/plain, and make sure the build copies it to the deployed output.",
  },

  // --- Email spoofing ------------------------------------------------------
  // The one that actually costs small businesses money, and the one no website
  // scanner looks at because it is in DNS rather than in the page.
  "DMARC": {
    area: "Email spoofing", weight: 10,
    attack: "With no DMARC policy, anybody can send email that says it is from your domain and it will land in the inbox looking exactly like you. The standard version is an invoice to one of your customers with the bank details changed, sent from your own address, days after a real one.",
    costs: "This is the single most common way a small business loses real money to a stranger, and it happens without anyone touching your website or your email account. The customer pays the wrong account and you find out when they ask why the work has not started.",
    fix: "Publish an SPF record listing who may send for you, sign with DKIM, then publish a DMARC record at _dmarc.yourdomain starting at p=none with an rua= reporting address. Read the reports, then move to p=quarantine and finally p=reject.",
    platform: {
      wordpress: "Nothing to do on the site — this is three DNS records at whoever runs your domain. If the site sends mail (contact forms, order confirmations), make sure that sender is included in the SPF record or those will start failing when you enforce.",
      shopify: "Shopify has its own sender authentication page for your domain; do that, and add the same domain to SPF and DMARC at your DNS provider.",
      static: "This is DNS, not the site. Do it at your registrar or DNS host.",
    },
    prompt: "This is a DNS change rather than a code change. Draft the exact SPF, DKIM and DMARC records for this domain given every service that sends email on its behalf — list the services first and ask me to confirm the list before writing the records. Start DMARC at p=none with a reporting address.",
  },
  "SPF": {
    area: "Email spoofing", weight: 7,
    attack: "Without SPF, nothing tells receiving mail servers which machines are allowed to send as your domain, so a forgery has nothing to fail against.",
    costs: "It also costs you deliverability on the mail you really do send: Gmail and Microsoft treat an unauthenticated sender as suspicious, so your own invoices and quotes land in spam.",
    fix: "Publish one TXT record at the domain root: v=spf1 include:<your mail provider> -all. One record only — two SPF records is a configuration error that fails everything.",
    platform: { static: "A DNS change at your registrar, not a site change." },
    prompt: "List every service that sends email for this domain (transactional provider, marketing tool, the website's own contact form, the CRM), then write a single valid SPF TXT record covering exactly those and ending in -all. Flag any service you are unsure about rather than guessing an include.",
  },

  // --- The authorised tier -------------------------------------------------
  //
  // These are findings about paths the owner never published, so they can only
  // be looked for on a site somebody has confirmed is theirs
  // (`security-probe.ts`, gated by `siteraid.authoriseIngestion`). They are
  // also the most valuable checks in the file: an attacker tries these first
  // because they work, and when one hits, nothing else on the list matters.
  "Exposed .git directory": {
    area: "Access", weight: 10,
    attack: "The whole source history of the site is downloadable by anybody — `git clone` against your website. That includes every file you ever deleted, which in practice is where the database password, the API keys and the old admin credentials live, because somebody removed them in a later commit and the history kept them.",
    costs: "This is not a weakness, it is a key under the mat. Treat any credential that has ever been committed as published, and rotate it today.",
    fix: "Stop serving the directory immediately (deny /.git in the server config), then ROTATE every secret that has ever been in the repository — removing the directory does not un-publish what has already been fetched. Deploy by building artefacts rather than by git-pulling into the webroot.",
    platform: {
      wordpress: "Add a deny rule for .git in .htaccess, then rotate the database password in wp-config.php and any API keys in plugin settings.",
      php: "nginx: location ~ /\\.git { deny all; } — Apache: RedirectMatch 404 /\\.git. Then rotate everything, and change the deployment so the repository is not inside the webroot at all.",
      nextjs: "A platform build (Vercel, Netlify) never serves .git. If this is exposed, the site is being served from a git checkout on a server — fix the deployment, do not just add a deny rule.",
    },
    edge: { cloudflare: "A WAF rule blocking /.git* buys you minutes while you fix the origin. It is not the fix: anybody who already has the history still has it." },
    prompt: "The deployed site is serving its own .git directory. Stop it at the web-server level, and change the deploy process so the repository is never inside the served directory. Then list every secret that appears anywhere in the git history — including in deleted files and old commits — so I can rotate each one.",
  },
  "Exposed environment file": {
    area: "Access", weight: 10,
    attack: "The .env file is readable over the web. It is the file that holds the database password, the payment keys and the mail credentials, in plain text, one request away.",
    costs: "There is no partial version of this. Whoever reads it owns the database, can charge cards through your payment account and can send email as you.",
    fix: "Stop serving it, then rotate every value in it. Environment files belong outside the webroot or in the host's configuration, never in a directory the server publishes.",
    platform: {
      wordpress: "WordPress does not use .env, so something else put it there — a build tool or a framework in a subdirectory. Find it, move it out of the webroot, and rotate every key in it.",
      php: "Move it above the document root and load it from there. Add a deny rule as a second line of defence, not as the fix.",
      nextjs: "Never commit .env to the repository and never place it in /public. On a platform deploy, use the host's environment variables.",
    },
    prompt: "The deployed site is serving a .env file over HTTP. Move environment configuration out of the served directory entirely, add a server-level deny as a backstop, and give me the list of every variable that was in it so I can rotate all of them.",
  },
  "Exposed database backup": {
    area: "Access", weight: 10,
    attack: "A .sql or .zip backup is sitting in the webroot where anyone can download it. That is every customer record, every order, every password hash and every email address in your business, in one file.",
    costs: "A reportable data breach the moment anybody fetches it, with no way to know whether anybody has. Under UK GDPR that is a 72-hour notification clock you cannot start because you cannot tell.",
    fix: "Delete it from the webroot now and keep backups outside the served directory or in object storage with no public access. Then check the access logs for who has already downloaded it.",
    platform: {
      wordpress: "Backup plugins often write into wp-content/. Change the plugin's destination to off-site storage, delete the local copies, and add a deny rule for .sql, .zip, .tar.gz and .bak in .htaccess.",
      php: "Deny those extensions in the server config and move the backup target outside the document root.",
    },
    prompt: "A database backup file is downloadable from the deployed site. Remove it from the served directory, change wherever it is generated so backups go outside the webroot, and add a server rule refusing .sql, .bak, .zip and .tar.gz from the public paths. Tell me which file it was so I can check the access logs.",
  },
  "Exposed configuration backup": {
    area: "Access", weight: 10,
    attack: "An editor or a careless copy left wp-config.php.bak, config.php~ or a .swp file in place. The server will not execute those extensions, so instead it serves the PHP source as text — including the database credentials at the top.",
    costs: "Identical to publishing the password. It also tends to survive for years because nobody lists the directory.",
    fix: "Delete the file, then rotate the database password. Deny backup and editor extensions in the server config so the next accident is not exploitable.",
    platform: {
      wordpress: "Delete every wp-config.php.* and *.php~ in the webroot, change the DB password in both the database and wp-config.php, and add a deny rule for those patterns.",
      php: "Same: delete, rotate, then deny ~, .bak, .old, .save, .swp and .orig in the server config.",
    },
    prompt: "A configuration backup file (wp-config.php.bak, config.php~ or similar) is being served as plain text. Delete it, add a web-server rule refusing backup and editor file extensions, and remind me to rotate the database password because it has been readable.",
  },
  "phpinfo exposed": {
    area: "Disclosure", weight: 8,
    attack: "A phpinfo() page prints the entire server configuration: every extension and its version, absolute filesystem paths, environment variables and often the database host. It is the reconnaissance page an attacker would have had to guess at.",
    costs: "It turns a blind attempt into a targeted one, and the environment section sometimes contains credentials outright.",
    fix: "Delete the file. There is no reason for one to exist on a production site.",
    platform: {
      wordpress: "It is not part of WordPress — somebody added it while debugging. Delete it and check for other stray debug files beside it.",
      php: "Delete it, and set expose_php = Off while you are there.",
    },
    prompt: "Find and delete every phpinfo() or debug-info page in this project, and search for any other file that prints server configuration or environment variables to the browser.",
  },
  "Directory listing": {
    area: "Disclosure", weight: 6,
    attack: "A directory with no index page serves its file list instead, so somebody can browse your uploads: invoices, contracts, customer photographs, the PDF you only emailed to one person. Nothing is guessed — it is a menu.",
    costs: "Documents you believed were private because nothing linked to them are, in fact, published. This is one of the commonest sources of accidental data exposure on small sites.",
    fix: "Turn off automatic indexing (Options -Indexes in Apache, autoindex off in nginx) and put an empty index.html in directories that should not be browsable.",
    platform: {
      wordpress: "Add Options -Indexes to .htaccess; most hosts leave indexing on for wp-content/uploads.",
      php: "Options -Indexes in Apache, or autoindex off in the nginx location block.",
      static: "Most static hosts disable this already; if yours does not, add an index file to each directory.",
    },
    prompt: "Disable directory listing for the whole deployed site at the web-server or host level, and add an empty index file to any directory that serves user uploads.",
  },
  "Server status page exposed": {
    area: "Disclosure", weight: 6,
    attack: "Apache's /server-status shows live requests, including the full URLs other visitors are loading right now — session tokens and password-reset links included — plus the server's own internal paths and load.",
    costs: "A live feed of your customers' activity, readable by anybody, with no login.",
    fix: "Restrict the handler to localhost or remove it. It is a debugging tool that was never meant to face the internet.",
    platform: { php: "In the Apache config, limit <Location /server-status> to 127.0.0.1 or disable mod_status." },
    prompt: "The deployed server is exposing /server-status (or /server-info) publicly. Restrict it to localhost or disable the module, and check whether any other administrative endpoint is reachable without authentication.",
  },
  "XML-RPC enabled": {
    area: "Access", weight: 5,
    attack: "WordPress's xmlrpc.php accepts hundreds of login attempts in a single HTTP request, so a password-guessing run that would be obvious as 500 requests becomes two or three. It is also used to turn sites into traffic amplifiers against other people.",
    costs: "It makes brute-forcing your admin password cheap and quiet, and almost nothing still needs it — the mobile app and Jetpack are the usual exceptions.",
    fix: "Block xmlrpc.php unless something you use depends on it. If something does, rate-limit it and require strong credentials with two-factor authentication.",
    platform: {
      wordpress: "Deny /xmlrpc.php in .htaccess or at the CDN, or use a security plugin's toggle. Check Jetpack and any mobile app first — those are the two things that break.",
    },
    edge: { cloudflare: "A WAF rule blocking /xmlrpc.php is the cheapest version of this and needs no site change." },
    prompt: "Block access to xmlrpc.php on this WordPress site at the web-server level, after checking whether Jetpack or a mobile app needs it. If something does, rate-limit the endpoint instead of leaving it open.",
  },
  "Admin login exposed": {
    area: "Access", weight: 4,
    attack: "The admin login page answers anybody on the internet. That is normal, and it is also where every automated password-guessing run starts, thousands of times a day, for ever.",
    costs: "Not a vulnerability on its own — a weak password behind it is. But an exposed login with no second factor and no rate limit is the most frequently exploited route into a small business website, by a long way.",
    fix: "Require two-factor authentication for every administrator, rate-limit or lock out repeated failures, and restrict the login path by IP if your team works from fixed locations.",
    platform: {
      wordpress: "Turn on 2FA (several reputable plugins do it), add login rate limiting, and consider renaming or IP-restricting wp-login.php. Renaming alone is not security, but it removes most automated noise.",
      nextjs: "Put the admin route behind the host's access control or a proxy rule, and enforce 2FA in the auth provider.",
    },
    edge: { cloudflare: "Access policies in front of the admin path give you 2FA and IP rules without touching the site." },
    prompt: "Harden the administrator login on this site: enforce two-factor authentication, add rate limiting with lockout on repeated failures, and tell me how to restrict the login path to known IP addresses if that is possible on this hosting.",
  },
};

/**
 * The instruction that applies to THIS site, most specific first.
 *
 * Platform beats edge beats generic, except where the edge instruction is
 * genuinely easier — a Cloudflare Transform Rule needs no deploy — in which
 * case both are returned and the reader picks. Returning the generic sentence
 * to a Wix customer who cannot set headers is the failure this exists to avoid,
 * so a platform note is never dropped when one exists.
 */
export function fixFor(label: string, platform: Platform, edge: Edge): { fix: string; forPlatform?: string; atEdge?: string } {
  const copy = SECURITY_COPY[label];
  if (!copy) return { fix: "" };
  return {
    fix: copy.fix,
    forPlatform: copy.platform?.[platform],
    atEdge: copy.edge?.[edge],
  };
}
