import { logWarn } from "../logger.server";
import { loadKeywords, matchesAnyKeyword } from "./keywords.server";
import { getDayOfYearIndex, isWithinRecencyWindow, selectRotatedSlice } from "./query-rotation.server";
import type { RawLead } from "./types";
import { PHILLIPS_KEYWORDS } from "./types";

// Free Reddit JSON API — no auth required. ~60 req/min/IP with a custom UA.
const SUBS_POOL = [
  "emergencymedicine",
  "IcuRn",
  "Radiology",
  "POCUS",
  "medicine",
  "anesthesiology",
  "medlabprofessionals",
  "cardiology",
  "biomedicalengineering",
] as const;

const SUBS_PER_RUN = 5;
const DEFAULT_MAX_AGE_DAYS = 14;
const UA = "PhilipsLeadRadar/1.0";

interface RedditPost {
  id: string;
  title: string;
  selftext?: string;
  permalink: string;
  created_utc: number;
  subreddit: string;
  author?: string;
  url?: string;
}

interface RedditListing {
  data?: {
    children?: Array<{ data?: RedditPost }>;
  };
}

export async function fetchReddit(
  opts: { perSub?: number; maxAgeDays?: number; now?: Date } = {},
): Promise<RawLead[]> {
  const { perSub = 25, maxAgeDays = DEFAULT_MAX_AGE_DAYS, now = new Date() } = opts;
  const kw = await loadKeywords();
  // Require equipment, vendor, or clinical focus terms (not bare complaintPhrases alone)
  const matchTerms = Array.from(
    new Set([...kw.vendors, ...kw.products, ...kw.focusConcepts, ...PHILLIPS_KEYWORDS]),
  );
  const subs = selectRotatedSlice(SUBS_POOL, SUBS_PER_RUN, getDayOfYearIndex(now));

  const settled = await Promise.allSettled(
    subs.map(async (sub): Promise<RawLead[]> => {
      const response = await fetch(`https://www.reddit.com/r/${sub}/new.json?limit=${perSub}`, {
        headers: { "User-Agent": UA, Accept: "application/json" },
        signal: AbortSignal.timeout(6_000),
      });
      if (!response.ok) return [];
      const json = (await response.json()) as RedditListing;
      const posts = (json.data?.children ?? []).map((c) => c.data).filter(Boolean) as RedditPost[];
      const subLeads: RawLead[] = [];
      for (const p of posts) {
        const createdIso = new Date(p.created_utc * 1000).toISOString();
        if (!isWithinRecencyWindow(createdIso, maxAgeDays, now.getTime())) continue;
        const haystack = `${p.title}\n${p.selftext ?? ""}`;
        const hits = matchesAnyKeyword(haystack, matchTerms);
        if (hits.length === 0) continue;
        const permalink = `https://www.reddit.com${p.permalink}`;
        subLeads.push({
          source: "reddit",
          source_external_id: `reddit:${p.id}`,
          source_url: permalink,
          title: p.title.slice(0, 280),
          raw_text: [
            `Subreddit: r/${p.subreddit}`,
            `Author: ${p.author ?? "anon"}`,
            `Posted: ${createdIso}`,
            `Matched terms: ${hits.join(", ")}`,
            `URL: ${permalink}`,
            "",
            "Title:",
            p.title,
            "",
            "Body:",
            (p.selftext ?? "").slice(0, 1800),
          ].join("\n"),
          date_discovered: createdIso,
          raw_payload: p as unknown as Record<string, unknown>,
        });
      }
      return subLeads;
    }),
  );

  const results: RawLead[] = [];
  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i];
    if (outcome.status === "fulfilled") {
      results.push(...outcome.value);
    } else {
      logWarn("ingest.reddit", "Reddit subreddit fetch failed", {
        subreddit: subs[i],
        error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
      });
    }
  }
  return results;
}
