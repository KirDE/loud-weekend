import type { NextConfig } from "next";
import { planShareHeaders } from "./lib/plan-share-policy";

const basePath = process.env.NEXT_PUBLIC_BASE_PATH || "";

// A header set here replaces the same header from a route handler. Keep Referrer-Policy out:
// browsers already default to strict-origin-when-cross-origin, and some routes send no-referrer.
const browserSecurityHeaders = [
  { key: "Strict-Transport-Security", value: "max-age=86400" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  {
    key: "Content-Security-Policy",
    value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
  },
];

const nextConfig: NextConfig = {
  experimental: { authInterrupts: true },
  output: "standalone",
  outputFileTracingIncludes: {
    "/api/social/**/*": ["./node_modules/next/dist/compiled/@vercel/og/Geist-Regular.ttf"],
  },
  async redirects() {
    return ["impressum", "privacy"].map((page) => ({
      source: `/${page}/`,
      destination: `/en/${page}/`,
      permanent: false,
    }));
  },
  async headers() {
    return [
      { source: "/:path*", headers: browserSecurityHeaders },
      ...["/share/:slug", "/api/share/:slug"].map((source) => ({
        source,
        headers: Object.entries(planShareHeaders).map(([key, value]) => ({ key, value })),
      })),
    ];
  },
  trailingSlash: true,
  basePath,
  assetPrefix: basePath || undefined,
  images: { unoptimized: true },
};

export default nextConfig;
