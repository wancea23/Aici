import "server-only";
import path from "node:path";
import * as ort from "onnxruntime-node";
import sharp, { type OutputInfo, type OverlayOptions } from "sharp";
import { createOnnxSession, decodeRaw, type RawImage } from "@/features/photos/ort";
import { mergeOverlapping, nms, type Box, type ScoredBox } from "@/features/photos/tiles";

// YuNet 2026may from OpenCV Zoo (MIT licensed, 224 KB, dynamic HxW input shape). Trained to
// detect faces between ~10x10 and ~300x300 px at native aspect ratio — dramatically sharper on
// distant, angled, and occluded street faces than 128x128 BlazeFace, without needing a 10-tile grid.
const MODEL_PATH = path.join(process.cwd(), "public", "models", "faces", "yunet.onnx");

const STRIDES = [8, 16, 32] as const;
const HI_MAX_SIDE = 960;
const LO_MAX_SIDE = 320;
const LO_TRIGGER_SIDE = 480;
const HI_SCORE_THRESHOLD = 0.6;
const LO_SCORE_THRESHOLD = 0.65;
const NMS_THRESHOLD = 0.3;
// YuNet's raw box hugs eyebrows-to-chin tightly. A slight outward margin keeps the feathered oval
// mask covering the whole face cleanly without spilling far over hair or background.
const PAD_FACTOR = 0.08;

let sessionPromise: Promise<ort.InferenceSession> | null = null;

function loadModel(): Promise<ort.InferenceSession> {
  // A failed load is forgotten, so the next photo tries again instead of failing until a restart.
  sessionPromise ??= createOnnxSession(MODEL_PATH).catch((err) => {
    sessionPromise = null;
    throw err;
  });
  return sessionPromise;
}

export type YuNetStrideOutput = {
  stride: number;
  cls: Float32Array;
  obj: Float32Array;
  bbox: Float32Array;
};

// Pure decoder matching OpenCV's FaceDetectorYNImpl::postProcess (modules/objdetect/src/face_detect.cpp).
// Kept pure so it can be unit-tested without loading the ONNX weights.
export function decodeYuNet(
  outputs: YuNetStrideOutput[],
  padW: number,
  padH: number,
  scale: number,
  imgWidth: number,
  imgHeight: number,
  scoreThreshold: number,
  padFactor = PAD_FACTOR
): ScoredBox[] {
  const boxes: ScoredBox[] = [];
  for (const { stride, cls, obj, bbox } of outputs) {
    const cols = padW / stride;
    const rows = padH / stride;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const cs = Math.min(1, Math.max(0, cls[idx]));
        const os = Math.min(1, Math.max(0, obj[idx]));
        const score = Math.sqrt(cs * os);
        if (score < scoreThreshold) continue;

        const base = idx * 4;
        const cx = ((c + bbox[base]) * stride) / scale;
        const cy = ((r + bbox[base + 1]) * stride) / scale;
        const bw = (Math.exp(bbox[base + 2]) * stride) / scale;
        const bh = (Math.exp(bbox[base + 3]) * stride) / scale;

        const padX = bw * padFactor;
        const padY = bh * padFactor;
        const left = Math.max(0, Math.round(cx - bw / 2 - padX));
        const top = Math.max(0, Math.round(cy - bh / 2 - padY));
        const right = Math.min(imgWidth, Math.round(cx + bw / 2 + padX));
        const bottom = Math.min(imgHeight, Math.round(cy + bh / 2 + padY));
        if (right > left && bottom > top) {
          boxes.push({ left, top, width: right - left, height: bottom - top, score });
        }
      }
    }
  }
  return boxes;
}

async function detectAtScale(
  session: ort.InferenceSession,
  raw: RawImage,
  maxSide: number,
  scoreThreshold: number
): Promise<ScoredBox[]> {
  const scale = Math.min(1, maxSide / Math.max(raw.width, raw.height));
  const rw = Math.max(1, Math.round(raw.width * scale));
  const rh = Math.max(1, Math.round(raw.height * scale));
  const padW = Math.ceil(rw / 32) * 32;
  const padH = Math.ceil(rh / 32) * 32;

  const { data } = await sharp(raw.data, {
    raw: { width: raw.width, height: raw.height, channels: 3 },
  })
    .resize(rw, rh, { fit: "fill" })
    .extend({
      top: 0,
      left: 0,
      right: padW - rw,
      bottom: padH - rh,
      background: { r: 0, g: 0, b: 0 },
    })
    .raw()
    .toBuffer({ resolveWithObject: true });

  // OpenCV blobFromImage feeds unnormalized BGR [0..255] in NCHW layout.
  const plane = padW * padH;
  const chw = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const p = i * 3;
    chw[i] = data[p + 2];
    chw[plane + i] = data[p + 1];
    chw[2 * plane + i] = data[p];
  }

  const tensor = new ort.Tensor("float32", chw, [1, 3, padH, padW]);
  const out = await session.run({ [session.inputNames[0]]: tensor });

  const strideOutputs: YuNetStrideOutput[] = STRIDES.map((stride) => ({
    stride,
    cls: out[`cls_${stride}`].data as Float32Array,
    obj: out[`obj_${stride}`].data as Float32Array,
    bbox: out[`bbox_${stride}`].data as Float32Array,
  }));

  return decodeYuNet(strideOutputs, padW, padH, scale, raw.width, raw.height, scoreThreshold);
}

