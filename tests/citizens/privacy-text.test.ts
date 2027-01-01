import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildCsp } from "../../src/server/security/csp";

// The privacy policy is written twice: docs/PRIVACY.md, which the team edits, and the page people
// read. The page once missed what the document said about social sign in and two-step sign in.

const read = (file: string) => readFileSync(file, "utf8").replace(/\r/g, "");
// Letters and digits only, so markdown, JSX and line breaks don't count as differences.
const plain = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const policy = read("docs/PRIVACY.md");
// Tags go away, but not <Table ...>: its words are in lists inside the tag.
const page = plain(read("src/app/(citizen)/privacy/page.tsx").replace(/<[^<>[]*>/g, " "));

// Every sentence, list item and table cell, without the notes for the team before and after.
const sentences = policy
  .slice(policy.indexOf("## 1. Cine suntem"), policy.indexOf("## Anexă"))
  .replace(/DE COMPLETAT/g, "")
  .split(/[.:;|]\s|\n\n|\n- /)
  .map(plain)
  .filter(Boolean);

test("everything docs/PRIVACY.md says is on the privacy page too", () => {
  assert.ok(sentences.length > 200);
  assert.deepEqual(sentences.filter((sentence) => !page.includes(sentence)), []);
});

test("every outside address the browser may talk to is named in both", () => {
  // The Content-Security-Policy allows no other one. A new one there needs a line in the policy.
  const outside = new Set(buildCsp("nonce", false).match(/https?:[^\s;]+/g));
  assert.deepEqual([...outside], ["https://tiles.openfreemap.org"]);
  assert.ok(sentences.some((sentence) => sentence.includes("OpenFreeMap")));
  assert.ok(page.includes("OpenFreeMap"));
});
