// Persisted, truthful refresh metadata for the dashboard's live-monitoring UI.
//
// The refresh itself still runs through the existing safe ingestion path
// (triggerIngestionForSource → runIngestionForSource). These functions only
// own the *state machine* around it so the UI never fabricates a sync.
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { sanitizeErrorText } from "./ingest/medical-gate";
import { logWarn } from "./logger.server";

const ROW_ID = "global";
// A claimed run older than 60s (the Worker timeout ceiling) is considered
// abandoned (e.g. tab reloaded or preview hot-swapped) and may be re-claimed.
const STALE_RUN_MS = 60 * 1000;
// Active deduplication window for automatic background triggers across tabs.
const AUTO_DEDUPE_WINDOW_MS = 45 * 1000;
// "Live monitoring" is only truthful if a successful sync landed this recently.
export const LIVE_WINDOW_MS = 26 * 60 * 60 * 1000;

export type RefreshStatusValue = "idle" | "running" | "succeeded" | "failed";

const refreshStatusEnum = z.enum(["idle", "running", "succeeded", "failed"]);

const refreshStateRowSchema = z.object({
  status: z.string(),
  trigger: z.string().nullable(),
  last_attempted_at: z.string().nullable(),
  last_succeeded_at: z.string().nullable(),
  records_scanned: z.number().nullable().optional(),
  records_updated: z.number().nullable().optional(),
  sources_ok: z.number().nullable().optional(),
  sources_failed: z.number().nullable().optional(),
  error_message: z.string().nullable(),
  updated_at: z.string().nullable().optional(),
});

type RefreshStateRow = z.infer<typeof refreshStateRowSchema>;

export interface RefreshStatus {
  status: RefreshStatusValue;
  trigger: string | null;
  lastAttemptedAt: string | null;
  lastSucceededAt: string | null;
  recordsScanned: number;
  recordsUpdated: number;
  sourcesOk: number;
  sourcesFailed: number;
  errorMessage: string | null;
  isLive: boolean;
  serverTime: string;
  alreadyRunning?: boolean;
}

// Never leak HTML markup, keys, URLs, or tokens from upstream error strings into the UI.
function safeMessage(raw: string): string {
  return sanitizeErrorText(raw, 300);
}

function emptyRefreshStatus(): RefreshStatus {
  return {
    status: "idle",
    trigger: null,
    lastAttemptedAt: null,
    lastSucceededAt: null,
    recordsScanned: 0,
    recordsUpdated: 0,
    sourcesOk: 0,
    sourcesFailed: 0,
    errorMessage: null,
    isLive: false,
    serverTime: new Date().toISOString(),
  };
}

