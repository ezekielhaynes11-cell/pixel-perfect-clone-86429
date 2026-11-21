import { z } from "zod";
import { logWarn } from "../logger.server";
import { sanitizeErrorText } from "./medical-gate";
import { getDayOfYearIndex, parseSafeIsoDate, selectRotatedSlice } from "./query-rotation.server";
import type { RawLead, LeadContact } from "./types";
import { PHILLIPS_KEYWORDS } from "./types";

const SAM_BASE = "https://api.sam.gov/opportunities/v2/search";
const USASPENDING_BASE = "https://api.usaspending.gov/api/v2/search/spending_by_award/";
const NIH_REPORTER_BASE = "https://api.reporter.nih.gov/v2/projects/search";

const SAM_TIMEOUT_MS = 8_000;
const FALLBACK_TIMEOUT_MS = 10_000;
const USER_AGENT = "YieldArchitect/1.0 (PhilipsMedicalSalesIntelligence)";

const TERRITORY_STATE_CODES = ["TX", "OK", "AR", "LA"] as const;

const TERRITORY_STATE_NAMES = new Set([
  "Texas",
  "Oklahoma",
  "Arkansas",
  "Louisiana",
  ...TERRITORY_STATE_CODES,
]);

const STATE_CODE_TO_NAME: Record<string, string> = {
  TX: "Texas",
  OK: "Oklahoma",
  AR: "Arkansas",
  LA: "Louisiana",
};

const USASPENDING_MEDICAL_SIGNAL_RX =
  /\b(ultrasound|sonograph|doppler|echocard|imaging|radiolog|mri|pet\/ct|ct\s+scan|x-ray|fluoroscop|cath|ivus|avvigo|ecg|ekg|monitor|ventilator|defibrillator|transducer|pacs|ge\s+precision|ge\s+healthcare|siemens\s+medical|siemens\s+healthineers|mindray|sonosite|fujifilm|canon\s+medical|samsung\s+medison|philips)\b/i;

const NON_CLINICAL_NOISE_RX =
  /\b(stair\s*lift|elevator|wheelchair|prosthetic|scooter|mattress|small\s+animal|animal\s+core)\b/i;

class SamAuthError extends Error {
  readonly status: number;

  constructor(status: number, detail: string) {
    super(`SAM.gov ${status}: ${detail}`);
    this.name = "SamAuthError";
    this.status = status;
  }
}

const samAddressSchema = z
  .object({
    name: z.string().nullish(),
    streetAddress: z.string().nullish(),
    streetAddress2: z.string().nullish(),
    city: z.string().nullish(),
    state: z.string().nullish(),
    zip: z.string().nullish(),
    countryCode: z.string().nullish(),
  })
  .passthrough();

const samPointOfContactSchema = z
  .object({
    type: z.string().nullish(),
    fullName: z.string().nullish(),
    firstName: z.string().nullish(),
    middleName: z.string().nullish(),
    lastName: z.string().nullish(),
    title: z.string().nullish(),
    email: z.string().nullish(),
    phone: z.string().nullish(),
    fax: z.string().nullish(),
  })
  .passthrough();

const samOpportunitySchema = z
  .object({
    noticeId: z.string(),
    title: z.string().nullish(),
    description: z.string().nullish(),
    postedDate: z.string().nullish(),
    type: z.string().nullish(),
    department: z.string().nullish(),
    subTier: z.string().nullish(),
    uiLink: z.string().nullish(),
    responseDeadLine: z.string().nullish(),
    placeOfPerformance: z
      .object({
        city: z.object({ name: z.string().nullish() }).nullish(),
        state: z.object({ name: z.string().nullish(), code: z.string().nullish() }).nullish(),
      })
      .nullish(),
    award: z.object({ amount: z.union([z.string(), z.number()]).nullish() }).nullish(),
    pointOfContact: z.array(samPointOfContactSchema).nullish(),
    officeAddress: samAddressSchema.nullish(),
  })
  .passthrough();

const samResponseSchema = z.object({
  opportunitiesData: z.array(samOpportunitySchema).nullish(),
});

const usaSpendingAwardSchema = z
  .object({
    "Award ID": z.string().nullish(),
    "Recipient Name": z.string().nullish(),
    "Start Date": z.string().nullish(),
    "End Date": z.string().nullish(),
    "Award Amount": z.number().nullish(),
    "Awarding Agency": z.string().nullish(),
    "Awarding Sub Agency": z.string().nullish(),
    "Awarding Office": z.string().nullish(),
    Description: z.string().nullish(),
    "Place of Performance State Code": z.string().nullish(),
    "Place of Performance City Code": z.string().nullish(),
    generated_internal_id: z.string().nullish(),
  })
  .passthrough();

