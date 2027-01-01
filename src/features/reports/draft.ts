import type { Category } from "@/features/reports/validation";

// What was filled in on the report form, kept until the report is sent, so a reload or a look at
// the map doesn't lose it. sessionStorage belongs to this tab and is gone when the tab closes.
// The photo stays out: it is big, and it can show people.
export type Draft = {
  category: Category;
  description: string;
  // Only a pin set by hand. The phone's own position is read again together with the photo.
  pin: { lat: number; lng: number } | null;
};

const KEY = "aici-report-draft";

// After this long it is probably another problem, or another person at the same computer.
const KEEP_MS = 30 * 60 * 1000;

// account is the id of the signed-in citizen, null without an account.
export function saveDraft(draft: Draft, account: string | null) {
  try {
    // The first account stays. The session can run out, or somebody else can sign in, while the text
    // is still on the screen, and that doesn't make it theirs.
    const owner = JSON.parse(sessionStorage.getItem(KEY) ?? "null")?.account ?? account;
    sessionStorage.setItem(KEY, JSON.stringify({ ...draft, account: owner, savedAt: Date.now() }));
  } catch {
    // blocked storage: the form works the same, a reload just empties it
  }
}

export function readDraft(account: string | null): Draft | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
    if (!saved) return null;
    // Written in an account, it is not shown after signing out or in somebody else's account.
    const notMine = saved.account !== null && saved.account !== account;
    if (notMine || Date.now() - saved.savedAt > KEEP_MS) {
      clearDraft();
      return null;
    }
    return saved;
  } catch {
    clearDraft(); // not readable, and saveDraft reads it too
    return null;
  }
}

export function clearDraft() {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // nothing was kept
  }
}
