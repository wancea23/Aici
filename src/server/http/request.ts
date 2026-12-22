export type ClientInfo = { ip: string | null; userAgent: string | null };

// Vercel and Caddy both throw away the x-forwarded-for a visitor sends and write the real address
// there. Without one of them in front anyone can invent it, so never expose `next start` itself.
// Used only for throttling and the audit log, never to grant anything.
export function clientInfo(req: Request): ClientInfo {
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const ip = forwarded || req.headers.get("x-real-ip") || null;
  const userAgent = req.headers.get("user-agent");
  return { ip: ip ? ip.slice(0, 64) : null, userAgent: userAgent ? userAgent.slice(0, 256) : null };
}

// What the limits per address count on. A home or phone on IPv6 owns a whole /64 network, 2^64
// addresses, so all of them count as one visitor. IPv4 stays as it is.
export function limitKey(req: Request): string {
  const { ip } = clientInfo(req);
  if (!ip) return "unknown";
  if (!ip.includes(":") || ip.includes(".")) return ip.replace(/^::ffff:/i, "");
  const [head, tail] = ip.toLowerCase().split("::");
  const start = head ? head.split(":") : [];
  const end = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - start.length - end.length);
  const groups = [...start, ...Array<string>(zeros).fill("0"), ...end];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
