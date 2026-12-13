import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { withCmsRoute } from "@/lib/http";

/**
 * M07 Lane F — public section registry list (F03 feed shell).
 *
 * Lists fixed-shell sections (key/title/version only — never query internals
 * beyond what the feed route resolves). Reads run EXCLUSIVELY as
 * portal_reader. Containment (F04): no-store.
 */
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withCmsRoute(request, async ({ runtime, requestId }) => {
    const result = await runtime.publicDb.execute(sql`
      SELECT section_key, title, version, updated_at
        FROM public_read.homepage_sections
       ORDER BY section_key ASC
    `);
    const sections = (
      result.rows as unknown as Array<{
        section_key: string;
        title: string;
        version: string | number;
        updated_at: Date | string;
      }>
    ).map((row) => ({
      key: row.section_key,
      title: row.title,
      version: Number(row.version),
      updatedAt: new Date(row.updated_at).toISOString(),
    }));
    return NextResponse.json(
      { data: { sections }, meta: { requestId } },
      {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Request-Id": requestId,
        },
      },
    );
  });
}
