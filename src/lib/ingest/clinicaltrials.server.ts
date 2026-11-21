import { getDayOfYearIndex, parseSafeIsoDate, selectRotatedSlice } from "./query-rotation.server";
import type { LeadContact, RawLead } from "./types";
import { PHILLIPS_KEYWORDS } from "./types";

// ClinicalTrials.gov v2 API — public, no key required
// Docs: https://clinicaltrials.gov/data-api/api
const BASE = "https://clinicaltrials.gov/api/v2/studies";

const TERRITORY_STATES: Record<string, string> = {
  texas: "TX",
  oklahoma: "OK",
  arkansas: "AR",
  louisiana: "LA",
};
const TERRITORY_ABBREVS = new Set(Object.values(TERRITORY_STATES));

const MODALITY_QUERY_SLICES = [
  '(imaging OR MRI OR ultrasound OR POCUS OR "CT scanner" OR radiology)',
  '("cath lab" OR cardiac OR echocardiography OR catheterization OR defibrillator)',
  '(ventilator OR "patient monitor" OR ECMO OR "infusion pump" OR anesthesia)',
] as const;

export async function fetchClinicalTrials(
  opts: { daysBack?: number; limit?: number; pageToken?: string; now?: Date } = {},
): Promise<RawLead[]> {
  const { daysBack = 14, limit = 80, pageToken, now = new Date() } = opts;
  const since = new Date(now.getTime() - daysBack * 86400_000).toISOString().slice(0, 10);
  const dayIndex = getDayOfYearIndex(now);
  const [modalitySlice] = selectRotatedSlice(MODALITY_QUERY_SLICES, 1, dayIndex);

  // Restrict to territory states and recently posted or updated imaging/cardiac/critical-care studies.
  const stateFilter =
    "(AREA[LocationState]Texas OR AREA[LocationState]Oklahoma OR AREA[LocationState]Arkansas OR AREA[LocationState]Louisiana)";
  const term = `AREA[LastUpdatePostDate]RANGE[${since},MAX] AND AREA[LocationCountry]United States AND ${stateFilter} AND ${modalitySlice}`;

  const params = new URLSearchParams({
    "query.term": term,
    "filter.overallStatus": "RECRUITING|NOT_YET_RECRUITING|ENROLLING_BY_INVITATION",
    sort: "LastUpdatePostDate:desc",
    pageSize: String(limit),
    format: "json",
    fields:
      "NCTId,BriefTitle,OfficialTitle,StudyFirstPostDate,LastUpdatePostDate,OverallStatus,LeadSponsorName,ResponsiblePartyInvestigatorFullName,ResponsiblePartyInvestigatorTitle,ResponsiblePartyInvestigatorAffiliation,CentralContactName,CentralContactRole,CentralContactPhone,CentralContactEMail,OverallOfficialName,OverallOfficialRole,OverallOfficialAffiliation,LocationFacility,LocationCity,LocationState,LocationZip,LocationContactName,LocationContactRole,LocationContactPhone,LocationContactEMail,Condition,InterventionName,BriefSummary",
  });
  if (pageToken) {
    params.set("pageToken", pageToken);
  }

  const response = await fetch(`${BASE}?${params}`, {
    headers: { Accept: "application/json", "User-Agent": "YieldArchitect/1.0" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    if (response.status === 404) return [];
    throw new Error(`ClinicalTrials.gov ${response.status}: ${await response.text()}`);
  }
  const json = (await response.json()) as { studies?: CtStudy[] };
  const rows = json.studies ?? [];
  const kwLower = PHILLIPS_KEYWORDS.map((k) => k.toLowerCase());

  return (
    rows
      .map((s) => flatten(s))
      // Keep only trials that have at least one site in a territory state
      .filter((f) => f.territorySites.length > 0)
      .filter((f) => kwLower.some((k) => f.blob.toLowerCase().includes(k)))
      .map((f): RawLead => {
        const primarySite = f.territorySites[0];
        return {
          source: "clinicaltrials",
          source_external_id: f.id,
          source_url: `https://clinicaltrials.gov/study/${f.id}`,
          title: f.title,
          raw_text: [
            `Hospital: ${primarySite.facility}`,
            `Location: ${primarySite.city}, ${primarySite.state}`,
            `Trial: ${f.title}`,
            `Status: ${f.status}`,
            `Sponsor: ${f.sponsor}`,
            `All Territory Sites: ${f.territorySites
              .map((s) => [s.facility, s.city, s.state].filter(Boolean).join(", "))
              .slice(0, 5)
              .join("; ")}`,
            `Conditions: ${f.conditions.join(", ")}`,
            `Interventions: ${f.interventions.join(", ")}`,
            `First posted: ${f.posted}`,
            `Last updated: ${f.lastUpdated}`,
            `Summary: ${f.summary}`,
          ].join("\n"),
          date_discovered: f.lastUpdated || f.posted || now.toISOString(),
          raw_payload: f.raw as unknown as Record<string, unknown>,
          source_contacts: f.contacts,
        };
      })
  );
}

interface CtContactItem {
  name?: string;
  role?: string;
  phone?: string;
  email?: string;
  affiliation?: string;
}

interface CtStudy {
  protocolSection?: {
    identificationModule?: { nctId?: string; briefTitle?: string; officialTitle?: string };
    statusModule?: {
      overallStatus?: string;
      studyFirstPostDateStruct?: { date?: string };
      lastUpdatePostDateStruct?: { date?: string };
    };
    sponsorCollaboratorsModule?: {
      leadSponsor?: { name?: string };
      responsibleParty?: {
        investigatorFullName?: string;
        investigatorTitle?: string;
        investigatorAffiliation?: string;
      };
    };
    contactsLocationsModule?: {
      centralContacts?: CtContactItem[];
      overallOfficials?: CtContactItem[];
      locations?: {
        facility?: string;
        city?: string;
        state?: string;
        zip?: string;
        contacts?: CtContactItem[];
      }[];
    };
    conditionsModule?: { conditions?: string[] };
    armsInterventionsModule?: { interventions?: { name?: string }[] };
    descriptionModule?: { briefSummary?: string };
  };
}

function extractStudyContacts(
  s: CtStudy,
  territorySites: NonNullable<
    NonNullable<CtStudy["protocolSection"]>["contactsLocationsModule"]
  >["locations"],
  sponsor: string,
): LeadContact[] {
  const clm = s.protocolSection?.contactsLocationsModule;
  const resp = s.protocolSection?.sponsorCollaboratorsModule?.responsibleParty;
  const primarySite = territorySites?.[0];
  const defaultOrg = primarySite?.facility ?? (sponsor || null);
  const defaultAddr = primarySite
    ? [primarySite.facility, primarySite.city, primarySite.state, primarySite.zip]
        .filter(Boolean)
        .join(", ")
    : null;

  const list: LeadContact[] = [];
  const seen = new Set<string>();
  const add = (c: LeadContact) => {
    const k = `${(c.name ?? "").toLowerCase()}|${(c.email ?? "").toLowerCase()}`;
    if (!c.name || seen.has(k)) return;
    seen.add(k);
    list.push(c);
  };

  for (const loc of territorySites ?? []) {
    const locAddr = [loc.facility, loc.city, loc.state, loc.zip].filter(Boolean).join(", ") || null;
    for (const c of loc.contacts ?? []) {
      add({
        name: c.name ?? null,
        title: c.role ?? "Site Contact",
        organization: loc.facility ?? defaultOrg,
        phone: c.phone ?? null,
        email: c.email ?? null,
        address: locAddr,
        type: "site",
        source_origin: "clinicaltrials",
      });
    }
  }

  for (const official of clm?.overallOfficials ?? []) {
    add({
      name: official.name ?? null,
      title: official.role ?? "Principal Investigator",
      organization: official.affiliation ?? defaultOrg,
      phone: null,
      email: null,
      address: defaultAddr,
      type: "investigator",
      source_origin: "clinicaltrials",
    });
  }

  if (resp?.investigatorFullName) {
    add({
      name: resp.investigatorFullName,
      title: resp.investigatorTitle ?? "Principal Investigator",
      organization: resp.investigatorAffiliation ?? defaultOrg,
      phone: null,
      email: null,
      address: defaultAddr,
      type: "investigator",
      source_origin: "clinicaltrials",
    });
  }

  for (const central of clm?.centralContacts ?? []) {
    add({
      name: central.name ?? null,
      title: central.role ?? "Central Study Contact",
      organization: defaultOrg,
      phone: central.phone ?? null,
      email: central.email ?? null,
      address: defaultAddr,
      type: "central",
      source_origin: "clinicaltrials",
    });
  }

  return list;
}

function flatten(s: CtStudy) {
  const p = s.protocolSection ?? {};
  const id = p.identificationModule?.nctId ?? "";
  const title =
    p.identificationModule?.briefTitle ?? p.identificationModule?.officialTitle ?? "Untitled trial";
  const status = p.statusModule?.overallStatus ?? "";
  const posted = parseSafeIsoDate(p.statusModule?.studyFirstPostDateStruct?.date) ?? "";
  const lastUpdated = parseSafeIsoDate(p.statusModule?.lastUpdatePostDateStruct?.date) ?? "";
  const sponsor = p.sponsorCollaboratorsModule?.leadSponsor?.name ?? "";
  const locations = p.contactsLocationsModule?.locations ?? [];

  // Separate territory sites from all sites
  const territorySites = locations.filter((l) => {
    const stateRaw = (l.state ?? "").trim();
    return (
      TERRITORY_ABBREVS.has(stateRaw.toUpperCase()) ||
      TERRITORY_ABBREVS.has(TERRITORY_STATES[stateRaw.toLowerCase()] ?? "__")
    );
  });

  const sites = locations.map((l) => [l.facility, l.city, l.state].filter(Boolean).join(", "));
  const conditions = p.conditionsModule?.conditions ?? [];
  const interventions = p.armsInterventionsModule?.interventions?.map((i) => i.name ?? "") ?? [];
  const summary = p.descriptionModule?.briefSummary ?? "";
  const blob = [
    title,
    status,
    sponsor,
    sites.join(" "),
    conditions.join(" "),
    interventions.join(" "),
    summary,
  ].join(" ");
  return {
    id,
    title,
    status,
    posted,
    lastUpdated,
    sponsor,
    sites,
    territorySites,
    conditions,
    interventions,
    summary,
    blob,
    contacts: extractStudyContacts(s, territorySites, sponsor),
    raw: s,
  };
}
