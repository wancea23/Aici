import { test } from "node:test";
import assert from "node:assert/strict";
import { howMany, timeAgo } from "../../src/ui/format";

test("Romanian counts take de from 20 on", () => {
  assert.equal(howMany(2, "sesizări"), "2 sesizări");
  assert.equal(howMany(19, "sesizări"), "19 sesizări");
  assert.equal(howMany(20, "sesizări"), "20 de sesizări");
  assert.equal(howMany(101, "ori"), "101 ori");
  assert.equal(howMany(119, "ori"), "119 ori");
  assert.equal(howMany(120, "ori"), "120 de ori");
  assert.equal(howMany(200, "ori"), "200 de ori");
});

test("yesterday is the calendar day before in Chisinau, not 24 hours", () => {
  const ago = (at: string, now: string) => timeAgo(`${at}+02:00`, new Date(`${now}+02:00`).getTime());
  // Wednesday 23:00 and a report from Tuesday morning, 37 hours before
  assert.equal(ago("2026-12-15T10:00:00", "2026-12-16T23:00:00"), "ieri");
  // Wednesday 01:00 and a report from Monday night, 25 and a half hours before
  assert.equal(ago("2026-12-14T23:30:00", "2026-12-16T01:00:00"), "alaltăieri");
  assert.equal(ago("2026-12-16T00:10:00", "2026-12-16T23:50:00"), "azi");
  assert.equal(ago("2026-12-16T10:00:00", "2026-12-16T23:00:00"), "acum 13 ore");
  assert.equal(ago("2026-12-10T23:00:00", "2026-12-16T01:00:00"), "acum 6 zile");
  assert.equal(ago("2026-12-09T23:00:00", "2026-12-16T01:00:00"), "09.12.2026, 23:00");
});
