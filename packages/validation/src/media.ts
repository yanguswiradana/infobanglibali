import { z, type ZodType } from "zod";
import {
  hasDisallowedControlChars,
  isAllowedArticleUrl,
  isValidDeskScopeKey,
} from "@ibb/domain";

/**
 * M05 media bounds. Shared by the HTTP validation layer and the media service
 * so a direct service/test caller cannot bypass a smaller HTTP-only limit.
 */
export const MEDIA_LIMITS = {
  minUploadBytes: 1,
  maxUploadBytes: 25 * 1024 * 1024,
  maxVariantBytes: 30 * 1024 * 1024,
  maxOpenIntentsPerUser: 8,
  maxIntentsPerUserPerHour: 20,
  maxOpenBytesPerUser: 100 * 1024 * 1024,
  capabilityTtlSeconds: 15 * 60,
  maxListLimit: 50,
  defaultListLimit: 20,
  maxLicenseLength: 500,
  maxCreditLength: 500,
  maxAltTextLength: 1000,
  maxCaptionLength: 2000,
  maxSourceNoteLength: 1000,
  maxArchiveReasonLength: 500,
} as const;

export const MEDIA_UPLOAD_FORMATS = ["jpeg", "png", "webp"] as const;
export type MediaUploadFormat = (typeof MEDIA_UPLOAD_FORMATS)[number];

export const MEDIA_KINDS = ["image", "video", "audio", "document"] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export const MEDIA_RETENTIONS = ["standard", "long", "legal_hold"] as const;
export type MediaRetention = (typeof MEDIA_RETENTIONS)[number];

export const MEDIA_STATES = [
  "pending",
  "quarantined",
  "scanning",
  "processing",
  "ready",
  "rejected",
  "failed",
  "archived",
] as const;
export type MediaState = (typeof MEDIA_STATES)[number];

export const MEDIA_REFERENCE_ROLES = ["inline", "hero", "gallery"] as const;
export type MediaReferenceRole = (typeof MEDIA_REFERENCE_ROLES)[number];

export const checksumSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, { message: "Checksum must be lowercase SHA-256." });

const INVISIBLE_OR_BIDI =
  /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
const UNSAFE_SCHEME = /(?:javascript|data|vbscript|file|blob)\s*:/i;

/**
 * Prose-safe subset for publish-time rescan of body text and risk flags:
 * control characters and invisible/bidi code points only. Deliberately
 * narrower than `isPlainMediaText` — bare words followed by a colon
 * ("Data: …", "File: …") are ordinary prose and must never block
 * publication (SEC-17). URL-shaped tokens are still screened separately
 * via `hasOnlySafeEmbeddedUrls` on the same text.
 */
export function hasInvisibleOrBidi(text: string): boolean {
  return hasDisallowedControlChars(text) || INVISIBLE_OR_BIDI.test(text);
}

/**
 * Media text is plain text only: no markup, no control/zero-width/bidi
 * characters and no executable URL schemes. Source notes are stored verbatim
 * as text and are never fetched by the server.
 */
export function isPlainMediaText(value: string): boolean {
  if (hasDisallowedControlChars(value)) return false;
  if (value.includes("<") || value.includes(">")) return false;
  if (INVISIBLE_OR_BIDI.test(value)) return false;
  if (UNSAFE_SCHEME.test(value)) return false;
  return true;
}

/**
 * If a field embeds an `http(s)://` URL it must be a safe public URL. The
 * server never resolves or fetches it; this only blocks link-injection text.
 */
export function hasOnlySafeEmbeddedUrls(value: string): boolean {
  const matches = value.match(/https?:\/\/[^\s<>"']+/gi) ?? [];
  return matches.every((match) => isAllowedArticleUrl(match));
}

export const plainMediaTextSchema = (max: number, min = 0) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    .refine(isPlainMediaText, {
      message: "Media text must be plain text without markup or unsafe URLs.",
    })
    .refine(hasOnlySafeEmbeddedUrls, {
      message: "Media text contains an unsafe URL.",
    });

export const mediaKindSchema = z.enum(MEDIA_KINDS);
export const mediaUploadFormatSchema = z.enum(MEDIA_UPLOAD_FORMATS);
export const mediaRetentionSchema = z.enum(MEDIA_RETENTIONS);
export const mediaStateSchema = z.enum(MEDIA_STATES);
export const mediaReferenceRoleSchema = z.enum(MEDIA_REFERENCE_ROLES);

const deskScopeKeySchema = z
  .string()
  .refine(isValidDeskScopeKey, { message: "Invalid desk scope key." });

export const createMediaUploadIntentSchema = z
  .object({
    expectedBytes: z
      .number()
      .int()
      .min(MEDIA_LIMITS.minUploadBytes)
      .max(MEDIA_LIMITS.maxUploadBytes),
    expectedFormat: mediaUploadFormatSchema,
    expectedChecksum: checksumSchema,
    kind: mediaKindSchema.default("image"),
    deskScopeKey: deskScopeKeySchema.optional(),
  })
  .strict();

export type CreateMediaUploadIntentInput = z.infer<
  typeof createMediaUploadIntentSchema
>;

export const updateMediaMetadataSchema = z
  .object({
    license: plainMediaTextSchema(MEDIA_LIMITS.maxLicenseLength).optional(),
    credit: plainMediaTextSchema(MEDIA_LIMITS.maxCreditLength).optional(),
    altText: plainMediaTextSchema(MEDIA_LIMITS.maxAltTextLength).optional(),
    caption: plainMediaTextSchema(MEDIA_LIMITS.maxCaptionLength).optional(),
    sourceNote: plainMediaTextSchema(
      MEDIA_LIMITS.maxSourceNoteLength,
    ).optional(),
    retention: mediaRetentionSchema.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one metadata field is required.",
  });

export type UpdateMediaMetadataInput = z.infer<
  typeof updateMediaMetadataSchema
>;

export const archiveMediaSchema = z
  .object({
    reason: plainMediaTextSchema(
      MEDIA_LIMITS.maxArchiveReasonLength,
    ).optional(),
  })
  .strict();

export type ArchiveMediaInput = z.infer<typeof archiveMediaSchema>;

export const mediaListQuerySchema = z
  .object({
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(MEDIA_LIMITS.maxListLimit)
      .default(MEDIA_LIMITS.defaultListLimit),
    state: mediaStateSchema.optional(),
    kind: mediaKindSchema.optional(),
    deskScopeKey: deskScopeKeySchema.optional(),
  })
  .strict();

export type MediaListQuery = z.infer<typeof mediaListQuerySchema>;

export const attachRevisionMediaSchema = z
  .object({
    assetId: z.string().uuid(),
    variantId: z.string().uuid(),
    role: mediaReferenceRoleSchema.default("inline"),
    position: z.number().int().min(0).max(1000).default(0),
  })
  .strict();

export type AttachRevisionMediaInput = z.infer<
  typeof attachRevisionMediaSchema
>;

export function requireMediaSchema<T>(schema: ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid media input.");
  }
  return parsed.data;
}
