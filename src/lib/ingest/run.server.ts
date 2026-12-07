import { z } from "zod";
import { isUniqueViolation } from "../supabase-errors";
import { logError, logInfo, logWarn } from "../logger.server";
import { recordCronRefreshOutcome } from "../refresh.functions";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { fetchGdelt } from "./gdelt.server";
import { fetchOpenFda } from "./openfda.server";
import { fetchSamGov } from "./sam-gov.server";
import { fetchClinicalTrials } from "./clinicaltrials.server";
import { fetchCmsOpenPayments } from "./cms-open-payments.server";
import { fetchReddit } from "./reddit.server";
import { fetchBluesky } from "./bluesky.server";
import { fetchFundingRss } from "./funding-rss.server";
import { fetchRuralRht } from "./rural-rht.server";
import { enrichRawLead } from "./enrich.server";
import { passesMedicalGate, sanitizeErrorText } from "./medical-gate";
import { attachPhysiciansToLead, type PhysicianLookupInput } from "./nppes.server";
import { backfillApolloForLinkedPhysicians } from "@/lib/apollo/service.server";
import { STATE_NAME_TO_CODE as STATE_TO_CODE, territoryMatchesStates } from "@/lib/territory";
import type { LeadSource, RawLead } from "./types";

// Heuristic: filter out Reddit usernames (junk names that won't match NPPES).
function looksLikeRedditUsername(name: string): boolean {
  const n = name.trim();
  if (n.length < 4) return true;
  if (n.startsWith("u/") || n.startsWith("/u/")) return true;
  if (n.includes("_") || n.includes("-")) return true;
  if (!n.includes(" ")) {
    // Single token: very likely a handle, especially if it has digits
    if (/\d/.test(n)) return true;
    return true;
  }
  return false;
}

export interface IngestionSummary {
  source: string;
  fetched: number;
  inserted: number;
  enriched: number;
  error?: string;
}

interface SavedSearchFilter {
  hospitals?: string[];
  specialties?: string[];
  sources?: string[];
  states?: string[];
  accountTypes?: string[];
  signalTypes?: string[];
  vendors?: string[];
  minConfidence?: number;
}

type SourceSpec = { name: string; sourceFilter: LeadSource[]; fn: () => Promise<RawLead[]> };

function buildSources(): SourceSpec[] {
  const samKey = process.env.SAM_GOV_API_KEY;
  // fetchGdelt produces three different `source` values internally
  // (gdelt / gdelt_m_and_a / gdelt_va_funding). Treat the call as a single
  // ingestion-run entry but bucket inserts by their own source for clarity.
  return [
    {
      name: "rural_rht",
      sourceFilter: ["rural_rht"],
      fn: () => fetchRuralRht({}),
    },
    {
      name: "sam_gov",
      sourceFilter: ["sam_gov"],
      fn: () => fetchSamGov({ apiKey: samKey }),
    },
    { name: "openfda", sourceFilter: ["openfda"], fn: () => fetchOpenFda({}) },
    {
      name: "gdelt",
      sourceFilter: ["gdelt", "gdelt_m_and_a", "gdelt_va_funding"],
      fn: () => fetchGdelt({}),
    },
    { name: "clinicaltrials", sourceFilter: ["clinicaltrials"], fn: () => fetchClinicalTrials({}) },
    { name: "reddit", sourceFilter: ["reddit"], fn: () => fetchReddit({}) },
    { name: "bluesky", sourceFilter: ["bluesky"], fn: () => fetchBluesky({}) },
    { name: "funding_rss", sourceFilter: ["funding_rss"], fn: () => fetchFundingRss() },
    {
      name: "cms_open_payments",
      sourceFilter: ["cms_open_payments"],
      fn: async () => {
        const states = ["OK", "AR", "LA", "TX"];
        const settled = await Promise.allSettled(
          states.map(async (s) => {
            try {
              return await fetchCmsOpenPayments({ territoryState: s });
            } catch (e) {
              logWarn("ingest.cms_open_payments", "CMS Open Payments state fetch failed", {
                state: s,
                error: e instanceof Error ? e.message : String(e),
              });
              return [] as RawLead[];
            }
          }),
        );
        return settled.flatMap((res) => (res.status === "fulfilled" ? res.value : []));
      },
    },
  ];
}