function parseRefreshStateRow(raw: unknown): RefreshStateRow | null {
  const parsed = refreshStateRowSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function toStatus(row: RefreshStateRow, alreadyRunning = false): RefreshStatus {
  const succeeded = row.last_succeeded_at ? new Date(row.last_succeeded_at).getTime() : 0;
  const parsedStatus = refreshStatusEnum.safeParse(row.status);
  return {
    status: parsedStatus.success ? parsedStatus.data : "idle",
    trigger: row.trigger,
    lastAttemptedAt: row.last_attempted_at,
    lastSucceededAt: row.last_succeeded_at,
    recordsScanned: row.records_scanned ?? 0,
    recordsUpdated: row.records_updated ?? 0,
    sourcesOk: row.sources_ok ?? 0,
    sourcesFailed: row.sources_failed ?? 0,
    errorMessage: row.error_message ? safeMessage(row.error_message) : null,
    isLive: succeeded > 0 && Date.now() - succeeded < LIVE_WINDOW_MS,
    serverTime: new Date().toISOString(),
    ...(alreadyRunning ? { alreadyRunning: true } : {}),
  };
}

export function shouldAutoHealRefreshState(
  row: Pick<RefreshStateRow, "status" | "updated_at" | "error_message"> & {
    last_attempted_at?: string | null;
  },
  nowMs = Date.now(),
): boolean {
  let isStaleRunning = false;
  if (row.status === "running") {
    const refIso = row.updated_at ?? row.last_attempted_at ?? null;
    if (!refIso) {
      isStaleRunning = true;
    } else {
      const refMs = Date.parse(refIso);
      isStaleRunning = Number.isNaN(refMs) || nowMs - refMs > STALE_RUN_MS;
    }
  }

  const isLockCollisionError =
    row.status === "failed" &&
    typeof row.error_message === "string" &&
    (row.error_message.toLowerCase().includes("already running") ||
      row.error_message.toLowerCase().includes("timed out before reporting"));

  return isStaleRunning || isLockCollisionError;
}

export function shouldDedupeAutoRefresh(
  trigger: "manual" | "auto",
  current: Pick<RefreshStateRow, "status" | "updated_at"> | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (trigger !== "auto") return false;
  if (!current || current.status !== "running" || !current.updated_at) return false;
  const dedupeBeforeIso = new Date(nowMs - AUTO_DEDUPE_WINDOW_MS).toISOString();
  return current.updated_at > dedupeBeforeIso;
}

const SELECT_COLS =
  "status, trigger, last_attempted_at, last_succeeded_at, records_scanned, records_updated, sources_ok, sources_failed, error_message, updated_at";

export const getRefreshStatus = createServerFn({ method: "GET" }).handler(async () => {
  try {
    const { data, error } = await supabaseAdmin
      .from("refresh_state")
      .select(SELECT_COLS)
      .eq("id", ROW_ID)
      .maybeSingle();

    if (error) {
      logWarn("refresh.status", "Failed to read refresh_state, returning idle status", {
        error: error.message,
      });
      return emptyRefreshStatus();
    }

    if (!data) {
      return emptyRefreshStatus();
    }

    const parsedData = parseRefreshStateRow(data);
    if (!parsedData) {
      return emptyRefreshStatus();
    }

    // Auto-heal an abandoned "running" claim (e.g. tab closed or hot-reloaded mid-sync)
    // or a legacy lock collision error so the UI never gets wedged.
    if (shouldAutoHealRefreshState(parsedData)) {
      const recoveredStatus: RefreshStatusValue = parsedData.last_succeeded_at
        ? "succeeded"
        : "idle";
      const { data: cleared, error: clearErr } = await supabaseAdmin
        .from("refresh_state")
        .update({
          status: recoveredStatus,
          error_message: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", ROW_ID)
        .select(SELECT_COLS)
        .maybeSingle();
      if (clearErr) {
        logWarn("refresh.status", "Failed to auto-heal refresh_state", {
          error: clearErr.message,
        });
      }
      const parsedCleared = cleared ? parseRefreshStateRow(cleared) : null;
      if (parsedCleared) return toStatus(parsedCleared);
    }

    return toStatus(parsedData);
  } catch (err) {
    logWarn("refresh.status", "Exception in getRefreshStatus", {
      error: err instanceof Error ? err.message : String(err),
    });
    return emptyRefreshStatus();
  }
});

/**
 * Claim the refresh lock.
 * - For `auto` triggers: if another run started within AUTO_DEDUPE_WINDOW_MS,
 *   returns `{ alreadyRunning: true }` cleanly without throwing an error.
 * - For `manual` triggers: always claims/renews the lock so a user-initiated
 *   refresh is never blocked by an interrupted tab reload.
 */
export const beginRefresh = createServerFn({ method: "POST" })
  .validator((input) =>
    z
      .object({ trigger: z.enum(["manual", "auto"]).default("manual") })
      .parse(input ?? { trigger: "manual" }),
  )
  .handler(async ({ data }) => {
    try {
      const now = new Date();

      const { data: current, error: currentErr } = await supabaseAdmin
        .from("refresh_state")
        .select(SELECT_COLS)
        .eq("id", ROW_ID)
        .maybeSingle();

      if (currentErr) {
        logWarn("refresh.begin", "Failed to read current refresh_state", {
          error: currentErr.message,
        });
      }

      const parsedCurrent = current ? parseRefreshStateRow(current) : null;
      if (shouldDedupeAutoRefresh(data.trigger, parsedCurrent, now.getTime())) {
        return parsedCurrent ? toStatus(parsedCurrent, true) : emptyRefreshStatus();
      }

      const payload = {
        id: ROW_ID,
        status: "running",
        trigger: data.trigger,
        last_attempted_at: now.toISOString(),
        error_message: null,
        records_scanned: 0,
        records_updated: 0,
        sources_ok: 0,
        sources_failed: 0,
        updated_at: now.toISOString(),
      };
      const { data: row, error } = await supabaseAdmin
        .from("refresh_state")
        .upsert(payload, { onConflict: "id" })
        .select(SELECT_COLS)
        .maybeSingle();

      if (error) {
        logWarn("refresh.begin", "Failed to upsert refresh_state on beginRefresh", {
          error: error.message,
        });
        return emptyRefreshStatus();
      }
      const parsedRow = row ? parseRefreshStateRow(row) : null;
      return parsedRow ? toStatus(parsedRow) : emptyRefreshStatus();
    } catch (err) {
      logWarn("refresh.begin", "Exception in beginRefresh", {
        error: err instanceof Error ? err.message : String(err),
      });
      return emptyRefreshStatus();
    }
  });

/** Record the outcome of a refresh run. */
export const completeRefresh = createServerFn({ method: "POST" })
  .validator((input) =>
    z
      .object({
        ok: z.boolean(),
        recordsScanned: z.number().int().min(0).default(0),
        recordsUpdated: z.number().int().min(0).default(0),
        sourcesOk: z.number().int().min(0).default(0),
        sourcesFailed: z.number().int().min(0).default(0),
        errorMessage: z.string().max(2000).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data }) => {
    try {
      const now = new Date().toISOString();
      const payload = {
        id: ROW_ID,
        status: data.ok ? "succeeded" : "failed",
        records_scanned: data.recordsScanned,
        records_updated: data.recordsUpdated,
        sources_ok: data.sourcesOk,
        sources_failed: data.sourcesFailed,
        error_message: data.errorMessage ? safeMessage(data.errorMessage) : null,
        updated_at: now,
        ...(data.ok ? { last_succeeded_at: now } : {}),
      };
      const { data: row, error } = await supabaseAdmin
        .from("refresh_state")
        .upsert(payload, { onConflict: "id" })
        .select(SELECT_COLS)
        .maybeSingle();

      if (error) {
        logWarn("refresh.complete", "Failed to update refresh_state on completeRefresh", {
          error: error.message,
        });
        return null;
      }
      const parsedRow = row ? parseRefreshStateRow(row) : null;
      return parsedRow ? toStatus(parsedRow) : null;
    } catch (err) {
      logWarn("refresh.complete", "Exception in completeRefresh", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  });

/**
 * Record a server-side batch/cron ingestion outcome in `refresh_state` so
 * `lastSucceededAt` and `isLive` reflect automated daily runs accurately.
 */
export async function recordCronRefreshOutcome(outcome: {
  ok: boolean;
  trigger: "cron" | "manual";
  recordsScanned: number;
  recordsUpdated: number;
  sourcesOk: number;
  sourcesFailed: number;
  errorMessage?: string;
}): Promise<void> {
  try {
    const now = new Date().toISOString();
    const payload = {
      id: ROW_ID,
      status: outcome.ok ? "succeeded" : "failed",
      trigger: outcome.trigger,
      last_attempted_at: now,
      records_scanned: outcome.recordsScanned,
      records_updated: outcome.recordsUpdated,
      sources_ok: outcome.sourcesOk,
      sources_failed: outcome.sourcesFailed,
      error_message: outcome.errorMessage ? safeMessage(outcome.errorMessage) : null,
      updated_at: now,
      ...(outcome.ok ? { last_succeeded_at: now } : {}),
    };
    const { error } = await supabaseAdmin
      .from("refresh_state")
      .upsert(payload, { onConflict: "id" });
    if (error) {
      logWarn("refresh.cron", "Failed to upsert refresh_state for cron outcome", {
        error: error.message,
      });
    }
  } catch (err) {
    logWarn("refresh.cron", "Exception recording cron refresh outcome", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
