import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { dropDraftsOfOthers, emptyDraft, keepDraft, readDraft } from "../../src/features/reports/drafts";

// The browser's storage: every stored key is also a property of the object.
class Storage {
  [key: string]: unknown;
  getItem(key: string) {
    return Object.hasOwn(this, key) ? this[key] : null;
  }
  setItem(key: string, value: string) {
    this[key] = value;
  }
  removeItem(key: string) {
    delete this[key];
  }
}

const use = (value: unknown) => Object.defineProperty(globalThis, "sessionStorage", { value, configurable: true });

beforeEach(() => use(new Storage()));
afterEach(() => use(undefined));

test("an unsaved text waits for its operator and its report", () => {
  const draft = { note: "Echipa vine marți", picked: { status: "in_lucru", seen: "nou" }, saveId: "x" };
  keepDraft("ana", "r1", draft);
  assert.deepEqual(readDraft("ana", "r1"), draft);
  assert.deepEqual(readDraft("ana", "r2"), emptyDraft);
  assert.deepEqual(readDraft("ion", "r1"), emptyDraft);
});

test("nothing stays in the tab after the save, and nothing of whoever used it before", () => {
  keepDraft("ana", "r1", { note: "text" });
  keepDraft("ana", "r1", emptyDraft);
  assert.deepEqual(Object.keys(sessionStorage), []);

  keepDraft("ana", "r1", { note: "al Anei" });
  keepDraft("ion", "r1", { note: "al lui Ion" });
  sessionStorage.setItem("altceva", "1");
  dropDraftsOfOthers("ion");
  assert.deepEqual(readDraft("ana", "r1"), emptyDraft);
  assert.equal(readDraft("ion", "r1").note, "al lui Ion");
  assert.equal(sessionStorage.getItem("altceva"), "1");
});

test("a browser that blocks storage still opens the form", () => {
  Object.defineProperty(globalThis, "sessionStorage", {
    get() {
      throw new Error("blocked");
    },
    configurable: true,
  });
  keepDraft("ana", "r1", { note: "text" });
  dropDraftsOfOthers("ana");
  assert.deepEqual(readDraft("ana", "r1"), emptyDraft);
});
