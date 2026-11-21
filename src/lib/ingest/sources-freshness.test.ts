import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchBluesky } from "./bluesky.server";
import { fetchClinicalTrials } from "./clinicaltrials.server";
import { fetchCmsOpenPayments } from "./cms-open-payments.server";
import { fetchGdelt } from "./gdelt.server";
import { passesMedicalGate } from "./medical-gate";
import { fetchOpenFda } from "./openfda.server";
import {
  getDayOfYearIndex,
  isWithinRecencyWindow,
  parseSafeIsoDate,
  selectRotatedSlice,
} from "./query-rotation.server";
import { fetchReddit } from "./reddit.server";
import { fetchRuralRht } from "./rural-rht.server";
import type { RawLead } from "./types";

describe("query-rotation and recency helpers", () => {
  it("rotates slices deterministically across consecutive days", () => {
    const items = ["a", "b", "c", "d", "e"] as const;
    const day0 = new Date("2026-11-20T12:00:00Z");
    const day1 = new Date("2026-11-21T12:00:00Z");

    const idx0 = getDayOfYearIndex(day0);
    const idx1 = getDayOfYearIndex(day1);
    expect(idx1).toBe(idx0 + 1);

    const slice0 = selectRotatedSlice(items, 2, idx0);
    const slice1 = selectRotatedSlice(items, 2, idx1);
    expect(slice0).toHaveLength(2);
    expect(slice1).toHaveLength(2);
    expect(slice0[0]).not.toBe(slice1[0]);
  });

  it("safely parses valid dates and rejects invalid ones", () => {
    expect(parseSafeIsoDate("2026-11-20")).toBe("2026-11-20T00:00:00.000Z");
    expect(parseSafeIsoDate("not-a-date")).toBeNull();
    expect(parseSafeIsoDate("")).toBeNull();
  });

  it("checks recency window bounds accurately", () => {
    const now = new Date("2026-11-21T00:00:00Z").getTime();
    expect(isWithinRecencyWindow("2026-11-18T00:00:00Z", 7, now)).toBe(true);
    expect(isWithinRecencyWindow("2026-11-01T00:00:00Z", 7, now)).toBe(false);
    expect(isWithinRecencyWindow("invalid", 7, now)).toBe(false);
  });
});

describe("hardened medical-gate filtering", () => {
  it("blocks non-imaging openFDA recalls and generic social chatter", () => {
    const orthoRecall: RawLead = {
      source: "openfda",
      source_external_id: "Z-0001-2026",
      source_url: "https://www.accessdata.fda.gov/",
      title: "Class II — OrthoCorp: Titanium Orthopedic Screw",
      raw_text: "Product: Titanium Orthopedic Screw for spine fixation",
      date_discovered: "2026-11-20T00:00:00Z",
      raw_payload: {},
    };
    expect(passesMedicalGate(orthoRecall)).toBe(false);

    const genericSocial: RawLead = {
      source: "reddit",
      source_external_id: "reddit:abc",
      source_url: "https://reddit.com/r/medicine/1",
      title: "Long shift at the hospital today",
      raw_text: "Every nurse and physician on our floor is exhausted.",
      date_discovered: "2026-11-20T00:00:00Z",
      raw_payload: {},
    };
    expect(passesMedicalGate(genericSocial)).toBe(false);
  });

  it("allows imaging openFDA recalls and territory/equipment social signals", () => {
    const ultrasoundRecall: RawLead = {
      source: "openfda",
      source_external_id: "Z-0002-2026",
      source_url: "https://www.accessdata.fda.gov/",
      title: "Class I — Competitor: Diagnostic Ultrasound Transducer",
      raw_text: "Product: Diagnostic Ultrasound Transducer System",
      date_discovered: "2026-11-20T00:00:00Z",
      raw_payload: {},
    };
    expect(passesMedicalGate(ultrasoundRecall)).toBe(true);

    const txHospitalPost: RawLead = {
      source: "reddit",
      source_external_id: "reddit:xyz",
      source_url: "https://reddit.com/r/Radiology/2",
      title: "Houston TX hospital upgrading CT scanner fleet",
      raw_text: "Our radiology department in Texas is replacing aging equipment.",
      date_discovered: "2026-11-20T00:00:00Z",
      raw_payload: {},
    };
    expect(passesMedicalGate(txHospitalPost)).toBe(true);
  });
});

