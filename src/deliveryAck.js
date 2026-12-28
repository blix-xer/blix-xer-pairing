export function createDeliveryAckWaiter(socket) {
  const observed = new Map();
  let targetMessageId = null;
  let resolveDelivery;
  let timer = null;
  let settled = false;

  const cleanup = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    socket.ev.off("messages.update", onMessagesUpdate);
  };

  const onMessagesUpdate = (updates = []) => {
    for (const item of updates) {
      const messageId = item?.key?.id;
      const status = Number(item?.update?.status);
      // Baileys models WAMessageKey.fromMe as optional. Match the unique
      // outgoing message ID and reject only an explicitly incoming key.
      if (!messageId || item?.key?.fromMe === false || !Number.isFinite(status) || status < 3) continue;
      observed.set(messageId, status);
      if (messageId === targetMessageId && !settled) {
        settled = true;
        cleanup();
        resolveDelivery?.(true);
      }
    }
  };

  socket.ev.on("messages.update", onMessagesUpdate);

  return {
    waitFor(messageId, timeoutMs = 45000) {
      targetMessageId = messageId;
      if ((observed.get(messageId) || 0) >= 3) {
        cleanup();
        return Promise.resolve(true);
      }
      return new Promise((resolve) => {
        resolveDelivery = resolve;
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(false);
        }, timeoutMs);
      });
    },
    cancel() {
      if (settled) return;
      settled = true;
      cleanup();
      resolveDelivery?.(false);
    }
  };
}
