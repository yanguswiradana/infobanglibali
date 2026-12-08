import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import nextConfig from "../next.config";
import { proxy } from "../src/proxy";
import {
  contentSecurityPolicy,
  responseSecurityHeaders,
} from "../src/lib/security-policy";

describe("demo response security policy", () => {
  it("keeps production scripts and styles nonce-scoped", () => {
    const csp = contentSecurityPolicy("test-nonce", false);
    expect(csp).toContain(
      "script-src 'self' 'nonce-test-nonce' 'strict-dynamic'",
    );
    expect(csp).toContain("style-src 'self' 'nonce-test-nonce'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("font-src 'self'");
    expect(csp).toContain("img-src 'self' data:");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).not.toContain("'unsafe-inline'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toContain("upgrade-insecure-requests");
  });

  it("confines the eval exception to local development", () => {
    expect(contentSecurityPolicy("test-nonce", true)).toContain(
      "'unsafe-eval'",
    );
  });

  it("generates a different nonce for each page request", () => {
    const first = proxy(new NextRequest("http://127.0.0.1:3003/"));
    const second = proxy(new NextRequest("http://127.0.0.1:3003/"));
    const one = first.headers.get("Content-Security-Policy");
    const two = second.headers.get("Content-Security-Policy");
    expect(one).toMatch(/'nonce-[A-Za-z0-9+/=]+'/);
    expect(two).toMatch(/'nonce-[A-Za-z0-9+/=]+'/);
    expect(one).not.toBe(two);
  });

  it("applies fixed headers through the Next configuration", async () => {
    const rules = await nextConfig.headers?.();
    expect(rules).toEqual([
      { source: "/(.*)", headers: responseSecurityHeaders },
    ]);
    expect(responseSecurityHeaders).toContainEqual({
      key: "X-Robots-Tag",
      value: "noindex, nofollow, noarchive",
    });
    expect(responseSecurityHeaders).toContainEqual({
      key: "X-Frame-Options",
      value: "DENY",
    });
  });
});
