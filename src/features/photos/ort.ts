import "server-only";
import os from "node:os";
import * as ort from "onnxruntime-node";
import sharp from "sharp";

// Decoded, alpha-free RGB pixel buffer shared across detectors and blur passes so an uploaded
// photo is decoded once instead of once per detection tile and compositing stage.
export type RawImage = {
  data: Buffer;
  width: number;
  height: number;
};

export async function decodeRaw(input: Buffer): Promise<RawImage> {
  const { data, info } = await sharp(input)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

// Native C++ ONNX Runtime session tuned for CPU inference across both serverless functions
// (1–2 vCPUs) and multi-core servers (capped at 4 threads where scaling levels off on these
// compact models, leaving headroom for concurrent requests).
export function createOnnxSession(modelPath: string): Promise<ort.InferenceSession> {
  const cpus = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  const intraOpNumThreads = Math.min(4, Math.max(1, cpus));
  return ort.InferenceSession.create(modelPath, {
    executionProviders: ["cpu"],
    intraOpNumThreads,
    interOpNumThreads: 1,
    graphOptimizationLevel: "all",
  });
}
