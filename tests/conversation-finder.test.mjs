import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import {
  findConversations, rankConversations, plainText, parseReddit, parseHackerNews,
  CONVERSATION_SOURCES, TARGET_PER_DAY, CONVERSATION_LAW,
} from "../src/backend/conversation-finder.ts";

/**
 * WHY THESE TESTS DRIVE REAL SOCKETS.
 *
 * `www.reddit.com` and `hn.algolia.com` are both refused by this container's
 * proxy, so the live sources cannot be called from here — which is exactly why
 * the fetch is injectable and the bases are overridable. A test that mocked the
 * module would prove the parser agrees with my idea of the response. These
 * serve the REAL response shapes over real HTTP, so the request building, the
 * guard, the JSON read, the parse and the join are all genuinely exercised.
 */
async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

const json = (res, body) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/** A Reddit `/search.json` body, shaped as Reddit actually returns it. */
const REDDIT_BODY = {
  kind: "Listing",
  data: {
    children: [
      {
        kind: "t3",
        data: {
          id: "abc123",
          title: "Looking for a tool that finds leads without me posting daily",
          selftext: "Been at this four months. Budget is about £200 a month.",
          author: "founder_jo",
          permalink: "/r/SaaS/comments/abc123/looking_for_a_tool/",
          created_utc: 1766000000,
          score: 41,
          num_comments: 12,
          subreddit: "SaaS",
          over_18: false,
        },
      },
      {
        // No buying intent — must be FOUND but must NOT become a reply target.
        kind: "t3",
        data: {
          id: "noint1",
          title: "Just shipped our new logo",
          selftext: "Thoughts on the mark?",
          author: "designer_sam",
          permalink: "/r/SaaS/comments/noint1/new_logo/",
          created_utc: 1766000100,
          score: 3,
          num_comments: 1,
          subreddit: "SaaS",
          over_18: false,
        },
      },
      {
        // Adult subreddit — never a brand's reply opportunity, intent or not.
        kind: "t3",
        data: {
          id: "nsfw1",
          title: "Looking for a provider",
          selftext: "pricing?",
          author: "x",
          permalink: "/r/x/comments/nsfw1/a/",
          created_utc: 1766000200,
          score: 99,
          num_comments: 40,
          subreddit: "x",
          over_18: true,
        },
      },
    ],
  },
};

/** A Hacker News Algolia body, HTML-escaped comment text and all. */
const HN_BODY = {
  hits: [
    {
      objectID: "99887766",
      comment_text:
        "we&#x27;re looking for a tool here too &amp; the <i>pricing</i> is what kills it<p>everything decent is $500+",
      author: "hn_reader",
      created_at: "2026-12-20T10:00:00.000Z",
      story_title: "Ask HN: what are you using for marketing?",
      points: 3,
      num_comments: 0,
    },
  ],
};

const bothStubs = (reddit, hn) => ({ reddit, hackernews: hn });