const usaSpendingResponseSchema = z.object({
  results: z.array(usaSpendingAwardSchema).default([]),
});

const nihInvestigatorSchema = z
  .object({
    full_name: z.string().nullish(),
    first_name: z.string().nullish(),
    last_name: z.string().nullish(),
    title: z.string().nullish(),
    is_contact_pi: z.boolean().nullish(),
  })
  .passthrough();

const nihProjectSchema = z
  .object({
    appl_id: z.number().nullish(),
    project_num: z.string().nullish(),
    project_title: z.string().nullish(),
    abstract_text: z.string().nullish(),
    award_amount: z.number().nullish(),
    award_notice_date: z.string().nullish(),
    project_start_date: z.string().nullish(),
    project_end_date: z.string().nullish(),
    organization: z
      .object({
        org_name: z.string().nullish(),
        org_city: z.string().nullish(),
        org_state: z.string().nullish(),
      })
      .nullish(),
    principal_investigators: z.array(nihInvestigatorSchema).nullish(),
  })
  .passthrough();

const nihResponseSchema = z.object({
  results: z.array(nihProjectSchema).default([]),
});

type SamAddress = z.infer<typeof samAddressSchema>;
type SamOpportunity = z.infer<typeof samOpportunitySchema>;

export async function fetchSamGov(
  opts: {
    apiKey?: string;
    daysBack?: number;
    limit?: number;
  } = {},
): Promise<RawLead[]> {
  const { apiKey, daysBack = 30, limit = 50 } = opts;
  const trimmedKey = apiKey?.trim();

  if (!trimmedKey) {
    logWarn(
      "ingest.sam_gov",
      "SAM_GOV_API_KEY not configured; using keyless federal contract and award feeds",
    );
    return fetchResilientFederalFallback({ daysBack: Math.max(daysBack, 180), limit });
  }

  const formatSamDate = (d: Date) => {
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${month}/${day}/${d.getFullYear()}`;
  };
  const to = new Date();
  const from = new Date(Date.now() - daysBack * 86400_000);
  const postedFrom = formatSamDate(from);
  const postedTo = formatSamDate(to);

  let rows: SamOpportunity[];
  try {
    const [batch1, batch2, batch3] = await Promise.all([
      fetchByNaics(trimmedKey, "339112", postedFrom, postedTo, limit),
      fetchByNaics(trimmedKey, "334510", postedFrom, postedTo, limit),
      fetchByNaics(trimmedKey, "334517", postedFrom, postedTo, limit),
    ]);
    const seen = new Set<string>();
    rows = [];
    for (const opportunity of [...batch1, ...batch2, ...batch3]) {
      if (!seen.has(opportunity.noticeId)) {
        seen.add(opportunity.noticeId);
        rows.push(opportunity);
      }
    }
  } catch (err) {
    if (err instanceof SamAuthError || isTimeoutError(err)) {
      logWarn(
        "ingest.sam_gov",
        "SAM.gov unavailable or unauthorized; falling back to keyless federal award feeds",
        { detail: err instanceof Error ? err.message : String(err) },
      );
      return fetchResilientFederalFallback({ daysBack: Math.max(daysBack, 180), limit });
    }
    throw err;
  }

  const kwLower = PHILLIPS_KEYWORDS.map((k) => k.toLowerCase());
  const nowMs = Date.now();

  return rows
    .filter((o) => {
      const state = o.placeOfPerformance?.state?.name ?? o.placeOfPerformance?.state?.code ?? "";
      return TERRITORY_STATE_NAMES.has(state);
    })
    .filter((o) => {
      if (!o.responseDeadLine) return true;
      const deadlineIso = parseSafeIsoDate(o.responseDeadLine);
      return !deadlineIso || new Date(deadlineIso).getTime() >= nowMs - 86400_000;
    })
    .filter((o) => {
      const blob = `${o.title ?? ""} ${o.description ?? ""}`.toLowerCase();
      return kwLower.some((k) => blob.includes(k));
    })
    .map((o): RawLead => {
      const contacts = mapPocs(o);
      const pocBlock =
        contacts.length > 0 ? `\nPoint of contact:\n${contacts.map(formatPocLine).join("\n")}` : "";
      const agencyLabel = [o.department, o.subTier].filter(Boolean).join(" — ");
      const stateLabel =
        o.placeOfPerformance?.state?.name ?? o.placeOfPerformance?.state?.code ?? "";
      return {
        source: "sam_gov",
        source_external_id: o.noticeId,
        source_url: o.uiLink ?? `https://sam.gov/opp/${o.noticeId}`,
        title: o.title ?? "Untitled SAM.gov opportunity",
        raw_text: [
          `Hospital/Agency: ${agencyLabel}`,
          `State: ${stateLabel}`,
          `Title: ${o.title ?? ""}`,
          `Type: ${o.type ?? ""}`,
          `Place of Performance: ${o.placeOfPerformance?.city?.name ?? ""}, ${stateLabel}`,
          `Response Deadline: ${o.responseDeadLine ?? "n/a"}`,
          `Award $: ${o.award?.amount ?? "n/a"}`,
          `Description: ${o.description ?? ""}`,
          pocBlock,
        ].join("\n"),
        date_discovered: o.postedDate ?? new Date().toISOString(),
        raw_payload: o as Record<string, unknown>,
        source_contacts: contacts,
      };
    });
}

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "TimeoutError" ||
    err.name === "AbortError" ||
    err.message.toLowerCase().includes("timeout") ||
    err.message.toLowerCase().includes("aborted")
  );
}

