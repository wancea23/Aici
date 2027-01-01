export type ApiData = {
  error?: string;
  next?: string;
  challenge?: boolean;
  link?: string;
  [key: string]: unknown;
};

export type ApiResult = { ok: boolean; status: number; data: ApiData };

export const noConnection = "Nu am putut contacta serverul. Verifică conexiunea.";

// Without a limit, a network that hangs would leave the button on "Se verifică..." forever.
const GIVE_UP_MS = 20_000;

// What to show for an answer that isn't OK. The host's own error pages (413, 502, 504) are not our
// JSON, so they come here without a text of ours.
export function errorText(status: number, data: ApiData): string {
  if (typeof data.error === "string") return data.error;
  if (status === 413) return "Poza e prea mare. Alege una mai mică.";
  if (status >= 500) return "Serverul nu răspunde acum. Încearcă din nou peste câteva minute.";
  return "A apărut o eroare. Încearcă din nou.";
}

// giveUpMs is for the whole answer, so a request that carries a photo needs more than the others.
export async function send(url: string, init: RequestInit, giveUpMs: number): Promise<ApiResult> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(giveUpMs) });
    const data = (await res.json().catch(() => ({}))) as ApiData;
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: noConnection } };
  }
}

export function sendJson(url: string, body?: unknown, method = "POST"): Promise<ApiResult> {
  const init = {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  return send(url, init, GIVE_UP_MS);
}
