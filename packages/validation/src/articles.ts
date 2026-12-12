import { z, type ZodType } from "zod";
import {
  ARTICLE_LIMITS,
  ARTICLE_SCHEMA_VERSION,
  ARTICLE_TYPES,
  hasDisallowedControlChars,
  isAllowedArticleUrl,
  isValidDeskScopeKey,
  isValidSlug,
} from "@ibb/domain";
import { inspectArticlePayloadBounds } from "./resources.js";
import { revisionReferencesSchema } from "./references.js";

/**
 * Upper bound for monotonic counters (article version, revision number) that are
 * stored in 32-bit integer columns. Prevents absurd numeric input from reaching
 * the database layer.
 */
const MAX_COUNTER_VALUE = 2_147_483_647;

/**
 * Cursor tokens are base64url-encoded JSON. A real article cursor is ~116
 * characters; anything outside the base64url alphabet or substantially longer
 * is not a token this service could have issued.
 */
const articleListCursorSchema = z
  .string()
  .max(160)
  .regex(/^[A-Za-z0-9_-]+$/, { message: "Invalid pagination cursor." });

/** Revision list cursors are positive decimal revision numbers. */
const revisionListCursorSchema = z
  .string()
  .max(10)
  .regex(/^[1-9][0-9]*$/, { message: "Invalid pagination cursor." });

const boundedText = (max: number, min = 0) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    .refine((value) => !hasDisallowedControlChars(value), {
      message: "Text contains disallowed control characters.",
    });

const textRunSchema = z
  .object({
    text: z
      .string()
      .max(ARTICLE_LIMITS.maxBlockTextLength)
      .refine((value) => !hasDisallowedControlChars(value), {
        message: "Text contains disallowed control characters.",
      }),
    marks: z
      .array(
        z.union([
          z.object({ type: z.literal("bold") }).strict(),
          z.object({ type: z.literal("italic") }).strict(),
          z
            .object({
              type: z.literal("link"),
              href: z
                .string()
                .min(1)
                .max(ARTICLE_LIMITS.maxUrlLength)
                .refine(isAllowedArticleUrl, {
                  message: "Link URL is not allowed.",
                }),
            })
            .strict(),
        ]),
      )
      .max(32),
  })
  .strict();

type Block = z.infer<typeof blockSchema>;
type ListItem = z.infer<typeof listItemSchema>;

const paragraphSchema = z
  .object({
    type: z.literal("paragraph"),
    text: z.array(textRunSchema).max(64),
  })
  .strict();

const headingSchema = z
  .object({
    type: z.literal("heading"),
    level: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    text: z.array(textRunSchema).max(16),
  })
  .strict();

const listItemSchema: ZodType<unknown> = z
  .object({
    text: z.array(textRunSchema).max(32),
    children: z
      .array(z.lazy((): ZodType<unknown> => blockSchema as ZodType<unknown>))
      .max(8)
      .optional(),
  })
  .strict();

const listSchema = z.union([
  z
    .object({
      type: z.literal("bulletList"),
      items: z.array(listItemSchema).max(32),
    })
    .strict(),
  z
    .object({
      type: z.literal("orderedList"),
      items: z.array(listItemSchema).max(32),
    })
    .strict(),
]);

const blockquoteSchema = z
  .object({
    type: z.literal("blockquote"),
    blocks: z.array(paragraphSchema).min(1).max(16),
  })
  .strict();

const blockSchema: ZodType<unknown> = z.union([
  paragraphSchema,
  headingSchema,
  listSchema,
  blockquoteSchema,
]);

/**
 * Structural limits for canonical document blocks, evaluated with an explicit
 * stack instead of recursion.
 *
 * The walk is iterative on purpose: a payload with pathological array nesting
 * must be rejected by the limits below, never by exhausting the JavaScript call
 * stack. This preserves the acceptance semantics of the previous recursive walk
 * exactly — array levels share the caller's depth and do not consume the
 * structural budget, only nested blocks (`children`) increase depth, and the
 * node/text counters are unchanged.
 */
export function canonicalDocStructureIssues(blocks: unknown): string[] {
  const issues: string[] = [];
  let nodes = 0;
  let chars = 0;
  const stack: Array<{ value: unknown; depth: number }> = [
    { value: blocks, depth: 0 },
  ];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const value = frame.value;
    // Primitive leaves (text strings, numbers, booleans) carry no structural
    // nesting and must not consume the depth budget.
    if (value === null || typeof value !== "object") continue;
    if (Array.isArray(value)) {
      // Push entries in reverse so pop() preserves depth-first order. Arrays
      // keep the caller's depth and do not consume the structural budget.
      for (let index = value.length - 1; index >= 0; index -= 1) {
        stack.push({ value: value[index], depth: frame.depth });
      }
      continue;
    }
    if (frame.depth > ARTICLE_LIMITS.maxDepth) {
      issues.push("Content nesting exceeds the allowed depth.");
      continue;
    }
    const record = value as Record<string, unknown>;
    nodes += 1;
    if (nodes > ARTICLE_LIMITS.maxNodes) {
      issues.push("Content exceeds the allowed node count.");
      continue;
    }
    if (typeof record.text === "string") {
      chars += record.text.length;
    }
    if (chars > ARTICLE_LIMITS.maxTextLength) {
      issues.push("Content exceeds the allowed text length.");
      continue;
    }
    // Push in reverse visit order (children, text, items, blocks) so pop()
    // visits blocks → items → text → nested children, matching the previous
    // depth-first walk. Only nested blocks consume the structural depth budget;
    // list items, marks and text runs are bounded by their own array caps.
    if ("children" in record) {
      stack.push({ value: record.children, depth: frame.depth + 1 });
    }
    if ("text" in record) {
      stack.push({ value: record.text, depth: frame.depth });
    }
    if ("items" in record) {
      stack.push({ value: record.items, depth: frame.depth });
    }
    if ("blocks" in record) {
      stack.push({ value: record.blocks, depth: frame.depth });
    }
  }

  return issues;
}

