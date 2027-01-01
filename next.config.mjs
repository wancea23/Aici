import { readFileSync } from "node:fs";

/** @type {import('next').NextConfig} */
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(self), geolocation=(self), microphone=()" },
  // Browsers only honour this over HTTPS, so it does nothing on localhost.
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
];

// The photos and the descriptions are shown before anyone read them. In a search engine they would
// stay to be found after the report is rejected, so ask for no listing and no saved copy. Both come
// from /api, also on the map, and the /map page itself holds only pins, so that one may be listed.
// This has to be a header, not a robots.txt rule: an address that may not be opened can still be
// listed, and photos and JSON have no place for a meta tag.
const notInSearch = [{ key: "X-Robots-Tag", value: "noindex, noarchive" }];

// The pages used to have Romanian URLs. Links in emails already sent still point there.
const oldPaths = [
  ["/conectare", "/sign-in"],
  ["/inregistrare", "/sign-up"],
  ["/verificare", "/verify-email"],
  ["/profil", "/profile"],
  ["/harta", "/map"],
  ["/panou", "/dashboard"],
  ["/invitatie", "/invite"],
  ["/resetare", "/reset-password"],
  ["/cont/parola", "/account/password"],
  ["/cont", "/account"],
];

// onnxruntime-node ships native binaries for Linux, macOS and Windows (x64 + arm64) in one
// package (~290 MB total). Next's file tracer sees onnxruntime_binding.node via require(), but
// misses the sibling shared library (libonnxruntime.so.1 / onnxruntime.dll) that the OS loader
// opens dynamically. Include the current platform's CPU library explicitly and exclude all other
// platforms so the Vercel (linux/x64) /api/reports bundle stays ~57 MB (well under 250 MB).
const ortPlatformDirs = ["darwin/arm64", "linux/arm64", "linux/x64", "win32/arm64", "win32/x64"];
const currentOrtDir = `${process.platform}/${process.arch}`;
const ortIncludes = [
  `./node_modules/onnxruntime-node/bin/napi-v*/${currentOrtDir}/onnxruntime_binding.node`,
  `./node_modules/onnxruntime-node/bin/napi-v*/${currentOrtDir}/libonnxruntime.so*`,
  `./node_modules/onnxruntime-node/bin/napi-v*/${currentOrtDir}/libonnxruntime*.dylib`,
  `./node_modules/onnxruntime-node/bin/napi-v*/${currentOrtDir}/onnxruntime.dll`,
];
const ortExcludes = [
  ...ortPlatformDirs
    .filter((dir) => dir !== currentOrtDir)
    .map((dir) => `./node_modules/onnxruntime-node/bin/napi-v*/${dir}/**`),
  // DirectML / DXC shaders and CUDA/TensorRT providers are GPU-only; we run CPU-only.
  "./node_modules/onnxruntime-node/bin/napi-v*/win32/*/DirectML.dll",
  "./node_modules/onnxruntime-node/bin/napi-v*/win32/*/dxcompiler.dll",
  "./node_modules/onnxruntime-node/bin/napi-v*/win32/*/dxil.dll",
  "./node_modules/onnxruntime-node/bin/napi-v*/linux/*/libonnxruntime_providers_*.so*",
];

const nextConfig = {
  // Part of the address of ALTCHA's worker file, see src/app/altcha.
  env: { ALTCHA_VERSION: JSON.parse(readFileSync("node_modules/altcha/package.json", "utf8")).version },
  // No "X-Powered-By: Next.js" on every response, it only tells an attacker what to look up.
  poweredByHeader: false,
  // No image optimizer, the app shows photos with a plain <img>. Left on, /_next/image kept a
  // public copy of a report's photo for hours after the report was rejected.
  images: { unoptimized: true, localPatterns: [] },
  // Load native N-API ONNX Runtime addon directly from node_modules instead of bundling it.
  serverExternalPackages: ["onnxruntime-node"],
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      { source: "/api/:path*", headers: notInSearch },
    ];
  },
  async redirects() {
    return oldPaths.map(([source, destination]) => ({ source, destination, permanent: true }));
  },
  outputFileTracingIncludes: {
    // With "/route" at the end, or the routes below it (nearby, status) would carry the files too.
    "/api/reports/route": ortIncludes,
  },
  outputFileTracingExcludes: {
    "*": ortExcludes,
  },
};

export default nextConfig;
