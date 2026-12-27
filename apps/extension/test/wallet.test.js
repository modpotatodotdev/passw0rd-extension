import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanItem, forFill } from "../src/wallet-fields.js";

test("card storage and fill allow only the three supported card fields", () => {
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

test("address forms cannot persist extra payment, login or free-form fields", () => {
  const address = cleanItem("address", {
    "address-line1": "5 Main St", "address-line2": "3A", "address-level2": "Boston",
    "cc-number": "4111111111111111", "cc-csc": "123", "current-password": "unrelated", note: "private",
  });
  assert.equal(forFill(address, "shipping")["street-address"], "5 Main St\n3A");
  assert.deepEqual(Object.keys(address).sort(), [
    "address-level1", "address-level2", "address-line1", "address-line2", "country", "email", "kind",
    "name", "postal-code", "tel",
  ]);
  assert.throws(() => cleanItem("address", {}));
  assert.throws(() => cleanItem("login", address));
});
