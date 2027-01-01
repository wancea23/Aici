import { send } from "@/ui/api";

// The photo has about 500 KB, which takes a minute and a half on a weak network (50 kbit/s), so a
// report gets three minutes.
export const SEND_MS = 180_000;

// One report, as it was on the screen when send was pressed.
export type Attempt = {
  content: unknown[];
  // A secret made for this report and sent with it. If the answer gets lost, the second try carries
  // the same one and the server knows that it already saved the report.
  key?: string;
  sent: boolean;
  // a try ended without a clear answer, so nobody knows if the report was saved
  lost: boolean;
};

// The same content keeps its attempt, any edit makes a new report with a new key.
export function attemptFor(content: unknown[], last: Attempt | null): Attempt {
  if (last && content.every((value, i) => value === last.content[i])) return last;
  // randomUUID is missing on plain http, like a phone that opens the dev server by its address
  return { content, key: crypto.randomUUID?.(), sent: false, lost: false };
}

export async function sendReport(report: Attempt, body: FormData, withoutAccount: boolean) {
  if (report.key) body.set("key", report.key);
  report.sent = true;
  const res = await send(`/api/reports${withoutAccount ? "?anonymous=1" : ""}`, { method: "POST", body }, SEND_MS);
  // Only an error text of our own server says for sure that nothing was saved.
  if (!res.data.id && (res.status === 0 || typeof res.data.error !== "string")) report.lost = true;
  return res;
}
