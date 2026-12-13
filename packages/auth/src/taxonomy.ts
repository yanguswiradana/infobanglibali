import "server-only";

import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import {
  articleRevisions,
  articles,
  categories,
  redirects,
  regions,
  revisionCategories,
  revisionRegions,
  revisionTags,
  revisionWorkflow,
  tags,
  tagAliases,
  taxonomyMergeProposals,
  type CmsDatabase,
} from "@ibb/db";
import {
  authorizeAction,
  canonicalProposalJson,
  hasDisallowedControlChars,
  isValidSlug,
  type AuthzDecision,
  type GrantRecord,
  type ObjectScopeTarget,
  type Permission,
} from "@ibb/domain";
import { AuthHttpError } from "./security.js";
import type { AuthenticatedContext } from "./service.js";
import {
  assertWorkflowPermission,
  listLiveAssigneeUserIdsForArticle,
  recordWorkflowAudit,
  revalidateWorkflowGrant,
} from "./workflow-assignments.js";

export const TAXONOMY_KINDS = ["category", "region", "tag"] as const;
export type TaxonomyKind = (typeof TAXONOMY_KINDS)[number];

export const TERM_STATES = ["suggested", "active", "archived"] as const;
export type TermState = (typeof TERM_STATES)[number];

export const MAX_SECONDARY_CATEGORIES = 3;
export const MAX_CATEGORIES_PER_REVISION = 4;
export const MAX_REGIONS_PER_REVISION = 4;
export const MAX_TAGS_PER_REVISION = 10;
export const MAX_CATEGORY_DEPTH = 2;
export const MAX_REGION_DEPTH = 3;

const TERM_TEXT_MAX = 200;
const SLUG_MAX = 120;
const ALIAS_MAX = 200;
const NAMESPACE_PATTERN = /^[a-z][a-z0-9_-]{1,15}$/;
const ADMIN_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const INTERNAL_PATH_PATTERN = /^\/[A-Za-z0-9._~%/-]{1,500}$/;

export function assertPlainTermText(value: string, field = "name"): string {
  const normalized = value.normalize("NFC").trim();
  if (normalized.length === 0) {
    throw new AuthHttpError(422, "INVALID_TERM_TEXT", `${field} is required.`);
  }
  if (normalized.length > TERM_TEXT_MAX) {
    throw new AuthHttpError(
      422,
      "INVALID_TERM_TEXT",
      `${field} exceeds ${TERM_TEXT_MAX} characters.`,
    );
  }
  if (hasDisallowedControlChars(normalized)) {
    throw new AuthHttpError(
      422,
      "INVALID_TERM_TEXT",
      `${field} contains disallowed control characters.`,
    );
  }
  if (/[<>]/.test(normalized)) {
    throw new AuthHttpError(
      422,
      "INVALID_TERM_TEXT",
      `${field} must be plain text without markup.`,
    );
  }
  if (/(?:https?:\/\/|www\.|javascript:|data:)/i.test(normalized)) {
    throw new AuthHttpError(
      422,
      "INVALID_TERM_TEXT",
      `${field} must not contain a URL; term text is never fetched.`,
    );
  }
  return normalized;
}

export function normalizeTaxonomySlug(input: string): string {
  const normalized = input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX);
  if (!isValidSlug(normalized)) {
    throw new AuthHttpError(
      422,
      "INVALID_SLUG",
      "Slug must be lowercase ASCII words separated by single hyphens.",
    );
  }
  return normalized;
}

export function validateTaxonomySlug(input: string): string {
  const slug = input.trim().toLowerCase();
  if (!isValidSlug(slug) || slug.length > SLUG_MAX) {
    throw new AuthHttpError(
      422,
      "INVALID_SLUG",
      "Slug must be lowercase ASCII words separated by single hyphens.",
    );
  }
  return slug;
}

export function validateAdminCode(input: string): string {
  const code = input.trim();
  if (!ADMIN_CODE_PATTERN.test(code)) {
    throw new AuthHttpError(
      422,
      "INVALID_ADMIN_CODE",
      "Administrative code is invalid.",
    );
  }
  return code;
}

export function normalizeAlias(input: string): string {
  const value = assertPlainTermText(input, "alias")
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("id-ID");
  if (value.length > ALIAS_MAX) {
    throw new AuthHttpError(
      422,
      "INVALID_ALIAS",
      `Alias exceeds ${ALIAS_MAX} characters.`,
    );
  }
  return value;
}

export function validateNamespace(input: string): string {
  const namespace = input.trim().toLowerCase();
  if (!NAMESPACE_PATTERN.test(namespace)) {
    throw new AuthHttpError(
      422,
      "INVALID_NAMESPACE",
      "Alias namespace is invalid.",
    );
  }
  return namespace;
}

export function normalizeTermNameKey(input: string): string {
  return input.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

function pathForKind(kind: TaxonomyKind, slug: string): string {
  switch (kind) {
    case "category":
      return `/kategori/${slug}`;
    case "region":
      return `/wilayah/${slug}`;
    case "tag":
      return `/tag/${slug}`;
  }
}

function targetKindFor(kind: TaxonomyKind): "category" | "region" | "tag" {
  return kind;
}

function proposalHashFor(input: {
  kind: TaxonomyKind;
  source: { id: string; version: number; slug: string };
  target: { id: string; version: number; slug: string };
  impact: { revisions: number; descendants: number; redirects: number };
}): string {
  return createHash("sha256")
    .update(
      canonicalProposalJson({
        v: 1,
        kind: input.kind,
        source: input.source,
        target: input.target,
        impact: input.impact,
      }),
    )
    .digest("hex");
}

export interface TermDto {
  id: string;
  kind: TaxonomyKind;
  parentId: string | null;
  slug: string;
  name: string;
  adminCode?: string;
  state: TermState;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface TagAliasDto {
  id: string;
  namespace: string;
  alias: string;
  tagId: string;
  tagSlug: string;
  tagName: string;
  createdAt: string;
}

export interface RedirectDto {
  id: string;
  namespace: string;
  oldPath: string;
  targetKind: "category" | "region" | "tag" | "article";
  targetId: string;
  status: "active" | "inactive";
  createdAt: string;
}

export interface MergeProposalDto {
  id: string;
  proposalHash: string;
  kind: TaxonomyKind;
  source: { id: string; version: number; slug: string; name: string };
  target: { id: string; version: number; slug: string; name: string };
  impact: { revisions: number; descendants: number; redirects: number };
  proposedByUserId: string;
  state: "pending" | "applied" | "cancelled";
  createdAt: string;
}

export interface RevisionClassificationDto {
  revisionId: string;
  primaryCategoryId: string | null;
  secondaryCategoryIds: string[];
  primaryRegionId: string | null;
  secondaryRegionIds: string[];
  tagIds: string[];
}

type TaxonomyTx = Parameters<Parameters<CmsDatabase["transaction"]>[0]>[0];
type Executor = CmsDatabase | TaxonomyTx;

function toHttpError(decision: Extract<AuthzDecision, { allowed: false }>) {
  switch (decision.code) {
    case "UNAUTHENTICATED":
    case "SESSION_EXPIRED":
    case "SESSION_IDLE_EXPIRED":
    case "SESSION_REVOKED":
    case "STALE_EPOCH":
      return new AuthHttpError(401, decision.code, decision.reason);
    default:
      return new AuthHttpError(403, decision.code, decision.reason);
  }
}

function assertTaxonomyPermission(
  ctx: AuthenticatedContext,
  grant: GrantRecord,
  permission: Permission,
  options: { requireStepUp?: boolean } = {},
): void {
  const decision = authorizeAction({
    actor: ctx.actor,
    session: ctx.session,
    activeGrant: grant,
    permission,
    now: ctx.now,
    ...(options.requireStepUp ? { requireStepUp: true } : {}),
  });
  if (!decision.allowed) throw toHttpError(decision);
}

function assertMergeApprover(ctx: AuthenticatedContext, grant: GrantRecord) {
  if (grant.role !== "admin") {
    throw new AuthHttpError(
      403,
      "CONDITIONAL_ADMIN_REQUIRED",
      "Merging taxonomy terms requires an explicit Admin grant.",
    );
  }
  assertTaxonomyPermission(ctx, grant, "taxonomy.merge", {
    requireStepUp: true,
  });
  assertTaxonomyPermission(ctx, grant, "taxonomy.publish", {
    requireStepUp: true,
  });
}

async function acquireKindLock(
  executor: Executor,
  kind: TaxonomyKind,
): Promise<void> {
  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`m06-taxonomy:${kind}`}, 0))`,
  );
}

async function acquireRedirectLock(executor: Executor): Promise<void> {
  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended('m06-redirects', 0))`,
  );
}

