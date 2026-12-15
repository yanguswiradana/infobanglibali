import { recordConsentPageView } from "@ibb/auth";
import { z } from "zod";
import {
  jsonSuccess,
  parseJsonBody,
  requireAnalyticsDb,
  withCmsRoute,
} from "@/lib/http";

const pageviewSchema = z.object({
  path: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .regex(/^\/[^\s?#]*$/, "Path must start with /."),
  hasConsent: z.boolean(),
});

export async function POST(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId }) => {
    const body = await parseJsonBody(request, pageviewSchema);
    const analyticsDb = requireAnalyticsDb(runtime);
    const recorded = await recordConsentPageView(
      analyticsDb,
      body.path,
      body.hasConsent,
    );
    return jsonSuccess({ recorded }, requestId, 202);
  });
}
