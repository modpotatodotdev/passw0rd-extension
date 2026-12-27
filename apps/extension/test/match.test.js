import assert from "node:assert/strict";
import { test } from "node:test";
import { sameSite, siteOf } from "../src/match.js";

test("matches the site an entry was saved for", () => {
  assert.ok(sameSite("https://github.com/login", "https://github.com/session"));
  assert.ok(sameSite("github.com", "https://github.com/"), "no scheme means https");
  assert.ok(sameSite("https://www.example.com", "https://example.com/"));
  assert.ok(sameSite("http://router.lan", "http://router.lan/"));
});

test("never matches somebody else's page", () => {
  for (const [entry, page] of [
    ["https://example.com", "http://example.com/"], // anyone on the network can alter it
    ["https://example.com", "https://evil.example.com/"],
    ["https://mine.s3.amazonaws.com", "https://s3.amazonaws.com/"],
    ["https://example.com", "https://notexample.com/"],
    ["https://example.com", "https://example.com.evil.net/"],
    ["", "https://example.com/"],
    ["Dev", "https://attacker.dev/"],
    ["My Bank", "https://my.bank/"],
    ["https://example.com", "chrome://settings"],
    ["https://example.com", undefined],
  ]) {
    assert.equal(sameSite(entry, page), false, `${entry} on ${page}`);
  }
});

test("free text is not a site", () => {
  for (const raw of ["", "Home Wi-Fi", "https://", "javascript:alert(1)", null]) assert.equal(siteOf(raw), null, String(raw));
});
