const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), vm = require("node:vm"), ts = require("typescript");
const exportsModule = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync("src/utils/withdrawalForm.ts", "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports: exportsModule });
const { withdrawalAmountError } = exportsModule;
test("withdrawal validates only the selected currency quote", () => {
  const cdf = { currency: "CDF", quoteId: "cdf", maxRetirable: 285000 };
  const usd = { currency: "USD", quoteId: "usd", maxRetirable: 100 };
  assert.equal(withdrawalAmountError("200000", "CDF", cdf), null);
  assert.equal(withdrawalAmountError("100", "USD", usd), null);
  assert.ok(withdrawalAmountError("100.01", "USD", usd));
  assert.ok(withdrawalAmountError("100", "USD", cdf));
  assert.ok(withdrawalAmountError("100", "USD", null));
  for (const amount of ["", "0", "-1", "NaN", "Infinity", "0.001"]) assert.ok(withdrawalAmountError(amount, "USD", usd));
});
