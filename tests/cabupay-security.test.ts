import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "crypto";
import mongoose from "mongoose";
import { verifyCabupaySignature, cabupayCallbackAuth } from "../src/middlewares/cabupayCallbackAuth";
import { cabupayAuthHeaders, cabupayBaseUrl } from "../src/utils/cabupayAuth";

const secret = "s".repeat(32);
const path = "/api/payments/cabupay-callback";
function fixture() {
  const body = Buffer.from('{"amount":"10"}'), timestamp = String(Math.floor(Date.now()/1000)), nonce = randomUUID();
  const signature = "v1=" + createHmac("sha256", secret)
    .update(`POST\n${path}\n${timestamp}\n${nonce}\n`).update(body).digest("hex");
  return { body, timestamp, nonce, signature };
}
test("Cabupay signatures bind bytes, route, time and nonce", () => {
  const f = fixture();
  const verify = (body = f.body, route = path, now = Date.now()) =>
    verifyCabupaySignature("POST", route, body, f.timestamp, f.nonce, f.signature, secret, now);
  assert.equal(verify(), true);
  assert.equal(verify(Buffer.from("{}")), false);
  assert.equal(verify(f.body, path + "/other"), false);
  assert.equal(verify(f.body, path, Date.now() + 301000), false);
  assert.equal(verifyCabupaySignature("POST", path, f.body, f.timestamp, f.nonce, f.signature, ""), false);
});
test("invalid signatures never reach the business handler or persistence", async t => {
  const f = fixture(), previous = process.env.CABUPAY_WEBHOOK_SECRET;
  process.env.CABUPAY_WEBHOOK_SECRET = secret;
  const receipt = mongoose.models.CabupayCallbackReceipt as any;
  let writes = 0;
  t.mock.method(receipt, "create", async () => { writes++; });
  const req: any = { method: "POST", originalUrl: path, rawCabupayBody: f.body,
    get: (name: string) => ({ "x-cabupay-timestamp": f.timestamp, "x-cabupay-nonce": f.nonce,
      "x-cabupay-signature": f.signature } as Record<string,string>)[name] };
  const response = () => ({ statusCode: 200, body: undefined as any, status(n: number) { this.statusCode=n; return this; },
    json(body: any) { this.body=body; return this; } });
  try {
    let count = 0;
    req.rawCabupayBody = Buffer.from("{}");
    const result = response();
    await cabupayCallbackAuth(req, result as any, () => { count++; });
    assert.equal(count, 0); assert.equal(writes, 0); assert.equal(result.statusCode, 401);
  } finally {
    if (previous === undefined) delete process.env.CABUPAY_WEBHOOK_SECRET;
    else process.env.CABUPAY_WEBHOOK_SECRET = previous;
  }
});
test("server credentials and HTTPS address are mandatory", () => {
  const key = process.env.CABUPAY_API_KEY, url = process.env.CABUPAY_URL;
  try {
    delete process.env.CABUPAY_API_KEY; delete process.env.CABUPAY_URL;
    assert.throws(cabupayAuthHeaders); assert.throws(cabupayBaseUrl);
    process.env.CABUPAY_API_KEY = "a".repeat(32);
    process.env.CABUPAY_URL = "https://gateway.example/v1/";
    assert.equal(cabupayAuthHeaders().Authorization, "Bearer " + "a".repeat(32));
    assert.equal(cabupayBaseUrl(), "https://gateway.example/v1");
    process.env.CABUPAY_URL = "http://127.0.0.1/v1"; assert.throws(cabupayBaseUrl);
  } finally {
    if (key === undefined) delete process.env.CABUPAY_API_KEY; else process.env.CABUPAY_API_KEY = key;
    if (url === undefined) delete process.env.CABUPAY_URL; else process.env.CABUPAY_URL = url;
  }
});
