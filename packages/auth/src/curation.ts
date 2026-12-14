import "server-only";

import { sql, type SQL } from "drizzle-orm";
import type { CmsDatabase } from "@ibb/db";
import { hasDisallowedControlChars } from "@ibb/domain";
import { AuthHttpError } from "./security.js";
import type { AuthenticatedContext } from "./service.js";
import {
  assertWorkflowPermission,
  recordWorkflowAudit,
  revalidateWorkflowGrant,
} from "./workflow-assignments.js";

export const CURATION_MODES = ["manual", "automatic", "hybrid"] as const;
export type CurationMode = (typeof CURATION_MODES)[number];

export const NAVIGATION_KINDS = ["section", "link", "redirect"] as const;
export type NavigationKind = (typeof NAVIGATION_KINDS)[number];

const DESK_SCOPE_PATTERN = /^[a-z0-9:_-]{1,120}$/;
const NAVIGATION_LABEL_MAX = 120;
const EXTERNAL_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const EXTERNAL_PROTOCOL_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/;
// 016 stores internal paths with the same lowercase shape the DB CHECK
// enforces; validating here turns a raw 23514 into a stable 422 code.
const INTERNAL_PATH_PATTERN = /^\/[a-z0-9/_.-]*$/;

export interface CurationQueueDto {
  id: string;
  deskScopeKey: string;
  mode: CurationMode;
  version: number;
  updatedAt: string;
}

export interface NavigationEntryDto {
  id: string;
  parentId: string | null;
  kind: NavigationKind;
  label: string;
  targetPath: string;
  position: number;
  version: number;
}

export interface SaveQueueInput {
  deskScopeKey: string;
  mode: string;
  expectedVersion?: number | undefined;
}

export interface UpdateQueueInput {
  id: string;
  expectedVersion: number;
  mode?: string | undefined;
}

export interface ListNavigationEntriesInput {
  kind?: string | undefined;
  parentId?: string | null | undefined;
}

export interface CreateNavigationEntryInput {
  parentId?: string | null | undefined;
  kind: string;
  label: string;
  targetPath: string;
  position?: number | undefined;
}

export interface UpdateNavigationEntryInput {
  expectedVersion: number;
  label?: string | undefined;
  targetPath?: string | undefined;
  position?: number | undefined;
  newParentId?: string | null | undefined;
}

export interface CurationServiceDeps {
  db: CmsDatabase;
  clock?: () => Date;
}

interface QueueRow {
  id: string;
  desk_scope_key: string;
  mode: string;
  version: number;
  updated_at: Date;
}

interface NavigationEntryRow {
  id: string;
  parent_id: string | null;
  kind: string;
  label: string;
  target_path: string;
  position: number;
  version: number;
}

const QUEUE_COLUMNS = sql`id, desk_scope_key, mode, version, updated_at`;
const NAVIGATION_COLUMNS = sql`id, parent_id, kind, label, target_path, position, version`;

export function validateCurationMode(input: string): CurationMode {
  if (!(CURATION_MODES as readonly string[]).includes(input)) {
    throw new AuthHttpError(
      422,
      "INVALID_CURATION_MODE",
      "Curation mode must be manual, automatic or hybrid.",
    );
  }
  return input as CurationMode;
}

export function validateDeskScopeKey(input: string): string {
  const value = input.trim();
  if (!DESK_SCOPE_PATTERN.test(value)) {
    throw new AuthHttpError(
      422,
      "INVALID_DESK_SCOPE",
      "Desk scope key is invalid.",
    );
  }
  return value;
}

export function validateNavigationKind(input: string): NavigationKind {
  if (!(NAVIGATION_KINDS as readonly string[]).includes(input)) {
    throw new AuthHttpError(
      422,
      "INVALID_NAVIGATION_KIND",
      "Navigation kind must be section, link or redirect.",
    );
  }
  return input as NavigationKind;
}

