import { createServer } from "node:http";
import { startMediaWorkerFromEnv } from "./media-worker.js";
import { startScheduleWorkerFromEnv } from "./schedule-worker.js";

const server = createServer((_request, response) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ status: "ok", scope: "m00-foundation" }));
});

const port = Number(process.env.PORT ?? 4100);
server.listen(port, "127.0.0.1");

const scheduleWorker = startScheduleWorkerFromEnv();
// Media processing starts only when the private object store and scanner are
// wired; otherwise it stays fail-closed and claims no jobs.
const mediaWorker = startMediaWorkerFromEnv();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(JSON.stringify({ event: "worker.shutdown", signal }));
  await scheduleWorker?.stop().catch(() => undefined);
  await mediaWorker?.stop().catch(() => undefined);
  server.close(() => process.exit(0));
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
