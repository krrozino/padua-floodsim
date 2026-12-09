import path from "node:path";
import type { NextConfig } from "next";

const isHostedVercelBuild = Boolean(
  process.env.VERCEL?.trim() || process.env.VERCEL_ENV?.trim(),
);

const nextConfig: NextConfig = {
  turbopack: isHostedVercelBuild
    ? {
        resolveAlias: {
          "@/lib/history/localHistoricalLoader":
            "./lib/history/localHistoricalLoaderHostedStub.ts",
        },
      }
    : {},
  webpack: (config, { webpack }) => {
    if (isHostedVercelBuild) {
      const stubPath = path.resolve(
        process.cwd(),
        "lib/history/localHistoricalLoaderHostedStub.ts",
      );
      config.plugins.push(
        new webpack.NormalModuleReplacementPlugin(
          /[/\\]lib[/\\]history[/\\]localHistoricalLoader(\.ts)?$/,
          stubPath,
        ),
      );
    }
    return config;
  },
};

export default nextConfig;