export function validateNavigationLabel(input: string): string {
  const value = input.normalize("NFC").trim();
  if (value.length === 0) {
    throw new AuthHttpError(
      422,
      "INVALID_NAVIGATION_LABEL",
      "Navigation label is required.",
    );
  }
  if (value.length > NAVIGATION_LABEL_MAX) {
    throw new AuthHttpError(
      422,
      "INVALID_NAVIGATION_LABEL",
      `Navigation label exceeds ${NAVIGATION_LABEL_MAX} characters.`,
    );
  }
  if (hasDisallowedControlChars(value) || /[<>]/.test(value)) {
    throw new AuthHttpError(
      422,
      "INVALID_NAVIGATION_LABEL",
      "Navigation label must be plain text without markup or control characters.",
    );
  }
  return value;
}

/**
 * 016 one-hop rule: navigation targets are internal paths (IDs, never external
 * URLs). Reject schemes, protocol-relative targets, and anything the DB CHECK
 * would reject so callers see a stable 422 instead of a constraint error.
 */
export function validateNavigationTargetPath(input: string): string {
  const value = input.trim();
  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.indexOf("//", 1) !== -1 ||
    EXTERNAL_SCHEME_PATTERN.test(value) ||
    EXTERNAL_PROTOCOL_PATTERN.test(value) ||
    !INTERNAL_PATH_PATTERN.test(value)
  ) {
    throw new AuthHttpError(
      422,
      "INVALID_NAVIGATION_TARGET",
      "Navigation targets must be internal paths, never external URLs.",
    );
  }
  return value;
}

function validatePosition(input: number | undefined): number | undefined {
  if (input === undefined) return undefined;
  if (!Number.isInteger(input) || input < 0 || input > 1_000_000) {
    throw new AuthHttpError(
      422,
      "INVALID_NAVIGATION_POSITION",
      "Navigation position must be a non-negative integer.",
    );
  }
  return input;
}

