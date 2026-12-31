// What an operator typed under a report and hasn't saved yet. It stays in this browser tab, so another
// card, a filter, a refresh or a session that ran out doesn't lose it. The key has the operator's id:
// if someone else signs in on the same tab, they don't get it.
export type Draft = {
  note: string;
  // the status picked in the form and the one the report had then
  picked?: { status: string; seen: string };
  // sent with the save, so the server recognises the same save when it comes twice
  saveId?: string;
};

export const emptyDraft: Draft = { note: "" };

const PREFIX = "aici-draft:";
const keyOf = (staffId: string, reportId: string) => `${PREFIX}${staffId}:${reportId}`;

export function readDraft(staffId: string, reportId: string): Draft {
  try {
    const stored = sessionStorage.getItem(keyOf(staffId, reportId));
    return stored ? JSON.parse(stored) : emptyDraft;
  } catch {
    return emptyDraft;
  }
}

export function keepDraft(staffId: string, reportId: string, draft: Draft) {
  try {
    if (draft.note === "" && !draft.picked) sessionStorage.removeItem(keyOf(staffId, reportId));
    else sessionStorage.setItem(keyOf(staffId, reportId), JSON.stringify(draft));
  } catch {
    // Blocked or full storage: the text is still in the form, it just won't survive leaving it.
  }
}

// Someone else's session ran out on this tab and nobody pressed "Ieși".
export function dropDraftsOfOthers(staffId: string) {
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith(PREFIX) && !key.startsWith(keyOf(staffId, ""))) sessionStorage.removeItem(key);
    }
  } catch {
    // nothing was stored either
  }
}
