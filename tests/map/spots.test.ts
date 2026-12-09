import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatBadgeCount,
  groupSpots,
  isSingleSpot,
  nextInSpot,
  spotSummary,
} from "../../src/features/map/spots";

const report = (
  id: string,
  lat: number,
  lng: number,
  status = "nou",
  category = "groapa"
) => ({ id, lat, lng, status, category });

test("reports on distinct points stay one-report spots in order", () => {
  const spots = groupSpots([
    report("a", 47.062, 28.868),
    report("b", 47.081, 28.172),
    report("c", 47.08, 28.173),
  ]);
  assert.deepEqual(
    spots.map((s) => s.reports.map((r) => r.id)),
    [["a"], ["b"], ["c"]]
  );
});

test("reports sharing the exact same point collapse into one spot, keeping order", () => {
  const spots = groupSpots([
    report("r1", 47.081, 28.172, "nou", "groapa"),
    report("other", 47.08, 28.173, "in_lucru", "iluminat"),
    report("r2", 47.081, 28.172, "in_lucru", "drum"),
    report("r3", 47.081, 28.172, "rezolvat", "gunoi"),
  ]);
  assert.equal(spots.length, 2);
  assert.deepEqual(
    spots[0].reports.map((r) => r.id),
    ["r1", "r2", "r3"]
  );
  assert.deepEqual(
    spots[1].reports.map((r) => r.id),
    ["other"]
  );
});

test("empty list gives no spots", () => {
  assert.deepEqual(groupSpots([]), []);
});

test("spotSummary picks the most urgent status first and the next distinct one as secondary", () => {
  const summary = spotSummary([
    report("1", 47, 28, "rezolvat", "groapa"),
    report("2", 47, 28, "rezolvat", "groapa"),
    report("3", 47, 28, "in_lucru", "iluminat"),
    report("4", 47, 28, "nou", "gunoi"),
    report("5", 47, 28, "respins", "altul"),
  ]);
  assert.equal(summary.primaryStatus, "nou");
  assert.equal(summary.secondaryStatus, "in_lucru");
  assert.equal(summary.sharedCategory, null);
  assert.deepEqual(summary.statusCounts, [
    { status: "nou", count: 1 },
    { status: "in_lucru", count: 1 },
    { status: "rezolvat", count: 2 },
    { status: "respins", count: 1 },
  ]);
});

test("spotSummary keeps sharedCategory and null secondaryStatus when reports are uniform", () => {
  const summary = spotSummary([
    report("1", 47, 28, "in_lucru", "iluminat"),
    report("2", 47, 28, "in_lucru", "iluminat"),
  ]);
  assert.equal(summary.primaryStatus, "in_lucru");
  assert.equal(summary.secondaryStatus, null);
  assert.equal(summary.sharedCategory, "iluminat");
  assert.deepEqual(summary.statusCounts, [{ status: "in_lucru", count: 2 }]);
});

test("spotSummary keeps unknown statuses after known ones", () => {
  const summary = spotSummary([
    report("1", 47, 28, "arhivat", "drum"),
    report("2", 47, 28, "rezolvat", "drum"),
  ]);
  assert.equal(summary.primaryStatus, "rezolvat");
  assert.equal(summary.secondaryStatus, "arhivat");
  assert.equal(summary.sharedCategory, "drum");
});

test("isSingleSpot distinguishes same-point clusters from spread clusters", () => {
  assert.equal(isSingleSpot([]), false);
  assert.equal(isSingleSpot([{ lat: 47.081, lng: 28.172 }]), true);
  assert.equal(
    isSingleSpot([
      { lat: 47.081, lng: 28.172 },
      { lat: 47.081, lng: 28.172 },
      { lat: 47.081, lng: 28.172 },
    ]),
    true
  );
  assert.equal(
    isSingleSpot([
      { lat: 47.081, lng: 28.172 },
      { lat: 47.08, lng: 28.173 },
    ]),
    false
  );
});

test("nextInSpot cycles cleanly through reports on a stacked mini-map pin", () => {
  const ids = ["a", "b", "c"];
  assert.equal(nextInSpot(ids, null), "a");
  assert.equal(nextInSpot(ids, "other"), "a");
  assert.equal(nextInSpot(ids, "a"), "b");
  assert.equal(nextInSpot(ids, "b"), "c");
  assert.equal(nextInSpot(ids, "c"), "a");
  assert.equal(nextInSpot([], "a"), null);
});

test("formatBadgeCount caps triple-digit counts to keep the pin badge compact", () => {
  assert.equal(formatBadgeCount(2), "2");
  assert.equal(formatBadgeCount(12), "12");
  assert.equal(formatBadgeCount(99), "99");
  assert.equal(formatBadgeCount(100), "99+");
  assert.equal(formatBadgeCount(500), "99+");
});
