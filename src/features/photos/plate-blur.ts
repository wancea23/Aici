import "server-only";
import path from "node:path";
import * as ort from "onnxruntime-node";
import sharp, { type OverlayOptions } from "sharp";
import { createOnnxSession, decodeRaw, type RawImage } from "@/features/photos/ort";
import { buildTiles, mergeOverlapping, type Box } from "@/features/photos/tiles";

// A YOLOv9-tiny model trained specifically for license plates (MIT licensed, from
// github.com/ankandrew/open-image-models), bundled on disk so it keeps working offline and
// doesn't depend on external hosting. Runs natively via onnxruntime-node (C++ CPU backend).
const MODEL_PATH = path.join(process.cwd(), "public", "models", "plates", "plate-detector.onnx");

const IMG_SIZE = 640;
const PLANE = IMG_SIZE * IMG_SIZE;
const SCORE_THRESHOLD = 0.5;

let sessionPromise: Promise<ort.InferenceSession> | null = null;

function loadModel(): Promise<ort.InferenceSession> {
  // A failed load is forgotten, so the next photo tries again instead of failing until a restart.
  sessionPromise ??= createOnnxSession(MODEL_PATH).catch((err) => {
    sessionPromise = null;
    throw err;
  });
  return sessionPromise;
}

type LetterboxGeom = { ratio: number; dw: number; dh: number };

// Extracts `region` directly from the decoded RGB buffer, resizes onto a square IMG_SIZE canvas
// with mid-gray letterbox padding (matching open-image-models yolo_v9/preprocess.py), and writes
// CHW float32 [0, 1] pixels into the caller's reused buffer to avoid allocating ~5 MB per tile.
async function letterboxInto(raw: RawImage, region: Box, chw: Float32Array): Promise<LetterboxGeom> {
  const ratio = Math.min(IMG_SIZE / region.height, IMG_SIZE / region.width);
  const newWidth = Math.max(1, Math.round(region.width * ratio));
  const newHeight = Math.max(1, Math.round(region.height * ratio));
  const dw = Math.round((IMG_SIZE - newWidth) / 2 - 0.1);
  const dh = Math.round((IMG_SIZE - newHeight) / 2 - 0.1);

  const { data } = await sharp(raw.data, {
    raw: { width: raw.width, height: raw.height, channels: 3 },
  })
    .extract(region)
    .resize(newWidth, newHeight, { fit: "fill" })
    .extend({
      top: dh,
      bottom: IMG_SIZE - newHeight - dh,
      left: dw,
      right: IMG_SIZE - newWidth - dw,
      background: { r: 114, g: 114, b: 114 },
    })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const inv = 1 / 255;
  for (let i = 0; i < PLANE; i++) {
    const p = i * 3;
    chw[i] = data[p] * inv;
    chw[PLANE + i] = data[p + 1] * inv;
    chw[2 * PLANE + i] = data[p + 2] * inv;
  }
  return { ratio, dw, dh };
}

async function detectInRegion(
  session: ort.InferenceSession,
  raw: RawImage,
  region: Box,
  chw: Float32Array
): Promise<Box[]> {
  const { ratio, dw, dh } = await letterboxInto(raw, region, chw);
  const tensor = new ort.Tensor("float32", chw, [1, 3, IMG_SIZE, IMG_SIZE]);

  const output = await session.run({ [session.inputNames[0]]: tensor });
  const predictions = output[session.outputNames[0]];
  const rows = predictions.dims[0] as number;
  const cols = predictions.dims[1] as number;
  const values = predictions.data as Float32Array;

  const boxes: Box[] = [];
  for (let i = 0; i < rows; i++) {
    const base = i * cols;
    // Columns are [batch index, x1, y1, x2, y2, class id, score] — see postprocess.py in the
    // reference implementation. Coordinates are pixels in the letterboxed IMG_SIZE square.
    const score = values[base + 6];
    if (score < SCORE_THRESHOLD) continue;

    const x1 = (values[base + 1] - dw) / ratio;
    const y1 = (values[base + 2] - dh) / ratio;
    const x2 = (values[base + 3] - dw) / ratio;
    const y2 = (values[base + 4] - dh) / ratio;

    const left = Math.max(0, Math.round(x1)) + region.left;
    const top = Math.max(0, Math.round(y1)) + region.top;
    const right = Math.min(region.width, Math.round(x2)) + region.left;
    const bottom = Math.min(region.height, Math.round(y2)) + region.top;
    const width = right - left;
    const height = bottom - top;
    if (width > 0 && height > 0) boxes.push({ left, top, width, height });
  }
  return boxes;
}

