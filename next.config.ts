import type { NextConfig } from "next";
import { planShareHeaders } from "./lib/plan-share-policy";

const basePath = process.env.NEXT_PUBLIC_BASE_PATH || "";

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
    return ["/share/:slug", "/api/share/:slug"].map((source) => ({
      source,
      headers: Object.entries(planShareHeaders).map(([key, value]) => ({ key, value })),
    }));
  },
  trailingSlash: true,
  basePath,
  assetPrefix: basePath || undefined,
  images: { unoptimized: true },
};

export default nextConfig;
