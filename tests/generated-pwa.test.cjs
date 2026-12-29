const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), vm = require("node:vm");
test("le worker généré attend une mise à jour et précache uniquement le shell", () => {
  const handlers = new Map();
  let entries, route, cleaned = false, waiting = 0;
  const workbox = {
    precacheAndRoute(list) { entries = list; },
    cleanupOutdatedCaches() { cleaned = true; },
    createHandlerBoundToURL(url) { return url; },
    NavigationRoute: class { constructor(handler) { this.handler = handler; } },
    registerRoute(value) { route = value; },
  };
  const self = { define() {}, addEventListener(name, fn) { handlers.set(name, fn); }, skipWaiting() { waiting++; } };
  vm.runInNewContext(fs.readFileSync("dist/sw.js", "utf8"), { self, define(_deps, factory) { factory(workbox); } });
  assert.ok(entries.length > 0);
  assert.ok(entries.some(entry => entry.url === "index.html"));
  assert.ok(entries.every(entry => !/^(?:https?:|\/)|(?:^|\/)api(?:\/|$)|\.map(?:\?|$)/i.test(entry.url)));
  assert.equal(cleaned, true); assert.equal(route.handler, "index.html");
  assert.equal(waiting, 0);
  handlers.get("message")({ data: { type: "OTHER" } }); assert.equal(waiting, 0);
  handlers.get("message")({ data: { type: "SKIP_WAITING" } }); assert.equal(waiting, 1);
});
test("les artefacts de production ne publient pas de source maps", () => {
  function walk(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const file = require("node:path").join(dir, entry.name);
      return entry.isDirectory() ? walk(file) : [file];
    });
  }
  const files = walk("dist");
  assert.equal(files.some(file => file.endsWith(".map")), false);
  for (const file of files.filter(file => /\.(?:js|css)$/.test(file))) {
    const content = fs.readFileSync(file, "utf8");
    assert.equal(/[#@]\s*sourceMappingURL\s*=/.test(content), false, "Référence source map dans " + file);
    const possibleSecret = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|sk_(?:live|test)_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/;
    assert.equal(possibleSecret.test(content), false, "Motif sensible possible dans " + file);
  }
});
