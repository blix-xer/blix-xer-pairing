import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createDeliveryAckWaiter } from "../src/deliveryAck.js";

function makeSocket() {
  return { ev: new EventEmitter() };
}

test("confirms only a delivery acknowledgement for the outgoing target message", async () => {
  const socket = makeSocket();
  const tracker = createDeliveryAckWaiter(socket);
  const result = tracker.waitFor("target-message", 100);

  socket.ev.emit("messages.update", [
    { key: { id: "other-message", fromMe: true }, update: { status: 3 } },
    { key: { id: "target-message", fromMe: false }, update: { status: 3 } },
    { key: { id: "target-message", fromMe: true }, update: { status: 2 } }
  ]);

  let settled = false;
  void result.then(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(settled, false);

  socket.ev.emit("messages.update", [
    { key: { id: "target-message", fromMe: true }, update: { status: 3 } }
  ]);
  assert.equal(await result, true);
  assert.equal(socket.ev.listenerCount("messages.update"), 0);
});

test("accepts the matching delivery acknowledgement when Baileys omits optional fromMe", async () => {
  const socket = makeSocket();
  const tracker = createDeliveryAckWaiter(socket);
  const result = tracker.waitFor("target-message", 100);

  socket.ev.emit("messages.update", [
    { key: { id: "target-message" }, update: { status: 3 } }
  ]);

  assert.equal(await result, true);
  assert.equal(socket.ev.listenerCount("messages.update"), 0);
});

test("does not report delivery when the acknowledgement times out", async () => {
  const socket = makeSocket();
  const tracker = createDeliveryAckWaiter(socket);
  assert.equal(await tracker.waitFor("missing-message", 5), false);
  assert.equal(socket.ev.listenerCount("messages.update"), 0);
});

test("can cancel an outstanding acknowledgement wait", async () => {
  const socket = makeSocket();
  const tracker = createDeliveryAckWaiter(socket);
  const result = tracker.waitFor("target-message", 100);
  tracker.cancel();
  assert.equal(await result, false);
  assert.equal(socket.ev.listenerCount("messages.update"), 0);
});
