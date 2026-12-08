import { z, type ZodType } from "zod";
import { ACCOUNT_TIERS, ROLES, SCOPE_TYPES } from "@ibb/domain";

export type { ZodType };

const scopeKeyPattern =
  /^(?:org|own|commercial|technical|assigned|desk:[a-z0-9-]+)$/;

export const roleSchema = z.enum(ROLES);
export const accountTierSchema = z.enum(ACCOUNT_TIERS);
export const scopeTypeSchema = z.enum(SCOPE_TYPES);

export const scopeKeySchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(scopeKeyPattern, "Invalid scope key format.");

export const grantSpecSchema = z
  .object({
    role: roleSchema,
    scopeType: scopeTypeSchema,
    scopeKey: scopeKeySchema,
  })
  .strict()
  .superRefine((grant, ctx) => {
    if (grant.scopeType === "desk" && !grant.scopeKey.startsWith("desk:")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Desk scope must use desk:<slug> scopeKey.",
        path: ["scopeKey"],
      });
    }
    if (grant.scopeType !== "desk" && grant.scopeKey !== grant.scopeType) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Scope key must equal ${grant.scopeType}.`,
        path: ["scopeKey"],
      });
    }
  });

export const createInvitationSchema = z
  .object({
    email: z
      .string()
      .trim()
      .email()
      .max(254)
      .transform((v) => v.toLowerCase()),
    name: z.string().trim().min(2).max(120),
    accountTier: accountTierSchema,
    switchEligible: z.boolean().default(false),
    grants: z.array(grantSpecSchema).min(1).max(12),
    homeGrantIndex: z.number().int().min(0).max(11).default(0),
    expiresInHours: z.number().int().min(1).max(168).default(72),
  })
  .strict();

export const acceptInvitationSchema = z
  .object({
    token: z.string().trim().min(32).max(256),
    password: z.string().min(12).max(128),
    name: z.string().trim().min(2).max(120).optional(),
  })
  .strict();

export const loginSchema = z
  .object({
    email: z
      .string()
      .trim()
      .email()
      .max(254)
      .transform((v) => v.toLowerCase()),
    password: z.string().min(1).max(128),
  })
  .strict();

export const stepUpSchema = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, "TOTP code must be 6 digits.")
      .optional(),
    backupCode: z.string().trim().min(6).max(32).optional(),
  })
  .strict()
  .refine((v) => Boolean(v.code || v.backupCode), {
    message: "Provide a TOTP code or backup code.",
  });

export const switchActiveRoleSchema = z
  .object({
    grantId: z.string().uuid(),
  })
  .strict();

export const putUserGrantsSchema = z
  .object({
    grants: z.array(grantSpecSchema).max(16),
    reason: z.string().trim().min(4).max(500),
  })
  .strict();

export const accountPolicyChangeSchema = z
  .object({
    accountTier: accountTierSchema,
    switchEligible: z.boolean(),
    homeGrantId: z.string().uuid().nullable(),
    reason: z.string().trim().min(4).max(500),
  })
  .strict();

export const approveAuthzChangeSchema = z
  .object({
    proposalHash: z
      .string()
      .trim()
      .regex(/^[a-f0-9]{64}$/),
    decision: z.enum(["approved", "rejected"]),
    reason: z.string().trim().min(4).max(500).optional(),
  })
  .strict();

export const uuidParamSchema = z.string().uuid();
export const auditQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().trim().max(120).optional(),
  })
  .strict();