async function fetchResilientFederalFallback(opts: {
  daysBack: number;
  limit: number;
}): Promise<RawLead[]> {
  try {
    const usaLeads = await fetchUsaSpendingFallback(opts);
    if (usaLeads.length > 0) return usaLeads;
  } catch (err) {
    logWarn(
      "ingest.sam_gov",
      "USASpending.gov fallback failed or timed out; cascading to NIH RePORTER federal awards",
      { error: err instanceof Error ? err.message : String(err) },
    );
  }
  return fetchNihReporterFallback({ limit: opts.limit });
}

async function fetchByNaics(
  apiKey: string,
  ncode: string,
  postedFrom: string,
  postedTo: string,
  limit: number,
): Promise<SamOpportunity[]> {
  const params = new URLSearchParams({
    api_key: apiKey,
    postedFrom,
    postedTo,
    limit: String(limit),
    ncode,
    ptype: "o,k,p",
  });
  const response = await fetch(`${SAM_BASE}?${params}`, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(SAM_TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = sanitizeErrorText(await response.text());
    if (response.status === 401 || response.status === 403) {
      throw new SamAuthError(response.status, detail);
    }
    throw new Error(`SAM.gov ${response.status} (NAICS ${ncode}): ${detail}`);
  }
  const parsed = samResponseSchema.parse(await response.json());
  return parsed.opportunitiesData ?? [];
}

export async function fetchUsaSpendingFallback(opts: {
  daysBack?: number;
  limit?: number;
  page?: number;
  now?: Date;
}): Promise<RawLead[]> {
  const { daysBack = 180, limit = 25, now = new Date() } = opts;
  const page = opts.page ?? (getDayOfYearIndex(now) % 3) + 1;
  const startDate = new Date(now.getTime() - daysBack * 86400_000).toISOString().slice(0, 10);
  const endDate = now.toISOString().slice(0, 10);

  const response = await fetch(USASPENDING_BASE, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify({
      fields: [
        "Award ID",
        "Recipient Name",
        "Start Date",
        "End Date",
        "Award Amount",
        "Awarding Agency",
        "Awarding Sub Agency",
        "Awarding Office",
        "Description",
        "Place of Performance State Code",
        "Place of Performance City Code",
        "generated_internal_id",
      ],
      filters: {
        award_type_codes: ["A", "B", "C", "D"],
        naics_codes: { require: ["334510", "334517", "339112"] },
        place_of_performance_locations: TERRITORY_STATE_CODES.map((state) => ({
          country: "USA",
          state,
        })),
        time_period: [{ start_date: startDate, end_date: endDate }],
      },
      limit: Math.min(Math.max(limit, 15), 40),
      page,
      sort: "Start Date",
      order: "desc",
    }),
    signal: AbortSignal.timeout(FALLBACK_TIMEOUT_MS),
  });

  if (!response.ok) {
    const detail = sanitizeErrorText(await response.text());
    throw new Error(`USASpending.gov ${response.status}: ${detail}`);
  }

  const parsed = usaSpendingResponseSchema.parse(await response.json());
  const nowMs = Date.now();
  const seen = new Set<string>();
  const leads: RawLead[] = [];

  for (const row of parsed.results) {
    const stateCode = (row["Place of Performance State Code"] ?? "").trim().toUpperCase();
    if (!TERRITORY_STATE_NAMES.has(stateCode)) continue;

    const recipient = (row["Recipient Name"] ?? "").trim();
    const description = (row.Description ?? "").trim();
    const agency = (
      row["Awarding Sub Agency"] ??
      row["Awarding Agency"] ??
      "Federal Agency"
    ).trim();
    const office = (row["Awarding Office"] ?? "").trim();
    const searchable = `${recipient} ${description} ${agency} ${office}`;

    if (NON_CLINICAL_NOISE_RX.test(searchable)) continue;
    if (!USASPENDING_MEDICAL_SIGNAL_RX.test(searchable)) continue;

    const internalId = (row.generated_internal_id ?? "").trim();
    const awardId = (row["Award ID"] ?? internalId).trim();
    if (!awardId) continue;

    const externalId = `usaspending:${internalId || awardId}`;
    if (seen.has(externalId)) continue;
    seen.add(externalId);

    const stateName = STATE_CODE_TO_NAME[stateCode] ?? stateCode;
    const city = (row["Place of Performance City Code"] ?? "").trim();
    const amount = row["Award Amount"];
    const amountFormatted =
      typeof amount === "number" && Number.isFinite(amount)
        ? `$${Math.round(amount).toLocaleString("en-US")}`
        : "n/a";

    const rawStart = row["Start Date"] ? new Date(`${row["Start Date"]}T00:00:00Z`) : null;
    const discoveredIso =
      rawStart && !Number.isNaN(rawStart.getTime()) && rawStart.getTime() <= nowMs
        ? rawStart.toISOString()
        : new Date(nowMs).toISOString();

    const shortDesc = description ? description.slice(0, 140) : "Medical Equipment Contract";
    const title = `${agency} (${stateCode}) — ${recipient || "Federal Award"}: ${shortDesc}`.slice(
      0,
      280,
    );

    const sourceUrl = internalId
      ? `https://www.usaspending.gov/award/${encodeURIComponent(internalId)}`
      : "https://www.usaspending.gov/search";

    leads.push({
      source: "sam_gov",
      source_external_id: externalId,
      source_url: sourceUrl,
      title,
      raw_text: [
        `Hospital/Agency: ${[agency, office].filter(Boolean).join(" — ")}`,
        `State: ${stateName} (${stateCode})`,
        `Place of Performance: ${[city, stateName].filter(Boolean).join(", ")}`,
        `Incumbent / Recipient Vendor: ${recipient || "Unknown"}`,
        `Award ID: ${awardId}`,
        `Award $: ${amountFormatted}`,
        `Period: ${row["Start Date"] ?? "n/a"} to ${row["End Date"] ?? "n/a"}`,
        `Description: ${description}`,
      ].join("\n"),
      date_discovered: discoveredIso,
      raw_payload: row as Record<string, unknown>,
    });
  }

  return leads;
}

