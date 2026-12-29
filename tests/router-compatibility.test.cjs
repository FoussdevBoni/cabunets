const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { matchRoutes } = require("react-router-dom");

function routePatterns(file) {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", file), "utf8");
  return Array.from(source.matchAll(/<Route\s+path="([^"]+)"/g), match => ({ path: match[1] }));
}

test("public and protected entry paths remain matched", () => {
  const routes = routePatterns("App.tsx");
  for (const url of ["/login", "/checkout", "/order-pending", "/admin/orders", "/vendeur/retraits", "/client/achats"]) {
    assert.ok(matchRoutes(routes, url), url);
    assert.notEqual(matchRoutes(routes, url).at(-1).route.path, "*", url);
  }
});

test("administrative and seller withdrawal details retain their parameters", () => {
  for (const file of ["navigation/admin/AdminNav.tsx", "navigation/VendeurNav.tsx"]) {
    const routes = routePatterns(file);
    const match = matchRoutes(routes, "/retraits/details/example-id");
    assert.ok(match, file);
    assert.equal(match.at(-1).params.id, "example-id");
  }
});
