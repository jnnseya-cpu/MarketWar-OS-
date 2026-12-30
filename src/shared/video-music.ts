/**
 * Where a music bed is allowed to come from.
 *
 * ONE HOST, OURS. The director has to read the track's bytes to mix it, which
 * means a server-side fetch of a URL a customer supplied — an SSRF vector in its
 * plainest form: `http://169.254.169.254/...` is a perfectly well-formed URL and
 * the cloud metadata service answers it.
 *
 * Rather than build a blocklist of internal addresses (which is the losing side
 * of that arms race — DNS rebinding, redirects, IPv6 forms, decimal IPs), the
 * track must already be hosted on the platform's own storage, which is where
 * `/api/brand-assets` puts it after authenticating the brand and capping the
 * size. A customer cannot name a host at all, so there is nothing to smuggle.
 */
export const MUSIC_HOST = "firebasestorage.googleapis.com";

/** True only for an https URL on our own storage host. */
export function musicHostAllowed(url: unknown): boolean {
  if (typeof url !== "string" || !url) return false;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  // `https` only. An `http` URL on the right host is still a downgrade a
  // network attacker can read and rewrite.
  if (u.protocol !== "https:") return false;
  // EXACT host. `endsWith` would admit `firebasestorage.googleapis.com.evil.net`,
  // and a leading-dot suffix check would admit a subdomain we do not control.
  return u.hostname.toLowerCase() === MUSIC_HOST;
}

/** The sentence to show when a track is refused, naming the way in. */
export function musicRefusal(url: unknown): string {
  return `A music bed has to be a track you uploaded here — ${typeof url === "string" && url ? "that URL" : "this"} is not on ${MUSIC_HOST}. ` +
    `Upload your own licensed audio through the brand assets uploader and use the hosted URL it gives back.`;
}