export const INGESTION_SOURCE_NAMES = [
  "rural_rht",
  "sam_gov",
  "openfda",
  "gdelt",
  "clinicaltrials",
  "reddit",
  "bluesky",
  "funding_rss",
  "cms_open_payments",
] as const;
export type IngestionSourceName = (typeof INGESTION_SOURCE_NAMES)[number];

interface RunOneSourceOptions {
  enrichLimit?: number;
  deadlineMs?: number;
}

const PER_SOURCE_HTTP_ENRICH_LIMIT = 12;
const PER_SOURCE_HTTP_DEADLINE_MS = 22_000;

async function runOneSource(
  src: SourceSpec,
  opts: RunOneSourceOptions = {},
): Promise<{ summary: IngestionSummary; enrichedIds: string[] }> {
  const runRow = await supabaseAdmin
    .from("ingestion_runs")
    .insert({ source: src.name })
    .select()
    .single();
  if (runRow.error) {
    logWarn("ingest", "Failed to create ingestion_runs row", {
      source: src.name,
      error: runRow.error.message,
    });
  }
  const runId = runRow.data?.id;
  const enrichedIds: string[] = [];
  try {
    const raws = await src.fn();
    const inserted = await persistRaws(raws);
    let enrichedTotal = 0;
    for (const s of src.sourceFilter) {
      if (opts.deadlineMs && Date.now() >= opts.deadlineMs) {
        logWarn("ingest", "Skipping remaining enrichment due to request deadline", {
          source: src.name,
          subSource: s,
        });
        break;
      }
      const ids = await enrichPending(s, opts);
      enrichedIds.push(...ids);
      enrichedTotal += ids.length;
    }
    if (runId) {
      const { error: updateRunErr } = await supabaseAdmin
        .from("ingestion_runs")
        .update({
          finished_at: new Date().toISOString(),
          fetched_count: raws.length,
          new_count: inserted,
          enriched_count: enrichedTotal,
          status: "ok",
        })
        .eq("id", runId);
      if (updateRunErr) {
        logWarn("ingest", "Failed to update ingestion_runs row on success", {
          source: src.name,
          error: updateRunErr.message,
        });
      }
    }
    return {
      summary: { source: src.name, fetched: raws.length, inserted, enriched: enrichedTotal },
      enrichedIds,
    };
  } catch (e) {
    const rawMsg = e instanceof Error ? e.message : String(e);
    const msg = sanitizeErrorText(rawMsg);
    logError("ingest", "Ingestion failed for source", { source: src.name, error: msg });
    if (runId) {
      const { error: updateErr } = await supabaseAdmin
        .from("ingestion_runs")
        .update({
          finished_at: new Date().toISOString(),
          status: "error",
          error: msg,
        })
        .eq("id", runId);
      if (updateErr) {
        logWarn("ingest", "Failed to update ingestion_runs row on error", {
          source: src.name,
          error: updateErr.message,
        });
      }
    }
    return {
      summary: { source: src.name, fetched: 0, inserted: 0, enriched: 0, error: msg },
      enrichedIds,
    };
  }
}

