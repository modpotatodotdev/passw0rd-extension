import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanItem, forFill } from "../src/wallet-fields.js";

test("ordinary card entry ignores checkout fields, PINs and unexpected properties", () => {
  const candidate = {
    kind: "card", "cc-name": "Test Card", "cc-number": "4111 1111 1111 1111", "cc-exp": "08/31",
    "cc-csc": "123", cvv: "123", pin: "1234", password: "unrelated", notes: "details", key: "private",
  };
  const card = cleanItem("card", candidate);
  assert.deepEqual(card, {
    kind: "card", "cc-name": "Test Card", "cc-number": "4111111111111111", "cc-exp": "08/31",
  });
  assert.deepEqual(forFill(candidate, "billing"), {
    ...card, purpose: "billing", "cc-exp-month": "08", "cc-exp-year": "2031",
  });
  assert.throws(() => cleanItem("card", { ...card, "cc-exp": "13/30" }));
  assert.throws(() => cleanItem("card", { ...card, "cc-number": "1234" }));
});

test("only the explicit billing action can disclose an opted-in security code", () => {
  const fields = { "cc-number": "4111111111111111", "cc-exp": "07/30" };
  for (const securityCode of ["012", "0007"]) {
    const card = cleanItem("card", { ...fields, securityCode });
    assert.equal(card.securityCode, securityCode);
    const normal = forFill(card, "billing");
    assert.deepEqual(normal, forFill(cleanItem("card", fields), "billing"));
    assert.deepEqual(forFill(card, "billing", true), { ...normal, "cc-csc": securityCode });
    assert.throws(() => forFill(card, "shipping", true));
  }
  assert.throws(() => forFill(cleanItem("card", fields), "billing", true));
  for (const securityCode of [null, 123, "", "12", "12345", "45a", "123 ", "１２３"]) {
    assert.throws(() => cleanItem("card", { ...fields, securityCode }), /3 or 4 digit/);
  }
});

test("address forms cannot persist extra payment, login or free-form fields", () => {
  const address = cleanItem("address", {
    "address-line1": "5 Main St", "address-line2": "3A", "address-level2": "Boston",
    "cc-number": "4111111111111111", "cc-csc": "123", securityCode: "123", "current-password": "unrelated", note: "private",
  });
  assert.equal(forFill(address, "shipping")["street-address"], "5 Main St\n3A");
  assert.deepEqual(Object.keys(address).sort(), [
    "address-level1", "address-level2", "address-line1", "address-line2", "country", "email", "kind",
    "name", "postal-code", "tel",
  ]);
  assert.throws(() => cleanItem("address", {}));
  assert.throws(() => cleanItem("login", address));
});