// Fast path taking an already-decoded RGB buffer (used by cleanPhoto to avoid redundant decodes).
// High-res pass catches distant pedestrians down to ~18px; coarse pass catches close-up selfies
// larger than YuNet's 300px training ceiling.
export async function detectFacesRaw(raw: RawImage): Promise<Box[]> {
  if (raw.width <= 0 || raw.height <= 0) return [];
  const session = await loadModel();
  const hi = await detectAtScale(session, raw, HI_MAX_SIDE, HI_SCORE_THRESHOLD);
  const lo =
    Math.max(raw.width, raw.height) > LO_TRIGGER_SIDE
      ? await detectAtScale(session, raw, LO_MAX_SIDE, LO_SCORE_THRESHOLD)
      : [];
  return mergeOverlapping(nms([...hi, ...lo], NMS_THRESHOLD));
}

// Pixel positions of any detected faces, already clamped to the image bounds. Kept separate
// from applyBlur below so the actual blurring can be tested without needing the model at all.
export async function detectFaces(input: Buffer): Promise<Box[]> {
  const raw = await decodeRaw(input);
  return detectFacesRaw(raw);
}

const MIN_BLUR_SIGMA = 8;

// A soft-edged white ellipse filling most of width x height, on a transparent background.
// Composited over a blurred crop with the "dest-in" blend mode, it keeps only the oval part
// of that crop opaque — corners of the bounding box stay untouched, original pixels, instead
// of blurring the whole rectangle around a face that's actually oval, not square.
async function ellipseMaskRaw(width: number, height: number): Promise<{ data: Buffer; info: OutputInfo }> {
  const svg = `<svg width="${width}" height="${height}">
    <ellipse cx="${width / 2}" cy="${height / 2}" rx="${width * 0.46}" ry="${height * 0.46}" fill="white" />
  </svg>`;
  // Blurring the mask itself softens its edge, rather than relying on SVG filter support,
  // which varies across the library sharp renders SVG with.
  const feather = Math.max(2, Math.min(width, height) * 0.08);
  return sharp(Buffer.from(svg)).ensureAlpha().blur(feather).raw().toBuffer({ resolveWithObject: true });
}

// Builds raw RGBA oval-blurred overlays for compositing directly onto the image without
// intermediate PNG encode/decode overhead.
export async function buildFaceOverlays(raw: RawImage, boxes: Box[]): Promise<OverlayOptions[]> {
  return Promise.all(
    boxes.map(async (box) => {
      const sigma = Math.max(MIN_BLUR_SIGMA, Math.max(box.width, box.height) / 5);
      const [blurred, mask] = await Promise.all([
        sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: 3 } })
          .extract(box)
          .ensureAlpha()
          .blur(sigma)
          .raw()
          .toBuffer({ resolveWithObject: true }),
        ellipseMaskRaw(box.width, box.height),
      ]);
      const oval = await sharp(blurred.data, {
        raw: { width: blurred.info.width, height: blurred.info.height, channels: 4 },
      })
        .composite([
          {
            input: mask.data,
            raw: { width: mask.info.width, height: mask.info.height, channels: 4 },
            blend: "dest-in",
          },
        ])
        .raw()
        .toBuffer({ resolveWithObject: true });

      return {
        input: oval.data,
        raw: { width: oval.info.width, height: oval.info.height, channels: 4 as const },
        left: box.left,
        top: box.top,
      };
    })
  );
}

// Blurs each given region of the image, in the oval shape of a face rather than the
// rectangle it was detected in. Pure image editing, no detection — the regions can come
// from detectFaces, or from a test that doesn't want to run the model.
export async function applyBlur(input: Buffer, boxes: Box[]): Promise<Buffer> {
  if (boxes.length === 0) return input;
  const raw = await decodeRaw(input);
  const overlays = await buildFaceOverlays(raw, boxes);
  // composite() adds an alpha channel even when nothing involved had one — stripped back
  // off so the output has the same shape as the input, not a surprise side effect of blurring.
  return sharp(input).composite(overlays).removeAlpha().toBuffer();
}

// Finds faces and blurs each one. Returns the input unchanged if none are found — most
// reports (a pothole, a broken light) have no one in them at all.
export async function blurFaces(input: Buffer): Promise<Buffer> {
  const boxes = await detectFaces(input);
  return applyBlur(input, boxes);
}
