import "server-only";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

export function createServerDatabasePool(connectionString: string) {
  const pool = new Pool({
    connectionString,
    max: 4,
    application_name: "ibb-foundation",
  });

  return { db: drizzle(pool), pool };
}
