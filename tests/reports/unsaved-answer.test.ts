import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { dropSaved, dropUnsavedOfOthers, emptyAnswer, keepUnsaved, readUnsaved } from "../../src/features/reports/unsaved-answer";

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
  keepUnsaved("ana", "r1", draft);
  assert.deepEqual(readUnsaved("ana", "r1"), draft);
  assert.deepEqual(readUnsaved("ana", "r2"), emptyAnswer);
  assert.deepEqual(readUnsaved("ion", "r1"), emptyAnswer);
});

test("nothing stays in the tab after the save, and nothing of whoever used it before", () => {
  keepUnsaved("ana", "r1", { note: "text" });
  keepUnsaved("ana", "r1", emptyAnswer);
  assert.deepEqual(Object.keys(sessionStorage), []);

  keepUnsaved("ana", "r1", { note: "al Anei" });
  keepUnsaved("ion", "r1", { note: "al lui Ion" });
  sessionStorage.setItem("altceva", "1");
  dropUnsavedOfOthers("ion");
  assert.deepEqual(readUnsaved("ana", "r1"), emptyAnswer);
  assert.equal(readUnsaved("ion", "r1").note, "al lui Ion");
  assert.equal(sessionStorage.getItem("altceva"), "1");
});

test("a save that ends late removes only the text it sent", () => {
  keepUnsaved("ana", "r1", { note: "Prima parte", saveId: "save-1" });
  // the card was opened again and more was typed before the save ended
  keepUnsaved("ana", "r1", { note: "Prima parte și încă ceva" });
  dropSaved("ana", "r1", "save-1");
  assert.equal(readUnsaved("ana", "r1").note, "Prima parte și încă ceva");

  keepUnsaved("ana", "r1", { note: "Tot", saveId: "save-2" });
  dropSaved("ana", "r1", "save-2");
  assert.deepEqual(readUnsaved("ana", "r1"), emptyAnswer);
});

test("a browser that blocks storage still opens the form", () => {
  Object.defineProperty(globalThis, "sessionStorage", {
    get() {
      throw new Error("blocked");
    },
    configurable: true,
  });
  keepUnsaved("ana", "r1", { note: "text" });
  dropUnsavedOfOthers("ana");
  assert.deepEqual(readUnsaved("ana", "r1"), emptyAnswer);
});
