import { runDueSchedules } from "@ibb/auth/server";
import { createServerDatabasePool } from "@ibb/db/server";

export interface ScheduleWorkerHandle {
  stop: () => Promise<void>;
}

export interface ScheduleWorkerOptions {
  connectionString: string;
  intervalMs?: number;
  workerIdentity?: string;
  log?: (event: Record<string, unknown>) => void;
}

/**
 * Scheduled publication worker. Runs as the dedicated `worker_publisher`
 * database identity (never a Staff cookie/session), claims a bounded batch of
 * due schedules and revalidates every row before execution.
 */
export function startScheduleWorker(
  options: ScheduleWorkerOptions,
): ScheduleWorkerHandle {
  const intervalMs = options.intervalMs ?? 30_000;
  const workerIdentity =
    options.workerIdentity ?? `worker_publisher:${process.pid}`;
  const log = options.log ?? ((event) => console.info(JSON.stringify(event)));
  const { db, pool } = createServerDatabasePool(options.connectionString);
  let running = false;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (running || stopped) return;
    running = true;
    try {
      const summary = await runDueSchedules(db, new Date(), workerIdentity);
      if (
        summary.claimed > 0 ||
        summary.executed.length > 0 ||
        summary.blocked.length > 0 ||
        summary.failed.length > 0
      ) {
        log({ event: "schedule.run", workerIdentity, ...summary });
      }
    } catch (error) {
      log({
        event: "schedule.error",
        workerIdentity,
        message: error instanceof Error ? error.message : "unknown",
      });
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref();
  void tick();

  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await pool.end();
    },
  };
}

export function startScheduleWorkerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ScheduleWorkerHandle | null {
  const connectionString = env.WORKER_PUBLISHER_DATABASE_URL?.trim();
  if (!connectionString) return null;
  const parsed = Number.parseInt(env.SCHEDULE_WORKER_INTERVAL_MS ?? "", 10);
  return startScheduleWorker({
    connectionString,
    ...(Number.isSafeInteger(parsed) && parsed >= 1_000
      ? { intervalMs: parsed }
      : {}),
    ...(env.SCHEDULE_WORKER_IDENTITY
      ? { workerIdentity: env.SCHEDULE_WORKER_IDENTITY }
      : {}),
  });
}
