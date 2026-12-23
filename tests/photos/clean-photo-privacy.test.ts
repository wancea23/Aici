import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { cleanPhoto } from "../../src/features/photos/image";

// Drawn, so no real person or car is in the repository, and only from shapes: fonts differ
// between machines. Both detectors find them with a clear score.
const FACE = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="480">
  <rect width="480" height="480" fill="#9fb3c0"/><rect x="200" y="300" width="80" height="90" fill="#c08c68"/>
  <path d="M100 480Q110 370 240 370T380 480Z" fill="#345"/><ellipse cx="240" cy="215" rx="92" ry="120" fill="#e0b08e"/>
  <path d="M145 200Q140 85 240 80T335 200Q325 140 300 130Q240 150 180 130Q155 145 145 200Z" fill="#3a2618"/>
  <path d="M178 184Q200 170 222 184M258 184Q280 170 302 184" stroke="#3a2618" stroke-width="7" fill="none"/>
  <ellipse cx="200" cy="205" rx="17" ry="9" fill="#fff"/><ellipse cx="280" cy="205" rx="17" ry="9" fill="#fff"/>
  <circle cx="200" cy="205" r="8" fill="#2b1a10"/><circle cx="280" cy="205" r="8" fill="#2b1a10"/>
  <path d="M240 205Q232 240 224 254Q240 264 256 254Q248 240 240 205" fill="#c88f6c"/>
  <path d="M226 256Q240 266 254 256" stroke="#8a563c" stroke-width="4" fill="none"/>
  <path d="M205 286Q240 276 275 286Q240 312 205 286Z" fill="#a8483f"/></svg>`;

const signs = Array.from({ length: 7 }, (_, i) => {
  const x = 266 + i * 17.5 + (i > 2 ? 7 : 0);
  return `<path d="M${x} 307V329M${x} 307H${x + 10}V318H${x}M${x + 5} 318L${x + 10} 329" fill="none" stroke="#111" stroke-width="3"/>`;
}).join("");
const PLATE = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480">
  <rect width="640" height="480" fill="#8a8f94"/><rect y="330" width="640" height="150" fill="#4a4a4c"/>
  <rect x="120" y="150" width="400" height="230" rx="30" fill="#7a1f1f"/><rect x="170" y="160" width="300" height="80" rx="12" fill="#223"/>
  <circle cx="165" cy="290" r="24" fill="#f4e9b0"/><circle cx="475" cy="290" r="24" fill="#f4e9b0"/>
  <rect x="140" y="370" width="60" height="50" fill="#111"/><rect x="440" y="370" width="60" height="50" fill="#111"/>
  <rect x="240" y="300" width="160" height="36" rx="3" fill="#fff" stroke="#111" stroke-width="2"/>
  <rect x="241" y="301" width="14" height="34" fill="#1b3f9c"/>${signs}</svg>`;

type Area = { left: number; top: number; width: number; height: number };

// How much detail an area has: the average difference between neighbouring pixels.
async function detail(image: Buffer, area: Area) {
  const { data, info } = await sharp(image).extract(area).greyscale().raw().toBuffer({ resolveWithObject: true });
  let sum = 0;
  for (let y = 0; y < info.height; y++) {
    for (let x = 1; x < info.width; x++) sum += Math.abs(data[y * info.width + x] - data[y * info.width + x - 1]);
  }
  return sum / (info.height * (info.width - 1));
}

for (const { what, svg, area } of [
  { what: "a face", svg: FACE, area: { left: 175, top: 170, width: 130, height: 130 } },
  { what: "a license plate", svg: PLATE, area: { left: 260, top: 304, width: 130, height: 28 } },
]) {
  test(`the photo that gets stored has ${what} blurred out`, async () => {
    const photo = await sharp(Buffer.from(svg)).jpeg({ quality: 95 }).toBuffer();
    const before = await detail(photo, area);
    const after = await detail(await cleanPhoto(photo), area);
    assert.ok(before > 2, `the drawing must have detail to lose, has ${before.toFixed(2)}`);
    assert.ok(after < before * 0.35, `${what} is still readable: ${before.toFixed(2)} -> ${after.toFixed(2)}`);
  });
}
