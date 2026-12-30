import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const source = html.match(/<script>([\s\S]+?)<\/script>/)[1];

function harness({ failDependency, fetch, realRender = false } = {}) {
  const nodes = new Map();
  const timers = new Map();
  const rendered = [];
  const destroyed = [];
  let token = "current-token";
  const document = {
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, {
        id, style: {}, attached: true, attributes: {}, textContent: "", innerHTML: "", addEventListener() {},
        setAttribute(key, value) { this.attributes[key] = value; },
        removeAttribute(key) { delete this.attributes[key]; },
        replaceChildren() { this.textContent = ""; this.innerHTML = ""; },
        remove() { this.attached = false; },
        append(node) { node.attached = true; },
        querySelectorAll(selectors) {
          const level = this.id.match(/^slide-(\d+)$/)?.[1];
          return level ? [...selectors.matchAll(/\[id\^="([\w-]+)"\]/g)]
            .map(([, prefix]) => document.getElementById(prefix + level)) : [];
        },
      });
      return nodes.get(id);
    },
    addEventListener() {},
    createElement() { return { remove() {} }; },
    head: { append(node) { queueMicrotask(() => failDependency ? node.onerror() : node.onload()); } },
  };
  const context = vm.createContext({
    document, AbortController, Error, fetch,
    setTimeout(callback) { const timer = Symbol(); timers.set(timer, callback); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
    addEventListener() {}, Chart() {}, Swiper: function () { this.destroy = () => {}; },
    liff: { init: async () => {}, isLoggedIn: () => true, getAccessToken: () => token },
    recordRendered: data => rendered.push(data),
    drawSlide(level, data) {
      assert.equal(document.getElementById("dashboard-app").attributes["aria-hidden"], "true");
      document.getElementById(`cards-${level}`).textContent = data.myInfo.userName;
      return { destroy: () => destroyed.push([level, data.myInfo.userName]) };
    },
  });
  context.window = context;
  vm.runInContext(source, context);
  if (realRender) {
    vm.runInContext(`renderYears = () => {}; renderDrops = () => {};
      updateM1 = async () => { c1 = drawSlide(1, allData); };
      updateM2 = async () => { c2 = drawSlide(2, allData); };
      updateM3 = async () => { c3 = drawSlide(3, allData); };
      updateM4 = async () => { c4 = drawSlide(4, allData); };`, context);
  } else {
    vm.runInContext("renderDashboard = async (data) => recordRendered(data)", context);
  }
  return { load: context.loadDashboard, nodes, timers, rendered, destroyed, setToken: value => { token = value; } };
}

const result = (name, level = 1) => Response.json({
  status: "success", myInfo: { level, userName: name }, yearList: [], staffList: [], storeList: [],
});

test("dashboard shows a retry when an essential CDN asset is unavailable", async () => {
  const h = harness({ failDependency: true, fetch: () => assert.fail("API must wait for startup") });
  await h.load();
  assert.match(h.nodes.get("loading-text").textContent, /必要なファイル/);
  assert.equal(h.nodes.get("dashboard-retry").hidden, false);
});

test("dashboard times out and retries a read without a stale response replacing it", async () => {
  const first = Promise.withResolvers();
  const requestStarted = Promise.withResolvers();
  let requests = 0;
  const h = harness({ fetch: (_url, init) => {
    assert.equal(init.cache, "no-store");
    assert.deepEqual(JSON.parse(init.body), { accessToken: "current-token" });
    if (++requests !== 1) return Promise.resolve(result("Latest"));
    requestStarted.resolve();
    return first.promise;
  } });
  const loading = h.load();
  await requestStarted.promise;
  for (const expire of h.timers.values()) expire();
  await loading;
  assert.match(h.nodes.get("loading-text").textContent, /時間内/);
  assert.equal(h.nodes.get("dashboard-retry").hidden, false);
  await h.load();
  first.resolve(result("Stale"));
  await Promise.resolve();
  assert.deepEqual(h.rendered.map(data => data.myInfo.userName), ["Latest"]);
  assert.equal(h.nodes.get("loading").style.display, "none");
});

test("a staff switch clears all old cards and charts before publishing permitted slides", async () => {
  const second = Promise.withResolvers();
  const started = Promise.withResolvers();
  const h = harness({ realRender: true, fetch: (_url, init) => {
    if (JSON.parse(init.body).accessToken === "current-token") return Promise.resolve(result("Manager A", 4));
    started.resolve();
    return second.promise;
  } });
  await h.load();
  for (const level of [1, 2, 3, 4]) assert.equal(h.nodes.get(`cards-${level}`).textContent, "Manager A");

  h.setToken("next-token");
  const switching = h.load();
  await started.promise;
  assert.equal(h.nodes.get("dashboard-app").hidden, true);
  assert.deepEqual(h.destroyed, [1, 2, 3, 4].map(level => [level, "Manager A"]));
  for (const level of [1, 2, 3, 4]) {
    assert.equal(h.nodes.get(`cards-${level}`).textContent, "");
    assert.equal(h.nodes.get(`slide-${level}`).attached, false);
  }
  second.resolve(result("Staff B"));
  await switching;
  assert.equal(h.nodes.get("dashboard-app").hidden, false);
  assert.equal(h.nodes.get("dashboard-app").inert, false);
  assert.equal(h.nodes.get("cards-1").textContent, "Staff B");
  for (const level of [2, 3, 4]) assert.equal(h.nodes.get(`slide-${level}`).attached, false);
});
