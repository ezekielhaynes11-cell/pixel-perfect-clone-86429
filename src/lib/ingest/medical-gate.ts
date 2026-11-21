import type { RawLead } from "./types";

const GATE_BYPASS_SOURCES = new Set<string>(["rural_rht", "cms_open_payments"]);

const UNSTRUCTURED_SOURCES = new Set<string>([
  "reddit",
  "bluesky",
  "gdelt",
  "gdelt_m_and_a",
  "gdelt_va_funding",
  "news",
  "funding_rss",
]);

/**
 * High-specificity Philips portfolio modalities, clinical imaging, and procurement signals
 * that indicate genuine medtech/clinical relevance on their own.
 */
const STRONG_CLINICAL_SUBSTRING_TERMS = [
  "critical access hospital",
  "rural emergency hospital",
  "rural health transformation",
  "tele-critical",
  "perinatal",
  "ultrasound",
  "echocard",
  "sonograph",
  "doppler",
  "cath lab",
  "catheterization",
  "radiolog",
  "cardiolog",
  "oncolog",
  "emergency medicine",
  "emergency department",
  "anesthesi",
  "va medical",
  "va healthcare",
  "veterans health",
  "veterans affairs",
  "indian health service",
  "ct scan",
  "pet/ct",
  "x-ray",
  "fluoroscop",
  "defibrillator",
  "ventilator",
  "infusion pump",
  "patient monitor",
  "telemetry monitor",
  "transducer",
  "biomed",
  "medtech",
  "medical device",
  "clinical trial",
  "point-of-care",
  "point of care",
  "electrophysiolog",
  "intravascular",
  "imaging system",
  "imaging center",
  "capital budget",
  "new wing",
];

/**
 * Generic healthcare context terms that are too noisy on their own for social/news feeds
 * unless paired with a procurement, territory, or equipment signal.
 */
const GENERIC_HEALTHCARE_TERMS = [
  "hospital",
  "health system",
  "healthcare",
  "health care",
  "medical center",
  "physician",
  "nurse",
  "patient",
  "surgical",
  "surgery",
  "emergency room",
  "imaging",
];

const PROCUREMENT_OR_TERRITORY_CONTEXT_RX =
  /\b(texas|oklahoma|arkansas|louisiana|tx|ok|ar|la|rfp|rfq|solicitation|procurement|capital|grant|hrsa|cms|expansion|modernization|fellowship|equipment|fleet|upgrade|replace|replacement|acquisition|merger|eol|end of life)\b/i;

const CLINICAL_WORD_BOUNDARY_RX = /\b(mri|icu|ehr|emr|ecmo|pacs|ivus|ekg|ecg)\b/i;

const POCUS_RX = /\bpocus\b/i;
const HOCUS_POCUS_NOISE_RX = /\bhocus[\s-]*pocus\b/i;

// Consumer-overlapping brand names and 2-3 character model codes that match
// non-medical products (espresso machines, shavers, TVs, phones, SUVs, concert venues)
// unless an explicit clinical/healthcare term is also present.
const AMBIGUOUS_EXTRA_TERMS = new Set<string>([
  "philips",
  "phillips",
  "samsung",
  "fujifilm",
  "canon",
  "siemens",
  "venue",
  "venue fit",
  "venue go",
  "venue r3",
  "lx",
  "px",
  "s2",
  "m9",
  "te7",
  "te8",
  "logiq",
  "kosmos",
  "edge ii",
]);

const NON_MEDICAL_NOISE_RX =
  /\b(animal medical|veterinary|vet clinic|equine|canine|feline|hocus[\s-]*pocus|witch film|halloween shirts?|prog rock|careerowl\.in|fresher alert|job alert|orthopedic screw|dental floss|contact lens(?:es)?|breast implant|surgical gown|adhesive bandage)\b/i;

const SYNTHETIC_METADATA_LINE_RX = /^(?:query|matched terms|query slice):.*$/gim;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isAmbiguousExtraTerm(term: string): boolean {
  const normalized = term.trim().toLowerCase();
  if (normalized.length < 4) return true;
  return AMBIGUOUS_EXTRA_TERMS.has(normalized);
}

export function passesMedicalGate(raw: RawLead, extraTerms: string[] = []): boolean {
  const cleanedRawText = raw.raw_text.replace(SYNTHETIC_METADATA_LINE_RX, " ");
  const haystack = `${raw.title} ${cleanedRawText} ${raw.source_url ?? ""}`.toLowerCase();
  if (NON_MEDICAL_NOISE_RX.test(haystack)) return false;

  if (GATE_BYPASS_SOURCES.has(raw.source)) return true;

  if (STRONG_CLINICAL_SUBSTRING_TERMS.some((term) => haystack.includes(term))) {
    return true;
  }
  if (CLINICAL_WORD_BOUNDARY_RX.test(haystack)) {
    return true;
  }
  if (POCUS_RX.test(haystack) && !HOCUS_POCUS_NOISE_RX.test(haystack)) {
    return true;
  }

  for (const rawTerm of extraTerms) {
    const term = rawTerm.trim().toLowerCase();
    if (!term || isAmbiguousExtraTerm(term)) continue;
    const rx = new RegExp(`\\b${escapeRegex(term)}\\b`, "i");
    if (rx.test(haystack)) return true;
  }

  if (GENERIC_HEALTHCARE_TERMS.some((term) => haystack.includes(term))) {
    if (!UNSTRUCTURED_SOURCES.has(raw.source)) return true;
    return PROCUREMENT_OR_TERRITORY_CONTEXT_RX.test(haystack);
  }

  return false;
}

export function sanitizeErrorText(raw: string, maxLen = 300): string {
  return raw
    .replace(/<[^>]+>/g, " ")
    .replace(/(api[_-]?key|token|secret|password)\s*[=:]\s*\S+/gi, "$1=***")
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}