function termTable(kind: TaxonomyKind) {
  switch (kind) {
    case "category":
      return categories;
    case "region":
      return regions;
    case "tag":
      return tags;
  }
}

interface TermRow {
  id: string;
  slug: string;
  name: string;
  state: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  parentId?: string | null;
  adminCode?: string;
}

function toTermDto(row: TermRow, kind: TaxonomyKind): TermDto {
  return {
    id: row.id,
    kind,
    parentId: row.parentId ?? null,
    slug: row.slug,
    name: row.name,
    ...(row.adminCode !== undefined ? { adminCode: row.adminCode } : {}),
    state: row.state as TermState,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function selectTerm(
  executor: Executor,
  kind: TaxonomyKind,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<TermRow | undefined> {
  const table = termTable(kind);
  let query = executor.select().from(table).where(eq(table.id, id)).limit(1);
  if (options.forUpdate) {
    query = query.for("update") as typeof query;
  }
  const [row] = await query;
  return row as TermRow | undefined;
}

async function assertParentValid(
  executor: Executor,
  kind: "category" | "region",
  parentId: string,
  selfId?: string,
): Promise<void> {
  if (selfId && parentId === selfId) {
    throw new AuthHttpError(
      422,
      "SELF_PARENT",
      "A term cannot be its own parent.",
    );
  }
  const table = kind === "category" ? categories : regions;
  const [parent] = await executor
    .select()
    .from(table)
    .where(eq(table.id, parentId))
    .for("update")
    .limit(1);
  if (!parent) {
    throw new AuthHttpError(422, "INVALID_PARENT", "Parent term is missing.");
  }
  if (parent.state !== "active") {
    throw new AuthHttpError(
      409,
      "PARENT_ARCHIVED",
      "Parent term is not active.",
    );
  }

  // Walk the ancestor chain under the same lock to reject cycles and enforce
  // depth bounds independently of the database trigger (defense in depth).
  let cursor: string | null = parentId;
  let depth = 0;
  const seen = new Set<string>();
  const maxDepth = kind === "category" ? MAX_CATEGORY_DEPTH : MAX_REGION_DEPTH;
  while (cursor) {
    if (seen.has(cursor)) {
      throw new AuthHttpError(
        409,
        "HIERARCHY_CYCLE",
        "Parent chain already contains a cycle.",
      );
    }
    seen.add(cursor);
    if (selfId && cursor === selfId) {
      throw new AuthHttpError(
        409,
        "HIERARCHY_CYCLE",
        "Moving this term would create a hierarchy cycle.",
      );
    }
    const [row] = await executor
      .select({ id: table.id, parentId: table.parentId, state: table.state })
      .from(table)
      .where(eq(table.id, cursor))
      .for("update")
      .limit(1);
    if (!row) {
      throw new AuthHttpError(422, "INVALID_PARENT", "Parent term is missing.");
    }
    if (row.state !== "active") {
      throw new AuthHttpError(
        409,
        "PARENT_ARCHIVED",
        "Ancestor term is not active.",
      );
    }
    depth += 1;
    cursor = row.parentId as string | null;
  }
  if (depth > maxDepth) {
    throw new AuthHttpError(
      422,
      "HIERARCHY_TOO_DEEP",
      `Hierarchy exceeds ${maxDepth + 1} levels.`,
    );
  }
}

async function countImpact(
  executor: Executor,
  kind: TaxonomyKind,
  sourceId: string,
  sourceSlug: string,
): Promise<{ revisions: number; descendants: number; redirects: number }> {
  const membership =
    kind === "category"
      ? revisionCategories
      : kind === "region"
        ? revisionRegions
        : revisionTags;
  const column =
    kind === "category"
      ? revisionCategories.categoryId
      : kind === "region"
        ? revisionRegions.regionId
        : revisionTags.tagId;
  const [membershipRow] = await executor
    .select({ count: sql<number>`count(*)::int` })
    .from(membership)
    .where(eq(column, sourceId));

  let descendants = 0;
  if (kind === "category" || kind === "region") {
    const table = kind === "category" ? categories : regions;
    const descendantResult = await executor.execute(
      sql`WITH RECURSIVE tree AS (
            SELECT id FROM ${table} WHERE parent_id = ${sourceId}
            UNION ALL
            SELECT t.id FROM ${table} t JOIN tree ON t.parent_id = tree.id
          )
          SELECT count(*)::int AS count FROM tree`,
    );
    descendants = Number(
      (descendantResult.rows?.[0] as { count: number | string } | undefined)
        ?.count ?? 0,
    );
  }

  const [redirectRow] = await executor
    .select({ count: sql<number>`count(*)::int` })
    .from(redirects)
    .where(
      and(
        eq(redirects.namespace, `taxonomy-${kind}`),
        eq(redirects.oldPath, pathForKind(kind, sourceSlug)),
      ),
    );

  return {
    revisions: Number(membershipRow?.count ?? 0),
    descendants,
    redirects: Number(redirectRow?.count ?? 0),
  };
}

async function assertRedirectDepthOne(
  executor: Executor,
  targetKind: "category" | "region" | "tag",
  targetId: string,
  targetSlug: string,
): Promise<void> {
  const targetPath = pathForKind(targetKind, targetSlug);
  const [existing] = await executor
    .select({ id: redirects.id, targetId: redirects.targetId })
    .from(redirects)
    .where(
      and(eq(redirects.oldPath, targetPath), eq(redirects.status, "active")),
    )
    .limit(1);
  if (existing && existing.targetId !== targetId) {
    throw new AuthHttpError(
      409,
      "REDIRECT_CHAIN_REJECTED",
      "Redirect target is itself redirected; only one hop is allowed.",
    );
  }
}

async function readClassificationRows(
  executor: Executor,
  revisionId: string,
): Promise<RevisionClassificationDto> {
  const categoryRows = await executor
    .select({
      categoryId: revisionCategories.categoryId,
      isPrimary: revisionCategories.isPrimary,
    })
    .from(revisionCategories)
    .where(eq(revisionCategories.revisionId, revisionId))
    .orderBy(asc(revisionCategories.categoryId));
  const regionRows = await executor
    .select({
      regionId: revisionRegions.regionId,
      isPrimary: revisionRegions.isPrimary,
    })
    .from(revisionRegions)
    .where(eq(revisionRegions.revisionId, revisionId))
    .orderBy(asc(revisionRegions.regionId));
  const tagRows = await executor
    .select({ tagId: revisionTags.tagId })
    .from(revisionTags)
    .where(eq(revisionTags.revisionId, revisionId))
    .orderBy(asc(revisionTags.tagId));

  return {
    revisionId,
    primaryCategoryId:
      categoryRows.find((row) => row.isPrimary)?.categoryId ?? null,
    secondaryCategoryIds: categoryRows
      .filter((row) => !row.isPrimary)
      .map((row) => row.categoryId),
    primaryRegionId: regionRows.find((row) => row.isPrimary)?.regionId ?? null,
    secondaryRegionIds: regionRows
      .filter((row) => !row.isPrimary)
      .map((row) => row.regionId),
    tagIds: tagRows.map((row) => row.tagId),
  };
}

export async function readRevisionClassification(
  executor: Executor,
  revisionId: string,
): Promise<RevisionClassificationDto> {
  return readClassificationRows(executor, revisionId);
}

export interface ClassificationCompleteness {
  complete: boolean;
  issues: string[];
  classification: RevisionClassificationDto;
}

export async function checkClassificationCompleteness(
  executor: Executor,
  revisionId: string,
  options: { requirePrimaryRegion: boolean },
): Promise<ClassificationCompleteness> {
  const classification = await readClassificationRows(executor, revisionId);
  const issues: string[] = [];
  if (!classification.primaryCategoryId) {
    issues.push("EXACTLY_ONE_PRIMARY_CATEGORY_REQUIRED");
  }
  if (classification.secondaryCategoryIds.length > MAX_SECONDARY_CATEGORIES) {
    issues.push("TOO_MANY_SECONDARY_CATEGORIES");
  }
  if (
    classification.secondaryCategoryIds.length +
      (classification.primaryCategoryId ? 1 : 0) >
    MAX_CATEGORIES_PER_REVISION
  ) {
    issues.push("TOO_MANY_CATEGORIES");
  }
  if (options.requirePrimaryRegion && !classification.primaryRegionId) {
    issues.push("PRIMARY_REGION_REQUIRED");
  }
  if (classification.tagIds.length > MAX_TAGS_PER_REVISION) {
    issues.push("TOO_MANY_TAGS");
  }
  if (
    new Set(classification.secondaryCategoryIds).size !==
    classification.secondaryCategoryIds.length
  ) {
    issues.push("DUPLICATE_CATEGORY");
  }
  if (new Set(classification.tagIds).size !== classification.tagIds.length) {
    issues.push("DUPLICATE_TAG");
  }

  const categoryIds = [
    ...(classification.primaryCategoryId
      ? [classification.primaryCategoryId]
      : []),
    ...classification.secondaryCategoryIds,
  ];
  if (categoryIds.length > 0) {
    const rows = await executor
      .select({ id: categories.id, state: categories.state })
      .from(categories)
      .where(inArray(categories.id, categoryIds));
    if (rows.length !== categoryIds.length) {
      issues.push("INVALID_CATEGORY_REFERENCE");
    }
    if (rows.some((row) => row.state !== "active")) {
      issues.push("INACTIVE_CATEGORY_REFERENCE");
    }
  }

  const regionIds = [
    ...(classification.primaryRegionId ? [classification.primaryRegionId] : []),
    ...classification.secondaryRegionIds,
  ];
  if (regionIds.length > 0) {
    const rows = await executor
      .select({ id: regions.id, state: regions.state })
      .from(regions)
      .where(inArray(regions.id, regionIds));
    if (rows.length !== regionIds.length) {
      issues.push("INVALID_REGION_REFERENCE");
    }
    if (rows.some((row) => row.state !== "active")) {
      issues.push("INACTIVE_REGION_REFERENCE");
    }
  }

  if (classification.tagIds.length > 0) {
    const rows = await executor
      .select({ id: tags.id, state: tags.state })
      .from(tags)
      .where(inArray(tags.id, classification.tagIds));
    if (rows.length !== classification.tagIds.length) {
      issues.push("INVALID_TAG_REFERENCE");
    }
    if (rows.some((row) => row.state !== "active")) {
      issues.push("INACTIVE_TAG_REFERENCE");
    }
  }

  return { complete: issues.length === 0, issues, classification };
}

export async function assertClassificationComplete(
  executor: Executor,
  revisionId: string,
  options: { requirePrimaryRegion: boolean },
): Promise<RevisionClassificationDto> {
  const result = await checkClassificationCompleteness(
    executor,
    revisionId,
    options,
  );
  if (!result.complete) {
    throw new AuthHttpError(
      422,
      "CLASSIFICATION_INCOMPLETE",
      "Revision classification is not eligible for submission.",
      { classification: result.issues },
    );
  }
  return result.classification;
}

export interface CreateCategoryInput {
  slug: string;
  name: string;
  parentId?: string | null | undefined;
}
export interface CreateRegionInput extends CreateCategoryInput {
  adminCode: string;
}
export interface CreateTagInput {
  slug: string;
  name: string;
}
export interface UpdateTermInput {
  expectedVersion: number;
  slug?: string | undefined;
  name?: string | undefined;
  parentId?: string | null | undefined;
  adminCode?: string | undefined;
}
export interface TagSuggestionInput {
  name: string;
  slug?: string | undefined;
}
export interface ModerateSuggestionInput {
  expectedVersion: number;
  decision: "accept" | "reject";
}
export interface CreateTagAliasInput {
  namespace: string;
  alias: string;
  tagId: string;
}
export interface CreateRedirectInput {
  namespace: string;
  oldPath: string;
  targetKind: "category" | "region" | "tag" | "article";
  targetId: string;
}
export interface ProposeMergeInput {
  kind: TaxonomyKind;
  sourceId: string;
  targetId: string;
}
export interface RevisionClassificationInput {
  primaryCategoryId?: string | null | undefined;
  secondaryCategoryIds?: string[] | undefined;
  primaryRegionId?: string | null | undefined;
  secondaryRegionIds?: string[] | undefined;
  tagIds?: string[] | undefined;
}

export interface TaxonomyServiceDeps {
  db: CmsDatabase;
  clock?: () => Date;
}

export function createTaxonomyService(deps: TaxonomyServiceDeps) {
  const clock = deps.clock ?? (() => new Date());

  async function readGrant(ctx: AuthenticatedContext) {
    const now = clock();
    return { now, grant: await revalidateWorkflowGrant(deps.db, ctx, now) };
  }

  async function createTerm(
    ctx: AuthenticatedContext,
    kind: TaxonomyKind,
    input: CreateCategoryInput | CreateRegionInput | CreateTagInput,
    now: Date,
    grant: GrantRecord,
  ): Promise<TermDto> {
    const name = assertPlainTermText(input.name, "name");
    const slug = validateTaxonomySlug(input.slug);
    return deps.db.transaction(async (tx) => {
      await acquireKindLock(tx, kind);
      if (kind === "tag") {
        if ("parentId" in input || "adminCode" in input) {
          throw new AuthHttpError(
            422,
            "INVALID_TERM_FIELDS",
            "Tags do not accept parent or administrative code fields.",
          );
        }
        const [duplicate] = await tx
          .select({ id: tags.id, state: tags.state })
          .from(tags)
          .where(
            sql`lower(btrim(${tags.name})) = ${normalizeTermNameKey(name)} OR ${tags.slug} = ${slug}`,
          )
          .limit(1);
        if (duplicate) {
          throw new AuthHttpError(
            409,
            "DUPLICATE_TAG",
            "A tag with this normalized name or slug already exists.",
          );
        }
        const [row] = await tx
          .insert(tags)
          .values({
            slug,
            name,
            state: "active",
            createdByUserId: ctx.actor.id,
          })
          .returning();
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "taxonomy.tag.create",
          targetType: "taxonomy_term",
          targetId: row!.id,
          outcome: "allowed",
          traceId: ctx.requestId,
          redactedDiff: { kind, slug, grantId: grant.id },
        });
        return toTermDto(row!, kind);
      }

      const parentId = (input as CreateCategoryInput).parentId ?? null;
      if (parentId) {
        await assertParentValid(tx, kind, parentId);
      }
      const table = kind === "category" ? categories : regions;
      const [duplicateSlug] = await tx
        .select({ id: table.id })
        .from(table)
        .where(eq(table.slug, slug))
        .limit(1);
      if (duplicateSlug) {
        throw new AuthHttpError(
          409,
          "SLUG_CONFLICT",
          "A term with this slug already exists.",
        );
      }
      const values =
        kind === "region"
          ? {
              slug,
              name,
              parentId,
              adminCode: validateAdminCode(
                (input as CreateRegionInput).adminCode,
              ),
            }
          : { slug, name, parentId };
      if (kind === "region") {
        const [duplicateCode] = await tx
          .select({ id: regions.id })
          .from(regions)
          .where(eq(regions.adminCode, values.adminCode as string))
          .limit(1);
        if (duplicateCode) {
          throw new AuthHttpError(
            409,
            "ADMIN_CODE_CONFLICT",
            "A region with this administrative code already exists.",
          );
        }
      }
      const [row] = await tx.insert(table).values(values).returning();
      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: `taxonomy.${kind}.create`,
        targetType: "taxonomy_term",
        targetId: row!.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: { kind, slug, parentId, grantId: grant.id },
      });
      return toTermDto(row!, kind);
    });
  }

  async function createCategory(
    ctx: AuthenticatedContext,
    input: CreateCategoryInput,
  ) {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.create", undefined, now);
    return createTerm(ctx, "category", input, now, grant);
  }

  async function createRegion(
    ctx: AuthenticatedContext,
    input: CreateRegionInput,
  ) {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.create", undefined, now);
    return createTerm(ctx, "region", input, now, grant);
  }

  async function createTag(ctx: AuthenticatedContext, input: CreateTagInput) {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.create", undefined, now);
    return createTerm(ctx, "tag", input, now, grant);
  }

  async function updateTerm(
    ctx: AuthenticatedContext,
    kind: TaxonomyKind,
    id: string,
    input: UpdateTermInput,
  ): Promise<TermDto> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.edit", undefined, now);
    const name =
      input.name === undefined
        ? undefined
        : assertPlainTermText(input.name, "name");
    const slug =
      input.slug === undefined ? undefined : validateTaxonomySlug(input.slug);
    const adminCode =
      input.adminCode === undefined
        ? undefined
        : validateAdminCode(input.adminCode);
    if (kind === "tag" && (input.parentId !== undefined || adminCode)) {
      throw new AuthHttpError(
        422,
        "INVALID_TERM_FIELDS",
        "Tags do not accept parent or administrative code fields.",
      );
    }
    if (kind !== "region" && adminCode) {
      throw new AuthHttpError(
        422,
        "INVALID_TERM_FIELDS",
        "Only regions accept an administrative code.",
      );
    }

    return deps.db.transaction(async (tx) => {
      await acquireKindLock(tx, kind);
      const row = await selectTerm(tx, kind, id, { forUpdate: true });
      if (!row) {
        throw new AuthHttpError(404, "NOT_FOUND", "Term is not available.");
      }
      if (row.version !== input.expectedVersion) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Term version mismatch.",
        );
      }
      if (row.state === "archived" && input.parentId !== undefined) {
        throw new AuthHttpError(
          409,
          "TERM_ARCHIVED",
          "Archived terms cannot be moved.",
        );
      }

      let parentId: string | null | undefined = undefined;
      if (input.parentId !== undefined) {
        parentId = input.parentId;
        if (parentId !== null) {
          if (kind === "tag") {
            throw new AuthHttpError(
              422,
              "INVALID_TERM_FIELDS",
              "Tags do not have a parent.",
            );
          }
          await assertParentValid(tx, kind, parentId, id);
        }
      }

      if (kind === "tag" && name !== undefined) {
        const [duplicate] = await tx
          .select({ id: tags.id })
          .from(tags)
          .where(
            sql`lower(btrim(${tags.name})) = ${normalizeTermNameKey(name)} AND ${tags.id} <> ${id}`,
          )
          .limit(1);
        if (duplicate) {
          throw new AuthHttpError(
            409,
            "DUPLICATE_TAG",
            "A tag with this normalized name already exists.",
          );
        }
      }
      if (kind !== "tag" && slug !== undefined) {
        const table = kind === "category" ? categories : regions;
        const [duplicate] = await tx
          .select({ id: table.id })
          .from(table)
          .where(and(eq(table.slug, slug), sql`${table.id} <> ${id}`))
          .limit(1);
        if (duplicate) {
          throw new AuthHttpError(
            409,
            "SLUG_CONFLICT",
            "A term with this slug already exists.",
          );
        }
      }

      const table = termTable(kind);
      const set: Record<string, unknown> = {
        version: row.version + 1,
        updatedAt: sql`now()`,
      };
      if (name !== undefined) set.name = name;
      if (slug !== undefined) set.slug = slug;
      if (parentId !== undefined) set.parentId = parentId;
      if (adminCode !== undefined) set.adminCode = adminCode;
      const [saved] = await tx
        .update(table)
        .set(set)
        .where(and(eq(table.id, id), eq(table.version, row.version)))
        .returning();
      if (!saved) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Term version mismatch.",
        );
      }
      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: `taxonomy.${kind}.update`,
        targetType: "taxonomy_term",
        targetId: id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          kind,
          slug: saved.slug,
          parentId: parentId ?? null,
          version: saved.version,
          grantId: grant.id,
        },
      });
      return toTermDto(saved, kind);
    });
  }

  async function moveTerm(
    ctx: AuthenticatedContext,
    kind: "category" | "region",
    id: string,
    input: { expectedVersion: number; parentId: string | null },
  ): Promise<TermDto> {
    return updateTerm(ctx, kind, id, {
      expectedVersion: input.expectedVersion,
      parentId: input.parentId,
    });
  }

  async function archiveTerm(
    ctx: AuthenticatedContext,
    kind: TaxonomyKind,
    id: string,
    input: { expectedVersion: number; reason: string },
  ): Promise<TermDto> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.edit", undefined, now);
    if (!input.reason.trim()) {
      throw new AuthHttpError(422, "REASON_REQUIRED", "A reason is required.");
    }
    return deps.db.transaction(async (tx) => {
      await acquireKindLock(tx, kind);
      const row = await selectTerm(tx, kind, id, { forUpdate: true });
      if (!row) {
        throw new AuthHttpError(404, "NOT_FOUND", "Term is not available.");
      }
      if (row.version !== input.expectedVersion) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Term version mismatch.",
        );
      }
      if (row.state === "archived") {
        return toTermDto(row, kind);
      }
      if (kind !== "tag") {
        const table = kind === "category" ? categories : regions;
        const [child] = await tx
          .select({ id: table.id })
          .from(table)
          .where(and(eq(table.parentId, id), eq(table.state, "active")))
          .limit(1);
        if (child) {
          throw new AuthHttpError(
            409,
            "HAS_ACTIVE_CHILDREN",
            "Archive or move active child terms first.",
          );
        }
      }
      const table = termTable(kind);
      const [saved] = await tx
        .update(table)
        .set({
          state: "archived",
          version: row.version + 1,
          updatedAt: sql`now()`,
        })
        .where(and(eq(table.id, id), eq(table.version, row.version)))
        .returning();
      if (!saved) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Term version mismatch.",
        );
      }
      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: `taxonomy.${kind}.archive`,
        targetType: "taxonomy_term",
        targetId: id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          kind,
          reason: input.reason.trim().slice(0, 500),
          version: saved.version,
          grantId: grant.id,
        },
      });
      return toTermDto(saved, kind);
    });
  }

  async function listTerms(
    ctx: AuthenticatedContext,
    kind: TaxonomyKind,
    options: {
      state?: TermState | "all";
      parentId?: string | null;
      limit?: number;
      cursor?: string | null;
    } = {},
  ): Promise<{ items: TermDto[]; nextCursor: string | null }> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.read", undefined, now);
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const table = termTable(kind);
    const parentColumn =
      kind === "category"
        ? categories.parentId
        : kind === "region"
          ? regions.parentId
          : null;
    const conditions: SQL[] = [];
    if (options.state && options.state !== "all") {
      conditions.push(eq(table.state, options.state));
    }
    if (options.parentId === null && parentColumn) {
      conditions.push(isNull(parentColumn));
    } else if (
      options.parentId !== undefined &&
      options.parentId !== null &&
      parentColumn
    ) {
      conditions.push(eq(parentColumn, options.parentId as string));
    }
    if (options.cursor) {
      conditions.push(sql`${table.id} > ${options.cursor}::uuid`);
    }
    const rows = await deps.db
      .select()
      .from(table)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(asc(table.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit) as TermRow[];
    return {
      items: page.map((row) => toTermDto(row, kind)),
      nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
    };
  }

  async function getTerm(
    ctx: AuthenticatedContext,
    kind: TaxonomyKind,
    id: string,
  ): Promise<TermDto> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.read", undefined, now);
    const row = await selectTerm(deps.db, kind, id);
    if (!row) {
      throw new AuthHttpError(404, "NOT_FOUND", "Term is not available.");
    }
    return toTermDto(row, kind);
  }

  async function suggestTag(
    ctx: AuthenticatedContext,
    input: TagSuggestionInput,
  ): Promise<{ tag: TermDto; duplicate: boolean }> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.suggest", undefined, now);
    const name = assertPlainTermText(input.name, "name");
    let slug: string;
    try {
      slug =
        input.slug !== undefined
          ? validateTaxonomySlug(input.slug)
          : normalizeTaxonomySlug(name);
    } catch (error) {
      if (error instanceof AuthHttpError) {
        throw new AuthHttpError(
          422,
          "SLUG_REQUIRED",
          "Provide an explicit slug when the name cannot normalize to ASCII.",
        );
      }
      throw error;
    }

    return deps.db.transaction(async (tx) => {
      await acquireKindLock(tx, "tag");
      const [existing] = await tx
        .select()
        .from(tags)
        .where(
          sql`lower(btrim(${tags.name})) = ${normalizeTermNameKey(name)} OR ${tags.slug} = ${slug}`,
        )
        .limit(1);
      if (existing) {
        if (existing.state === "archived") {
          throw new AuthHttpError(
            409,
            "TAG_ARCHIVED",
            "An archived tag already uses this name or slug.",
          );
        }
        return { tag: toTermDto(existing, "tag"), duplicate: true };
      }
      const [row] = await tx
        .insert(tags)
        .values({
          slug,
          name,
          state: "suggested",
          createdByUserId: ctx.actor.id,
        })
        .returning();
      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: "taxonomy.tag.suggest",
        targetType: "taxonomy_term",
        targetId: row!.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: { slug, grantId: grant.id },
      });
      return { tag: toTermDto(row!, "tag"), duplicate: false };
    });
  }

  async function moderateTagSuggestion(
    ctx: AuthenticatedContext,
    id: string,
    input: ModerateSuggestionInput,
  ): Promise<TermDto> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.edit", undefined, now);
    return deps.db.transaction(async (tx) => {
      await acquireKindLock(tx, "tag");
      const [row] = await tx
        .select()
        .from(tags)
        .where(eq(tags.id, id))
        .for("update")
        .limit(1);
      if (!row || row.state !== "suggested") {
        throw new AuthHttpError(
          404,
          "SUGGESTION_NOT_FOUND",
          "Pending tag suggestion is not available.",
        );
      }
      if (row.version !== input.expectedVersion) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Suggestion version mismatch.",
        );
      }
      const [saved] = await tx
        .update(tags)
        .set({
          state: input.decision === "accept" ? "active" : "archived",
          version: row.version + 1,
          updatedAt: sql`now()`,
        })
        .where(and(eq(tags.id, id), eq(tags.version, row.version)))
        .returning();
      if (!saved) {
        throw new AuthHttpError(
          409,
          "VERSION_CONFLICT",
          "Suggestion version mismatch.",
        );
      }
      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: "taxonomy.tag.moderate",
        targetType: "taxonomy_term",
        targetId: id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          decision: input.decision,
          state: saved.state,
          version: saved.version,
          grantId: grant.id,
        },
      });
      return toTermDto(saved, "tag");
    });
  }

  async function createTagAlias(
    ctx: AuthenticatedContext,
    input: CreateTagAliasInput,
  ): Promise<TagAliasDto> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.edit", undefined, now);
    const namespace = validateNamespace(input.namespace);
    const alias = normalizeAlias(input.alias);
    return deps.db.transaction(async (tx) => {
      await acquireKindLock(tx, "tag");
      const [tag] = await tx
        .select()
        .from(tags)
        .where(eq(tags.id, input.tagId))
        .for("update")
        .limit(1);
      if (!tag || tag.state !== "active") {
        throw new AuthHttpError(
          422,
          "INVALID_TAG_REFERENCE",
          "Alias target tag is missing or not active.",
        );
      }

      // Alias/namespace cycle and ambiguity guards: an alias may not shadow a
      // different tag's slug, and a tag slug may not already be an alias.
      const [shadowed] = await tx
        .select({ id: tags.id })
        .from(tags)
        .where(
          and(
            sql`lower(${tags.slug}) = ${alias}`,
            sql`${tags.id} <> ${tag.id}`,
          ),
        )
        .limit(1);
      if (shadowed) {
        throw new AuthHttpError(
          409,
          "ALIAS_NAMESPACE_CYCLE",
          "Alias collides with another tag slug in the namespace.",
        );
      }
      const [slugAlias] = await tx
        .select({ id: tagAliases.id })
        .from(tagAliases)
        .where(sql`lower(${tagAliases.alias}) = ${tag.slug.toLowerCase()}`)
        .limit(1);
      if (slugAlias) {
        throw new AuthHttpError(
          409,
          "ALIAS_NAMESPACE_CYCLE",
          "Tag slug is already used as an alias in a namespace.",
        );
      }

      // Prefix-resolving aliases are ambiguous in a namespace. Reject when the
      // new alias is a prefix of an existing alias/slug or vice versa.
      const [prefixAlias] = await tx
        .select({ id: tagAliases.id, alias: tagAliases.alias })
        .from(tagAliases)
        .where(
          and(
            eq(tagAliases.namespace, namespace),
            sql`(
              left(lower(${tagAliases.alias}), length(${alias})) = ${alias}
              OR left(${alias}, length(lower(${tagAliases.alias}))) = lower(${tagAliases.alias})
            )`,
          ),
        )
        .limit(1);
      if (prefixAlias) {
        throw new AuthHttpError(
          409,
          prefixAlias.alias.toLowerCase() === alias
            ? "ALIAS_NAMESPACE_CYCLE"
            : "ALIAS_PREFIX_CONFLICT",
          prefixAlias.alias.toLowerCase() === alias
            ? "Alias already exists in this namespace."
            : "Alias is a prefix of an existing alias in this namespace.",
        );
      }
      const [prefixSlug] = await tx
        .select({ id: tags.id, slug: tags.slug })
        .from(tags)
        .where(
          and(
            eq(tags.state, "active"),
            sql`(
              left(lower(${tags.slug}), length(${alias})) = ${alias}
              OR left(${alias}, length(lower(${tags.slug}))) = lower(${tags.slug})
            )`,
          ),
        )
        .limit(1);
      if (prefixSlug) {
        throw new AuthHttpError(
          409,
          "ALIAS_PREFIX_CONFLICT",
          "Alias prefix-collides with an active tag slug in this namespace.",
        );
      }

      const [saved] = await tx
        .insert(tagAliases)
        .values({
          namespace,
          alias,
          tagId: tag.id,
          createdByUserId: ctx.actor.id,
        })
        .returning();
      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: "taxonomy.alias.create",
        targetType: "taxonomy_alias",
        targetId: saved!.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: { namespace, tagId: tag.id, grantId: grant.id },
      });
      return {
        id: saved!.id,
        namespace: saved!.namespace,
        alias: saved!.alias,
        tagId: tag.id,
        tagSlug: tag.slug,
        tagName: tag.name,
        createdAt: saved!.createdAt.toISOString(),
      };
    });
  }

  async function resolveTagAlias(
    ctx: AuthenticatedContext,
    namespace: string,
    alias: string,
  ): Promise<{ tag: TermDto; matchedBy: "alias" | "slug" }> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.read", undefined, now);
    const ns = validateNamespace(namespace);
    const normalized = normalizeAlias(alias);
    const [row] = await deps.db
      .select({ tag: tags })
      .from(tagAliases)
      .innerJoin(tags, eq(tags.id, tagAliases.tagId))
      .where(
        and(
          eq(tagAliases.namespace, ns),
          sql`lower(${tagAliases.alias}) = ${normalized}`,
        ),
      )
      .limit(1);
    if (row) return { tag: toTermDto(row.tag, "tag"), matchedBy: "alias" };
    const [bySlug] = await deps.db
      .select()
      .from(tags)
      .where(eq(tags.slug, normalized))
      .limit(1);
    if (bySlug) return { tag: toTermDto(bySlug, "tag"), matchedBy: "slug" };
    throw new AuthHttpError(404, "ALIAS_NOT_FOUND", "Alias is not available.");
  }

  async function listTagAliases(
    ctx: AuthenticatedContext,
    tagId: string,
  ): Promise<TagAliasDto[]> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.read", undefined, now);
    const rows = await deps.db
      .select({ alias: tagAliases, tag: tags })
      .from(tagAliases)
      .innerJoin(tags, eq(tags.id, tagAliases.tagId))
      .where(eq(tagAliases.tagId, tagId))
      .orderBy(asc(tagAliases.namespace), asc(tagAliases.alias));
    return rows.map((row) => ({
      id: row.alias.id,
      namespace: row.alias.namespace,
      alias: row.alias.alias,
      tagId: row.tag.id,
      tagSlug: row.tag.slug,
      tagName: row.tag.name,
      createdAt: row.alias.createdAt.toISOString(),
    }));
  }

  async function deleteTagAlias(
    ctx: AuthenticatedContext,
    tagId: string,
    input: { namespace: string; alias: string },
  ): Promise<{ id: string; deleted: true }> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.edit", undefined, now);
    const namespace = validateNamespace(input.namespace);
    const alias = normalizeAlias(input.alias);
    return deps.db.transaction(async (tx) => {
      await acquireKindLock(tx, "tag");
      const [deleted] = await tx
        .delete(tagAliases)
        .where(
          and(
            eq(tagAliases.tagId, tagId),
            eq(tagAliases.namespace, namespace),
            sql`lower(${tagAliases.alias}) = ${alias}`,
          ),
        )
        .returning({ id: tagAliases.id });
      if (!deleted) {
        throw new AuthHttpError(404, "ALIAS_NOT_FOUND", "Alias is missing.");
      }
      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: "taxonomy.alias.delete",
        targetType: "taxonomy_alias",
        targetId: deleted.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: { namespace, tagId, grantId: grant.id },
      });
      return { id: deleted.id, deleted: true as const };
    });
  }

  async function insertRedirect(
    tx: TaxonomyTx,
    ctx: AuthenticatedContext,
    grant: GrantRecord,
    input: CreateRedirectInput,
  ): Promise<RedirectDto> {
    const namespace = input.namespace.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{1,31}$/.test(namespace)) {
      throw new AuthHttpError(
        422,
        "INVALID_NAMESPACE",
        "Redirect namespace is invalid.",
      );
    }
    const oldPath = input.oldPath.trim();
    if (
      !INTERNAL_PATH_PATTERN.test(oldPath) ||
      oldPath.startsWith("//") ||
      oldPath.includes("://") ||
      oldPath.includes("..")
    ) {
      throw new AuthHttpError(
        422,
        "INVALID_REDIRECT_PATH",
        "Redirect paths must be internal absolute paths.",
      );
    }
    if (!["category", "region", "tag", "article"].includes(input.targetKind)) {
      throw new AuthHttpError(
        422,
        "INVALID_REDIRECT_TARGET",
        "Redirect target kind is invalid.",
      );
    }
    if (input.targetKind !== "article") {
      const target = await selectTerm(
        tx,
        input.targetKind as TaxonomyKind,
        input.targetId,
      );
      if (!target) {
        throw new AuthHttpError(
          422,
          "INVALID_REDIRECT_TARGET",
          "Redirect target is missing.",
        );
      }
      if (target.state !== "active") {
        throw new AuthHttpError(
          409,
          "REDIRECT_TARGET_ARCHIVED",
          "Redirect target is not active.",
        );
      }
      await assertRedirectDepthOne(
        tx,
        input.targetKind as TaxonomyKind,
        target.id,
        target.slug,
      );
    }
    const [existing] = await tx
      .select({ id: redirects.id, targetId: redirects.targetId })
      .from(redirects)
      .where(eq(redirects.oldPath, oldPath))
      .limit(1);
    if (existing) {
      if (existing.targetId === input.targetId) {
        const [same] = await tx
          .select()
          .from(redirects)
          .where(eq(redirects.id, existing.id))
          .limit(1);
        return {
          id: same!.id,
          namespace: same!.namespace,
          oldPath: same!.oldPath,
          targetKind: same!.targetKind as RedirectDto["targetKind"],
          targetId: same!.targetId,
          status: same!.status as RedirectDto["status"],
          createdAt: same!.createdAt.toISOString(),
        };
      }
      throw new AuthHttpError(
        409,
        "REDIRECT_CONFLICT",
        "Redirect path is already bound to another target.",
      );
    }
    const [saved] = await tx
      .insert(redirects)
      .values({
        namespace,
        oldPath,
        targetKind: input.targetKind,
        targetId: input.targetId,
        createdByUserId: ctx.actor.id,
      })
      .returning();
    await recordWorkflowAudit(tx, {
      actorUserId: ctx.actor.id,
      actorActiveGrantId: grant.id,
      actorActiveRole: grant.role,
      action: "taxonomy.redirect.create",
      targetType: "taxonomy_redirect",
      targetId: saved!.id,
      outcome: "allowed",
      traceId: ctx.requestId,
      redactedDiff: { namespace, oldPath, targetKind: input.targetKind },
    });
    return {
      id: saved!.id,
      namespace: saved!.namespace,
      oldPath: saved!.oldPath,
      targetKind: saved!.targetKind as RedirectDto["targetKind"],
      targetId: saved!.targetId,
      status: saved!.status as RedirectDto["status"],
      createdAt: saved!.createdAt.toISOString(),
    };
  }

  async function createRedirect(
    ctx: AuthenticatedContext,
    input: CreateRedirectInput,
  ): Promise<RedirectDto> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.edit", undefined, now);
    return deps.db.transaction(async (tx) => {
      await acquireRedirectLock(tx);
      return insertRedirect(tx, ctx, grant, input);
    });
  }

  async function resolveRedirect(
    ctx: AuthenticatedContext,
    oldPath: string,
  ): Promise<RedirectDto & { targetState: string | null }> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.read", undefined, now);
    const [row] = await deps.db
      .select()
      .from(redirects)
      .where(
        and(eq(redirects.oldPath, oldPath), eq(redirects.status, "active")),
      )
      .limit(1);
    if (!row) {
      throw new AuthHttpError(
        404,
        "REDIRECT_NOT_FOUND",
        "Redirect is missing.",
      );
    }
    let targetState: string | null = null;
    if (row.targetKind !== "article") {
      const target = await selectTerm(
        deps.db,
        row.targetKind as TaxonomyKind,
        row.targetId,
      );
      targetState = target?.state ?? null;
    }
    return {
      id: row.id,
      namespace: row.namespace,
      oldPath: row.oldPath,
      targetKind: row.targetKind as RedirectDto["targetKind"],
      targetId: row.targetId,
      status: row.status as RedirectDto["status"],
      createdAt: row.createdAt.toISOString(),
      targetState,
    };
  }

  async function proposeMerge(
    ctx: AuthenticatedContext,
    input: ProposeMergeInput,
  ): Promise<MergeProposalDto> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(
      ctx,
      grant,
      "taxonomy.merge.propose",
      undefined,
      now,
    );
    return deps.db.transaction(async (tx) => {
      await acquireKindLock(tx, input.kind);
      const source = await selectTerm(tx, input.kind, input.sourceId, {
        forUpdate: true,
      });
      const target = await selectTerm(tx, input.kind, input.targetId, {
        forUpdate: true,
      });
      if (!source || !target) {
        throw new AuthHttpError(
          404,
          "MERGE_TERM_NOT_FOUND",
          "Source or target term is missing.",
        );
      }
      if (source.id === target.id) {
        throw new AuthHttpError(
          422,
          "MERGE_SAME_TERM",
          "Source and target terms must differ.",
        );
      }
      if (source.state !== "active" || target.state !== "active") {
        throw new AuthHttpError(
          409,
          "MERGE_TERM_INACTIVE",
          "Only active terms can participate in a merge.",
        );
      }
      if (input.kind !== "tag") {
        const table = input.kind === "category" ? categories : regions;
        const [child] = await tx
          .select({ id: table.id })
          .from(table)
          .where(and(eq(table.parentId, source.id), eq(table.state, "active")))
          .limit(1);
        if (child) {
          throw new AuthHttpError(
            409,
            "HAS_ACTIVE_CHILDREN",
            "Move or archive active child terms before merging.",
          );
        }
      }
      await assertRedirectDepthOne(tx, input.kind, target.id, target.slug);
      const impact = await countImpact(tx, input.kind, source.id, source.slug);
      const proposalHash = proposalHashFor({
        kind: input.kind,
        source: { id: source.id, version: source.version, slug: source.slug },
        target: { id: target.id, version: target.version, slug: target.slug },
        impact,
      });
      const [existing] = await tx
        .select()
        .from(taxonomyMergeProposals)
        .where(eq(taxonomyMergeProposals.proposalHash, proposalHash))
        .limit(1);
      const proposal =
        existing ??
        (
          await tx
            .insert(taxonomyMergeProposals)
            .values({
              proposalHash,
              kind: input.kind,
              sourceId: source.id,
              sourceVersion: source.version,
              targetId: target.id,
              targetVersion: target.version,
              impact,
              proposedByUserId: ctx.actor.id,
              proposedByGrantId: grant.id,
            })
            .returning()
        )[0]!;
      if (!existing) {
        await recordWorkflowAudit(tx, {
          actorUserId: ctx.actor.id,
          actorActiveGrantId: grant.id,
          actorActiveRole: grant.role,
          action: "taxonomy.merge.propose",
          targetType: "taxonomy_merge_proposal",
          targetId: proposal.id,
          outcome: "allowed",
          traceId: ctx.requestId,
          redactedDiff: {
            kind: input.kind,
            sourceId: source.id,
            targetId: target.id,
            proposalHash,
            impact,
            grantId: grant.id,
          },
        });
      }
      return {
        id: proposal.id,
        proposalHash: proposal.proposalHash,
        kind: proposal.kind as TaxonomyKind,
        source: {
          id: source.id,
          version: source.version,
          slug: source.slug,
          name: source.name,
        },
        target: {
          id: target.id,
          version: target.version,
          slug: target.slug,
          name: target.name,
        },
        impact: proposal.impact as MergeProposalDto["impact"],
        proposedByUserId: proposal.proposedByUserId,
        state: proposal.state as MergeProposalDto["state"],
        createdAt: proposal.createdAt.toISOString(),
      };
    });
  }

  async function mergeTerms(
    ctx: AuthenticatedContext,
    input: { proposalHash: string },
  ): Promise<{
    source: TermDto;
    target: TermDto;
    redirect: RedirectDto;
    impact: MergeProposalDto["impact"];
  }> {
    const { now, grant } = await readGrant(ctx);
    assertMergeApprover(ctx, grant);

    return deps.db.transaction(async (tx) => {
      const [proposal] = await tx
        .select()
        .from(taxonomyMergeProposals)
        .where(eq(taxonomyMergeProposals.proposalHash, input.proposalHash))
        .for("update")
        .limit(1);
      if (!proposal) {
        throw new AuthHttpError(
          404,
          "MERGE_PROPOSAL_NOT_FOUND",
          "Merge proposal is missing.",
        );
      }
      if (proposal.state !== "pending") {
        throw new AuthHttpError(
          409,
          "MERGE_PROPOSAL_NOT_PENDING",
          "Merge proposal has already been decided.",
        );
      }
      if (proposal.proposedByUserId === ctx.actor.id) {
        throw new AuthHttpError(
          403,
          "SELF_APPROVAL_DENIED",
          "The proposing Admin cannot approve the same merge.",
        );
      }
      const kind = proposal.kind as TaxonomyKind;
      await acquireKindLock(tx, kind);
      const source = await selectTerm(tx, kind, proposal.sourceId, {
        forUpdate: true,
      });
      const target = await selectTerm(tx, kind, proposal.targetId, {
        forUpdate: true,
      });
      if (!source || !target) {
        throw new AuthHttpError(
          409,
          "MERGE_TERM_CHANGED",
          "Merge terms are no longer available.",
        );
      }
      if (source.state !== "active" || target.state !== "active") {
        throw new AuthHttpError(
          409,
          "MERGE_TERM_INACTIVE",
          "Merge terms must remain active until execution.",
        );
      }
      if (input.proposalHash !== proposal.proposalHash) {
        throw new AuthHttpError(
          409,
          "PROPOSAL_HASH_MISMATCH",
          "Merge proposal hash does not match.",
        );
      }

      const impact = await countImpact(tx, kind, source.id, source.slug);
      const recomputedHash = proposalHashFor({
        kind,
        source: { id: source.id, version: source.version, slug: source.slug },
        target: { id: target.id, version: target.version, slug: target.slug },
        impact,
      });
      if (
        source.version !== proposal.sourceVersion ||
        target.version !== proposal.targetVersion ||
        recomputedHash !== proposal.proposalHash
      ) {
        throw new AuthHttpError(
          409,
          "MERGE_PROPOSAL_STALE",
          "Merge proposal is stale; re-propose with current versions/impact.",
        );
      }
      await assertRedirectDepthOne(tx, kind, target.id, target.slug);

      await acquireRedirectLock(tx);
      const redirect = await insertRedirect(tx, ctx, grant, {
        namespace: `taxonomy-${kind}`,
        oldPath: pathForKind(kind, source.slug),
        targetKind: targetKindFor(kind),
        targetId: target.id,
      });

      const table = termTable(kind);
      const [archived] = await tx
        .update(table)
        .set({
          state: "archived",
          version: source.version + 1,
          updatedAt: sql`now()`,
        })
        .where(and(eq(table.id, source.id), eq(table.version, source.version)))
        .returning();
      if (!archived) {
        throw new AuthHttpError(
          409,
          "MERGE_PROPOSAL_STALE",
          "Source term changed during merge.",
        );
      }

      const [decided] = await tx
        .update(taxonomyMergeProposals)
        .set({
          state: "applied",
          decidedByUserId: ctx.actor.id,
          decidedByGrantId: grant.id,
          decidedAt: now,
        })
        .where(eq(taxonomyMergeProposals.id, proposal.id))
        .returning();
      if (!decided) {
        throw new AuthHttpError(
          503,
          "MERGE_UNAVAILABLE",
          "Merge proposal could not be updated.",
        );
      }

      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: "taxonomy.merge.apply",
        targetType: "taxonomy_merge_proposal",
        targetId: proposal.id,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          kind,
          sourceId: source.id,
          targetId: target.id,
          proposalHash: proposal.proposalHash,
          proposerUserId: proposal.proposedByUserId,
          approverUserId: ctx.actor.id,
          impact,
          redirectId: redirect.id,
          grantId: grant.id,
        },
      });
      // Revision memberships are deliberately left untouched: historical
      // revisions keep their exact source binding.
      return {
        source: toTermDto(archived, kind),
        target: toTermDto(target, kind),
        redirect,
        impact,
      };
    });
  }

  async function listMergeProposals(
    ctx: AuthenticatedContext,
  ): Promise<MergeProposalDto[]> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.read", undefined, now);
    const rows = await deps.db
      .select()
      .from(taxonomyMergeProposals)
      .orderBy(sql`${taxonomyMergeProposals.createdAt} DESC`)
      .limit(100);
    return rows.map((row) => ({
      id: row.id,
      proposalHash: row.proposalHash,
      kind: row.kind as TaxonomyKind,
      source: {
        id: row.sourceId,
        version: row.sourceVersion,
        slug: "",
        name: "",
      },
      target: {
        id: row.targetId,
        version: row.targetVersion,
        slug: "",
        name: "",
      },
      impact: row.impact as MergeProposalDto["impact"],
      proposedByUserId: row.proposedByUserId,
      state: row.state as MergeProposalDto["state"],
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async function getMergeProposal(
    ctx: AuthenticatedContext,
    id: string,
  ): Promise<MergeProposalDto> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.read", undefined, now);
    const [row] = await deps.db
      .select()
      .from(taxonomyMergeProposals)
      .where(eq(taxonomyMergeProposals.id, id))
      .limit(1);
    if (!row) {
      throw new AuthHttpError(
        404,
        "MERGE_PROPOSAL_NOT_FOUND",
        "Merge proposal is missing.",
      );
    }
    return {
      id: row.id,
      proposalHash: row.proposalHash,
      kind: row.kind as TaxonomyKind,
      source: {
        id: row.sourceId,
        version: row.sourceVersion,
        slug: "",
        name: "",
      },
      target: {
        id: row.targetId,
        version: row.targetVersion,
        slug: "",
        name: "",
      },
      impact: row.impact as MergeProposalDto["impact"],
      proposedByUserId: row.proposedByUserId,
      state: row.state as MergeProposalDto["state"],
      createdAt: row.createdAt.toISOString(),
    };
  }

  async function mergeProposalById(
    ctx: AuthenticatedContext,
    id: string,
  ): Promise<{
    source: TermDto;
    target: TermDto;
    redirect: RedirectDto;
    impact: MergeProposalDto["impact"];
  }> {
    const proposal = await getMergeProposal(ctx, id);
    return mergeTerms(ctx, { proposalHash: proposal.proposalHash });
  }

  async function setRevisionClassification(
    ctx: AuthenticatedContext,
    revisionId: string,
    input: RevisionClassificationInput,
  ): Promise<RevisionClassificationDto> {
    const now = clock();
    const grant = await revalidateWorkflowGrant(deps.db, ctx, now);
    return deps.db.transaction(async (tx) => {
      const [revisionLocator] = await tx
        .select({
          id: articleRevisions.id,
          articleId: articleRevisions.articleId,
        })
        .from(articleRevisions)
        .where(eq(articleRevisions.id, revisionId))
        .limit(1);
      if (!revisionLocator) {
        throw new AuthHttpError(404, "NOT_FOUND", "Revision is not available.");
      }
      const [article] = await tx
        .select({
          ownerUserId: articles.ownerUserId,
          deskScopeKey: articles.deskScopeKey,
        })
        .from(articles)
        .where(eq(articles.id, revisionLocator.articleId))
        .for("update")
        .limit(1);
      if (!article) {
        throw new AuthHttpError(404, "NOT_FOUND", "Article is not available.");
      }
      const assigneeIds =
        grant.role === "staff"
          ? await listLiveAssigneeUserIdsForArticle(
              tx,
              revisionLocator.articleId,
            )
          : [];
      const target: ObjectScopeTarget = {
        ownerId: article.ownerUserId,
        deskKey: article.deskScopeKey,
        assigneeIds,
      };
      assertWorkflowPermission(ctx, grant, "article.edit", target, now);

      const [revision] = await tx
        .select({
          id: articleRevisions.id,
          sealedAt: articleRevisions.sealedAt,
          integrityVersion: articleRevisions.integrityVersion,
        })
        .from(articleRevisions)
        .where(eq(articleRevisions.id, revisionId))
        .for("update")
        .limit(1);
      if (!revision) {
        throw new AuthHttpError(404, "NOT_FOUND", "Revision is not available.");
      }
      if (revision.sealedAt !== null || revision.integrityVersion === "v3") {
        throw new AuthHttpError(
          409,
          "REVISION_SEALED",
          "Sealed revisions cannot be reclassified; create a new revision.",
        );
      }
      const [workflow] = await tx
        .select({ reviewState: revisionWorkflow.reviewState })
        .from(revisionWorkflow)
        .where(eq(revisionWorkflow.revisionId, revisionId))
        .limit(1);
      if (workflow?.reviewState === "approved") {
        throw new AuthHttpError(
          409,
          "REVISION_APPROVED",
          "Approved revisions are seal-bound; create a new revision.",
        );
      }
      const existing = await readClassificationRows(tx, revisionId);
      // Pre-seal classification is replaceable; the seal trigger freezes the
      // exact rows once the revision is sealed.
      if (
        existing.primaryCategoryId ||
        existing.secondaryCategoryIds.length > 0 ||
        existing.primaryRegionId ||
        existing.secondaryRegionIds.length > 0 ||
        existing.tagIds.length > 0
      ) {
        await tx
          .delete(revisionCategories)
          .where(eq(revisionCategories.revisionId, revisionId));
        await tx
          .delete(revisionRegions)
          .where(eq(revisionRegions.revisionId, revisionId));
        await tx
          .delete(revisionTags)
          .where(eq(revisionTags.revisionId, revisionId));
      }

      const primaryCategoryId = input.primaryCategoryId ?? null;
      const secondaryCategoryIds = Array.from(
        new Set(input.secondaryCategoryIds ?? []),
      );
      if (
        input.secondaryCategoryIds &&
        input.secondaryCategoryIds.length !==
          new Set(input.secondaryCategoryIds).size
      ) {
        throw new AuthHttpError(
          422,
          "DUPLICATE_CATEGORY",
          "Secondary categories must be unique.",
        );
      }
      if (
        primaryCategoryId &&
        secondaryCategoryIds.includes(primaryCategoryId)
      ) {
        throw new AuthHttpError(
          422,
          "DUPLICATE_CATEGORY",
          "Primary category cannot also be secondary.",
        );
      }
      if (secondaryCategoryIds.length > MAX_SECONDARY_CATEGORIES) {
        throw new AuthHttpError(
          422,
          "TOO_MANY_SECONDARY_CATEGORIES",
          `At most ${MAX_SECONDARY_CATEGORIES} secondary categories are allowed.`,
        );
      }
      if (
        secondaryCategoryIds.length + (primaryCategoryId ? 1 : 0) >
        MAX_CATEGORIES_PER_REVISION
      ) {
        throw new AuthHttpError(
          422,
          "TOO_MANY_CATEGORIES",
          `At most ${MAX_CATEGORIES_PER_REVISION} categories are allowed.`,
        );
      }

      const primaryRegionId = input.primaryRegionId ?? null;
      const secondaryRegionIds = Array.from(
        new Set(input.secondaryRegionIds ?? []),
      );
      if (primaryRegionId && secondaryRegionIds.includes(primaryRegionId)) {
        throw new AuthHttpError(
          422,
          "DUPLICATE_REGION",
          "Primary region cannot also be secondary.",
        );
      }
      if (
        secondaryRegionIds.length + (primaryRegionId ? 1 : 0) >
        MAX_REGIONS_PER_REVISION
      ) {
        throw new AuthHttpError(
          422,
          "TOO_MANY_REGIONS",
          `At most ${MAX_REGIONS_PER_REVISION} regions are allowed.`,
        );
      }

      const tagIds = input.tagIds ?? [];
      if (tagIds.length !== new Set(tagIds).size) {
        throw new AuthHttpError(422, "DUPLICATE_TAG", "Tags must be unique.");
      }
      if (tagIds.length > MAX_TAGS_PER_REVISION) {
        throw new AuthHttpError(
          422,
          "TOO_MANY_TAGS",
          `At most ${MAX_TAGS_PER_REVISION} tags are allowed.`,
        );
      }

      const categoryIds = [
        ...(primaryCategoryId ? [primaryCategoryId] : []),
        ...secondaryCategoryIds,
      ];
      if (categoryIds.length > 0) {
        const rows = await tx
          .select({ id: categories.id, state: categories.state })
          .from(categories)
          .where(inArray(categories.id, categoryIds))
          .for("share");
        if (rows.length !== categoryIds.length) {
          throw new AuthHttpError(
            422,
            "INVALID_CATEGORY_REFERENCE",
            "One or more categories do not exist.",
          );
        }
        if (rows.some((row) => row.state !== "active")) {
          throw new AuthHttpError(
            422,
            "INACTIVE_CATEGORY_REFERENCE",
            "Archived categories cannot be assigned.",
          );
        }
      }
      const regionIds = [
        ...(primaryRegionId ? [primaryRegionId] : []),
        ...secondaryRegionIds,
      ];
      if (regionIds.length > 0) {
        const rows = await tx
          .select({ id: regions.id, state: regions.state })
          .from(regions)
          .where(inArray(regions.id, regionIds))
          .for("share");
        if (rows.length !== regionIds.length) {
          throw new AuthHttpError(
            422,
            "INVALID_REGION_REFERENCE",
            "One or more regions do not exist.",
          );
        }
        if (rows.some((row) => row.state !== "active")) {
          throw new AuthHttpError(
            422,
            "INACTIVE_REGION_REFERENCE",
            "Archived regions cannot be assigned.",
          );
        }
      }
      if (tagIds.length > 0) {
        const rows = await tx
          .select({ id: tags.id, state: tags.state })
          .from(tags)
          .where(inArray(tags.id, tagIds))
          .for("share");
        if (rows.length !== tagIds.length) {
          throw new AuthHttpError(
            422,
            "INVALID_TAG_REFERENCE",
            "One or more tags do not exist.",
          );
        }
        if (rows.some((row) => row.state !== "active")) {
          throw new AuthHttpError(
            422,
            "INACTIVE_TAG_REFERENCE",
            "Only active tags can be assigned.",
          );
        }
      }

      if (primaryCategoryId) {
        await tx.insert(revisionCategories).values({
          revisionId,
          categoryId: primaryCategoryId,
          isPrimary: true,
        });
      }
      if (secondaryCategoryIds.length > 0) {
        await tx.insert(revisionCategories).values(
          secondaryCategoryIds.map((categoryId) => ({
            revisionId,
            categoryId,
            isPrimary: false,
          })),
        );
      }
      if (primaryRegionId) {
        await tx.insert(revisionRegions).values({
          revisionId,
          regionId: primaryRegionId,
          isPrimary: true,
        });
      }
      if (secondaryRegionIds.length > 0) {
        await tx.insert(revisionRegions).values(
          secondaryRegionIds.map((regionId) => ({
            revisionId,
            regionId,
            isPrimary: false,
          })),
        );
      }
      if (tagIds.length > 0) {
        await tx
          .insert(revisionTags)
          .values(tagIds.map((tagId) => ({ revisionId, tagId })));
      }

      const classification = await readClassificationRows(tx, revisionId);
      await recordWorkflowAudit(tx, {
        actorUserId: ctx.actor.id,
        actorActiveGrantId: grant.id,
        actorActiveRole: grant.role,
        action: "taxonomy.classification.set",
        targetType: "article_revision",
        targetId: revisionId,
        outcome: "allowed",
        traceId: ctx.requestId,
        redactedDiff: {
          primaryCategoryId,
          secondaryCategoryCount: secondaryCategoryIds.length,
          primaryRegionId,
          secondaryRegionCount: secondaryRegionIds.length,
          tagCount: tagIds.length,
          grantId: grant.id,
        },
      });
      return classification;
    });
  }

  async function getRevisionClassification(
    ctx: AuthenticatedContext,
    revisionId: string,
  ): Promise<RevisionClassificationDto> {
    const { now, grant } = await readGrant(ctx);
    assertWorkflowPermission(ctx, grant, "taxonomy.read", undefined, now);
    return readClassificationRows(deps.db, revisionId);
  }

  return {
    createCategory,
    createRegion,
    createTag,
    updateTerm,
    moveTerm,
    archiveTerm,
    listTerms,
    getTerm,
    suggestTag,
    moderateTagSuggestion,
    createTagAlias,
    resolveTagAlias,
    listTagAliases,
    deleteTagAlias,
    createRedirect,
    resolveRedirect,
    proposeMerge,
    mergeTerms,
    listMergeProposals,
    getMergeProposal,
    mergeProposalById,
    setRevisionClassification,
    getRevisionClassification,
    checkClassificationCompleteness,
  };
}

export type TaxonomyService = ReturnType<typeof createTaxonomyService>;
