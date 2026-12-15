import "server-only";

import type { Pool } from "pg";
import { applyM01AuthMigration } from "./m01-migrations.js";
import {
  applyM03ArticleMigration,
  applyM03IntegrityMigration,
} from "./m03-migrations.js";
import { applyM04ApprovalMigration } from "./m04-approval-migrations.js";
import { applyM04ApprovalUniquenessMigration } from "./m04-approval-uniqueness-migration.js";
import {
  applyM04AssignmentsReviewsMigration,
  applyM04SealMigration,
  type M04SealMigrationOptions,
} from "./m04-migrations.js";
import { applyM04PublicationMigration } from "./m04-publication-migrations.js";
import { applyM04SchedulesFreezeMigration } from "./m04-schedules-migration.js";
import { applyM05MediaMigration } from "./m05-media-migration.js";
import {
  applyM06ClassificationMigration,
  applyM06TaxonomyMigration,
} from "./m06-migrations.js";
import { applyM06SealMigration } from "./m06-seal-migration.js";
import {
  applyM07CurationMigration,
  applyM07PayloadIntegrityMigration,
  applyM07PreviewBreakingMigration,
  applyM07ProjectionMigration,
  applyM07ServeIntegrityMigration,
} from "./m07-migrations.js";
import {
  applyB400BreakingExpiryMigration,
  applyB400IncidentComparatorMigration,
  applyB400LayoutApprovalMigration,
} from "./b4-00-migrations.js";
import {
  applyM08AuthorAndCorrectionsMigration,
  applyM08LegalAndIntakeMigration,
  applyM09SearchMigration,
} from "./b4-m08m09-migrations.js";
import {
  applyM10AdvertisingMigration,
  applyM11OpsAnalyticsMigration,
  applyM12IntegrityMonitoringMigration,
} from "./b5-m10m12-migrations.js";

export interface MigrationChainOptions {
  workspaceRoot?: string;
  /**
   * Required by 005 whenever legacy rows predate the seal. Passed through;
   * see `M04SealMigrationOptions`.
   */
  verifyRevision?: M04SealMigrationOptions["verifyRevision"];
}

/**
 * Supported migration command: applies the complete 002–019 chain
 * forward-only in dependency order (001 is container init).
 *
 * Every step is rerun-safe on populated data: the DDL scripts are written
 * idempotently, and the two conflict points are data-gated — 005 runs in full
 * unless rows newer than v2 exist (its v2-only shape cannot hold them), and
 * 007's legacy article-wide UNIQUE is skipped when repeat approvals exist
 * (010's delta still runs with its both-sign verification). Skipped steps
 * still re-assert their owned grants, because earlier reruns (notably 003)
 * revoke them. No step rewrites accepted SQL and no step truncates, resets,
 * or deletes persisted data.
 */
export async function applyMigrationsToLatest(
  migratorPool: Pool,
  options: MigrationChainOptions = {},
): Promise<void> {
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const sealOptions: M04SealMigrationOptions = {
    workspaceRoot,
    ...(options.verifyRevision
      ? { verifyRevision: options.verifyRevision }
      : {}),
  };
  await applyM01AuthMigration(migratorPool, workspaceRoot);
  await applyM03ArticleMigration(migratorPool, workspaceRoot);
  await applyM03IntegrityMigration(migratorPool, workspaceRoot);
  await applyM04SealMigration(migratorPool, sealOptions);
  await applyM04AssignmentsReviewsMigration(migratorPool, workspaceRoot);
  await applyM04ApprovalMigration(migratorPool, workspaceRoot);
  await applyM04ApprovalUniquenessMigration(migratorPool, workspaceRoot);
  await applyM04SchedulesFreezeMigration(migratorPool, { workspaceRoot });
  await applyM04PublicationMigration(migratorPool, workspaceRoot);
  await applyM05MediaMigration(migratorPool, { workspaceRoot });
  await applyM06TaxonomyMigration(migratorPool, workspaceRoot);
  await applyM06ClassificationMigration(migratorPool, workspaceRoot);
  await applyM06SealMigration(migratorPool, { workspaceRoot });
  await applyM07ProjectionMigration(migratorPool, workspaceRoot);
  await applyM07CurationMigration(migratorPool, workspaceRoot);
  await applyM07PayloadIntegrityMigration(migratorPool, workspaceRoot);
  await applyM07PreviewBreakingMigration(migratorPool, workspaceRoot);
  await applyM07ServeIntegrityMigration(migratorPool, workspaceRoot);
  await applyB400LayoutApprovalMigration(migratorPool, workspaceRoot);
  await applyB400IncidentComparatorMigration(migratorPool, workspaceRoot);
  await applyB400BreakingExpiryMigration(migratorPool, workspaceRoot);
  await applyM08LegalAndIntakeMigration(migratorPool, workspaceRoot);
  await applyM08AuthorAndCorrectionsMigration(migratorPool, workspaceRoot);
  await applyM09SearchMigration(migratorPool, workspaceRoot);
  await applyM10AdvertisingMigration(migratorPool, workspaceRoot);
  await applyM11OpsAnalyticsMigration(migratorPool, workspaceRoot);
  await applyM12IntegrityMonitoringMigration(migratorPool, workspaceRoot);
}
