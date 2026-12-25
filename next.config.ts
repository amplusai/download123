import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["yt-dlp-exec", "ffmpeg-static", "@xenova/transformers", "@huggingface/transformers", "sharp"],
  // Only used when running locally (see src/lib/transcribe.ts); too big to deploy.
  ...(process.env.VERCEL && {
    outputFileTracingExcludes: { "/*": ["./node_modules/@huggingface/**/*"] },
  }),
};

export default nextConfig;
