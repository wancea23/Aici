import { test } from "node:test";
import assert from "node:assert/strict";
import { boardHref, countFor, PAGE_SIZE, pagesFor, readBoardView } from "../../src/features/reports/board";

const everything = { filter: null, page: 1 };

test("the panel's address and what it shows match both ways", () => {
  for (const view of [
    everything,
    { filter: null, page: 3 },
    { filter: "nou", page: 1 },
    { filter: "overdue", page: 2 },
  ] as const) {
    const params = Object.fromEntries(new URL(boardHref(view), "https://aici.test").searchParams);
    assert.deepEqual(readBoardView(params), view);
  }
  assert.equal(boardHref({ filter: null, page: 1 }), "/dashboard");
});

test("the code a citizen gets opens that one report, however it was pasted", () => {
  const one = { filter: null, page: 1, code: "72d91f04" };
  for (const code of ["72d91f04", " 72D91F04 ", "#72d91f04"]) {
    assert.deepEqual(readBoardView({ code, status: "nou", page: "3" }), one, code);
  }
  assert.equal(boardHref(one), "/dashboard?code=72d91f04");
  for (const code of ["", "72d91f0", "72d91f04a", "72d91f0g", "' or 1=1", "72d91f04\n#"]) {
    assert.deepEqual(readBoardView({ code }), everything, code);
  }
});

test("anything odd typed in the address shows the first page of everything", () => {
  assert.deepEqual(readBoardView({}), everything);
  for (const status of ["", "altceva", "NOU", "nou' or 1=1", "constructor"]) {
    assert.deepEqual(readBoardView({ status }), everything, status);
  }
  for (const page of ["0", "-1", "1.5", "2e3", " 2", "abc", "9999999", "Infinity"]) {
    assert.deepEqual(readBoardView({ page }), everything, page);
  }
  // ?status=nou&status=respins&page=2&page=3
  assert.deepEqual(readBoardView({ status: ["nou", "respins"], page: ["2", "3"] }), everything);
});

test("overdue reports are not counted twice in the total", () => {
  const totals = { nou: 7, in_lucru: 5, rezolvat: 3, respins: 1, overdue: 4 };
  assert.equal(countFor(null, totals), 16);
  assert.equal(countFor("nou", totals), 7);
  assert.equal(countFor("overdue", totals), 4);
});

test("a full page doesn't open an empty one after it", () => {
  assert.equal(pagesFor(0), 1);
  assert.equal(pagesFor(PAGE_SIZE), 1);
  assert.equal(pagesFor(PAGE_SIZE + 1), 2);
});