export async function runIngestionForSource(
  name: IngestionSourceName,
  forUserId?: string,
): Promise<IngestionSummary> {
  const src = buildSources().find((s) => s.name === name);
  if (!src) throw new Error(`Unknown ingestion source: ${name}`);
  const { summary, enrichedIds } = await runOneSource(src, {
    enrichLimit: PER_SOURCE_HTTP_ENRICH_LIMIT,
    deadlineMs: Date.now() + PER_SOURCE_HTTP_DEADLINE_MS,
  });
  if (enrichedIds.length > 0) {
    try {
      await evaluateAlerts(enrichedIds, forUserId);
    } catch (e) {
      logWarn("ingest", "Alerts evaluation failed", {
        source: name,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return summary;
}

export async function runIngestion(forUserId?: string): Promise<IngestionSummary[]> {
  const sources = buildSources();
  const summaries: IngestionSummary[] = [];
  const newlyEnrichedIds: string[] = [];
  for (const src of sources) {
    const { summary, enrichedIds } = await runOneSource(src);
    summaries.push(summary);
    newlyEnrichedIds.push(...enrichedIds);
  }
  if (newlyEnrichedIds.length > 0) {
    try {
      await evaluateAlerts(newlyEnrichedIds, forUserId);
    } catch (e) {
      logWarn("ingest", "Alerts evaluation failed", {
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  try {
    await backfillApolloForLinkedPhysicians({ limit: 50 });
  } catch (e) {
    logWarn("ingest", "Apollo backfill failed", {
      error: e instanceof Error ? e.message : String(e),
    });
  }
  const sourcesOk = summaries.filter((s) => !s.error).length;
  const sourcesFailed = summaries.filter((s) => Boolean(s.error)).length;
  const recordsScanned = summaries.reduce((acc, s) => acc + s.fetched, 0);
  const recordsUpdated = summaries.reduce((acc, s) => acc + s.inserted, 0);
  const firstError = summaries.find((s) => s.error)?.error;
  await recordCronRefreshOutcome({
    ok: sourcesOk > 0 || sourcesFailed === 0,
    trigger: "cron",
    recordsScanned,
    recordsUpdated,
    sourcesOk,
    sourcesFailed,
    ...(firstError ? { errorMessage: firstError } : {}),
  });
  return summaries;
}

const TRACKING_QUERY_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
]);

/** Normalize a lead title for semantic duplicate detection across sources/runs. */
export function normalizeLeadTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Normalize a source URL for cross-source deduplication (strips tracking params and trailing slash). */
export function normalizeSourceUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (TRACKING_QUERY_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.hash = "";
    const normalizedPath = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${normalizedPath}${parsed.search}`;
  } catch {
    return null;
  }
}

/** Normalize and clamp `date_discovered` to a valid ISO timestamp no later than `nowMs`. */
export function normalizeDiscoveredIso(
  rawDate: string | null | undefined,
  nowMs = Date.now(),
): string {
  if (!rawDate) return new Date(nowMs).toISOString();
  const parsedMs = Date.parse(rawDate);
  if (Number.isNaN(parsedMs)) return new Date(nowMs).toISOString();
  const maxAllowedMs = nowMs + 5 * 60 * 1000;
  return new Date(parsedMs > maxAllowedMs ? nowMs : parsedMs).toISOString();
}

/** Deduplicate a batch of raw leads by `(source, source_external_id)`, normalized URL, and normalized title. */
export function dedupeRawBatch(raws: RawLead[], nowMs = Date.now()): RawLead[] {
  const seenExternalIds = new Set<string>();
  const seenUrls = new Set<string>();
  const seenTitles = new Set<string>();
  const deduped: RawLead[] = [];

  for (const r of raws) {
    const extKey = `${r.source}::${r.source_external_id}`;
    if (seenExternalIds.has(extKey)) continue;

    const normUrl = normalizeSourceUrl(r.source_url);
    if (normUrl && seenUrls.has(normUrl)) continue;

    const normTitle = normalizeLeadTitle(r.title);
    if (normTitle.length >= 15 && seenTitles.has(normTitle)) continue;

    seenExternalIds.add(extKey);
    if (normUrl) seenUrls.add(normUrl);
    if (normTitle.length >= 15) seenTitles.add(normTitle);

    deduped.push({
      ...r,
      date_discovered: normalizeDiscoveredIso(r.date_discovered, nowMs),
    });
  }
  return deduped;
}

/**
 * Determine whether an incoming lead has meaningful content updates compared to an existing row.
 * Ignores timestamp-only churn from static connectors that stamp `new Date()` on unchanged items.
 */
export function hasMeaningfulLeadChange(
  existing: {
    title: string;
    summary: string | null;
    source_url: string | null;
    date_discovered: string;
  },
  incoming: RawLead,
): boolean {
  const titleChanged =
    normalizeLeadTitle(existing.title) !== normalizeLeadTitle(incoming.title.slice(0, 500));
  const incomingSummary = incoming.raw_text.slice(0, 600).trim();
  const existingSummary = (existing.summary ?? "").trim();
  const summaryChanged = incomingSummary.length > 0 && incomingSummary !== existingSummary;
  const existingUrl = normalizeSourceUrl(existing.source_url);
  const incomingUrl = normalizeSourceUrl(incoming.source_url);
  const urlChanged = Boolean(incomingUrl && incomingUrl !== existingUrl);

  return titleChanged || summaryChanged || urlChanged;
}

const RECENT_DEDUPE_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;

interface ExistingLeadRecord {
  id: string;
  source: string;
  source_external_id: string;
  source_url: string | null;
  title: string;
  summary: string | null;
  date_discovered: string;
}

export async function persistRaws(raws: RawLead[]): Promise<number> {
  if (raws.length === 0) return 0;
  // Load active vendor/product/focus terms to extend the gate with project-specific signals.
  let extraTerms: string[] = [];
  try {
    const { loadKeywords } = await import("./keywords.server");
    const kw = await loadKeywords();
    extraTerms = kw.all;
  } catch (e) {
    logWarn("ingest", "Keyword load failed for medical gate; using built-in clinical terms", {
      error: e instanceof Error ? e.message : String(e),
    });
  }

  let gated = 0;
  const passing: RawLead[] = [];
  for (const r of raws) {
    if (!passesMedicalGate(r, extraTerms)) {
      gated++;
      continue;
    }
    passing.push(r);
  }

  const dedupedBatch = dedupeRawBatch(passing);
  const batchDupes = passing.length - dedupedBatch.length;
  if (dedupedBatch.length === 0) {
    if (gated > 0) {
      logInfo("ingest", "Lead persistence summary", {
        total: raws.length,
        gated,
        batchDupes: 0,
        skippedDupes: 0,
        updated: 0,
        inserted: 0,
      });
    }
    return 0;
  }

  // Fetch existing rows by (source, source_external_id) for this batch so we can
  // skip unchanged leads and selectively refresh meaningfully updated ones.
  const existingByKey = new Map<string, ExistingLeadRecord>();
  const bySource = new Map<string, string[]>();
  for (const r of dedupedBatch) {
    const list = bySource.get(r.source) ?? [];
    list.push(r.source_external_id);
    bySource.set(r.source, list);
  }

  for (const [source, extIds] of bySource.entries()) {
    const { data: existingRows, error: existingErr } = await supabaseAdmin
      .from("leads")
      .select("id, source, source_external_id, source_url, title, summary, date_discovered")
      .eq("source", source)
      .in("source_external_id", extIds);
    if (existingErr) {
      logWarn("ingest", "Failed to query existing leads for dedupe", {
        source,
        error: existingErr.message,
      });
      continue;
    }
    for (const row of (existingRows ?? []) as ExistingLeadRecord[]) {
      existingByKey.set(`${row.source}::${row.source_external_id}`, row);
    }
  }

  // Cross-source dedupe against recent leads by normalized URL and normalized title.
  // Skip this query entirely if every item in the batch already exists by external id.
  const recentUrls = new Set<string>();
  const recentTitles = new Set<string>();
  const hasPotentialInserts = dedupedBatch.some(
    (r) => !existingByKey.has(`${r.source}::${r.source_external_id}`),
  );
  if (hasPotentialInserts) {
    const recentCutoffIso = new Date(Date.now() - RECENT_DEDUPE_WINDOW_MS).toISOString();
    const { data: recentRows, error: recentErr } = await supabaseAdmin
      .from("leads")
      .select("source_url, title")
      .gte("date_ingested", recentCutoffIso)
      .limit(300);
    if (recentErr) {
      logWarn("ingest", "Failed to query recent leads for cross-source dedupe", {
        error: recentErr.message,
      });
    } else {
      for (const row of recentRows ?? []) {
        const u = normalizeSourceUrl(row.source_url);
        if (u) recentUrls.add(u);
        const t = normalizeLeadTitle(row.title ?? "");
        if (t.length >= 15) recentTitles.add(t);
      }
    }
  }

  let inserted = 0;
  let updated = 0;
  let skippedDupes = 0;

  for (const r of dedupedBatch) {
    const key = `${r.source}::${r.source_external_id}`;
    const existing = existingByKey.get(key);
    if (existing) {
      if (!hasMeaningfulLeadChange(existing, r)) {
        skippedDupes++;
        continue;
      }
      const { error: updateErr } = await supabaseAdmin
        .from("leads")
        .update({
          source_url: r.source_url,
          title: r.title.slice(0, 500),
          summary: r.raw_text.slice(0, 600),
          raw_payload: r.raw_payload as never,
          source_contacts: (r.source_contacts ?? null) as never,
          date_discovered: r.date_discovered,
          enriched: false,
        })
        .eq("id", existing.id);
      if (updateErr) {
        logWarn("ingest", "Failed to update changed lead", {
          source: r.source,
          leadId: existing.id,
          error: updateErr.message,
        });
      } else {
        updated++;
      }
      continue;
    }

    const normUrl = normalizeSourceUrl(r.source_url);
    const normTitle = normalizeLeadTitle(r.title);
    if ((normUrl && recentUrls.has(normUrl)) || (normTitle.length >= 15 && recentTitles.has(normTitle))) {
      skippedDupes++;
      continue;
    }

    const { error } = await supabaseAdmin.from("leads").insert({
      source: r.source,
      source_external_id: r.source_external_id,
      source_url: r.source_url,
      title: r.title.slice(0, 500),
      summary: r.raw_text.slice(0, 600),
      raw_payload: r.raw_payload as never,
      source_contacts: (r.source_contacts ?? null) as never,
      date_discovered: r.date_discovered,
      date_ingested: new Date().toISOString(),
      confidence: 0,
      enriched: false,
    });
    if (!error) {
      inserted++;
      if (normUrl) recentUrls.add(normUrl);
      if (normTitle.length >= 15) recentTitles.add(normTitle);
    } else if (isUniqueViolation(error)) {
      skippedDupes++;
    } else {
      logWarn("ingest", "Failed to insert raw lead", {
        source: r.source,
        error: error.message,
      });
    }
  }

  if (gated > 0 || batchDupes > 0 || skippedDupes > 0 || updated > 0) {
    logInfo("ingest", "Lead persistence summary", {
      total: raws.length,
      gated,
      batchDupes,
      skippedDupes,
      updated,
      inserted,
    });
  }
  return inserted;
}

const storedLeadContactsSchema = z.array(
  z.object({
    name: z.string().nullable().default(null),
    title: z.string().nullable().default(null),
    organization: z.string().nullable().default(null),
    email: z.string().nullable().default(null),
    phone: z.string().nullable().default(null),
    address: z.string().nullable().default(null),
    type: z.string().nullable().optional(),
    source_origin: z.string().nullable().optional(),
  }),
);

async function enrichPending(
  source: string,
  opts: RunOneSourceOptions = {},
): Promise<string[]> {
  const limit = opts.enrichLimit ?? 65;
  const { data: pending, error: pendingError } = await supabaseAdmin
    .from("leads")
    .select(
      "id, source, source_external_id, source_url, title, summary, raw_payload, source_contacts, date_discovered",
    )
    .eq("source", source)
    .eq("enriched", false)
    .order("date_ingested", { ascending: false })
    .order("date_discovered", { ascending: false })
    .limit(limit);
  if (pendingError) {
    logWarn("ingest", "Failed to query pending leads for enrichment", {
      source,
      error: pendingError.message,
    });
    return [];
  }
  if (!pending || pending.length === 0) return [];

  const qualifiedIds: string[] = [];
  for (const row of pending) {
    if (opts.deadlineMs && Date.now() >= opts.deadlineMs) {
      logWarn("ingest", "Enrichment batch stopped at deadline; remaining rows deferred", {
        source,
        enrichedSoFar: qualifiedIds.length,
        pendingTotal: pending.length,
      });
      break;
    }
    try {
      const parsedContacts = storedLeadContactsSchema.safeParse(row.source_contacts);
      const existingContacts = parsedContacts.success ? parsedContacts.data : undefined;
      const raw: RawLead = {
        source: row.source as RawLead["source"],
        source_external_id: row.source_external_id,
        source_url: row.source_url ?? "",
        title: row.title,
        raw_text: row.summary ?? row.title,
        date_discovered: row.date_discovered,
        raw_payload: (row.raw_payload as Record<string, unknown>) ?? {},
        source_contacts: existingContacts,
      };
      const enriched = await enrichRawLead(raw);

      // Resolve account_id from the enriched hospital name (best-effort).
      let accountId: string | null = null;
      if (enriched.hospital) {
        const { data: existing } = await supabaseAdmin
          .from("accounts")
          .select("id")
          .eq("name", enriched.hospital)
          .maybeSingle();
        if (existing) accountId = existing.id;
        else {
          const { data: created } = await supabaseAdmin
            .from("accounts")
            .insert({
              name: enriched.hospital,
              state: enriched.territory,
              account_type: enriched.account_type,
              is_va: enriched.account_type === "va",
            })
            .select("id")
            .maybeSingle();
          accountId = created?.id ?? null;
        }
      }

      // Strip role_hint from entities.physicians before storing (use names only in the jsonb blob
      // to keep the existing UI happy); role_hint goes onto lead_physicians.role_hint.
      const physicianNames = enriched.entities.physicians.map((p) => p.name);
      const entitiesForStorage = {
        hospitals: enriched.entities.hospitals,
        physicians: physicianNames,
        equipment: enriched.entities.equipment,
        keywords: enriched.entities.keywords,
      };

      const { error: leadUpdateErr } = await supabaseAdmin
        .from("leads")
        .update({
          summary: enriched.summary,
          confidence: enriched.confidence,
          priority: enriched.priority,
          hospital: enriched.hospital,
          specialty: enriched.specialty,
          territory: enriched.territory,
          entities: entitiesForStorage as never,
          estimated_value_usd: enriched.estimated_value_usd,
          win_probability: enriched.win_probability,
          competitor_incumbent: enriched.competitor_incumbent,
          vendor_mentions: enriched.vendor_mentions,
          account_type: enriched.account_type,
          signal_type: enriched.signal_type,
          account_id: accountId,
          enriched: true,
        })
        .eq("id", row.id);
      if (leadUpdateErr) {
        logWarn("ingest", "Failed to persist enriched lead update", {
          leadId: row.id,
          error: leadUpdateErr.message,
        });
        continue;
      }
      if (enriched.confidence >= 35) {
        qualifiedIds.push(row.id);
      }

      try {
        const refs: PhysicianLookupInput[] = [];
        const territory = enriched.territory?.toLowerCase() ?? "";
        const stateCode =
          STATE_TO_CODE[territory] ?? (territory.length === 2 ? territory.toUpperCase() : null);

        if (source === "cms_open_payments") {
          const payload = raw.raw_payload as { rows?: Array<Record<string, string>> } | undefined;
          const first = payload?.rows?.[0];
          if (first?.Physician_First_Name && first?.Physician_Last_Name) {
            refs.push({
              rawName: `${first.Physician_First_Name} ${first.Physician_Last_Name}`,
              state: first.Recipient_State ?? stateCode,
              role: "cms_payment_recipient",
              roleHint: "cms_payment_recipient",
            });
          }
        }
        for (const phys of enriched.entities.physicians) {
          if (source === "reddit" && looksLikeRedditUsername(phys.name)) continue;
          refs.push({
            rawName: phys.name,
            state: stateCode,
            role: "named_in_source",
            roleHint: phys.role_hint ?? null,
          });
        }
        if (refs.length > 0) await attachPhysiciansToLead(row.id, refs);
      } catch (e) {
        logWarn("ingest", "Physician enrichment failed", {
          leadId: row.id,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    } catch (e) {
      logWarn("ingest", "Lead enrichment failed", {
        leadId: row.id,
        error: e instanceof Error ? e.message : String(e),
      });
      // Mark as enriched with 0 confidence so a single malformed row cannot stall
      // the 65-item enrichment queue on every subsequent run.
      const { error: failMarkErr } = await supabaseAdmin
        .from("leads")
        .update({ enriched: true, confidence: 0 })
        .eq("id", row.id);
      if (failMarkErr) {
        logWarn("ingest", "Failed to mark errored lead as enriched", {
          leadId: row.id,
          error: failMarkErr.message,
        });
      }
    }
  }
  return qualifiedIds;
}

async function evaluateAlerts(newLeadIds: string[], forUserId?: string) {
  const { data: leads } = await supabaseAdmin
    .from("leads")
    .select(
      "id, hospital, specialty, source, confidence, territory, account_type, signal_type, vendor_mentions",
    )
    .in("id", newLeadIds);
  if (!leads || leads.length === 0) return;

  let q = supabaseAdmin
    .from("saved_searches")
    .select("id, user_id, filter, alert_threshold, alerts_enabled")
    .eq("alerts_enabled", true);
  if (forUserId) q = q.eq("user_id", forUserId);
  const { data: searches } = await q;
  if (!searches || searches.length === 0) return;

  const toInsert: Array<{ lead_id: string; user_id: string; saved_search_id: string }> = [];
  for (const s of searches) {
    const f = (s.filter as SavedSearchFilter) ?? {};
    for (const l of leads) {
      if (l.confidence < s.alert_threshold) continue;
      if (f.hospitals?.length && (!l.hospital || !f.hospitals.includes(l.hospital))) continue;
      if (f.specialties?.length && (!l.specialty || !f.specialties.includes(l.specialty))) continue;
      if (f.sources?.length && !f.sources.includes(l.source)) continue;
      // Saved-search states are 2-letter codes ("TX"); leads.territory is stored
      // as a slug ("texas"). Normalize both before comparing, or the alert never
      // fires.
      if (f.states?.length && !territoryMatchesStates(f.states, l.territory)) continue;
      if (f.accountTypes?.length && (!l.account_type || !f.accountTypes.includes(l.account_type)))
        continue;
      if (f.signalTypes?.length && (!l.signal_type || !f.signalTypes.includes(l.signal_type)))
        continue;
      if (f.vendors?.length) {
        const vm = (l.vendor_mentions ?? []) as string[];
        if (!vm.some((v) => f.vendors!.includes(v))) continue;
      }
      if (f.minConfidence && l.confidence < f.minConfidence) continue;
      toInsert.push({ lead_id: l.id, user_id: s.user_id, saved_search_id: s.id });
    }
  }
  if (toInsert.length === 0) return;
  const { error: alertErr } = await supabaseAdmin.from("alerts").insert(toInsert);
  if (alertErr) {
    logWarn("ingest", "Failed to insert alerts", {
      count: toInsert.length,
      error: alertErr.message,
    });
  }
}
