import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import cors from "cors";
import { createCorsOptions } from "../src/middlewares/corsPolicy";
import { apiErrorHandler } from "../src/middlewares/apiErrorHandler";

async function listen(app: express.Express): Promise<ReturnType<typeof app.listen>> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  return server;
}

test("CORS n'autorise que les origines configurées et laisse passer les appels sans Origin", async t => {
  const app = express();
  app.use(cors(createCorsOptions("https://cabunets.example,https://admin.cabunets.example")));
  app.get("/probe", (_req, res) => res.json({ ok: true }));
  const server = await listen(app);
  t.after(async () => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/probe`;

  await t.test("origine autorisée", async () => {
    const response = await fetch(url, { headers: { Origin: "https://cabunets.example" } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://cabunets.example");
  });

  await t.test("origine non autorisée sans autoriser la lecture navigateur", async () => {
    const response = await fetch(url, { headers: { Origin: "https://unknown.example" } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  });

  await t.test("preflight autorisé", async () => {
    const response = await fetch(url, {
      method: "OPTIONS",
      headers: {
        Origin: "https://admin.cabunets.example",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
      },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://admin.cabunets.example");
    assert.match(response.headers.get("access-control-allow-headers") ?? "", /authorization/i);
  });

  await t.test("preflight refusé sans en-tête d'autorisation CORS", async () => {
    const response = await fetch(url, {
      method: "OPTIONS",
      headers: {
        Origin: "https://unknown.example",
        "Access-Control-Request-Method": "POST",
      },
    });
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  });

  await t.test("appel serveur-à-serveur sans Origin", async () => {
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  });
});

test("la configuration CORS rejette les URL qui ne sont pas des origines", () => {
  assert.throws(() => createCorsOptions("https://cabunets.example/path"), /origines/);
  assert.throws(() => createCorsOptions("https://user:pass@cabunets.example"), /origines/);
});

test("les erreurs de parsing, de taille et inattendues restent génériques", async t => {
  const app = express();
  app.use(express.json({ limit: "1kb" }));
  app.post("/probe", (_req, _res, next) => next(new Error("private database detail")));
  app.use(apiErrorHandler);
  const server = await listen(app);
  t.after(async () => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/probe`;

  await t.test("erreur interne", async () => {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const body = await response.json() as { message: string };
    assert.equal(response.status, 500);
    assert.equal(body.message, "Erreur serveur.");
    assert.ok(response.headers.get("x-request-id"));
    assert.doesNotMatch(JSON.stringify(body), /private database detail/);
  });

  await t.test("corps trop volumineux", async () => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: "x".repeat(2048) }),
    });
    const body = await response.json() as { message: string };
    assert.equal(response.status, 413);
    assert.equal(body.message, "La requête dépasse la taille autorisée.");
  });

  await t.test("JSON mal formé", async () => {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
    const body = await response.json() as { message: string };
    assert.equal(response.status, 400);
    assert.equal(body.message, "Le corps de la requête est invalide.");
  });
});
