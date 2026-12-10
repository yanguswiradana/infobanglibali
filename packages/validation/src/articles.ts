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

export const canonicalDocSchema = z
  .object({
    version: z.literal(1),
    blocks: z.array(blockSchema).min(1).max(ARTICLE_LIMITS.maxBlocks),
  })
  .strict()
  .superRefine((doc, ctx) => {
    let nodes = 0;
    let chars = 0;
    const visit = (value: unknown, depth: number): void => {
      if (depth > ARTICLE_LIMITS.maxDepth) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Content nesting exceeds the allowed depth.",
        });
        return;
      }
      if (Array.isArray(value)) {
        for (const entry of value) visit(entry, depth);
        return;
      }
      if (value !== null && typeof value === "object") {
        const record = value as Record<string, unknown>;
        nodes += 1;
        if (nodes > ARTICLE_LIMITS.maxNodes) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Content exceeds the allowed node count.",
          });
          return;
        }
        if (typeof record.text === "string") {
          chars += record.text.length;
        }
        if (Array.isArray(record.text)) {
          for (const run of record.text) {
            if (
              run !== null &&
              typeof run === "object" &&
              typeof (run as Record<string, unknown>).text === "string"
            ) {
              chars += ((run as Record<string, unknown>).text as string).length;
            }
          }
        }
        if (chars > ARTICLE_LIMITS.maxTextLength) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Content exceeds the allowed text length.",
          });
          return;
        }
        for (const key of ["blocks", "items", "children", "text"]) {
          if (key in record) visit(record[key], depth + 1);
        }
      }
    };
    visit(doc.blocks, 0);
  });

export const articleMetadataSchema = z
  .object({
    title: z.string().trim().min(1).max(ARTICLE_LIMITS.maxTitleLength),
    summary: z.string().trim().max(ARTICLE_LIMITS.maxSummaryLength).default(""),
    seoTitle: z
      .string()
      .trim()
      .max(ARTICLE_LIMITS.maxSeoTitleLength)
      .default(""),
    seoDescription: z
      .string()
      .trim()
      .max(ARTICLE_LIMITS.maxSeoDescriptionLength)
      .default(""),
    articleType: z.enum(ARTICLE_TYPES).default("news"),
    riskFlags: z
      .array(z.string().trim().min(1).max(64))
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
    title: z.string().trim().min(1).max(ARTICLE_LIMITS.maxTitleLength),
    summary: z.string().trim().max(ARTICLE_LIMITS.maxSummaryLength).default(""),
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
    expectedVersion: z.number().int().min(1),
    baseRevisionId: z.string().uuid(),
    content: canonicalDocSchema,
    metadata: articleMetadataSchema,
    authorProfileIds: z
      .array(z.string().uuid())
      .max(ARTICLE_LIMITS.maxAuthors)
      .default([]),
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
    cursor: z.string().max(256).optional(),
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
    cursor: z.string().max(64).optional(),
  })
  .strict();

export const revisionNumberParamSchema = z.coerce.number().int().min(1);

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