const NIH_SEARCH_SLICES = [
  "ultrasound echocardiography POCUS Doppler",
  "MRI CT radiology fluoroscopy imaging",
  "catheterization defibrillator ventilator ECMO monitoring",
] as const;

export async function fetchNihReporterFallback(
  opts: { limit?: number; offset?: number; now?: Date } = {},
): Promise<RawLead[]> {
  const { limit = 20, now = new Date() } = opts;
  const currentYear = now.getFullYear();
  const dayIndex = getDayOfYearIndex(now);
  const offset = opts.offset ?? (dayIndex % 4) * 10;
  const [searchText] = selectRotatedSlice(NIH_SEARCH_SLICES, 1, dayIndex);

  const response = await fetch(NIH_REPORTER_BASE, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify({
      criteria: {
        org_states: [...TERRITORY_STATE_CODES],
        fiscal_years: [currentYear - 1, currentYear],
        advanced_text_search: {
          operator: "or",
          search_field: "projecttitle,terms",
          search_text: searchText,
        },
      },
      offset,
      limit: Math.min(Math.max(limit, 10), 30),
      sort_field: "award_notice_date",
      sort_order: "desc",
    }),
    signal: AbortSignal.timeout(FALLBACK_TIMEOUT_MS),
  });

  if (!response.ok) {
    const detail = sanitizeErrorText(await response.text());
    throw new Error(`NIH RePORTER ${response.status}: ${detail}`);
  }

  const parsed = nihResponseSchema.parse(await response.json());
  const leads: RawLead[] = [];
  const seen = new Set<string>();

  for (const proj of parsed.results) {
    const orgName = (proj.organization?.org_name ?? "").trim();
    const stateCode = (proj.organization?.org_state ?? "").trim().toUpperCase();
    const city = (proj.organization?.org_city ?? "").trim();
    const projectTitle = (proj.project_title ?? "").trim();
    if (!orgName || !projectTitle || !TERRITORY_STATE_NAMES.has(stateCode)) continue;
    if (NON_CLINICAL_NOISE_RX.test(`${orgName} ${projectTitle}`)) continue;

    const projectId = String(proj.appl_id ?? proj.project_num ?? "").trim();
    if (!projectId || seen.has(projectId)) continue;
    seen.add(projectId);

    const stateName = STATE_CODE_TO_NAME[stateCode] ?? stateCode;
    const amount = proj.award_amount;
    const amountFormatted =
      typeof amount === "number" && amount > 0
        ? `$${Math.round(amount).toLocaleString("en-US")}`
        : "Federal Award";

    const contacts: LeadContact[] = (proj.principal_investigators ?? [])
      .map((pi): LeadContact => {
        const name =
          pi.full_name?.trim() ||
          [pi.first_name, pi.last_name].filter(Boolean).join(" ").trim() ||
          null;
        return {
          name,
          title: pi.title?.trim() || "Principal Investigator",
          organization: orgName,
          email: null,
          phone: null,
          address: [city, stateCode].filter(Boolean).join(", ") || null,
          type: pi.is_contact_pi ? "primary" : "investigator",
          source_origin: "sam_gov",
        };
      })
      .filter((c) => Boolean(c.name));

    const discoveredIso = parseSafeIsoDate(proj.award_notice_date) ?? now.toISOString();

    leads.push({
      source: "sam_gov",
      source_external_id: `nih:${projectId}`,
      source_url: proj.appl_id
        ? `https://reporter.nih.gov/project-details/${proj.appl_id}`
        : "https://reporter.nih.gov/",
      title: `${orgName} (${stateCode}) — ${amountFormatted}: ${projectTitle}`.slice(0, 280),
      raw_text: [
        `Hospital/Agency: ${orgName}`,
        `State: ${stateName} (${stateCode})`,
        `Place of Performance: ${[city, stateName].filter(Boolean).join(", ")}`,
        `Award $: ${amountFormatted}`,
        `Project Number: ${proj.project_num ?? projectId}`,
        `Title: ${projectTitle}`,
        `Abstract: ${(proj.abstract_text ?? "").slice(0, 1200)}`,
      ].join("\n"),
      date_discovered: discoveredIso,
      raw_payload: proj as Record<string, unknown>,
      source_contacts: contacts,
    });
  }

  return leads;
}