test("a real Reddit response becomes conversations with a reply destination, over real HTTP", async () => {
  let gotPath = "";
  const reddit = await serve((req, res) => {
    gotPath = req.url;
    json(res, REDDIT_BODY);
  });
  const hn = await serve((_req, res) => json(res, { hits: [] }));

  const out = await findConversations({
    queries: ["lead generation"],
    bases: bothStubs(reddit.origin, hn.origin),
  });

  reddit.server.close();
  hn.server.close();

  // The request we actually sent: the query encoded, and adult content asked off.
  assert.match(gotPath, /\/search\.json\?/, "it must call Reddit's search JSON endpoint");
  assert.match(gotPath, /q=lead%20generation/, "the query must be URL-encoded into the request");
  assert.match(gotPath, /include_over_18=off/);
  assert.match(gotPath, /sort=new/);

  // Two of the three posts survive: the adult one is dropped outright.
  assert.equal(out.conversations.length, 2, "the over_18 post must not be returned");
  assert.ok(!out.conversations.some((c) => c.mention.id === "reddit:nsfw1"));

  const lead = out.conversations.find((c) => c.mention.id === "reddit:abc123");
  assert.ok(lead, "the buying-intent post must be found");
  // A reply needs somewhere to go: absolute, on the source, not a relative path.
  assert.equal(lead.url, `${reddit.origin}/r/SaaS/comments/abc123/looking_for_a_tool/`);
  assert.match(lead.url, /^https?:\/\//, "the permalink must be absolute or no human can open it");
  assert.equal(lead.source, "reddit");
  assert.equal(lead.mention.author, "founder_jo");
  // Title AND body, because the intent phrase is as often in the title.
  assert.match(lead.mention.text, /Looking for a tool/);
  assert.match(lead.mention.text, /Budget is about £200/);
  // engagement = upvotes + comments. authorReach means FOLLOWERS and must stay
  // unset: a popular post is not a popular author and the scorer reads them
  // differently.
  assert.equal(lead.mention.engagement, 53);
  assert.equal(lead.mention.authorReach, undefined);
  assert.equal(lead.createdAt, new Date(1766000000 * 1000).toISOString());
});

test("a search term carrying & or # cannot inject parameters or truncate the request", async () => {
  // A customer typing "b2b & saas #growth" is ordinary, not hostile — and it is
  // the case a space cannot test. Unencoded, the `&` injects a parameter and
  // everything after the `#` is dropped as a fragment, so `sort=new` and
  // `include_over_18=off` never reach the source at all. The first version of
  // the test above used a term containing only a space, which Node's URL
  // normalises to %20 either way: it could not tell encoded from unencoded.
  const seen = [];
  const reddit = await serve((req, res) => {
    seen.push(req.url);
    json(res, { data: { children: [] } });
  });
  const hn = await serve((_req, res) => json(res, { hits: [] }));

  await findConversations({
    queries: ["b2b & saas #growth"],
    bases: bothStubs(reddit.origin, hn.origin),
  });
  reddit.server.close();
  hn.server.close();

  const path = seen[0];
  assert.equal(seen.length, 1);
  assert.match(path, /q=b2b%20%26%20saas%20%23growth/, "& and # must arrive percent-encoded inside the q value");
  assert.match(path, /sort=new/, "a `#` in the term must not truncate the request into a fragment");
  assert.match(path, /include_over_18=off/, "the safety parameter must survive the term");
  assert.ok(!/[?&]more=|[?&]saas=/.test(path), "no parameter may be injected by the search term");
});

test("Hacker News comment HTML is decoded to words the intent matcher can actually see", async () => {
  const reddit = await serve((_req, res) => json(res, { data: { children: [] } }));
  const hn = await serve((req, res) => {
    assert.match(req.url, /tags=comment/, "it must ask Algolia for comments, where the conversations are");
    json(res, HN_BODY);
  });

  const out = await findConversations({
    queries: ["marketing tooling"],
    bases: bothStubs(reddit.origin, hn.origin),
  });

  reddit.server.close();
  hn.server.close();

  assert.equal(out.conversations.length, 1);
  const c = out.conversations[0];
  assert.equal(c.mention.id, "hackernews:99887766");
  // Entities decoded and tags stripped — otherwise "we&#x27;re looking for" never
  // matches the same phrase as plain "we're looking for" and the lead is missed.
  assert.match(c.mention.text, /we're looking for a tool/);
  assert.match(c.mention.text, /the pricing is what kills it/);
  assert.ok(!/<i>|&#x27;|&amp;/.test(c.mention.text), "no markup or entities may survive into the text");
  // The reply destination is the human-readable thread, not the Algolia API.
  assert.equal(c.url, "https://news.ycombinator.com/item?id=99887766");
  assert.ok(!c.url.includes("algolia"), "a human cannot reply on an API endpoint");
  assert.equal(c.title, "Ask HN: what are you using for marketing?");
});

test("A SOURCE THAT CANNOT BE READ CONTRIBUTES NOTHING, AND SAYS SO — it is never filled in", async () => {
  const reddit = await serve((_req, res) => json(res, REDDIT_BODY));
  // A port with nothing on it: the shape of a source being down.
  const dead = await serve((_req, res) => res.end());
  const deadOrigin = dead.origin;
  await new Promise((r) => dead.server.close(r));

  const out = await findConversations({
    queries: ["lead generation"],
    bases: bothStubs(reddit.origin, deadOrigin),
    timeoutMs: 3000,
  });
  reddit.server.close();

  const hnOutcome = out.sources.find((s) => s.source === "hackernews");
  const redditOutcome = out.sources.find((s) => s.source === "reddit");

  assert.equal(hnOutcome.ok, false, "an unreachable source must report itself unreachable");
  assert.equal(hnOutcome.found, 0);
  assert.match(hnOutcome.note, /could not be read/i, "the note must say it could not look, not that it found nothing");
  assert.ok(hnOutcome.note.length > 20, "an empty reason is the same as hiding the failure");

  // The reachable source still works — one source down is not a dead sweep.
  assert.equal(redditOutcome.ok, true);
  assert.ok(redditOutcome.found > 0);

  // THE WHOLE POINT: nothing from the dead source appears, invented or borrowed.
  assert.ok(
    out.conversations.every((c) => c.source === "reddit"),
    "not one conversation may be attributed to a source that was never read",
  );
  assert.ok(
    !out.conversations.some((c) => c.mention.id.startsWith("hackernews:")),
    "a source that could not be read must contribute zero rows",
  );
  assert.match(out.note, /never filled in with examples/i);
});

test("ranking reuses the existing scorer and keeps the link, and scores nothing it cannot link to", async () => {
  const reddit = await serve((_req, res) => json(res, REDDIT_BODY));
  const hn = await serve((_req, res) => json(res, HN_BODY));

  const found = await findConversations({
    queries: ["lead generation"],
    bases: bothStubs(reddit.origin, hn.origin),
  });
  reddit.server.close();
  hn.server.close();

  assert.equal(found.conversations.length, 3, "two Reddit posts plus the HN comment");

  const { targets } = rankConversations(found.conversations, ["heycatch"]);

  // The logo post has no buying intent, so it is found but never targeted —
  // the filter is the product, not the fetch.
  assert.ok(!targets.some((t) => t.mentionId === "reddit:noint1"), "a post with no buying intent is not a reply target");
  assert.ok(targets.some((t) => t.mentionId === "reddit:abc123"));
  assert.ok(targets.some((t) => t.mentionId === "hackernews:99887766"));

  for (const t of targets) {
    // Every target carries the destination, or a drafted reply has nowhere to go.
    assert.ok(t.url && /^https?:\/\//.test(t.url), `target ${t.mentionId} must carry an absolute url`);
    assert.ok(t.title, "a reply must be readable in the context of its thread");
    assert.ok(["reddit", "hackernews"].includes(t.sourceName));
    // Fields that come from the EXISTING scorer, not a second one written here.
    assert.ok(["high", "medium", "low"].includes(t.purchaseReadiness));
    assert.equal(t.complianceStatus, "review", "every reply still passes the compliance gate");
    assert.ok(typeof t.confidence === "number");
  }

  // NOT ASSERTED HERE, AND SAYING SO IS THE POINT: `rankConversations` also
  // guards against a lead whose origin is unknown. That branch is UNREACHABLE
  // under the current contract — the lead ids come from the very mentions the
  // join was built from — so no test can reach it and the mutation run reports
  // that mutant as equivalent rather than as a kill. An earlier version of this
  // file "covered" it by passing a conversation whose id matched itself, which
  // found an origin every time and proved nothing. The guard stays as defence
  // if `detectLeads` ever starts deriving ids; the coverage claim does not.
});

test("the count is what was actually found — the daily target is a ceiling, never a claim", async () => {
  const reddit = await serve((_req, res) => json(res, REDDIT_BODY));
  const hn = await serve((_req, res) => json(res, { hits: [] }));

  const out = await findConversations({
    queries: ["lead generation"],
    target: TARGET_PER_DAY,
    bases: bothStubs(reddit.origin, hn.origin),
  });
  reddit.server.close();
  hn.server.close();

  // Two found against a ceiling of fifteen. The note must report two.
  assert.equal(out.conversations.length, 2);
  assert.match(out.note, /Found 2 public conversation\(s\)/);
  assert.match(out.note, /ceiling of 15/);
  assert.ok(
    !/Found 15|15 conversation\(s\) found/.test(out.note),
    "the target must never be reported as though it were the result",
  );

  // And the ceiling genuinely stops work rather than decorating the output.
  const capped = await (async () => {
    const r = await serve((_req, res) => json(res, REDDIT_BODY));
    const h = await serve((_req, res) => json(res, HN_BODY));
    const res2 = await findConversations({ queries: ["x"], target: 1, bases: bothStubs(r.origin, h.origin) });
    r.server.close();
    h.server.close();
    return res2;
  })();
  assert.equal(capped.conversations.length, 1, "target is a hard ceiling on rows returned");

  // No search terms means no call and no invention.
  const empty = await findConversations({ queries: ["   "], bases: bothStubs("http://127.0.0.1:1", "http://127.0.0.1:1") });
  assert.equal(empty.conversations.length, 0);
  assert.equal(empty.sources.length, 0, "no term must mean no source was called at all");
  assert.match(empty.note, /no source was called/i);
});

test("the parsers refuse malformed and hostile bodies instead of inventing rows", () => {
  // A source that changes shape yields nothing, never a confident wrong answer.
  for (const body of [null, undefined, "", 42, [], {}, { data: null }, { data: { children: "nope" } }, { hits: {} }]) {
    assert.deepEqual(parseReddit(body, "https://www.reddit.com"), [], `reddit parser on ${JSON.stringify(body)}`);
    assert.deepEqual(parseHackerNews(body), [], `hn parser on ${JSON.stringify(body)}`);
  }
  // A row missing the permalink is dropped: there is nowhere to reply.
  assert.deepEqual(
    parseReddit({ data: { children: [{ data: { id: "a", title: "Looking for a thing" } }] } }, "https://www.reddit.com"),
    [],
    "a post with no permalink has no reply destination and must be dropped",
  );
  // Ampersand decodes last, so a double-escaped entity does not become a tag.
  assert.equal(plainText("&amp;lt;script&amp;gt;"), "&lt;script&gt;");
  assert.equal(plainText("<p>one</p><p>two</p>").replace(/\n+/g, "|"), "one|two");

  // AN UNCLOSED <p> IS A SEPARATOR, NOT NOTHING. Hacker News serves comment
  // bodies exactly this way, with an opening tag and no closing one. Handling
  // only `</p>` left the generic tag-strip to delete it with no space, so
  // "…what kills it<p>anything under $100…" rendered as "kills itanything".
  // Nothing failed: the text was present and the lead was still detected. It
  // was found by reading a rendered card, which is why it is pinned here.
  assert.equal(plainText("what kills it<p>anything under $100").replace(/\n+/g, "|"), "what kills it|anything under $100");
  assert.equal(plainText("a<p >b").replace(/\n+/g, "|"), "a|b", "a tag with whitespace is still a tag");
  assert.ok(!/itanything/.test(plainText("it<p>anything")), "two sentences must never be welded together");

  assert.deepEqual([...CONVERSATION_SOURCES], ["reddit", "hackernews"]);
  assert.match(CONVERSATION_LAW, /reported, never invented/);
  assert.match(CONVERSATION_LAW, /Nothing is posted/);
});

/**
 * THE ROUTE, DRIVEN — not the module underneath it.
 *
 * The route deliberately does NOT accept a base override: taking a source URL
 * from a request body would be the SSRF hole this platform has already fixed
 * twice. So in this container, where both real sources are refused by the
 * proxy, driving the route here exercises the path that matters most and is
 * hardest to reason about from the source: WHAT A CUSTOMER GETS WHEN A SOURCE
 * CANNOT BE REACHED. The assertions are written against what the sweep actually
 * reported rather than against this container's network, so the same test is
 * meaningful wherever it runs.
 */
test("the route accounts for every source, and never reports a row it did not read", async () => {
  const { NextRequest } = await import("next/server");
  const route = await import("../src/app/api/conversations/route.ts");

  const res = await route.POST(new NextRequest("https://mw.test/api/conversations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ brandId: "brand-test", queries: ["lead generation"], draft: false }),
  }));
  assert.equal(res.status, 200);
  const body = await res.json();

  // INVARIANTS THAT HOLD WHATEVER THE NETWORK DID. Asserting "found 0" outright
  // would be a test that passes because this container's proxy refuses
  // www.reddit.com — it would fail in any environment that can reach it, for a
  // reason that has nothing to do with the behaviour under test. So the shape is
  // checked against what actually happened.
  assert.equal(body.sent, false, "this route never posts, reachable or not");
  assert.match(body.sendNote, /Nothing here has been posted/);
  assert.match(body.law, /reported, never invented/);
  assert.equal(body.counts.providerCalls, 0, "drafting was switched off, so no provider may be charged");
  assert.equal(body.sources.length, 2, "every source accounts for itself, reached or not");

  // The headline count is the array, not an aspiration.
  assert.equal(body.counts.withBuyingIntent, body.targets.length);
  const readRows = body.sources.reduce((n, s) => n + s.found, 0);
  assert.equal(body.counts.conversationsFound, readRows, "the total must equal what the sources actually returned");

  for (const s of body.sources) {
    assert.ok(s.note && s.note.length > 20, `source ${s.source} must explain itself`);
    if (!s.ok) {
      // NOT READ MEANS NOT COUNTED. This is the property the whole module exists
      // to hold, and it is the one a confident wrong number would break.
      assert.equal(s.found, 0, `${s.source} could not be read, so it must contribute zero rows`);
      assert.match(s.note, /could not be read/i, "a source that failed must say it could not look");
    }
  }
  const unreadable = body.sources.filter((s) => !s.ok).length;
  if (unreadable > 0) {
    assert.match(body.notes.finding, /never filled in with examples/i);
  }
  // Whatever came back, a target without a destination is not a target.
  for (const t of body.targets) {
    assert.ok(/^https?:\/\//.test(t.url), "every reply target must carry an absolute link");
  }
});

test("the route refuses a request with no search terms rather than sweeping everything", async () => {
  const { NextRequest } = await import("next/server");
  const route = await import("../src/app/api/conversations/route.ts");

  const res = await route.POST(new NextRequest("https://mw.test/api/conversations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ brandId: "brand-test", queries: [] }),
  }));
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /queries\[\] is required/);

  // And a request with no brand never reaches the network at all.
  const noBrand = await route.POST(new NextRequest("https://mw.test/api/conversations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ queries: ["x"] }),
  }));
  assert.equal(noBrand.status, 400);
  assert.match((await noBrand.json()).error, /brandId is required/);
});

test("the GET contract states the cost and the ceiling instead of promising volume", async () => {
  const route = await import("../src/app/api/conversations/route.ts");
  const body = await (await route.GET()).json();

  assert.deepEqual(body.sources, ["reddit", "hackernews"]);
  assert.equal(body.targetPerDay, TARGET_PER_DAY);
  assert.ok(body.cost.finding > 0 && body.cost.perDraft > 0, "both charges must be stated up front");
  assert.match(body.doctrine, /ceiling on work, never a promise of volume/);
  assert.ok(
    !/guarantee|guaranteed|every day you will|15 a day/i.test(JSON.stringify(body)),
    "the contract must not promise a daily volume it cannot control",
  );
});
