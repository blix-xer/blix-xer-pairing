import { BufferJSON, initAuthCreds } from "@whiskeysockets/baileys";
import makeWASocket, { Browsers, DisconnectReason, jidNormalizedUser } from "@whiskeysockets/baileys";
import pino from "pino";
import {
  randomBytes,
  randomUUID
} from "node:crypto";
import { createDatabaseAuthState } from "./authStore.js";
import { getSupabase, isConfigured } from "./database.js";
import { encryptText, hashPhoneNumber, constantTimeTokenMatch } from "./security.js";
import { normalizePhone } from "./phoneNumber.js";
import { createDeliveryAckTracker } from "./deliveryAck.js";
import {
  ensureDeliveryQueue,
  claimNextDelivery,
  markDeliveryAwaitingAck,
  markDeliveryCompleteByMessageId,
  scheduleDeliveryRetry as persistDeliveryRetry,
  isDeliveryQueueComplete,
  deliveryMessageForStep,
  retryDelayMs
} from "./deliveryQueue.js";

const logger = pino({ level: "silent" });
const sockets = new Map();
const requests = new Map();


function makeSessionCode() {
  return `Blix-xer:${randomBytes(5).toString("hex")}`;
}

async function setStatus(sessionId, status) {
  const { error } = await getSupabase()
    .from("whatsapp_sessions")
    .update({ status, updated_at: new Date().toISOString() })
    .eq("id", sessionId);
  if (error) throw new Error("Could not update the session status.");
}

async function removeSession(sessionId) {
  const { error } = await getSupabase()
    .from("whatsapp_sessions")
    .delete()
    .eq("id", sessionId);
  if (error) throw new Error("Could not remove the incomplete session.");
}