function toQueueDto(row: QueueRow): CurationQueueDto {
  return {
    id: row.id,
    deskScopeKey: row.desk_scope_key,
    mode: row.mode as CurationMode,
    version: row.version,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function toNavigationEntryDto(row: NavigationEntryRow): NavigationEntryDto {
  return {
    id: row.id,
    parentId: row.parent_id,
    kind: row.kind as NavigationKind,
    label: row.label,
    targetPath: row.target_path,
    position: row.position,
    version: row.version,
  };
}

export function createCurationService(deps: CurationServiceDeps) {
  const clock = deps.clock ?? (() => new Date());

  async function readAdminGrant(ctx: AuthenticatedContext) {
    const now = clock();
    const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
    if (grant.role !== "admin") {
      throw new AuthHttpError(
        403,
        "ADMIN_REQUIRED",
        "Curation and navigation writes require an explicit Admin grant.",
      );
    }
    assertWorkflowPermission(ctx, grant, "layout.edit", undefined, now);
    return { now, grant };
  }

  async function listQueues(
    ctx: AuthenticatedContext,
    deskScopeKey?: string | undefined,
  ): Promise<CurationQueueDto[]> {
    await readAdminGrant(ctx);
    const scope =
      deskScopeKey === undefined
        ? undefined
        : validateDeskScopeKey(deskScopeKey);
    const result = await deps.db.execute(sql`
      SELECT ${QUEUE_COLUMNS}
        FROM private_core.curation_queues
        ${scope === undefined ? sql`` : sql`WHERE desk_scope_key = ${scope}`}
       ORDER BY desk_scope_key ASC, mode ASC
    `);
    return (result.rows as unknown as QueueRow[]).map(toQueueDto);
  }

  async function saveQueue(
    ctx: AuthenticatedContext,
    input: SaveQueueInput,
  ): Promise<CurationQueueDto> {
    const { grant } = await readAdminGrant(ctx);
    const deskScopeKey = validateDeskScopeKey(input.deskScopeKey);
    const mode = validateCurationMode(input.mode);
    return deps.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`m07-curation:${deskScopeKey}:${mode}`}, 0))`,
      );
      const existing = await tx.execute(sql`
        SELECT ${QUEUE_COLUMNS}
          FROM private_core.curation_queues
         WHERE desk_scope_key = ${deskScopeKey} AND mode = ${mode}
         FOR UPDATE
      `);
      const row = (existing.rows as unknown as QueueRow[])[0];
      if (row) {
        if (input.expectedVersion === undefined) {
          throw new AuthHttpError(
            409,
            "QUEUE_ALREADY_EXISTS",
            "A curation queue already exists; supply If-Match to update it.",
          );
        }
        if (row.version !== input.expectedVersion) {
          throw new AuthHttpError(
            409,
            "VERSION_CONFLICT",
            "Curation queue version mismatch.",
          );
        }
        const updated = await tx.execute(sql`
          UPDATE private_core.curation_queues
             SET version = version + 1, updated_at = now()
           WHERE id = ${row.id}::uuid
          RETURNING ${QUEUE_COLUMNS}
        `);
        const next = (updated.rows as unknown as QueueRow[])[0]!;
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "curation.queue.save",
          targetType: "curation_queue",
          targetId: next.id,
          outcome: "allowed",
          traceId: ctx.requestId,
          redactedDiff: {
            deskScopeKey,
            mode,
            version: next.version,
            grantId: grant.id,
          },
        });
        return toQueueDto(next);
      }
      const inserted = await tx.execute(sql`
        INSERT INTO private_core.curation_queues (desk_scope_key, mode)
        VALUES (${deskScopeKey}, ${mode})
        RETURNING ${QUEUE_COLUMNS}
      `);
      const created = (inserted.rows as unknown as QueueRow[])[0]!;
      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: "curation.queue.save",
        targetType: "curation_queue",
        targetId: created.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          deskScopeKey,
          mode,
          version: created.version,
          grantId: grant.id,
        },
      });
      return toQueueDto(created);
    });
  }

  async function updateQueue(
    ctx: AuthenticatedContext,
    input: UpdateQueueInput,
  ): Promise<CurationQueueDto> {
    const { grant } = await readAdminGrant(ctx);
    const nextMode =
      input.mode === undefined ? undefined : validateCurationMode(input.mode);
    return deps.db.transaction(async (tx) => {
      const selected = await tx.execute(sql`
        SELECT ${QUEUE_COLUMNS}
          FROM private_core.curation_queues
         WHERE id = ${input.id}::uuid
         FOR UPDATE
      `);
      const row = (selected.rows as unknown as QueueRow[])[0];
      if (!row) {
        throw new AuthHttpError(
          404,
          "NOT_FOUND",
          "Curation queue is not available.",
        );
      }
      if (row.version !== input.expectedVersion) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Curation queue version mismatch.",
        );
      }
      const mode = nextMode ?? (row.mode as CurationMode);
      if (mode !== row.mode) {
        const duplicate = await tx.execute(sql`
          SELECT id
            FROM private_core.curation_queues
           WHERE desk_scope_key = ${row.desk_scope_key} AND mode = ${mode}
           LIMIT 1
        `);
        if ((duplicate.rows as unknown as Array<{ id: string }>)[0]) {
          throw new AuthHttpError(
            409,
            "DUPLICATE_QUEUE_MODE",
            "A queue with this desk and mode already exists.",
          );
        }
      }
      const updated = await tx.execute(sql`
        UPDATE private_core.curation_queues
           SET mode = ${mode}, version = version + 1, updated_at = now()
         WHERE id = ${input.id}::uuid
        RETURNING ${QUEUE_COLUMNS}
      `);
      const next = (updated.rows as unknown as QueueRow[])[0]!;
      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: "curation.queue.update",
        targetType: "curation_queue",
        targetId: next.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          deskScopeKey: next.desk_scope_key,
          mode,
          version: next.version,
          grantId: grant.id,
        },
      });
      return toQueueDto(next);
    });
  }

  async function listEntries(
    ctx: AuthenticatedContext,
    input: ListNavigationEntriesInput = {},
  ): Promise<NavigationEntryDto[]> {
    await readAdminGrant(ctx);
    const kind =
      input.kind === undefined ? undefined : validateNavigationKind(input.kind);
    const parentFilter =
      input.parentId === undefined
        ? undefined
        : input.parentId === null
          ? sql`parent_id IS NULL`
          : sql`parent_id = ${input.parentId}::uuid`;
    const conditions: SQL[] = [];
    if (kind !== undefined) conditions.push(sql`kind = ${kind}`);
    if (parentFilter !== undefined) conditions.push(parentFilter);
    const where =
      conditions.length === 0
        ? sql``
        : sql`WHERE ${sql.join(conditions, sql` AND `)}`;
    const result = await deps.db.execute(sql`
      SELECT ${NAVIGATION_COLUMNS}
        FROM private_core.navigation_entries
        ${where}
       ORDER BY position ASC, label ASC
    `);
    return (result.rows as unknown as NavigationEntryRow[]).map(
      toNavigationEntryDto,
    );
  }

  async function assertParentNotRedirect(
    tx: Parameters<Parameters<CmsDatabase["transaction"]>[0]>[0],
    parentId: string,
  ): Promise<void> {
    // One-hop rule: a redirect's target must be a terminal entry, never
    // another redirect (chains would bypass the single-hop guarantee).
    const parent = await tx.execute(
      sql`SELECT kind FROM private_core.navigation_entries WHERE id = ${parentId}::uuid`,
    );
    const row = (parent.rows as unknown as Array<{ kind: string }>)[0];
    if (row && row.kind === "redirect") {
      throw new AuthHttpError(
        422,
        "INVALID_NAVIGATION_PARENT",
        "Redirect entries cannot target another redirect.",
      );
    }
  }

  async function createEntry(
    ctx: AuthenticatedContext,
    input: CreateNavigationEntryInput,
  ): Promise<NavigationEntryDto> {
    const { grant } = await readAdminGrant(ctx);
    const kind = validateNavigationKind(input.kind);
    const label = validateNavigationLabel(input.label);
    const targetPath = validateNavigationTargetPath(input.targetPath);
    const position = validatePosition(input.position) ?? 0;
    const parentId = input.parentId ?? null;
    if (kind === "redirect" && parentId === null) {
      throw new AuthHttpError(
        422,
        "INVALID_NAVIGATION_PARENT",
        "Redirect entries require a parent entry.",
      );
    }
    return deps.db.transaction(async (tx) => {
      if (parentId !== null) {
        await assertParentExists(tx, parentId);
        if (kind === "redirect") {
          await assertParentNotRedirect(tx, parentId);
        }
      }
      const inserted = await tx.execute(sql`
        INSERT INTO private_core.navigation_entries
          (parent_id, kind, label, target_path, position)
        VALUES (
          ${parentId}::uuid, ${kind}, ${label}, ${targetPath}, ${position}
        )
        RETURNING ${NAVIGATION_COLUMNS}
      `);
      const created = (inserted.rows as unknown as NavigationEntryRow[])[0]!;
      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: "curation.navigation.create",
        targetType: "navigation_entry",
        targetId: created.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          kind,
          parentId,
          targetPath,
          position,
          grantId: grant.id,
        },
      });
      return toNavigationEntryDto(created);
    });
  }

  async function assertParentExists(
    tx: Parameters<Parameters<CmsDatabase["transaction"]>[0]>[0],
    parentId: string,
  ): Promise<void> {
    const parent = await tx.execute(sql`
      SELECT id
        FROM private_core.navigation_entries
       WHERE id = ${parentId}::uuid
    `);
    if ((parent.rows as unknown as Array<{ id: string }>).length === 0) {
      throw new AuthHttpError(
        422,
        "INVALID_NAVIGATION_PARENT",
        "Parent navigation entry is not available.",
      );
    }
  }

  async function applyEntryUpdate(
    ctx: AuthenticatedContext,
    id: string,
    input: UpdateNavigationEntryInput,
    action: string,
  ): Promise<NavigationEntryDto> {
    const { grant } = await readAdminGrant(ctx);
    const label =
      input.label === undefined
        ? undefined
        : validateNavigationLabel(input.label);
    const targetPath =
      input.targetPath === undefined
        ? undefined
        : validateNavigationTargetPath(input.targetPath);
    const position = validatePosition(input.position);
    return deps.db.transaction(async (tx) => {
      const selected = await tx.execute(sql`
        SELECT ${NAVIGATION_COLUMNS}
          FROM private_core.navigation_entries
         WHERE id = ${id}::uuid
         FOR UPDATE
      `);
      const row = (selected.rows as unknown as NavigationEntryRow[])[0];
      if (!row) {
        throw new AuthHttpError(
          404,
          "NOT_FOUND",
          "Navigation entry is not available.",
        );
      }
      if (row.version !== input.expectedVersion) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Navigation entry version mismatch.",
        );
      }
      const nextParentId =
        input.newParentId === undefined ? row.parent_id : input.newParentId;
      if (nextParentId !== null) {
        if (nextParentId === row.id) {
          throw new AuthHttpError(
            422,
            "INVALID_NAVIGATION_PARENT",
            "A navigation entry cannot use itself as its parent.",
          );
        }
        if (nextParentId !== row.parent_id) {
          await assertParentExists(tx, nextParentId);
          // Bounded ancestor walk: reject cycles (A→B→A) and pathological
          // depth. Runs inside the entry's row lock scope.
          let cursor: string | null = nextParentId;
          const seen = new Set<string>([id]);
          for (let depth = 0; depth < 32; depth += 1) {
            if (cursor === null) break;
            if (seen.has(cursor)) {
              throw new AuthHttpError(
                422,
                "INVALID_NAVIGATION_PARENT",
                "Navigation hierarchy must not contain cycles.",
              );
            }
            seen.add(cursor);
            const parent: { rows: unknown } = await tx.execute(
              sql`SELECT parent_id FROM private_core.navigation_entries WHERE id = ${cursor}::uuid`,
            );
            const parentRows = parent.rows as unknown as Array<{
              parent_id: string | null;
            }>;
            const parentRow = parentRows[0];
            if (!parentRow) break;
            cursor = parentRow.parent_id;
            if (depth === 31) {
              throw new AuthHttpError(
                422,
                "INVALID_NAVIGATION_PARENT",
                "Navigation hierarchy is too deep.",
              );
            }
          }
        }
      }
      if (row.kind === "redirect" && nextParentId === null) {
        throw new AuthHttpError(
          422,
          "INVALID_NAVIGATION_PARENT",
          "Redirect entries require a parent entry.",
        );
      }
      if (row.kind === "redirect" && nextParentId !== null) {
        await assertParentNotRedirect(tx, nextParentId);
      }
      const nextLabel = label ?? row.label;
      const nextTargetPath = targetPath ?? row.target_path;
      const nextPosition = position ?? row.position;
      const updated = await tx.execute(sql`
        UPDATE private_core.navigation_entries
           SET parent_id = ${nextParentId}::uuid,
               label = ${nextLabel},
               target_path = ${nextTargetPath},
               position = ${nextPosition},
               version = version + 1
         WHERE id = ${id}::uuid
        RETURNING ${NAVIGATION_COLUMNS}
      `);
      const next = (updated.rows as unknown as NavigationEntryRow[])[0]!;
      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action,
        targetType: "navigation_entry",
        targetId: next.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          parentId: next.parent_id,
          targetPath: next.target_path,
          position: next.position,
          version: next.version,
          grantId: grant.id,
        },
      });
      return toNavigationEntryDto(next);
    });
  }

  async function updateEntry(
    ctx: AuthenticatedContext,
    id: string,
    input: UpdateNavigationEntryInput,
  ): Promise<NavigationEntryDto> {
    return applyEntryUpdate(ctx, id, input, "curation.navigation.update");
  }

  async function moveEntry(
    ctx: AuthenticatedContext,
    id: string,
    input: { expectedVersion: number; newParentId: string | null },
  ): Promise<NavigationEntryDto> {
    return applyEntryUpdate(
      ctx,
      id,
      {
        expectedVersion: input.expectedVersion,
        newParentId: input.newParentId,
      },
      "curation.navigation.move",
    );
  }

  return {
    listQueues,
    saveQueue,
    updateQueue,
    listEntries,
    createEntry,
    updateEntry,
    moveEntry,
  };
}

export type CurationService = ReturnType<typeof createCurationService>;
