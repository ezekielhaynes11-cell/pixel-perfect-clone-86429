import { describe, expect, it, vi, beforeEach } from "vitest";

const { fromMock } = vi.hoisted(() => ({ fromMock: vi.fn() }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: fromMock,
  },
}));

vi.mock("./keywords.server", () => ({
  loadKeywords: vi.fn().mockResolvedValue({ all: [] }),
}));

import {
  dedupeRawBatch,
  hasMeaningfulLeadChange,
  normalizeDiscoveredIso,
  normalizeSourceUrl,
  persistRaws,
} from "./run.server";
import type { RawLead } from "./types";

function makeRawLead(overrides: Partial<RawLead> = {}): RawLead {
  return {
    source: "gdelt",
    source_external_id: "ext-1",
    source_url: "https://example.org/hospital-imaging-rfp",
    title: "Memorial Hermann CT and Cath Lab Expansion RFP",
    raw_text: "Memorial Hermann Health System announces new CT scanner and cath lab procurement.",
    date_discovered: "2026-11-20T10:00:00.000Z",
    raw_payload: {},
    ...overrides,
  };
}

describe("Ingestion deduplication & daily freshness", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("normalizes source URLs by stripping tracking params and trailing slashes", () => {
    expect(
      normalizeSourceUrl("https://Example.ORG/news/cath-lab/?utm_source=rss&utm_medium=email"),
    ).toBe("https://example.org/news/cath-lab");
    expect(normalizeSourceUrl("not-a-url")).toBeNull();
  });

  it("clamps future or invalid date_discovered values to nowMs", () => {
    const nowMs = Date.parse("2026-11-20T12:00:00.000Z");
    expect(normalizeDiscoveredIso("2026-12-31T00:00:00.000Z", nowMs)).toBe(
      "2026-11-20T12:00:00.000Z",
    );
    expect(normalizeDiscoveredIso("invalid-date", nowMs)).toBe("2026-11-20T12:00:00.000Z");
    expect(normalizeDiscoveredIso("2026-11-19T12:00:00.000Z", nowMs)).toBe(
      "2026-11-19T12:00:00.000Z",
    );
  });

  it("deduplicates raw batches by external id, normalized URL, and normalized title", () => {
    const nowMs = Date.parse("2026-11-20T12:00:00.000Z");
    const batch: RawLead[] = [
      makeRawLead({ source: "gdelt", source_external_id: "1" }),
      makeRawLead({
        source: "gdelt",
        source_external_id: "1",
        title: "Different title same ext id",
      }),
      makeRawLead({
        source: "funding_rss",
        source_external_id: "2",
        source_url: "https://example.org/hospital-imaging-rfp/?utm_source=feed",
        title: "Different title same URL",
      }),
      makeRawLead({
        source: "funding_rss",
        source_external_id: "3",
        source_url: "https://other.org/press-release",
        title: "Memorial Hermann CT and Cath Lab Expansion RFP!",
      }),
      makeRawLead({
        source: "sam_gov",
        source_external_id: "4",
        source_url: "https://sam.gov/opp/4",
        title: "VA Oklahoma City MRI System Replacement Solicitation",
      }),
    ];

    const deduped = dedupeRawBatch(batch, nowMs);
    expect(deduped).toHaveLength(2);
    expect(deduped.map((d) => d.source_external_id)).toEqual(["1", "4"]);
  });

  it("ignores timestamp-only churn in hasMeaningfulLeadChange", () => {
    const existing = {
      title: "Texas Health Resources MRI Upgrade",
      summary: "Texas Health Resources is upgrading MRI suites.",
      source_url: "https://example.org/thr-mri",
      date_discovered: "2026-11-10T00:00:00.000Z",
    };

    const restampedStatic = makeRawLead({
      title: "Texas Health Resources MRI Upgrade",
      raw_text: "Texas Health Resources is upgrading MRI suites.",
      source_url: "https://example.org/thr-mri/",
      date_discovered: "2026-11-20T00:00:00.000Z",
    });
    expect(hasMeaningfulLeadChange(existing, restampedStatic)).toBe(false);

    const updatedSummary = makeRawLead({
      title: "Texas Health Resources MRI Upgrade",
      raw_text: "Texas Health Resources expanded the MRI tender to include 3T scanners.",
      source_url: "https://example.org/thr-mri",
      date_discovered: "2026-11-20T00:00:00.000Z",
    });
    expect(hasMeaningfulLeadChange(existing, updatedSummary)).toBe(true);
  });

  it("persistRaws skips unchanged duplicates, skips cross-source URL duplicates, and inserts new leads", async () => {
    const insertedPayloads: Array<Record<string, unknown>> = [];
    const updatedPayloads: Array<Record<string, unknown>> = [];

    fromMock.mockImplementation(() => {
      const state: { mode: string; sourceEq?: string } = { mode: "" };
      const chain = {
        select: vi.fn((cols: string) => {
          state.mode = cols.includes("source_external_id") ? "existing" : "recent";
          return chain;
        }),
        eq: vi.fn((_col: string, val: string) => {
          state.sourceEq = val;
          return chain;
        }),
        in: vi.fn().mockImplementation(async () => {
          if (state.sourceEq === "gdelt") {
            return {
              data: [
                {
                  id: "lead-existing-1",
                  source: "gdelt",
                  source_external_id: "existing-unchanged",
                  source_url: "https://example.org/unchanged",
                  title: "Baylor Scott & White CT Scanner Procurement",
                  summary: "Baylor Scott & White is procuring a CT scanner.",
                  date_discovered: "2026-11-18T00:00:00.000Z",
                },
                {
                  id: "lead-existing-2",
                  source: "gdelt",
                  source_external_id: "existing-changed",
                  source_url: "https://example.org/changed",
                  title: "Methodist Hospital Cath Lab RFP",
                  summary: "Initial RFI for cath lab.",
                  date_discovered: "2026-11-18T00:00:00.000Z",
                },
              ],
              error: null,
            };
          }
          return { data: [], error: null };
        }),
        gte: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue({
          data: [
            {
              source_url: "https://example.org/cross-source-dup",
              title: "Already Ingested Hospital Ultrasound Grant",
            },
          ],
          error: null,
        }),
        update: vi.fn((payload: Record<string, unknown>) => {
          updatedPayloads.push(payload);
          return {
            eq: vi.fn().mockResolvedValue({ error: null }),
          };
        }),
        insert: vi.fn().mockImplementation(async (payload: Record<string, unknown>) => {
          insertedPayloads.push(payload);
          return { error: null };
        }),
      };
      return chain;
    });

    const insertedCount = await persistRaws([
      makeRawLead({
        source: "gdelt",
        source_external_id: "existing-unchanged",
        source_url: "https://example.org/unchanged",
        title: "Baylor Scott & White CT Scanner Procurement",
        raw_text: "Baylor Scott & White is procuring a CT scanner.",
        date_discovered: "2026-11-20T00:00:00.000Z",
      }),
      makeRawLead({
        source: "gdelt",
        source_external_id: "existing-changed",
        source_url: "https://example.org/changed",
        title: "Methodist Hospital Cath Lab RFP",
        raw_text: "Updated RFP adds two interventional radiology suites and CT.",
        date_discovered: "2026-11-20T00:00:00.000Z",
      }),
      makeRawLead({
        source: "funding_rss",
        source_external_id: "rss-dup",
        source_url: "https://example.org/cross-source-dup?utm_source=rss",
        title: "Cross-Source Duplicate Story",
        raw_text: "Hospital ultrasound grant announcement.",
      }),
      makeRawLead({
        source: "sam_gov",
        source_external_id: "sam-fresh-1",
        source_url: "https://sam.gov/opp/fresh-1",
        title: "Arkansas VA Medical Center MRI & Patient Monitoring RFP",
        raw_text: "Solicitation for new MRI and ICU patient monitoring system in Little Rock, AR.",
      }),
    ]);

    expect(insertedCount).toBe(1);
    expect(updatedPayloads).toHaveLength(1);
    expect(updatedPayloads[0]).toMatchObject({
      summary: "Updated RFP adds two interventional radiology suites and CT.",
      enriched: false,
    });
    expect(insertedPayloads).toHaveLength(1);
    expect(insertedPayloads[0]).toMatchObject({
      source: "sam_gov",
      source_external_id: "sam-fresh-1",
      enriched: false,
    });
  });
});
