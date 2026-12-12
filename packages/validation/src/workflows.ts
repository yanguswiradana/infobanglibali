import { z } from "zod";

const MAX_COUNTER_VALUE = 2_147_483_647;
const counterSchema = z.number().int().min(1).max(MAX_COUNTER_VALUE);
const reasonSchema = z.string().trim().min(1).max(2_000);

export const assignmentPrioritySchema = z.enum([
  "low",
  "normal",
  "high",
  "urgent",
]);
export const assignmentStateFilterSchema = z.enum([
  "open",
  "done",
  "revoked",
  "all",
]);

export const assignArticleHttpSchema = z
  .object({
    expectedVersion: counterSchema,
    assigneeUserId: z.string().uuid(),
    deadline: z.string().datetime({ offset: true }).nullable().optional(),
    priority: assignmentPrioritySchema.default("normal"),
    brief: z.string().max(4_000).default(""),
  })
  .strict();

export const revokeAssignmentHttpSchema = z
  .object({
    expectedVersion: counterSchema,
    reason: reasonSchema,
  })
  .strict();

export const completeAssignmentHttpSchema = z
  .object({
    expectedVersion: counterSchema,
    reason: z.string().max(2_000).optional(),
  })
  .strict();

export const assignmentListQuerySchema = z
  .object({
    state: assignmentStateFilterSchema.default("open"),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

export const submitForReviewHttpSchema = z
  .object({
    expectedVersion: counterSchema,
    revisionId: z.string().uuid(),
    note: z.string().max(4_000).optional(),
    expectedWorkflowVersion: counterSchema.optional(),
  })
  .strict();

export const reviewDecisionHttpSchema = z
  .object({
    expectedVersion: counterSchema,
    revisionId: z.string().uuid(),
    decision: z.enum(["commented", "changes_requested", "rejected"]),
    reason: z.string().max(2_000).optional(),
    body: z.string().max(4_000).optional(),
    expectedWorkflowVersion: counterSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.decision !== "commented" &&
      (value.reason ?? "").trim().length === 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reason"],
        message: "A reason is required for this review decision.",
      });
    }
  });

export const reviewListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
