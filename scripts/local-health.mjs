import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";

async function waitForPostgres() {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const connected = await new Promise((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: 54329 });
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
    "PostgreSQL did not accept a local TCP connection on port 54329.",
  );
}

async function checkStorage() {
  // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request -- S3Mock is a disposable emulator bound to 127.0.0.1 and receives no credentials or product data.
  const response = await fetch("http://127.0.0.1:9090/favicon.ico", {
    signal: AbortSignal.timeout(5000),
  });
  if (response.status !== 200) {
    throw new Error(`S3Mock health endpoint returned HTTP ${response.status}.`);
  }
}

await Promise.all([waitForPostgres(), checkStorage()]);
console.log("Local PostgreSQL and S3Mock health checks passed.");
