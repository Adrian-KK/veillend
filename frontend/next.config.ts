import type { NextConfig } from "next";
import { resolve } from "node:path";

const nextConfig: NextConfig = {
  output: "standalone",
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: { root: resolve(process.cwd(), "..") },
  serverExternalPackages: ["@fhevm/mock-utils"],
};

export default nextConfig;
