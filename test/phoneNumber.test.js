import test from "node:test";
import assert from "node:assert/strict";
import { normalizePhone } from "../src/phoneNumber.js";

test("normalizes Indian mobile numbers with country code", () => {
  assert.equal(normalizePhone("+91 98765-43210"), "919876543210");
  assert.equal(normalizePhone("919876543210"), "919876543210");
});

test("accepts Indian ten-digit and zero-prefixed national formats", () => {
  assert.equal(normalizePhone("9876543210"), "919876543210");
  assert.equal(normalizePhone("09876543210"), "919876543210");
});

test("normalizes international dialing prefixes and formatting", () => {
  assert.equal(normalizePhone("00 44 7700 900123"), "447700900123");
  assert.equal(normalizePhone("+1 (202) 555-0123"), "12025550123");
});

test("rejects incomplete Indian numbers with the +91 country code", () => {
  for (const value of ["91912345678", "+91 912345678"]) {
    assert.throws(() => normalizePhone(value), { statusCode: 400 });
  }
});

test("rejects incomplete, overlong, and non-phone input", () => {
  for (const value of ["", "12345", "1234567890123456", "abc9876543210", "+91-abc"]) {
    assert.throws(() => normalizePhone(value), { statusCode: 400 });
  }
});
