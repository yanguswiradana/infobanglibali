import { AuthHttpError, createPublicComplaintIntake } from "@ibb/auth";
import { z } from "zod";
import { NextResponse } from "next/server";
import { withCmsRoute } from "@/lib/http";

const complaintBodySchema = z.object({
  category: z.enum([
    "correction",
    "hak_jawab",
    "privacy",
    "editorial",
    "other",
  ]),
  targetArticleId: z.string().uuid().nullable().optional(),
  reporterName: z.string().trim().min(2).max(120),
  reporterContact: z.string().trim().min(3).max(160),
  summary: z.string().trim().min(10).max(2000),
  attachmentQuarantineKey: z
    .string()
    .regex(/^quarantine\/[a-z0-9/_.-]{1,180}$/)
    .nullable()
    .optional(),
});

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId }) => {
    const raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > 16 * 1024) {
      throw new AuthHttpError(
        413,
        "PAYLOAD_TOO_LARGE",
        "Complaint payload exceeds 16 KiB.",
      );
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      throw new AuthHttpError(400, "INVALID_JSON", "Invalid JSON payload.");
    }
    const parsed = complaintBodySchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new AuthHttpError(
        422,
        "VALIDATION_FAILED",
        "Invalid complaint submission.",
      );
    }

    const clientKey =
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      "local-client";
    const receipt = await createPublicComplaintIntake({
      db: runtime.db,
    }).submitComplaint(
      {
        category: parsed.data.category,
        targetArticleId: parsed.data.targetArticleId ?? null,
        reporterName: parsed.data.reporterName,
        reporterContact: parsed.data.reporterContact,
        summary: parsed.data.summary,
        attachmentQuarantineKey: parsed.data.attachmentQuarantineKey ?? null,
      },
      clientKey,
    );

    return NextResponse.json(
      { data: receipt, meta: { requestId } },
      {
        status: 201,
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Request-Id": requestId,
        },
      },
    );
  });
}
