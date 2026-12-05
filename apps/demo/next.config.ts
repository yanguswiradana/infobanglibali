import type { NextConfig } from "next";
import { responseSecurityHeaders } from "./src/lib/security-policy";

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  devIndicators: false,
  async headers() {
    return [{ source: "/(.*)", headers: responseSecurityHeaders }];
  },
};

export default config;
