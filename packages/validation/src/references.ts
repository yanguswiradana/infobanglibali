import { z } from "zod";

import {
  ARTICLE_LIMITS,
  hasDisallowedControlChars,
  isAllowedArticleUrl,
} from "@ibb/domain";

/**
 * Batch 2 / Lane F — reference validation + shared plain-text policy.
 *
 * Media and taxonomy text fields are rendered in the studio preview and diff.
 * All such text must be inert: no markup delimiters, no control characters and
 * no unsafe URL schemes. The same predicate is used by the studio renderer so
 * server validation and browser rendering cannot drift.
 */

const UNSAFE_SCHEME = /\b(?:javascript|vbscript|data|file):/i;
const MARKUP_DELIMITER = /[<>]/;
const URL_TOKEN = /[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi;

/**
 * True when `value` is safe to render as plain text.
 *
 * - control characters are rejected (existing shared rule);
 * - `<`/`>` are rejected so nothing can ever be interpreted as markup;
 * - `javascript:`/`data:`/`vbscript:`/`file:` schemes are rejected;
 * - every URL-shaped token must be an allowed http(s) URL (no credentials).
 *
 * The renderer never linkifies these fields, so this is defense in depth: the
 * value stays text even if a future renderer adds links.
 */
export function isSafePlainText(value: string): boolean {
  if (hasDisallowedControlChars(value)) return false;
  if (MARKUP_DELIMITER.test(value)) return false;
  if (UNSAFE_SCHEME.test(value)) return false;
  for (const match of value.matchAll(URL_TOKEN)) {
    const token = match[0];
    if (!isAllowedArticleUrl(token)) return false;
  }
  return true;
}

/** Bounded plain text field with the shared policy applied. */
export function safePlainTextSchema(max: number, min = 0) {
  return z.string().trim().min(min).max(max).refine(isSafePlainText, {
    message: "Text must be plain text without markup or unsafe URLs.",
  });
}

const optionalSafeText = (max: number) => safePlainTextSchema(max).default("");

/**
 * Taxonomy term identity text. Slugs are already restricted to
 * `[a-z0-9-]`; names and aliases use the plain-text policy. Exported for the
 * taxonomy service/UI so term creation and suggestions share one rule.
 */
export const taxonomyTermNameSchema = safePlainTextSchema(120, 1);
export const taxonomyTermSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message: "Slug must be lowercase words separated by hyphens.",
  });
export const taxonomyAliasSchema = safePlainTextSchema(120, 1);

const checksumSchema = z.string().regex(/^[a-f0-9]{64}$/, {
  message: "Checksum must be a SHA-256 hex digest.",
});

const variantIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/, { message: "Invalid variant id." });

/**
 * One typed media reference. `asset`/`version`/`variant`/`checksum` are the
 * immutable binding; `license`/`credit`/`alt` are the approval-relevant
 * snapshot; `caption`/`sourceNote` are studio metadata (not part of the v3
 * digest). No URL field exists: private originals/quarantine URLs can never be
 * supplied by the browser.
 */
export const mediaReferenceSchema = z
  .object({
    asset: z.string().uuid(),
    version: z.number().int().min(1).max(2_147_483_647),
    variant: variantIdSchema,
    checksum: checksumSchema,
    license: safePlainTextSchema(200, 1),
    credit: safePlainTextSchema(200, 1),
    alt: safePlainTextSchema(500, 1),
    caption: optionalSafeText(500),
    sourceNote: optionalSafeText(500),
  })
  .strict();

export type MediaReferenceInput = z.infer<typeof mediaReferenceSchema>;

const termRefSchema = z
  .object({
    termId: z.string().uuid(),
    isPrimary: z.boolean(),
  })
  .strict();

export const revisionClassificationSchema = z
  .object({
    categories: z.array(termRefSchema).max(4),
    regions: z.array(termRefSchema).max(1),
    tags: z.array(z.string().uuid()).max(10),
  })
  .strict()
  .superRefine((value, ctx) => {
    const primary = value.categories.filter((entry) => entry.isPrimary).length;
    if (primary !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["categories"],
        message: "Exactly one primary category is required.",
      });
    }
    const secondary = value.categories.length - primary;
    if (secondary > 3) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["categories"],
        message: "At most three secondary categories are allowed.",
      });
    }
    const primaryRegions = value.regions.filter(
      (entry) => entry.isPrimary,
    ).length;
    if (value.regions.length > 0 && primaryRegions !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["regions"],
        message: "A region reference must be primary.",
      });
    }
    if (new Set(value.tags).size !== value.tags.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["tags"],
        message: "Duplicate tags are not allowed.",
      });
    }
  });

export type RevisionClassificationInput = z.infer<
  typeof revisionClassificationSchema
>;

/** Complete reference set sent with a revision save (atomic). */
export const revisionReferencesSchema = z
  .object({
    media: z.array(mediaReferenceSchema).max(20),
    taxonomy: revisionClassificationSchema,
  })
  .strict();

export type RevisionReferencesInput = z.infer<typeof revisionReferencesSchema>;

/** Bounds mirrored on the client so the UI fails before the server does. */
export const REFERENCE_LIMITS = {
  maxMedia: 20,
  maxPrimaryCategories: 1,
  maxSecondaryCategories: 3,
  maxTags: 10,
  maxPrimaryRegions: 1,
  maxMediaCaptionLength: 500,
  maxMediaCreditLength: 200,
  maxMediaAltLength: 500,
  maxMediaSourceNoteLength: 500,
  maxTermNameLength: 120,
  maxTermAliasLength: 120,
  maxUrlLength: ARTICLE_LIMITS.maxUrlLength,
} as const;
