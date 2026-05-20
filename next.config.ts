import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,

  // 允许外部图片域名（用于文档预览等）
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "**" },
    ],
  },

  // Webpack 配置（Three.js 相关）
  webpack: (config) => {
    config.externals = [...(config.externals || []), { canvas: "canvas" }];
    return config;
  },

  // 实验性功能
  experimental: {
    // 服务端组件外部包
    serverComponentsExternalPackages: [
      "neo4j-driver",
      "@qdrant/js-client-rest",
      "bullmq",
      "ioredis",
      "pdf-parse",
      "mammoth",
    ],
  },
};

export default nextConfig;
