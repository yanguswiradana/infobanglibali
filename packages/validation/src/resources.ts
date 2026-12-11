import type { ZodError } from "zod";

/**
 * M04-00 resource bounds.
 *
 * These checks run on the *raw* payload before any recursive Zod schema walks
 * it. The HTTP reader already enforces the 1 MiB request-body cap; this module
 * repeats the byte cap for non-HTTP callers (services, tests) and adds
 * structural depth/node limits that bound work and error output independently
 * of the document schema's own semantics.
 *
 * Depth counts every JSON container level (objects and arrays) so that a
 * pathological array chain is rejected even though canonical article arrays do
 * not consume the document's structural depth budget.
 */
export const ARTICLE_PAYLOAD_LIMITS = {
  maxBodyBytes: 1_048_576,
  maxRawDepth: 64,
  maxRawNodes: 50_000,
} as const;

export type ArticlePayloadBoundsCode =
  "PAYLOAD_TOO_LARGE" | "PAYLOAD_TOO_DEEP" | "PAYLOAD_TOO_COMPLEX";

export interface ArticlePayloadBoundsIssue {
  code: ArticlePayloadBoundsCode;
  message: string;
}

const utf8Length = (value: string): number =>
  new TextEncoder().encode(value).length;

/**
 * Inspect an already-parsed raw payload. Iterative on purpose: a recursive walk
 * would exhaust the call stack on adversarial nesting before the cap trips.
 * Returns the first violation only, keeping error output bounded.
 */
export function inspectArticlePayloadBounds(
  value: unknown,
): ArticlePayloadBoundsIssue | null {
  let nodes = 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const current = frame.value;
    nodes += 1;
    if (nodes > ARTICLE_PAYLOAD_LIMITS.maxRawNodes) {
      return {
        code: "PAYLOAD_TOO_COMPLEX",
        message: "Payload exceeds the allowed node count.",
      };
    }
    if (current === null || typeof current !== "object") continue;
    if (frame.depth > ARTICLE_PAYLOAD_LIMITS.maxRawDepth) {
      return {
        code: "PAYLOAD_TOO_DEEP",
        message: "Payload nesting exceeds the allowed depth.",
      };
    }
    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index -= 1) {
        stack.push({ value: current[index], depth: frame.depth + 1 });
      }
      continue;
    }
    const record = current as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      stack.push({ value: record[key], depth: frame.depth + 1 });
    }
  }

  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return {
      code: "PAYLOAD_TOO_COMPLEX",
      message: "Payload cannot be represented as JSON.",
    };
  }
  if (serialized === undefined) {
    return {
      code: "PAYLOAD_TOO_COMPLEX",
      message: "Payload cannot be represented as JSON.",
    };
  }
  if (utf8Length(serialized) > ARTICLE_PAYLOAD_LIMITS.maxBodyBytes) {
    return {
      code: "PAYLOAD_TOO_LARGE",
      message: "Payload is too large.",
    };
  }
  return null;
}

export const ARTICLE_FIELD_ERROR_LIMITS = {
  maxFields: 20,
  maxMessagesPerField: 3,
} as const;

/**
 * Convert a ZodError into a bounded field-error map. Adversarial payloads can
 * otherwise produce thousands of issues; callers only ever need a redacted,
 * bounded summary.
 */
export function boundedZodFieldErrors(
  error: ZodError,
): Record<string, string[]> {
  const fields: Record<string, string[]> = {};
  let fieldCount = 0;
  let truncated = false;
  for (const issue of error.issues) {
    const key = issue.path.map(String).join(".") || "input";
    let bucket = fields[key];
    if (!bucket) {
      if (fieldCount >= ARTICLE_FIELD_ERROR_LIMITS.maxFields) {
        truncated = true;
        continue;
      }
      bucket = [];
      fields[key] = bucket;
      fieldCount += 1;
    }
    if (bucket.length >= ARTICLE_FIELD_ERROR_LIMITS.maxMessagesPerField) {
      truncated = true;
      continue;
    }
    bucket.push(issue.message);
  }
  if (truncated) {
    fields._truncated = ["Additional validation errors were omitted."];
  }
  return fields;
}
