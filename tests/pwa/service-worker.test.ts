import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const ORIGIN = "https://aici.test";
type Asked = { url: string; method: string; mode: string };

// Runs the real public/sw.js with a small stand-in for the browser around it.
function startWorker({ online = true, oldCaches = [] as string[] } = {}) {
  const listeners: Record<string, (event: unknown) => void> = {};
  const stores = new Map<string, Set<string>>(oldCaches.map((name) => [name, new Set()]));
  const network: string[] = [];

  class FakeRequest {
    url: string;
    constructor(path: string) {
      this.url = new URL(path, ORIGIN).href;
    }
  }
  const caches = {
    open: async (name: string) => {
      const files = stores.get(name) ?? new Set<string>();
      stores.set(name, files);
      return { addAll: async (all: FakeRequest[]) => all.forEach((r) => files.add(new URL(r.url).pathname)) };
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    match: async (path: string) =>
      [...stores.values()].some((files) => files.has(path)) ? `saved ${path}` : undefined,
  };
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (name: string, run: (event: unknown) => void) => (listeners[name] = run),
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  const fetch = async (request: Asked) => {
    network.push(new URL(request.url).pathname);
    if (!online) throw new TypeError("Failed to fetch");
    return "from the server";
  };
  vm.runInNewContext(readFileSync("public/sw.js", "utf8"), { self, caches, fetch, URL, Request: FakeRequest });

  return {
    network,
    saved: () => [...stores.values()].flatMap((files) => [...files]).sort(),
    names: () => [...stores.keys()],
    async start() {
      for (const name of ["install", "activate"]) {
        let done: Promise<unknown> = Promise.resolve();
        listeners[name]({ waitUntil: (work: Promise<unknown>) => (done = work) });
        await done;
      }
    },
    // What the worker answers, or "untouched" when it leaves the request to the browser.
    async ask(path: string, { method = "GET", mode = "navigate" } = {}) {
      let answer: Promise<unknown> | string = "untouched";
      const request: Asked = { url: new URL(path, ORIGIN).href, method, mode };
      listeners.fetch({ request, respondWith: (work: Promise<unknown>) => (answer = work) });
      return answer;
    },
  };
}

test("without internet every page becomes the offline page", async () => {
  const worker = startWorker({ online: false });
  await worker.start();
  for (const page of ["/", "/map", "/profile", "/dashboard"]) {
    assert.equal(await worker.ask(page), "saved /offline.html", page);
  }
  assert.equal(await worker.ask("/offline.css", { mode: "no-cors" }), "saved /offline.css");
});

test("with internet pages come from the server", async () => {
  const worker = startWorker();
  await worker.start();
  assert.equal(await worker.ask("/map"), "from the server");
});

test("nothing personal is ever saved on the phone", async () => {
  const worker = startWorker();
  await worker.start();
  await worker.ask("/profile");
  await worker.ask("/dashboard");
  await worker.ask("/api/media/some-photo", { mode: "no-cors" });
  await worker.ask("/api/citizen/export", { mode: "cors" });
  assert.deepEqual(worker.saved(), ["/offline.css", "/offline.html"]);
});

test("the API, sign in with Google or GitHub, forms and other sites are left alone", async () => {
  const worker = startWorker({ online: false });
  await worker.start();
  assert.equal(await worker.ask("/api/citizen/oauth/google/callback?code=1&state=2"), "untouched");
  assert.equal(await worker.ask("/api/reports/nearby", { mode: "cors" }), "untouched");
  assert.equal(await worker.ask("/", { method: "POST" }), "untouched");
  assert.equal(await worker.ask("https://tiles.openfreemap.org/style", { mode: "cors" }), "untouched");
  assert.deepEqual(worker.network, []);
});

test("a new version deletes the older copy", async () => {
  const worker = startWorker({ oldCaches: ["aici-offline-v0"] });
  await worker.start();
  assert.equal(worker.names().length, 1);
  assert.notEqual(worker.names()[0], "aici-offline-v0");
});

test("the offline page carries nothing the Content-Security-Policy would refuse", () => {
  const html = readFileSync("public/offline.html", "utf8").replace(/<!--.*?-->/gs, "");
  assert.doesNotMatch(html, /<script|<style|\son\w+=|https?:/i);
});
