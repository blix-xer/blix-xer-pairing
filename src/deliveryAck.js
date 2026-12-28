export function createDeliveryAckWaiter(socket, onStatus = () => {}) {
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

  const reportStatus = (item) => {
    const status = Number(item?.update?.status);
    if (!Number.isFinite(status)) return;
    const rawCodes = item?.update?.messageStubParameters;
    const failureCodes = Array.isArray(rawCodes)
      ? rawCodes.filter((value) => /^\d{1,6}$/.test(String(value))).map(String)
      : [];
    onStatus({
      status,
      fromMe: typeof item?.key?.fromMe === "boolean" ? item.key.fromMe : null,
      failureCodes
    });
  };

  const onMessagesUpdate = (updates = []) => {
    for (const item of updates) {
      const messageId = item?.key?.id;
      const status = Number(item?.update?.status);
      if (!messageId || !Number.isFinite(status)) continue;
      observed.set(messageId, {
        status,
        fromMe: typeof item?.key?.fromMe === "boolean" ? item.key.fromMe : null,
        item
      });
      if (messageId !== targetMessageId) continue;
      reportStatus(item);
      // Baileys models WAMessageKey.fromMe as optional. Match the unique
      // outgoing message ID and reject only an explicitly incoming key.
      if (item?.key?.fromMe === false || status < 3 || settled) continue;
      settled = true;
      cleanup();
      resolveDelivery?.(true);
    }
  };

  socket.ev.on("messages.update", onMessagesUpdate);

  return {
    waitFor(messageId, timeoutMs = 45000) {
      targetMessageId = messageId;
      const previous = observed.get(messageId);
      if (previous) {
        reportStatus(previous.item);
        if (previous.status >= 3 && previous.fromMe !== false) {
          cleanup();
          return Promise.resolve(true);
        }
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
