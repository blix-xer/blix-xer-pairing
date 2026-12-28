import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createDeliveryAckTracker } from "../src/deliveryAck.js";

function makeSocket() {
  return { ev: new EventEmitter() };
}

test("confirms only a delivery acknowledgement for the exact outgoing message", async () => {
  const socket = makeSocket();
  const persisted = [];
  const tracker = createDeliveryAckTracker(socket, {
    onAcknowledged: async (id) => persisted.push(id)
  });
  const result = tracker.waitFor("target-message", 100);

  socket.ev.emit("messages.update", [
    { key: { id: "other-message", fromMe: true }, update: { status: 3 } },
    { key: { id: "target-message", fromMe: false }, update: { status: 3 } },
    { key: { id: "target-message", fromMe: true }, update: { status: 2 } }
  ]);

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(persisted, []);

  socket.ev.emit("messages.update", [
    { key: { id: "target-message", fromMe: true }, update: { status: 3 } }
  ]);
  assert.equal(await result, true);
  assert.deepEqual(persisted, ["target-message"]);
  tracker.destroy();
  assert.equal(socket.ev.listenerCount("messages.update"), 0);
});

test("accepts matching delivery acknowledgement when Baileys omits optional fromMe", async () => {
  const socket = makeSocket();
  const persisted = [];
  const tracker = createDeliveryAckTracker(socket, {
    onAcknowledged: async (id) => persisted.push(id)
  });
  const result = tracker.waitFor("target-message", 100);

  socket.ev.emit("messages.update", [
    { key: { id: "target-message" }, update: { status: 3 } }
  ]);

  assert.equal(await result, true);
  assert.deepEqual(persisted, ["target-message"]);
  tracker.destroy();
});

test("persists a late acknowledgement after the original wait timed out", async () => {
  const socket = makeSocket();
  const persisted = [];
  const tracker = createDeliveryAckTracker(socket, {
    onAcknowledged: async (id) => persisted.push(id)
  });

  assert.equal(await tracker.waitFor("late-message", 5), false);
  socket.ev.emit("messages.update", [
    { key: { id: "late-message", fromMe: true }, update: { status: 4 } }
  ]);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(persisted, ["late-message"]);
  assert.equal(await tracker.waitFor("late-message", 10), true);
  tracker.destroy();
});

test("retries persistence if the first acknowledgement database write fails", async () => {
  const socket = makeSocket();
  let attempts = 0;
  const tracker = createDeliveryAckTracker(socket, {
    onAcknowledged: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("temporary database failure");
    }
  });
  const result = tracker.waitFor("retry-message", 100);

  socket.ev.emit("messages.update", [
    { key: { id: "retry-message", fromMe: true }, update: { status: 3 } }
  ]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(attempts, 1);

  socket.ev.emit("messages.update", [
    { key: { id: "retry-message", fromMe: true }, update: { status: 4 } }
  ]);
  assert.equal(await result, true);
  assert.equal(attempts, 2);
  tracker.destroy();
});

test("reports sanitized status and numeric failure codes", async () => {
  const socket = makeSocket();
  const reports = [];
  const tracker = createDeliveryAckTracker(socket, {
    onAcknowledged: async () => {},
    onStatus: (value) => reports.push(value)
  });
  const result = tracker.waitFor("target-message", 100);

  socket.ev.emit("messages.update", [
    { key: { id: "target-message", fromMe: true }, update: { status: 0, messageStubParameters: ["463", "private-text"] } }
  ]);
  socket.ev.emit("messages.update", [
    { key: { id: "target-message" }, update: { status: 3 } }
  ]);

  assert.equal(await result, true);
  assert.deepEqual(reports, [
    { status: 0, fromMe: true, failureCodes: ["463"] },
    { status: 3, fromMe: null, failureCodes: [] }
  ]);
  tracker.destroy();
});

test("destroy removes listener and resolves outstanding waiters safely", async () => {
  const socket = makeSocket();
  const tracker = createDeliveryAckTracker(socket);
  const result = tracker.waitFor("target-message", 1000);
  tracker.destroy();
  assert.equal(await result, false);
  assert.equal(socket.ev.listenerCount("messages.update"), 0);
});