describe("connector recency, sorting, and daily rotation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("openFDA sorts by recall_initiation_date:desc and filters terminated/non-imaging recalls", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          results: [
            {
              recall_number: "Z-100",
              recalling_firm: "GE HealthCare",
              classification: "Class I",
              product_description: "Vivid E95 Ultrasound System",
              reason_for_recall: "Image freeze",
              status: "Ongoing",
              recall_initiation_date: "20261115",
            },
            {
              recall_number: "Z-101",
              recalling_firm: "OrthoCo",
              classification: "Class II",
              product_description: "Orthopedic Bone Screw",
              reason_for_recall: "Packaging",
              status: "Ongoing",
              recall_initiation_date: "20261114",
            },
            {
              recall_number: "Z-102",
              recalling_firm: "Mindray",
              classification: "Class II",
              product_description: "Patient Monitor",
              reason_for_recall: "Labeling",
              status: "Terminated",
              recall_initiation_date: "20261110",
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const leads = await fetchOpenFda({ daysBack: 30 });
    expect(fetchMock.mock.calls[0]?.[0]).toContain("sort=recall_initiation_date:desc");
    expect(leads).toHaveLength(1);
    expect(leads[0].source_external_id).toBe("Z-100");
    expect(leads[0].date_discovered).toBe("2026-11-15T00:00:00.000Z");
  });

  it("ClinicalTrials sorts by LastUpdatePostDate:desc and rotates modality slice daily", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(JSON.stringify({ studies: [] }), { status: 200 }));

    await fetchClinicalTrials({ now: new Date("2026-11-20T00:00:00Z") });
    await fetchClinicalTrials({ now: new Date("2026-11-21T00:00:00Z") });

    const url1 = String(fetchMock.mock.calls[0]?.[0]);
    const url2 = String(fetchMock.mock.calls[1]?.[0]);
    expect(url1).toContain("sort=LastUpdatePostDate%3Adesc");
    expect(url1).not.toBe(url2);
  });

  it("CMS Open Payments falls back from 2024 to 2023 on 404 and rotates offset daily", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("general-payments-2024")) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(
        JSON.stringify({
          results: [
            {
              Physician_First_Name: "Jane",
              Physician_Last_Name: "Doe",
              Recipient_State: "TX",
              Submitting_Applicable_Manufacturer_or_Applicable_GPO_Name: "GE Healthcare",
              Total_Amount_of_Payment_USDollars: "12000",
              Date_of_Payment: "2023-08-15",
            },
          ],
        }),
        { status: 200 },
      );
    });

    const leads = await fetchCmsOpenPayments({
      territoryState: "TX",
      now: new Date("2026-11-21T00:00:00Z"),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("offset=");
    expect(leads).toHaveLength(1);
    expect(leads[0].source_external_id).toContain("op-2023-");
    expect(leads[0].date_discovered).toBe("2023-08-15T00:00:00.000Z");
  });

  it("Rural RHT rotates CAH offset across days and preserves grant Start Date", async () => {
    const requestedOffsets: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://data.cms.gov/")) {
        const parsed = new URL(url);
        requestedOffsets.push(parsed.searchParams.get("offset") ?? "");
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }
      if (url.includes("usaspending.gov")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                "Award ID": "H54RH123",
                "Recipient Name": "RURAL HOSPITAL TX",
                "Start Date": "2026-06-01",
                "End Date": "2027-09-30",
                "Award Amount": 500000,
                Description: "Rural ultrasound telehealth",
                "Place of Performance State Code": "TX",
                generated_internal_id: "GRANT_TX_1",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ data: { oppHits: [] } }), { status: 200 });
    });

    const day1 = await fetchRuralRht({ cahPerState: 10, now: new Date("2026-11-20T00:00:00Z") });
    await fetchRuralRht({ cahPerState: 10, now: new Date("2026-11-21T00:00:00Z") });

    expect(day1[0]?.date_discovered).toBe("2026-06-01T00:00:00.000Z");
    expect(new Set(requestedOffsets).size).toBeGreaterThan(1);
  });

  it("Reddit, Bluesky, and GDELT drop stale posts outside recency window", async () => {
    const now = new Date("2026-11-21T00:00:00Z");
    const staleEpoch = Math.floor(new Date("2026-09-01T00:00:00Z").getTime() / 1000);
    const freshEpoch = Math.floor(new Date("2026-11-20T00:00:00Z").getTime() / 1000);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("reddit.com")) {
        return new Response(
          JSON.stringify({
            data: {
              children: [
                {
                  data: {
                    id: "old1",
                    title: "Old POCUS ultrasound question",
                    permalink: "/r/POCUS/1",
                    created_utc: staleEpoch,
                    subreddit: "POCUS",
                  },
                },
                {
                  data: {
                    id: "new1",
                    title: "Fresh POCUS ultrasound question",
                    permalink: "/r/POCUS/2",
                    created_utc: freshEpoch,
                    subreddit: "POCUS",
                  },
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("bsky.app")) {
        return new Response(
          JSON.stringify({
            posts: [
              {
                uri: "at://did:plc:1/app.bsky.feed.post/old",
                cid: "c1",
                record: { text: "Old POCUS ultrasound", createdAt: "2026-10-01T00:00:00Z" },
              },
              {
                uri: "at://did:plc:1/app.bsky.feed.post/new",
                cid: "c2",
                record: { text: "Fresh POCUS ultrasound", createdAt: "2026-11-20T00:00:00Z" },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          articles: [
            {
              url: "https://example.com/old",
              title: "Old TX hospital",
              language: "English",
              seendate: "20261001T000000Z",
            },
            {
              url: "https://example.com/new",
              title: "Fresh TX hospital",
              language: "English",
              seendate: "20261120T120000Z",
            },
          ],
        }),
        { status: 200 },
      );
    });

    const redditLeads = await fetchReddit({ now });
    const bskyLeads = await fetchBluesky({ now });
    const gdeltLeads = await fetchGdelt({ now });

    expect(redditLeads.some((l) => l.source_external_id === "reddit:new1")).toBe(true);
    expect(redditLeads.some((l) => l.source_external_id === "reddit:old1")).toBe(false);
    expect(bskyLeads).toHaveLength(1);
    expect(bskyLeads[0].title).toContain("Fresh POCUS");
    expect(gdeltLeads).toHaveLength(1);
    expect(gdeltLeads[0].title).toContain("Fresh TX");
  });
});
