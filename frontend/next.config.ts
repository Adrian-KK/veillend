import type { NextConfig } from "next";
import { resolve } from "node:path";

const nextConfig: NextConfig = {
  output: "standalone",
  // Repo root has package-lock.json, so Next would otherwise treat the repo
  // root as the tracing root and nest the standalone output under frontend/
  // (server.js at standalone/frontend/server.js). Pin the tracing root to
  // this app dir so standalone/ is flat and `node server.js` works at the
  // Azure wwwroot root.
  outputFileTracingRoot: resolve(process.cwd()),
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: { root: resolve(process.cwd(), "..") },
  serverExternalPackages: ["@fhevm/mock-utils"],
};

export default nextConfig;
