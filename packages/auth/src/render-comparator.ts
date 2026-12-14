import "server-only";

import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { CmsDatabase } from "@ibb/db";
import { redactIncidentDetail } from "./serve-incidents.js";

export type IntegritySqlExecutor = Pick<CmsDatabase, "execute">;

export interface RenderedSnapshotInput {
  sectionKey: string;
  title: string;
  articleSlugs: string[];
  navLinks: Array<{ label: string; targetPath: string }>;
  seoTitle?: string;
  seoDescription?: string;
  /** Dynamic fields excluded from comparison (e.g., publishedAt, fetchedAt). */
  dynamicFields?: Record<string, unknown>;
}

export interface ApprovedManifestRow {
  section_key: string;
  version: number | string;
  navigation_digest: string;
  layout_digest: string;
  manifest: {
    title?: string;
    expectedSlugs?: string[];
    expectedNavLinks?: Array<{ label: string; targetPath: string }>;
    seoTitle?: string;
    seoDescription?: string;
    dynamicExclusions?: string[];
  };
}

export type ComparatorResult =
  | {
      ok: true;
      sectionKey: string;
      manifestVersion: number;
      layoutDigest: string;
      navigationDigest: string;
    }
  | {
      ok: false;
      sectionKey: string;
      code: string;
      incidentId: string;
      mismatches: string[];
    };

function sha256Json(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex");
}

function isInternalPath(path: string): boolean {
  return path.startsWith("/") && !path.startsWith("//");
}

/**
 * Independent local render comparator (`00-02`).
 *
 * Runs under `integrity_reader` credentials, reading the separately held
 * `ops.approved_render_manifests` (unwritable by CMS or projection writers)
 * and recording redacted comparator receipts via `ops.record_comparator_incident`.
 */
export async function compareRenderedPublicSnapshot(input: {
  integrityDb: IntegritySqlExecutor;
  targetUrl: string;
  snapshot: RenderedSnapshotInput;
}): Promise<ComparatorResult> {
  if (
    !isInternalPath(input.targetUrl) &&
    !input.targetUrl.startsWith("http://127.0.0.1")
  ) {
    throw new Error("COMPARATOR_TARGET_OUT_OF_BOUNDS");
  }

  const res = await input.integrityDb.execute(sql`
    SELECT section_key, version, navigation_digest, layout_digest, manifest
    FROM ops.approved_render_manifests
    WHERE section_key = ${input.snapshot.sectionKey}
    LIMIT 1
  `);

  const row = res.rows[0] as ApprovedManifestRow | undefined;
  if (!row) {
    const incidentId = await recordComparatorIncident(input.integrityDb, {
      targetUrl: input.targetUrl,
      code: "COMPARATOR_MANIFEST_MISSING",
      expectedDigest: null,
      actualDigest: sha256Json(input.snapshot),
      detail: `section=${input.snapshot.sectionKey}`,
    });
    return {
      ok: false,
      sectionKey: input.snapshot.sectionKey,
      code: "COMPARATOR_MANIFEST_MISSING",
      incidentId,
      mismatches: ["missing_approved_manifest"],
    };
  }

  const manifest = row.manifest ?? {};
  const mismatches: string[] = [];

  if (manifest.title !== undefined && manifest.title !== input.snapshot.title) {
    mismatches.push("section_title_mismatch");
  }

  if (manifest.expectedSlugs !== undefined) {
    const expected = JSON.stringify(manifest.expectedSlugs);
    const actual = JSON.stringify(input.snapshot.articleSlugs);
    if (expected !== actual) {
      mismatches.push("article_order_or_visibility_mismatch");
    }
  }

  if (manifest.expectedNavLinks !== undefined) {
    const expectedNav = JSON.stringify(manifest.expectedNavLinks);
    const actualNav = JSON.stringify(input.snapshot.navLinks);
    if (expectedNav !== actualNav) {
      mismatches.push("navigation_links_mismatch");
    }
  }

  for (const link of input.snapshot.navLinks) {
    if (!isInternalPath(link.targetPath)) {
      mismatches.push("unsafe_external_nav_link");
      break;
    }
  }

  if (
    manifest.seoTitle !== undefined &&
    manifest.seoTitle !== input.snapshot.seoTitle
  ) {
    mismatches.push("seo_title_mismatch");
  }
  if (
    manifest.seoDescription !== undefined &&
    manifest.seoDescription !== input.snapshot.seoDescription
  ) {
    mismatches.push("seo_description_mismatch");
  }

  if (mismatches.length > 0) {
    const actualDigest = sha256Json({
      sectionKey: input.snapshot.sectionKey,
      title: input.snapshot.title,
      articleSlugs: input.snapshot.articleSlugs,
      navLinks: input.snapshot.navLinks,
      seoTitle: input.snapshot.seoTitle,
      seoDescription: input.snapshot.seoDescription,
    });
    const incidentId = await recordComparatorIncident(input.integrityDb, {
      targetUrl: input.targetUrl,
      code: "COMPARATOR_RENDER_MISMATCH",
      expectedDigest: row.layout_digest,
      actualDigest,
      detail: `mismatches=${mismatches.join(",")}`,
    });
    return {
      ok: false,
      sectionKey: input.snapshot.sectionKey,
      code: "COMPARATOR_RENDER_MISMATCH",
      incidentId,
      mismatches,
    };
  }

  return {
    ok: true,
    sectionKey: input.snapshot.sectionKey,
    manifestVersion: Number(row.version),
    layoutDigest: row.layout_digest,
    navigationDigest: row.navigation_digest,
  };
}

async function recordComparatorIncident(
  integrityDb: IntegritySqlExecutor,
  params: {
    targetUrl: string;
    code: string;
    expectedDigest: string | null;
    actualDigest: string | null;
    detail: string | null;
  },
): Promise<string> {
  const safeUrl = params.targetUrl.slice(0, 256);
  const safeDetail = redactIncidentDetail(params.detail);
  const res = await integrityDb.execute(sql`
    SELECT ops.record_comparator_incident(
      ${safeUrl}::text,
      ${params.code}::text,
      ${params.expectedDigest}::text,
      ${params.actualDigest}::text,
      ${safeDetail}::text
    ) AS id
  `);
  const row = res.rows[0] as { id?: string } | undefined;
  if (!row?.id) {
    throw new Error("COMPARATOR_INCIDENT_RECORD_FAILED");
  }
  return row.id;
}
