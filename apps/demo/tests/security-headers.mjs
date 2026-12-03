import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { URL, fileURLToPath } from "node:url";

const appRoot = fileURLToPath(new URL("../", import.meta.url));
const nextBin = fileURLToPath(
  new URL("../node_modules/next/dist/bin/next", import.meta.url),
);

async function freePort() {
  const socket = createServer();
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", resolve);
  });
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

async function waitUntilReady(url, child) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) throw new Error("Demo server exited early");
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // The local server has not started listening yet.
    }
    await delay(100);
  }
  throw new Error("Demo server did not become ready within 8 seconds");
}

const port = await freePort();
const origin = `http://127.0.0.1:${port}`;
const server = spawn(
  process.execPath,
  [nextBin, "start", "--hostname", "127.0.0.1", "--port", String(port)],
  {
    cwd: appRoot,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
    stdio: "inherit",
  },
);

try {
  await waitUntilReady(origin, server);
  const routes = [
    "/",
    "/artikel/pagi-di-kintamani",
    "/kategori/Lingkungan",
    "/wilayah/Kintamani",
    "/cari?q=kopi",
    "/cms",
    "/cms/studio",
    "/galeri",
  ];
  let firstNonce;

  for (const route of routes) {
    const response = await fetch(`${origin}${route}`);
    assert.equal(response.status, 200, `${route} should respond successfully`);
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(
      response.headers.get("permissions-policy"),
      "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    );
    assert.equal(
      response.headers.get("x-robots-tag"),
      "noindex, nofollow, noarchive",
    );
    assert.match(response.headers.get("cache-control"), /no-store/);
    assert.equal(response.headers.get("strict-transport-security"), null);

    const csp = response.headers.get("content-security-policy");
    assert.ok(csp, `${route} must have a CSP`);
    for (const directive of [
      "default-src 'self'",
      "script-src-attr 'none'",
      "style-src 'self' 'nonce-",
      "style-src-attr 'unsafe-hashes' 'sha256-zlqnbDt84zf1iSefLU/ImC54isoprH/MRiVZGskwexk='",
      "connect-src 'self'",
      "font-src 'self'",
      "img-src 'self' data:",
      "frame-ancestors 'none'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ]) {
      assert.ok(csp.includes(directive), `${route} lacks ${directive}`);
    }
    assert.ok(!csp.includes("'unsafe-inline'"));
    assert.ok(!csp.includes("'unsafe-eval'"));
    assert.ok(!csp.includes("upgrade-insecure-requests"));

    const nonce = csp.match(/'nonce-([^']+)'/)?.[1];
    assert.ok(nonce, `${route} must have a nonce`);
    if (firstNonce) assert.notEqual(nonce, firstNonce);
    firstNonce = nonce;
    const html = await response.text();
    const scripts = [...html.matchAll(/<script\b([^>]*)>/g)];
    assert.ok(scripts.length > 0, `${route} should render hydration scripts`);
    for (const script of scripts)
      assert.ok(
        script[1].includes(`nonce="${nonce}"`),
        `${route} has a script without its response nonce`,
      );
  }

  for (const asset of [
    "/favicon.ico",
    "/logo-demo.png",
    "/fonts/Montserrat.ttf",
    "/fonts/OpenSans.ttf",
    "/illustrations/kintamani.svg",
  ]) {
    const response = await fetch(`${origin}${asset}`);
    assert.equal(
      response.status,
      200,
      `${asset} should be local and available`,
    );
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(
      response.headers.get("x-robots-tag"),
      "noindex, nofollow, noarchive",
    );
  }

  console.log(
    `Security headers passed on ${routes.length} routes and 5 assets.`,
  );
} finally {
  server.kill("SIGTERM");
}
