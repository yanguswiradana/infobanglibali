import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const postgresPort = Number(process.env.LOCAL_VERIFY_POSTGRES_PORT ?? 54329);
const storagePort = Number(process.env.LOCAL_VERIFY_S3_PORT ?? 9090);
if (
  [postgresPort, storagePort].some(
    (port) => !Number.isInteger(port) || port < 1 || port > 65535,
  )
) {
  throw new Error(
    "Local verification ports must be integers between 1 and 65535.",
  );
}

async function waitForPostgres() {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const connected = await new Promise((resolve) => {
      const socket = net.createConnection({
        host: "127.0.0.1",
        port: postgresPort,
      });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
    if (connected) return;
    await delay(1000);
  }
  throw new Error(
    `PostgreSQL did not accept a local TCP connection on port ${postgresPort}.`,
  );
}

async function checkStorage() {
  // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request -- S3Mock is a disposable emulator bound to 127.0.0.1 and receives no credentials or product data.
  const response = await fetch(`http://127.0.0.1:${storagePort}/favicon.ico`, {
    signal: AbortSignal.timeout(5000),
  });
  if (response.status !== 200) {
    throw new Error(`S3Mock health endpoint returned HTTP ${response.status}.`);
  }
}

await Promise.all([waitForPostgres(), checkStorage()]);
console.log("Local PostgreSQL and S3Mock health checks passed.");