function withTimeout(promise, timeoutMs, stage) {
  let timeout;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timeout = setTimeout(() => {
        reject(new Error(`${stage} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
    })
  ]).finally(() => clearTimeout(timeout));
}

const deliveryRetryTimers = new Map();
const deliveryWorkers = new Map();

function scheduleDeliveryRetry(sessionId, socket, requestState, flushAuthSaves, ackTracker, delayMs) {
  const previous = deliveryRetryTimers.get(sessionId);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(() => {
    deliveryRetryTimers.delete(sessionId);
    if (sockets.get(sessionId) !== socket) return;
    void deliverSessionCode(sessionId, socket, requestState, flushAuthSaves, ackTracker);
  }, Math.max(1000, delayMs));
  timer.unref?.();
  deliveryRetryTimers.set(sessionId, timer);
}

async function runSessionDelivery(sessionId, socket, requestState, flushAuthSaves, ackTracker) {
  const { data: session, error: readError } = await getSupabase()
    .from("whatsapp_sessions")
    .select("session_code, session_id_delivered")
    .eq("id", sessionId)
    .single();

  if (readError || !session) {
    if (requestState) requestState.status = "awaiting_delivery";
    throw new Error("The saved Session ID could not be loaded for delivery.");
  }

  if (session.session_id_delivered) {
    await flushAuthSaves();
    if (sockets.get(sessionId) === socket) {
      sockets.delete(sessionId);
      try { socket.end(undefined); } catch {}
    }
    if (requestState) {
      requestState.sessionIdDelivered = true;
      requestState.status = "connected";
    }
    return;
  }

  if (!socket.user?.id) {
    if (requestState) requestState.status = "awaiting_delivery";
    throw new Error("WhatsApp socket has no connected account JID.");
  }

  if (requestState) requestState.status = "syncing";
  console.info("[pairing] Waiting for WhatsApp connection to settle before Session ID delivery.");
  await new Promise((resolve) => setTimeout(resolve, 5000));
  if (sockets.get(sessionId) !== socket) return;

  await ensureDeliveryQueue(sessionId);
  const recipientJid = jidNormalizedUser(socket.user.id);
  const recipientDomain = recipientJid.includes("@")
    ? recipientJid.slice(recipientJid.lastIndexOf("@"))
    : "unknown";
  const workerId = randomUUID();

  while (sockets.get(sessionId) === socket) {
    const delivery = await claimNextDelivery(sessionId, workerId);

    if (!delivery) {
      const complete = await isDeliveryQueueComplete(sessionId);
      if (!complete) {
        if (requestState) requestState.status = "awaiting_delivery";
        scheduleDeliveryRetry(sessionId, socket, requestState, flushAuthSaves, ackTracker, 15000);
        return;
      }

      console.info("[pairing] All three delivery messages are acknowledged. Saving final credentials.");
      await withTimeout(flushAuthSaves(), 30000, "Credential persistence");

      const { data: updatedSession, error: updateError } = await withTimeout(
        getSupabase()
          .from("whatsapp_sessions")
          .update({
            session_id_delivered: true,
            updated_at: new Date().toISOString()
          })
          .eq("id", sessionId)
          .eq("session_id_delivered", false)
          .select("id")
          .maybeSingle(),
        20000,
        "Session handoff database update"
      );

      if (updateError) throw new Error("Could not finalize the Session ID handoff.");
      if (!updatedSession) {
        const { data: currentSession, error: verifyError } = await getSupabase()
          .from("whatsapp_sessions")
          .select("session_id_delivered")
          .eq("id", sessionId)
          .single();
        if (verifyError || !currentSession?.session_id_delivered) {
          throw new Error("The Session ID handoff was not confirmed in the database.");
        }
      }

      if (requestState) {
        requestState.sessionIdDelivered = true;
        requestState.status = "connected";
      }
      console.info("[pairing] Session ID handoff recorded successfully in Supabase.");
      if (sockets.get(sessionId) === socket) {
        sockets.delete(sessionId);
        try { socket.end(undefined); } catch {}
      }
      return;
    }

    let sentMessage;
    try {
      const messageText = deliveryMessageForStep(delivery.step, session.session_code);
      if (requestState) requestState.status = "sending";
      console.info("[pairing] Sending queued private delivery message:", {
        step: delivery.step,
        attempt: delivery.attempts,
        recipientDomain
      });
      sentMessage = await socket.sendMessage(recipientJid, { text: messageText });
      if (!sentMessage?.key?.id) {
        throw new Error("WhatsApp did not return a message identifier.");
      }

      await markDeliveryAwaitingAck(delivery, workerId, sentMessage.key.id);
    } catch (error) {
      const delay = retryDelayMs(delivery.attempts);
      try {
        await persistDeliveryRetry(delivery, workerId, "WhatsApp send failed before delivery acknowledgement.");
      } catch {
        console.error("[pairing] Could not persist the send retry; the delivery lease will expire for recovery.");
      }
      if (requestState) requestState.status = "awaiting_delivery";
      console.warn("[pairing] Queued message send failed; it will be retried.", {
        step: delivery.step,
        retryDelayMs: delay,
        errorName: error?.name || "Error"
      });
      scheduleDeliveryRetry(sessionId, socket, requestState, flushAuthSaves, ackTracker, delay);
      return;
    }

    if (requestState) requestState.status = "awaiting_delivery";
    console.info("[pairing] Waiting for queued message delivery acknowledgement:", {
      step: delivery.step
    });
    const acknowledged = await ackTracker.waitFor(sentMessage.key.id, 45000);

    if (!acknowledged) {
      let delay = 95000;
      try {
        delay = await persistDeliveryRetry(
          delivery,
          workerId,
          "WhatsApp delivery acknowledgement was not received before timeout."
        );
      } catch {
        console.error("[pairing] Acknowledgement timed out and retry state could not be saved; the lease will expire for recovery.");
      }
      if (requestState) requestState.status = "awaiting_delivery";
      console.warn("[pairing] Message delivery remains unconfirmed; queued retry scheduled.", {
        step: delivery.step,
        retryDelayMs: delay
      });
      scheduleDeliveryRetry(sessionId, socket, requestState, flushAuthSaves, ackTracker, delay);
      return;
    }

    console.info("[pairing] Delivery acknowledgement confirmed and saved:", { step: delivery.step });
  }
}

async function deliverSessionCode(sessionId, socket, requestState = null, flushAuthSaves = async () => {}, ackTracker) {
  const active = deliveryWorkers.get(sessionId);
  if (active) {
    if (active.socket === socket) return active.promise;
    return active.promise.finally(() => {
      if (sockets.get(sessionId) === socket) {
        void deliverSessionCode(sessionId, socket, requestState, flushAuthSaves, ackTracker);
      }
    });
  }

  const worker = runSessionDelivery(sessionId, socket, requestState, flushAuthSaves, ackTracker)
    .catch((error) => {
      if (requestState) {
        requestState.sessionIdDelivered = false;
        requestState.status = "awaiting_delivery";
      }
      console.error("[pairing] Persistent Session ID delivery worker failed:", {
        errorName: error?.name || "Error",
        statusCode: error?.output?.statusCode || error?.statusCode || null
      });
      if (sockets.get(sessionId) === socket) {
        scheduleDeliveryRetry(sessionId, socket, requestState, flushAuthSaves, ackTracker, 30000);
      }
    })
    .finally(() => {
      if (deliveryWorkers.get(sessionId)?.promise === worker) deliveryWorkers.delete(sessionId);
    });

  deliveryWorkers.set(sessionId, { socket, promise: worker });
  return worker;
}

function makeSocketOptions(auth) {
  return {
    auth: auth.state,
    logger,
    browser: Browsers.ubuntu("BLIX-XER Pairing"),
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false
  };
}

async function launchSocket(sessionId, phoneNumber = null, requestState = null) {
  const previous = sockets.get(sessionId);
  if (previous) {
    try { previous.end(undefined); } catch {}
    sockets.delete(sessionId);
  }

  const auth = await createDatabaseAuthState(sessionId);
  const socket = makeWASocket(makeSocketOptions(auth));
  sockets.set(sessionId, socket);
  const ackTracker = createDeliveryAckTracker(socket, {
    onAcknowledged: async (messageId) => {
      const persisted = await markDeliveryCompleteByMessageId(messageId);
      if (persisted) console.info("[pairing] Delivery acknowledgement persisted by WhatsApp message ID.");
    },
    onStatus: ({ status, fromMe, failureCodes }) => {
      console.info("[pairing] WhatsApp delivery status update:", {
        status,
        fromMe: fromMe === null ? "omitted" : fromMe,
        failureCodes
      });
    }
  });

  let pairingRequested = false;
  let deliveryStarted = false;
  let saveQueue = Promise.resolve();
  let saveError = null;
  const flushAuthSaves = async () => {
    await saveQueue;
    if (saveError) throw new Error("The final WhatsApp credential snapshot could not be saved.");
  };

  socket.ev.on("creds.update", () => {
    saveQueue = saveQueue.then(async () => {
      saveError = null;
      await auth.saveCreds();
    }).catch((error) => {
      saveError = error;
      console.error("A WhatsApp credential update could not be saved.");
    });
  });

  socket.ev.on("connection.update", (update) => {
    if (sockets.get(sessionId) !== socket) return;

    const { connection, lastDisconnect, qr } = update;
    if (connection) console.info("[pairing] WhatsApp connection state:", connection);

    if (
      phoneNumber &&
      !socket.authState.creds.registered &&
      !pairingRequested &&
      (connection === "connecting" || Boolean(qr))
    ) {
      // Baileys pairing-code mode does not require the QR payload itself.
      // Wait briefly for the websocket to initialize, then request the code.
      pairingRequested = true;
      const pairingTimer = setTimeout(() => {
        if (sockets.get(sessionId) !== socket || socket.authState.creds.registered) return;
        console.info("[pairing] Requesting WhatsApp pairing code.");
        void socket.requestPairingCode(phoneNumber).then((code) => {
          console.info("[pairing] WhatsApp pairing code generated.");
          if (requestState) {
            requestState.code = code;
            requestState.status = "pending";
            requestState.resolveCode(code);
          }
        }).catch((error) => {
          console.error("[pairing] Pairing code request failed:", {
            name: error?.name || "Error",
            statusCode: error?.output?.statusCode || error?.statusCode || null
          });
          if (requestState) requestState.rejectCode(error);
        });
      }, 3000);
      pairingTimer.unref?.();
    }

    if (connection === "open") {
      if (requestState) requestState.status = "syncing";
      void setStatus(sessionId, "connected").catch(() => {
        console.error("Could not mark a WhatsApp session as connected.");
      });

      if (requestState?.expiryTimer) {
        clearTimeout(requestState.expiryTimer);
        requestState.expiryTimer = null;
      }

      if (!deliveryStarted) {
        deliveryStarted = true;
        void deliverSessionCode(sessionId, socket, requestState, flushAuthSaves, ackTracker).catch(() => {
          if (requestState) requestState.status = "awaiting_delivery";
          console.error("[pairing] Session handoff could not safely complete because authentication was not fully saved.");
        });
      }
    }

    if (connection === "close") {
      ackTracker.destroy();
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      console.warn("[pairing] WhatsApp connection closed:", {
        statusCode: statusCode || null,
        errorName: lastDisconnect?.error?.name || "UnknownError"
      });
      if (statusCode === DisconnectReason.loggedOut) {
        if (requestState) {
          requestState.status = "logged_out";
          requestState.rejectCode(new Error("WhatsApp logged out before pairing completed."));
        }
        void setStatus(sessionId, "logged_out").catch(() => {});
        sockets.delete(sessionId);
        return;
      }

      if (statusCode === DisconnectReason.restartRequired) {
        // Baileys requires a fresh socket after 515. Do not reconnect until the
        // latest credentials have been durably written; otherwise the next
        // socket can authenticate with stale pre-pairing credentials and get 401.
        void flushAuthSaves().then(() => new Promise((resolve) => {
          setTimeout(resolve, 1200);
        })).then(() => {
          if (sockets.get(sessionId) !== socket) return;
          return launchSocket(sessionId, null, requestState);
        }).catch(() => {
          console.error("[pairing] Required WhatsApp reconnect was stopped because the latest credentials could not be persisted.");
          if (requestState) requestState.status = "failed";
        });
        return;
      }

      if (requestState && !socket.authState.creds.registered) {
        requestState.status = "failed";
        requestState.rejectCode(new Error("WhatsApp connection closed before pairing completed."));
        void setStatus(sessionId, "failed").catch(() => {});
        sockets.delete(sessionId);
        return;
      }

      if (socket.authState.creds.registered) {
        setTimeout(() => {
          if (sockets.get(sessionId) !== socket) return;
          void launchSocket(sessionId).catch(() => {
            console.error("A saved WhatsApp session could not reconnect.");
          });
        }, 3000);
      }
    }
  });

  return socket;
}

export async function startPairing(rawPhone) {
  if (!isConfigured()) {
    const error = new Error("Pairing service is not configured yet. The administrator must connect Supabase and set the server secrets.");
    error.statusCode = 503;
    error.publicMessage = error.message;
    throw error;
  }

  const phone = normalizePhone(rawPhone);
  const phoneHash = hashPhoneNumber(phone);
  const supabase = getSupabase();

  const { data: existing, error: lookupError } = await supabase
    .from("whatsapp_sessions")
    .select("id, status")
    .eq("phone_hash", phoneHash)
    .maybeSingle();

  if (lookupError) throw new Error("Could not check for an existing WhatsApp session.");
  if (existing && ["pending", "connected"].includes(existing.status)) {
    const error = new Error("This WhatsApp number already has a pending or connected session.");
    error.statusCode = 409;
    error.publicMessage = error.message;
    throw error;
  }
  if (existing) await removeSession(existing.id);

  const sessionId = randomUUID();
  const sessionCode = makeSessionCode();
  const requestId = randomUUID();
  const accessToken = randomBytes(32).toString("base64url");
  const initialCreds = encryptText(
    JSON.stringify(initAuthCreds(), BufferJSON.replacer),
    `${sessionId}:creds`
  );

  const { error: insertError } = await supabase
    .from("whatsapp_sessions")
    .insert({
      id: sessionId,
      phone_hash: phoneHash,
      session_code: sessionCode,
      encrypted_creds: initialCreds,
      status: "pending"
    });

  if (insertError) {
    // Two requests for the same number can pass the initial lookup at nearly
    // the same time. The database's unique phone_hash index is the final
    // concurrency guard; report that race as the same safe duplicate response.
    if (insertError.code === "23505") {
      const error = new Error("This WhatsApp number already has a pending or connected session.");
      error.statusCode = 409;
      error.publicMessage = error.message;
      throw error;
    }
    throw new Error("Could not create a new WhatsApp session.");
  }

  let resolveCode;
  let rejectCode;
  const codePromise = new Promise((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  void codePromise.catch(() => {});

  const requestState = {
    accessToken,
    status: "starting",
    code: null,
    resolveCode,
    rejectCode
  };
  requests.set(requestId, requestState);

  const requestCleanup = setTimeout(() => requests.delete(requestId), 60 * 60 * 1000);
  requestCleanup.unref?.();

  const expiry = setTimeout(() => {
    const current = requests.get(requestId);
    if (current && !["connected", "awaiting_delivery"].includes(current.status)) {
      current.status = "failed";
      const socket = sockets.get(sessionId);
      if (socket) {
        try { socket.end(undefined); } catch {}
        sockets.delete(sessionId);
      }
      void removeSession(sessionId).catch(() => {});
    }
  }, 5 * 60 * 1000);
  requestState.expiryTimer = expiry;
  expiry.unref?.();

  try {
    await launchSocket(sessionId, phone, requestState);
    let codeTimer;
    const code = await Promise.race([
      codePromise,
      new Promise((_, reject) => {
        codeTimer = setTimeout(() => reject(new Error("WhatsApp did not provide a pairing code in time.")), 45000);
        codeTimer.unref?.();
      })
    ]).finally(() => clearTimeout(codeTimer));

    return { requestId, accessToken, code };
  } catch (error) {
    console.error("[pairing] Pairing startup failed:", {
      name: error?.name || "Error",
      statusCode: error?.output?.statusCode || error?.statusCode || null
    });
    requestState.status = "failed";
    const socket = sockets.get(sessionId);
    if (socket) {
      try { socket.end(undefined); } catch {}
      sockets.delete(sessionId);
    }
    await removeSession(sessionId).catch(() => {});
    const publicError = new Error("Could not generate a pairing code. Please wait a moment and try again.");
    publicError.statusCode = 502;
    publicError.publicMessage = publicError.message;
    throw publicError;
  }
}

export function getPairingStatus(requestId, suppliedToken) {
  const requestState = requests.get(requestId);
  if (!requestState || !constantTimeTokenMatch(requestState.accessToken, suppliedToken)) {
    return null;
  }
  return { status: requestState.status, sessionIdDelivered: requestState.sessionIdDelivered === true };
}

export async function markSessionLoggedOut(sessionCode) {
  if (!/^Blix-xer:[a-fA-F0-9]{10}$/.test(sessionCode || "")) {
    return false;
  }

  const supabase = getSupabase();
  const { data: session, error: lookupError } = await supabase
    .from("whatsapp_sessions")
    .select("id, status")
    .eq("session_code", sessionCode)
    .eq("session_id_delivered", true)
    .maybeSingle();

  if (lookupError) throw new Error("Could not verify the WhatsApp session logout.");
  if (!session || !["connected", "logged_out"].includes(session.status)) return false;
  if (session.status === "logged_out") return true;

  const { data: updated, error: updateError } = await supabase
    .from("whatsapp_sessions")
    .update({ status: "logged_out", updated_at: new Date().toISOString() })
    .eq("id", session.id)
    .eq("status", "connected")
    .select("id")
    .maybeSingle();

  if (updateError) throw new Error("Could not record the WhatsApp session logout.");
  return Boolean(updated);
}

export async function restoreSessions() {
  if (!isConfigured()) return;
  const supabase = getSupabase();
  const staleBefore = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  await supabase.from("whatsapp_sessions")
    .delete()
    .eq("status", "pending")
    .lt("created_at", staleBefore);

  const { data, error } = await supabase
    .from("whatsapp_sessions")
    .select("id, status, session_id_delivered")
    .eq("status", "connected")
    .eq("session_id_delivered", false);

  if (error) throw new Error("Could not load saved WhatsApp sessions.");

  for (const session of data || []) {
    try {
      await launchSocket(session.id);
      await new Promise((resolve) => setTimeout(resolve, 1200));
    } catch {
      console.error("A saved WhatsApp session could not be started.");
    }
  }
}