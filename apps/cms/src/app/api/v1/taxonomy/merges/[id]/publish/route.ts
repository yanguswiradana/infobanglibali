import { AuthHttpError } from "@ibb/auth";
import { z } from "zod";
import { jsonSuccess, parseJsonBody, withCmsRoute } from "@/lib/http";
import { parseIfMatch, parseUuid, taxonomyService } from "../../../_shared";

const publishSchema = z
  .object({ expectedVersion: z.number().int().min(1) })
  .strict();

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withCmsRoute(request, async ({ runtime, requestId, requireAuth }) => {
    const ctx = await requireAuth();
    const { id: rawId } = await context.params;
    const id = parseUuid(rawId, "merge proposal");
    const expectedVersion = parseIfMatch(request);
    const body = await parseJsonBody(request, publishSchema);
    if (body.expectedVersion !== expectedVersion) {
      throw new AuthHttpError(
        400,
        "IF_MATCH_MISMATCH",
        "If-Match version must equal the body expected version.",
      );
    }
    const proposal = await taxonomyService(runtime).getMergeProposal(ctx, id);
    const result = await taxonomyService(runtime).mergeProposalById(ctx, id);
    return jsonSuccess(
      {
        id,
        kind: proposal.kind,
        sourceId: result.source.id,
        targetId: result.target.id,
        impact: {
          affectedRevisions: result.impact.revisions,
          affectedRedirects: result.impact.redirects,
          sourceName: result.source.name,
          targetName: result.target.name,
        },
        state: "published",
        version: result.source.version,
        proposalHash: proposal.proposalHash,
      },
      requestId,
      200,
    );
  });
}