const canonicalDocCoreSchema = z
  .object({
    version: z.literal(1),
    blocks: z.array(blockSchema).min(1).max(ARTICLE_LIMITS.maxBlocks),
  })
  .strict()
  .superRefine((doc, ctx) => {
    for (const message of canonicalDocStructureIssues(doc.blocks)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    }
  });

/**
 * M04-00: raw resource bounds must win before the recursive document schema is
 * entered. `z.unknown().superRefine(...)` inspects the raw payload with an
 * iterative walk; `.pipe(...)` only runs the recursive core when that passes.
 */
export const canonicalDocSchema = z
  .unknown()
  .superRefine((value, ctx) => {
    const issue = inspectArticlePayloadBounds(value);
    if (issue) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: issue.message });
    }
  })
  .pipe(canonicalDocCoreSchema);

export const articleMetadataSchema = z
  .object({
    title: boundedText(ARTICLE_LIMITS.maxTitleLength, 1),
    summary: boundedText(ARTICLE_LIMITS.maxSummaryLength).default(""),
    seoTitle: boundedText(ARTICLE_LIMITS.maxSeoTitleLength).default(""),
    seoDescription: boundedText(ARTICLE_LIMITS.maxSeoDescriptionLength).default(
      "",
    ),
    articleType: z.enum(ARTICLE_TYPES).default("news"),
    riskFlags: z
      .array(boundedText(64, 1))
      .max(ARTICLE_LIMITS.maxRiskFlags)
      .default([]),
    embargoAt: z.string().datetime({ offset: true }).nullable().default(null),
  })
  .strict();

export const articleSlugSchema = z
  .string()
  .trim()
  .min(3)
  .max(120)
  .refine(isValidSlug, { message: "Invalid article slug format." });

export const articleDeskSchema = z
  .string()
  .trim()
  .min(6)
  .max(64)
  .refine(isValidDeskScopeKey, { message: "Invalid desk scope format." });

export const createArticleSchema = z
  .object({
    slug: articleSlugSchema,
    deskScopeKey: articleDeskSchema,
    title: boundedText(ARTICLE_LIMITS.maxTitleLength, 1),
    summary: boundedText(ARTICLE_LIMITS.maxSummaryLength).default(""),
    articleType: z.enum(ARTICLE_TYPES).default("news"),
    authorProfileIds: z
      .array(z.string().uuid())
      .max(ARTICLE_LIMITS.maxAuthors)
      .default([]),
    requestId: z.string().min(1).max(128),
  })
  .strict();

export const saveRevisionSchema = z
  .object({
    expectedVersion: z.number().int().min(1).max(MAX_COUNTER_VALUE),
    baseRevisionId: z.string().uuid(),
    content: canonicalDocSchema,
    metadata: articleMetadataSchema,
    authorProfileIds: z
      .array(z.string().uuid())
      .max(ARTICLE_LIMITS.maxAuthors)
      .default([]),
    references: revisionReferencesSchema.optional(),
    requestId: z.string().min(1).max(128),
  })
  .strict();

export const articleListQuerySchema = z
  .object({
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(ARTICLE_LIMITS.maxPageSize)
      .default(ARTICLE_LIMITS.pageSize),
    cursor: articleListCursorSchema.optional(),
    scope: z.enum(["own", "desk", "all"]).default("own"),
  })
  .strict();

export const articleSchemaVersion = ARTICLE_SCHEMA_VERSION;
export type { Block, ListItem };

export const createArticleHttpSchema = createArticleSchema.omit({
  requestId: true,
});

export const saveRevisionHttpSchema = saveRevisionSchema.omit({
  requestId: true,
});

export const revisionListQuerySchema = z
  .object({
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(ARTICLE_LIMITS.maxPageSize)
      .default(ARTICLE_LIMITS.pageSize),
    cursor: revisionListCursorSchema.optional(),
  })
  .strict();

export const revisionNumberParamSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(MAX_COUNTER_VALUE);

export const previewQuerySchema = z
  .object({
    revision: revisionNumberParamSchema.optional(),
  })
  .strict();

export const diffQuerySchema = z
  .object({
    from: revisionNumberParamSchema,
    to: revisionNumberParamSchema,
  })
  .strict();
