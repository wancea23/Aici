import { availableParallelism } from "node:os";
import sharp, { type Metadata } from "sharp";
import { buildFaceOverlays, detectFacesRaw } from "@/features/photos/face-blur";
import { buildPlateOverlays, detectPlatesRaw } from "@/features/photos/plate-blur";
import type { RawImage } from "@/features/photos/ort";
import { createQueue } from "@/features/photos/queue";

const allowed = new Set(["jpeg", "png", "webp"]);

// Thrown when the file can't be used as a photo. Every other error is the server's problem, like a
// blur model that doesn't load, and must not be blamed on the photo.
export class InvalidPhoto extends Error {}

const jpegMagic = [0xff, 0xd8, 0xff];
const pngMagic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Each real image format starts with a fixed sequence of bytes. Checking those cheaply,
// before the file ever reaches sharp, rejects obviously fake or malformed uploads without
// handing untrusted bytes to a heavier, more complex decoder.
export function looksLikeImage(buf: Buffer): boolean {
  if (buf.length >= jpegMagic.length && jpegMagic.every((byte, i) => buf[i] === byte)) return true;
  if (buf.length >= pngMagic.length && pngMagic.every((byte, i) => buf[i] === byte)) return true;
  // WEBP: "RIFF", 4 bytes of chunk size, then "WEBP".
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    return true;
  }
  return false;
}

// The file limit alone doesn't protect the memory: a 16000 x 16000 picture of one colour is a
// 1 MB file and took 360 MB to open. 65 megapixels covers phone cameras, and the browser shrinks
// photos to 1600 px before sending anyway.
const MAX_PIXELS = 65_000_000;

// Pixels are not the whole story: with 16 bits per colour, a fourth channel or interlacing the
// same 65 megapixels need up to five times the memory. A 754 KB file took 985 MB. A plain
// 65 megapixel photo opens to 195 MB, so this still lets every phone camera through.
const MAX_DECODED_BYTES = 200_000_000;

type Shape = Pick<Metadata, "width" | "height" | "channels" | "depth" | "isProgressive">;

// About how much memory the opened picture needs, worked out from the header alone.
export function decodedBytes({ width, height, channels, depth, isProgressive }: Shape): number {
  const bytesPerColour = depth === "uchar" || depth === "char" ? 1 : depth === "ushort" || depth === "short" ? 2 : 8;
  // Interlaced and progressive files are read in several passes, kept in memory until the last one.
  const passes = isProgressive ? 2 : 1;
  return width * height * channels * bytesPerColour * passes;
}

// Each photo being cleaned holds its opened picture in memory, so only a few are worked on at the
// same time. The others wait: a photo takes well under a second.
const inLine = createQueue(Math.min(2, availableParallelism()), 20);

// Re encodes the photo into a fresh webp, blurring any faces and license plates found in it
// along the way. This also applies the orientation flag to the pixels and drops EXIF, GPS and
// anything else hidden in the original file.
export function cleanPhoto(input: Buffer): Promise<Buffer> {
  return inLine(() => clean(input));
}

// Decode, orient, and cap to 1600px ONCE into a raw RGB buffer shared by both detectors and
// the final composite pass — avoiding dozens of intermediate JPEG/PNG encode-decode round trips.
async function open(input: Buffer): Promise<RawImage> {
  const image = sharp(input, { failOn: "error", limitInputPixels: MAX_PIXELS });
  const meta = await image.metadata();

  if (!meta.format || !allowed.has(meta.format)) {
    throw new Error("unsupported image");
  }
  if (decodedBytes(meta) > MAX_DECODED_BYTES) {
    throw new Error("the picture needs too much memory");
  }

  const { data, info } = await image
    .rotate()
    .resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  return { data, width: info.width, height: info.height };
}

async function clean(input: Buffer): Promise<Buffer> {
  const raw = await open(input).catch((err) => {
    throw new InvalidPhoto("the file can't be opened as a photo", { cause: err });
  });

  // Face and plate detection both read the same raw pixels without mutating them, so they run
  // concurrently on ONNX Runtime's native thread pool.
  // If one fails, the other is still waited for, so the next photo doesn't start beside it.
  const [faces, plates] = await Promise.allSettled([detectFacesRaw(raw), detectPlatesRaw(raw)]);
  if (faces.status === "rejected") throw faces.reason;
  if (plates.status === "rejected") throw plates.reason;

  const [faceOverlays, plateOverlays] = await Promise.all([
    buildFaceOverlays(raw, faces.value),
    buildPlateOverlays(raw, plates.value),
  ]);
  const overlays = [...faceOverlays, ...plateOverlays];

  let out = sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: 3 } });
  if (overlays.length > 0) {
    out = out.composite(overlays).removeAlpha();
  }
  return out.webp({ quality: 75 }).toBuffer();
}
