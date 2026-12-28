export function createDeliveryAckTracker(socket, { onAcknowledged, onStatus = () => {} } = {}) {
  const observed = new Map();
  const tracked = new Map();
  let destroyed = false;

  const reportStatus = (item) => {
    const status = Number(item?.update?.status);
    if (!Number.isFinite(status)) return;
    const rawCodes = item?.update?.messageStubParameters;
    const failureCodes = Array.isArray(rawCodes)
      ? rawCodes.filter((value) => /^\\d{1,6}$/.test(String(value))).map(String)
      : [];
    onStatus({
      status,
      fromMe: typeof item?.key?.fromMe === "boolean" ? item.key.fromMe : null,
      failureCodes
    });
  };

  const acknowledge = async (messageId, item) => {
    const entry = tracked.get(messageId);
    if (!entry || entry.persisting || entry.persisted || destroyed) return;
    entry.persisting = true;
    try {
      await onAcknowledged?.(messageId);
      entry.persisted = true;
      entry.resolve?.(true);
    } catch (error) {
      entry.persisting = false;
      entry.lastError = error;
      // Keep the message registered: a repeated status update or track call
      // can retry the idempotent database update.
    }
  };

  const onMessagesUpdate = (updates = []) => {
    for (const item of updates) {
      const messageId = item?.key?.id;
      const status = Number(item?.update?.status);
      if (!messageId || !Number.isFinite(status)) continue;
      const fromMe = typeof item?.key?.fromMe === "boolean" ? item.key.fromMe : null;
      const previous = observed.get(messageId);
      if (!previous || status > previous.status) observed.set(messageId, { status, fromMe, item });
      if (!tracked.has(messageId)) continue;
      reportStatus(item);
      // Match the exact outgoing WhatsApp message ID. Baileys may omit fromMe.
      if (fromMe === false || status < 3) continue;
      void acknowledge(messageId, item);
    }
    while (observed.size > 1000) observed.delete(observed.keys().next().value);
  };

  socket.ev.on("messages.update", onMessagesUpdate);

  return {
    waitFor(messageId, timeoutMs = 45000) {
      if (destroyed) return Promise.resolve(false);
      let entry = tracked.get(messageId);
      if (!entry) {
        entry = { resolve: null, persisted: false, persisting: false, lastError: null };
        tracked.set(messageId, entry);
      }
      if (entry.persisted) return Promise.resolve(true);

      const previous = observed.get(messageId);
      if (previous && previous.status >= 3 && previous.fromMe !== false) {
        reportStatus(previous.item);
        void acknowledge(messageId, previous.item);
      }

      return new Promise((resolve) => {
        entry.resolve = resolve;
        const timer = setTimeout(() => {
          if (!entry.persisted) resolve(false);
          // Intentionally retain the message ID registration after timeout.
          // A late WhatsApp delivery/read acknowledgement must still be saved.
        }, timeoutMs);
        timer.unref?.();
      });
    },
    destroy() {
      destroyed = true;
      socket.ev.off("messages.update", onMessagesUpdate);
      tracked.clear();
      observed.clear();
    }
  };
}
