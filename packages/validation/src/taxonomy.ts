import { z } from "zod";

const counterSchema = z.number().int().min(1).max(2_147_483_647);
const slugSchema = z
  .string()
  .trim()
  .min(3)
  .max(120)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message: "Slug must be lowercase ASCII words separated by single hyphens.",
  });
const termNameSchema = z.string().trim().min(1).max(200);
const adminCodeSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/, {
    message: "Administrative code is invalid.",
  });
const reasonSchema = z.string().trim().min(1).max(500);
const namespaceSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z][a-z0-9_-]{1,15}$/, {
    message: "Alias namespace is invalid.",
  });
const internalPathSchema = z
  .string()
  .trim()
  .max(500)
  .regex(/^\/[A-Za-z0-9._~%/-]{1,500}$/, {
    message: "Redirect path must be an internal absolute path.",
  })
  .refine((value) => !value.startsWith("//") && !value.includes(".."), {
    message: "Redirect path must not be scheme-relative or traverse upward.",
  });

export const taxonomyKindSchema = z.enum(["category", "region", "tag"]);
export const taxonomyStateSchema = z.enum([
  "suggested",
  "active",
  "archived",
  "all",
]);

export const taxonomyListQuerySchema = z
  .object({
    state: taxonomyStateSchema.default("all"),
    parentId: z.string().uuid().optional(),
    rootOnly: z.coerce.boolean().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().uuid().optional(),
  })
  .strict();

export const createCategoryHttpSchema = z
  .object({
    slug: slugSchema,
    name: termNameSchema,
    parentId: z.string().uuid().nullable().optional(),
  })
  .strict();

export const createRegionHttpSchema = z
  .object({
    slug: slugSchema,
    name: termNameSchema,
    adminCode: adminCodeSchema,
    parentId: z.string().uuid().nullable().optional(),
  })
  .strict();

export const createTagHttpSchema = z
  .object({
    slug: slugSchema,
    name: termNameSchema,
  })
  .strict();

export const updateTermHttpSchema = z
  .object({
    expectedVersion: counterSchema,
    slug: slugSchema.optional(),
    name: termNameSchema.optional(),
    parentId: z.string().uuid().nullable().optional(),
    adminCode: adminCodeSchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.slug !== undefined ||
      value.name !== undefined ||
      value.parentId !== undefined ||
      value.adminCode !== undefined,
    { message: "At least one field must change." },
  );

export const archiveTermHttpSchema = z
  .object({
    expectedVersion: counterSchema,
    reason: reasonSchema,
  })
  .strict();

export const moveTermHttpSchema = z
  .object({
    expectedVersion: counterSchema,
    parentId: z.string().uuid().nullable(),
  })
  .strict();

export const tagSuggestionHttpSchema = z
  .object({
    kind: taxonomyKindSchema.optional(),
    name: termNameSchema,
    slug: slugSchema.optional(),
    reason: z.string().trim().max(2_000).optional(),
  })
  .strict();

export const moderateSuggestionHttpSchema = z
  .object({
    expectedVersion: counterSchema,
    decision: z.enum(["accept", "reject", "approved", "rejected"]),
    note: z.string().trim().max(2_000).optional(),
  })
  .strict();

export const tagAliasCreateHttpSchema = z
  .object({
    namespace: namespaceSchema,
    alias: z.string().trim().min(1).max(200),
  })
  .strict();

export const tagAliasHttpSchema = z
  .object({
    namespace: namespaceSchema,
    alias: z.string().trim().min(1).max(200),
    tagId: z.string().uuid(),
  })
  .strict();

export const aliasQuerySchema = z
  .object({
    namespace: namespaceSchema,
    alias: z.string().trim().min(1).max(200),
  })
  .strict();

export const redirectHttpSchema = z
  .object({
    namespace: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z][a-z0-9_-]{1,31}$/),
    oldPath: internalPathSchema,
    targetKind: z.enum(["category", "region", "tag", "article"]),
    targetId: z.string().uuid(),
  })
  .strict();

export const redirectQuerySchema = z
  .object({ oldPath: internalPathSchema })
  .strict();

export const proposeMergeHttpSchema = z
  .object({
    kind: taxonomyKindSchema,
    sourceId: z.string().uuid(),
    targetId: z.string().uuid(),
  })
  .strict();

export const mergeHttpSchema = z
  .object({
    proposalHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export const classificationHttpSchema = z
  .object({
    primaryCategoryId: z.string().uuid().nullable().optional(),
    secondaryCategoryIds: z.array(z.string().uuid()).max(3).optional(),
    primaryRegionId: z.string().uuid().nullable().optional(),
    secondaryRegionIds: z.array(z.string().uuid()).max(4).optional(),
    tagIds: z.array(z.string().uuid()).max(10).optional(),
  })
  .strict();
