// The pins of the public map come without their descriptions, so search engines never get them with
// the page. All of them are asked for once, when the first card opens. After a failure the next card
// asks again. Apart from popups.ts, so it can be asked for without loading the map.
let asked: Promise<Record<string, string>> | null = null;

export function loadDescriptions() {
  if (!asked) {
    asked = fetch("/api/reports/descriptions").then((res) => {
      if (!res.ok) throw new Error(`descriptions: ${res.status}`);
      return res.json();
    });
    asked.catch(() => (asked = null));
  }
  return asked;
}
