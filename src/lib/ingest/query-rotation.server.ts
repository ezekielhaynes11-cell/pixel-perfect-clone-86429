/**
 * Shared daily query-rotation, date-parsing, and recency-window helpers
 * for ingestion connectors.
 */

const MS_PER_DAY = 86_400_000;

/**
 * Returns a deterministic UTC day index (days since Unix epoch) so daily
 * ingestion runs rotate through query slices and pagination offsets.
 */
export function getDayOfYearIndex(now: Date = new Date()): number {
  return Math.floor(now.getTime() / MS_PER_DAY);
}

/**
 * Selects `count` items from `items`, rotating the starting offset daily
 * based on `dayIndex` so consecutive daily runs cover distinct slices.
 */
export function selectRotatedSlice<T>(
  items: readonly T[],
  count: number,
  dayIndex: number = getDayOfYearIndex(),
): T[] {
  if (items.length === 0 || count <= 0) return [];
  if (count >= items.length) return [...items];

  const start = ((dayIndex % items.length) + items.length) % items.length;
  const result: T[] = [];
  for (let i = 0; i < count; i++) {
    result.push(items[(start + i) % items.length]);
  }
  return result;
}

/**
 * Safely parses an arbitrary date string into an ISO-8601 timestamp.
 * Returns `null` if the input is missing or unparseable instead of throwing.
 */
export function parseSafeIsoDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

/**
 * Returns true if `dateStr` parses to a valid timestamp within `maxAgeDays`
 * of `nowMs` (and not unreasonably far in the future).
 */
export function isWithinRecencyWindow(
  dateStr: string | null | undefined,
  maxAgeDays: number,
  nowMs: number = Date.now(),
): boolean {
  if (!dateStr) return false;
  const parsedMs = new Date(dateStr).getTime();
  if (Number.isNaN(parsedMs)) return false;
  const ageMs = nowMs - parsedMs;
  return ageMs <= maxAgeDays * MS_PER_DAY && ageMs >= -2 * MS_PER_DAY;
}
