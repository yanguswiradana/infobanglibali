import "server-only";

import { sql } from "drizzle-orm";
import type { CmsDatabase } from "@ibb/db";

export type SqlExecutor = Pick<CmsDatabase, "execute">;

export type IncidentReportOutcome =
  "RECORDED" | "DEDUPLICATED" | "RATE_LIMITED" | "SINK_UNAVAILABLE";

export interface BoundedIncidentInput {
  /** Independent executor (outside any aborting transaction) when available. */
  executor: SqlExecutor;
  articleId: string | null;
  code: string;
  expectedDigest?: string | null;
  actualDigest?: string | null;
  detail?: string | null;
  strictSink?: boolean;
}

export class IncidentSinkUnavailableError extends Error {
  readonly code = "INCIDENT_SINK_UNAVAILABLE";
  constructor() {
    super("Incident reporting sink unavailable");
    this.name = "IncidentSinkUnavailableError";
  }
}

const SAFE_CODE_RE = /^[A-Z0-9_]{1,64}$/;
const SECRET_PATTERN =
  /\b(?:bearer\s+\S+|(?:token|secret|password|authorization|cookie)\s*[:=]\s*(?:bearer\s+)?\S+)/gi;

export function redactIncidentDetail(
  detail: string | null | undefined,
): string | null {
  if (!detail) return null;
  const cleaned = detail
    .replace(SECRET_PATTERN, "[REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 256) : null;
}

/**
 * Bounded, redacted, durable incident reporter (`00-04`).
 *
 * Uses `public_read.report_serve_incident_bounded` (SECURITY DEFINER owned by
 * `projection_owner`), which deduplicates identical tuples within 60s and caps
 * per-minute inserts. Callers inside an aborting publish transaction must pass
 * an independent `executor` so the first actionable receipt survives rollback
 * and process restart.
 */
export async function reportBoundedServeIncident(
  input: BoundedIncidentInput,
): Promise<{ status: IncidentReportOutcome }> {
  const code = SAFE_CODE_RE.test(input.code)
    ? input.code
    : "SERVE_INVALID_CODE";
  const redactedDetail = redactIncidentDetail(input.detail);
  const strict = input.strictSink ?? process.env.STRICT_INCIDENT_SINK === "1";

  try {
    const res = await input.executor.execute(sql`
      SELECT public_read.report_serve_incident_bounded(
        ${input.articleId}::uuid,
        ${code}::text,
        ${input.expectedDigest ?? null}::text,
        ${input.actualDigest ?? null}::text,
        ${redactedDetail}::text
      ) AS status
    `);
    const row = res.rows[0] as { status?: string } | undefined;
    const status = (row?.status ?? "RECORDED") as IncidentReportOutcome;
    return { status };
  } catch {
    if (strict) {
      throw new IncidentSinkUnavailableError();
    }
    return { status: "SINK_UNAVAILABLE" };
  }
}
