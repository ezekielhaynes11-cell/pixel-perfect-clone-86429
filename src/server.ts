import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

function applyRuntimeEnv(env: unknown): void {
  if (!env || typeof env !== "object") return;

  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (typeof value !== "string") continue;
    process.env[key] ??= value;
  }
}

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m as { default?: ServerEntry }).default ?? (m as unknown as ServerEntry),
    );
  }
  return serverEntryPromise;
}

function brandedErrorResponse(): Response {
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isCatastrophicSsrErrorBody(body: string, responseStatus: number): boolean {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return false;
  }

  if (!payload || Array.isArray(payload) || typeof payload !== "object") {
    return false;
  }

  const fields = payload as Record<string, unknown>;
  const expectedKeys = new Set(["message", "status", "unhandled"]);
  if (!Object.keys(fields).every((key) => expectedKeys.has(key))) {
    return false;
  }

  return (
    fields.unhandled === true &&
    fields.message === "HTTPError" &&
    (fields.status === undefined || fields.status === responseStatus)
  );
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isCatastrophicSsrErrorBody(body, response.status)) {
    return response;
  }

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return brandedErrorResponse();
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    try {
      applyRuntimeEnv(env);
      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      return await normalizeCatastrophicSsrResponse(response);
    } catch (error) {
      console.error(error);
      return brandedErrorResponse();
    }
  },
  async scheduled(
    event: { cron?: string; scheduledTime?: number },
    env: unknown,
    ctx: { waitUntil?: (promise: Promise<unknown>) => void },
  ) {
    applyRuntimeEnv(env);
    const task = (async () => {
      try {
        const [{ runIngestion }, { OWNER_ID }, { logInfo, logError }] = await Promise.all([
          import("./lib/ingest/run.server"),
          import("./lib/owner.server"),
          import("./lib/logger.server"),
        ]);
        logInfo("cron.ingest", "Starting scheduled daily ingestion", {
          cron: event.cron ?? "unknown",
          scheduledTime: event.scheduledTime ?? Date.now(),
        });
        const summaries = await runIngestion(OWNER_ID);
        logInfo("cron.ingest", "Completed scheduled daily ingestion", {
          sources: summaries.length,
          inserted: summaries.reduce((acc, s) => acc + s.inserted, 0),
          enriched: summaries.reduce((acc, s) => acc + s.enriched, 0),
          errors: summaries.filter((s) => Boolean(s.error)).length,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        try {
          const { logError } = await import("./lib/logger.server");
          logError("cron.ingest", "Scheduled daily ingestion failed", { error: msg });
        } catch {
          console.error("[cron.ingest] Scheduled daily ingestion failed", error);
        }
      }
    })();
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },
};
