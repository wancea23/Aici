// Phone photos are often 5 to 15 MB, while the host takes requests of at most 4.5 MB.
// So the browser draws the photo smaller first. A canvas keeps only the pixels, which
// also leaves the GPS position and the rest of the EXIF on the phone. 1600 px is what the
// server keeps anyway (cleanPhoto in image.ts), so a bigger upload would only be thrown away:
// this one is about 40% smaller than at 2048 px and reaches the server sooner.
const MAX_SIDE = 1600;

export const unreadablePhoto = "Nu putem citi poza asta. Alege una JPG sau PNG, sau fă una nouă.";

export async function shrinkPhoto(file: File): Promise<Blob> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    // An empty file, a format like HEIC, or not a photo at all. The server only takes JPEG, PNG and
    // WEBP, which every browser can read, so it would refuse this one too.
    throw new Error(unreadablePhoto);
  }

  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
  return blob ?? file;
}
