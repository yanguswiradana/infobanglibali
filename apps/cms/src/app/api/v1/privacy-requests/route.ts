import { createCaseManagementService } from "@ibb/auth";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";

const createPrivacySchema = z.object({
  requestType: z.enum([
    "access",
    "correction",
    "erasure",
    "restriction",
    "objection",
  ]),
  subjectName: z.string().trim().min(2).max(120),
  subjectContact: z.string().trim().min(3).max(160),
  details: z.string().trim().min(10).max(2000),
  assignedToUserId: z.string().uuid().optional(),
});

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const body = await parseJsonBody(request, createPrivacySchema);
    const data = await createCaseManagementService({
      db: runtime.db,
    }).createPrivacyRequest(ctx, {
      requestType: body.requestType,
      subjectName: body.subjectName,
      subjectContact: body.subjectContact,
      details: body.details,
      ...(body.assignedToUserId !== undefined
        ? { assignedToUserId: body.assignedToUserId }
        : {}),
    });
    return jsonSuccess(data, requestId, 201);
  });
}
