import { Buffer } from "node:buffer";
import { createServer } from "node:http";

/**
 * Synthetic test-only malware scanner for the M07 browser E2E harness.
 *
 * It never inspects real files. A deterministic synthetic marker makes a
 * fixture "infected"; everything else is "clean". No external service, no real
 * malware samples, no network egress beyond loopback.
 */
const MARKER = Buffer.from("SYNTHETIC-EICAR-MARKER", "ascii");
const port = Number(process.env.SCANNER_PORT ?? 5313);

const server = createServer((request, response) => {
  if (request.url === "/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok", scope: "synthetic-e2e-m07" }));
    return;
  }
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const body = Buffer.concat(chunks);
    const infected = body.includes(MARKER);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        infected
          ? { status: "infected", signature: "SYNTHETIC-E2E" }
          : { status: "clean" },
      ),
    );
  });
});

server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`synthetic scanner listening on ${port}\n`);
});
