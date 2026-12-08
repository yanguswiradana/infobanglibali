import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkDemoIsolation,
  inspectDemoSource,
} from "../../../scripts/check-demo-isolation.mjs";

const root = path.resolve("../..");
const demoFile = path.join(root, "apps/demo/src/sample.ts");

describe("demo isolation", () => {
  it("accepts the actual repository graph", () => {
    expect(checkDemoIsolation(root)).toEqual([]);
  });
  it("rejects privileged imports and production imports of demo", () => {
    expect(
      inspectDemoSource(demoFile, 'import x from "@ibb/db/server"', root),
    ).not.toEqual([]);
    expect(
      inspectDemoSource(
        demoFile,
        'export * from "../../../packages/auth/src/server"',
        root,
      ),
    ).not.toEqual([]);
    expect(
      inspectDemoSource(
        path.join(root, "apps/portal/src/page.ts"),
        'import x from "@ibb/demo"',
        root,
        true,
      ),
    ).not.toEqual([]);
  });
  it("rejects network calls inside demo source", () => {
    expect(
      inspectDemoSource(demoFile, 'fetch("https://example.org")', root),
    ).not.toEqual([]);
    expect(
      inspectDemoSource(demoFile, 'new WebSocket("wss://example.org")', root),
    ).not.toEqual([]);
  });
});