function formatPocLine(contact: LeadContact): string {
  const titlePart = contact.title ? ` (${contact.title})` : "";
  const emailPart = contact.email ? ` <${contact.email}>` : "";
  const phonePart = contact.phone ? ` ${contact.phone}` : "";
  return `- ${contact.name ?? "Unknown"}${titlePart}${emailPart}${phonePart}`;
}

function formatAddress(a?: SamAddress | null): string | null {
  if (!a) return null;
  const parts = [
    a.streetAddress,
    a.streetAddress2,
    [a.city, a.state, a.zip].filter(Boolean).join(", "),
    a.countryCode,
  ].filter((v) => v && String(v).trim().length > 0);
  return parts.length > 0 ? parts.join(", ") : null;
}

function mapPocs(o: SamOpportunity): LeadContact[] {
  const list = o.pointOfContact ?? [];
  const orgName = o.officeAddress?.name ?? o.subTier ?? o.department ?? null;
  const officeAddr = formatAddress(o.officeAddress);
  return list
    .map((p): LeadContact => {
      const name =
        p.fullName ||
        [p.firstName, p.middleName, p.lastName].filter(Boolean).join(" ").trim() ||
        null;
      return {
        name: name && name.length > 0 ? name : null,
        title: p.title ?? null,
        organization: orgName,
        email: p.email ?? null,
        phone: p.phone ?? null,
        address: officeAddr,
        type: p.type ?? null,
        source_origin: "sam_gov",
      };
    })
    .filter((c) => c.name || c.email || c.phone);
}
