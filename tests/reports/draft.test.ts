import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { clearDraft, readDraft, saveDraft, type Draft } from "../../src/features/reports/draft";

// sessionStorage as the browser has it, one string per key
const store = new Map<string, string>();
Object.defineProperty(globalThis, "sessionStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  },
});

const draft: Draft = { category: "gunoi", description: "saci lângă școală", pin: { lat: 47.01, lng: 28.86 } };
const MINUTE = 60 * 1000;

beforeEach(() => {
  store.clear();
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
});

const kept = (account: string | null) => {
  const { category, description, pin } = readDraft(account) ?? {};
  return { category, description, pin };
};

test("a draft comes back in the same tab until it is cleared", () => {
  assert.equal(readDraft(null), null);
  saveDraft(draft, null);
  assert.deepEqual(kept(null), draft);
  clearDraft();
  assert.equal(readDraft(null), null);
});

test("after 30 minutes the draft and its pin are thrown away", () => {
  saveDraft(draft, null);
  mock.timers.tick(30 * MINUTE);
  assert.deepEqual(kept(null), draft);
  mock.timers.tick(1);
  assert.equal(readDraft(null), null);
  assert.equal(store.size, 0, "deleted, not only hidden");
});

test("a draft written in an account is only shown in that account", () => {
  saveDraft(draft, "ana");
  assert.deepEqual(kept("ana"), draft);
  assert.equal(readDraft(null), null, "after signing out");
  assert.equal(store.size, 0);

  saveDraft(draft, "ana");
  assert.equal(readDraft("ion"), null, "in somebody else's account");

  saveDraft(draft, null);
  assert.deepEqual(kept("ana"), draft, "written before signing in, it stays");
});

test("a draft stays with the account it was written in, also when it is saved again without it", () => {
  // Ana's session runs out while her text is on the screen, or Ion signs in meanwhile
  for (const later of [null, "ion"]) {
    saveDraft(draft, "ana");
    saveDraft({ ...draft, description: "încă un rând" }, later);
    assert.equal(kept("ana").description, "încă un rând", "she gets it back after signing in again");
    assert.equal(readDraft(later), null, "nobody else does");
    assert.equal(store.size, 0);
  }

  saveDraft(draft, null);
  saveDraft(draft, "ana");
  assert.equal(readDraft(null), null, "written before signing in, it belongs to the account from then on");

  saveDraft(draft, "ana");
  clearDraft();
  saveDraft(draft, "ion");
  assert.deepEqual(kept("ion"), draft, "a new text has a new owner");
});

test("a broken or blocked storage never breaks the form", () => {
  store.set("aici-report-draft", "{not json");
  assert.equal(readDraft(null), null);
  saveDraft(draft, null);
  assert.deepEqual(kept(null), draft, "the next text is kept again");
  mock.method(sessionStorage, "setItem", () => {
    throw new Error("QuotaExceededError");
  });
  mock.method(sessionStorage, "getItem", () => {
    throw new Error("SecurityError");
  });
  saveDraft(draft, null);
  assert.equal(readDraft(null), null);
  mock.restoreAll();
});
