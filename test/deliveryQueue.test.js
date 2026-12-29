import test from "node:test";
import assert from "node:assert/strict";
import { deliveryMessageForStep, retryDelayMs, DELIVERY_STEPS } from "../src/deliveryQueue.js";

test("delivery queue has exactly two ordered messages", () => {
  assert.deepEqual(DELIVERY_STEPS, [1, 2]);
  assert.match(deliveryMessageForStep(1, "unused"), /chat\.whatsapp\.com/);
  assert.equal(deliveryMessageForStep(2, "Blix-xer:abc1234567"), "Blix-xer:abc1234567");
  assert.throws(() => deliveryMessageForStep(3, "unused"), /Unknown Session ID delivery step/);
});

test("support notice contains real line breaks, not escaped backslash sequences", () => {
  const message = deliveryMessageForStep(1, "unused");
  assert.ok(message.includes("\n\n"));
  assert.ok(!message.includes("\\n"));
});

test("retry backoff grows and is capped", () => {
  assert.equal(retryDelayMs(1), 5000);
  assert.equal(retryDelayMs(2), 10000);
  assert.equal(retryDelayMs(3), 20000);
  assert.equal(retryDelayMs(99), 15 * 60 * 1000);
});