// Fast path taking an already-decoded RGB buffer (used by cleanPhoto to avoid redundant decodes).
export async function detectPlatesRaw(raw: RawImage): Promise<Box[]> {
  if (raw.width <= 0 || raw.height <= 0) return [];
  const session = await loadModel();
  const tiles = buildTiles(raw.width, raw.height);
  const chw = new Float32Array(3 * PLANE);
  const all: Box[] = [];
  for (const tile of tiles) {
    const found = await detectInRegion(session, raw, tile, chw);
    for (const box of found) all.push(box);
  }
  return mergeOverlapping(all);
}

// Pixel positions of any detected plates, already clamped to the image bounds. Kept separate
// from applyPlateBlur below so the actual blurring can be tested without needing the model at all.
export async function detectPlates(input: Buffer): Promise<Box[]> {
  const raw = await decodeRaw(input);
  return detectPlatesRaw(raw);
}

const MIN_BLUR_SIGMA = 10;
// A little bigger than the detected box: the model's box tends to hug the plate's printed
// characters tightly, right up to its edge or frame, and a report photo is rarely dead-on
// square to the plate — a small margin keeps a blurred-but-still-legible sliver from surviving
// at an angled edge.
const PAD_FACTOR = 0.15;

// Builds raw RGB blurred rectangle overlays directly from the decoded image buffer.
export async function buildPlateOverlays(raw: RawImage, boxes: Box[]): Promise<OverlayOptions[]> {
  return Promise.all(
    boxes.map(async (box) => {
      const padX = Math.round(box.width * PAD_FACTOR);
      const padY = Math.round(box.height * PAD_FACTOR);
      const left = Math.max(0, box.left - padX);
      const top = Math.max(0, box.top - padY);
      const right = Math.min(raw.width, box.left + box.width + padX);
      const bottom = Math.min(raw.height, box.top + box.height + padY);
      const padded: Box = { left, top, width: right - left, height: bottom - top };

      const sigma = Math.max(MIN_BLUR_SIGMA, Math.max(padded.width, padded.height) / 3);
      const blurred = await sharp(raw.data, {
        raw: { width: raw.width, height: raw.height, channels: 3 },
      })
        .extract(padded)
        .blur(sigma)
        .raw()
        .toBuffer({ resolveWithObject: true });

      return {
        input: blurred.data,
        raw: { width: blurred.info.width, height: blurred.info.height, channels: 3 as const },
        left: padded.left,
        top: padded.top,
      };
    })
  );
}

// Blurs each given region of the image — a plain rectangle, unlike the face oval, since a
// plate already is one. Pure image editing, no detection — the regions can come from
// detectPlates, or from a test that doesn't want to run the model.
export async function applyPlateBlur(input: Buffer, boxes: Box[]): Promise<Buffer> {
  if (boxes.length === 0) return input;
  const raw = await decodeRaw(input);
  const overlays = await buildPlateOverlays(raw, boxes);
  return sharp(input).composite(overlays).removeAlpha().toBuffer();
}

// Finds plates and blurs each one. Returns the input unchanged if none are found — most
// reports (a pothole, a broken light) have no vehicle in them at all.
export async function blurPlates(input: Buffer): Promise<Buffer> {
  const boxes = await detectPlates(input);
  return applyPlateBlur(input, boxes);
}
