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

const logger = pino({ level: "silent" });
const sockets = new Map();
const requests = new Map();


function createDeliveryAckWaiter(socket) {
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
      if (!messageId || item?.key?.fromMe !== true || !Number.isFinite(status) || status < 3) continue;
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
        timer.unref?.();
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

async function deliverSessionCode(sessionId, socket, requestState = null, flushAuthSaves = async () => {}) {
  const { data: session, error: readError } = await getSupabase()
    .from("whatsapp_sessions")
    .select("session_code, session_id_delivered")
    .eq("id", sessionId)
    .single();

  if (readError || !session) {
    if (requestState) requestState.status = "delivery_failed";
    console.error("[pairing] The saved Session ID could not be loaded for delivery.");
    return;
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
    if (requestState) {
      requestState.sessionIdDelivered = false;
      requestState.status = "delivery_failed";
    }
    console.error("[pairing] Session ID delivery skipped: WhatsApp socket has no user JID.");
    return;
  }

  if (requestState) requestState.status = "syncing";
  console.info("[pairing] Waiting for WhatsApp connection to settle before Session ID delivery.");
  await new Promise((resolve) => setTimeout(resolve, 5000));

  if (sockets.get(sessionId) !== socket) {
    console.warn("[pairing] Session ID delivery paused because the WhatsApp connection changed during sync.");
    return;
  }

  // Normalize the account JID before sending. Linked-device JIDs may contain
  // a device suffix; sending to that raw device JID can route the self-chat
  // message incorrectly or make it invisible in the account's normal chat.
  const recipientJid = jidNormalizedUser(socket.user.id);
  const recipientDomain = recipientJid.includes("@")
    ? recipientJid.slice(recipientJid.lastIndexOf("@"))
    : "unknown";

  let sentMessage;
  const deliveryAck = createDeliveryAckWaiter(socket);
  try {
    if (requestState) requestState.status = "sending";
    console.info("[pairing] Sending private Session ID message:", { recipientDomain });

    sentMessage = await socket.sendMessage(recipientJid, {
      text: `BLIX-XER SESSION CONNECTED

Your Session ID:
${session.session_code}

Keep this ID private. Do not share your WhatsApp credentials or pairing code.`
    });

    const returnedRemoteJid = sentMessage?.key?.remoteJid;
    const returnedRemoteDomain = typeof returnedRemoteJid === "string" && returnedRemoteJid.includes("@")
      ? returnedRemoteJid.slice(returnedRemoteJid.lastIndexOf("@"))
      : "unknown";

    console.info("[pairing] WhatsApp sendMessage returned:", {
      recipientDomain,
      returnedRemoteDomain,
      messageKeyReturned: Boolean(sentMessage?.key?.id),
      fromMe: sentMessage?.key?.fromMe === true
    });

    if (!sentMessage?.key?.id) {
      throw new Error("WhatsApp did not return a message identifier.");
    }
  } catch (error) {
    deliveryAck.cancel();
    if (requestState) {
      requestState.sessionIdDelivered = false;
      requestState.status = "delivery_failed";
    }
    console.error("[pairing] WhatsApp Session ID send failed:", {
      errorName: error?.name || "Error",
      statusCode: error?.output?.statusCode || error?.statusCode || null
    });
    return;
  }

  if (requestState) requestState.status = "awaiting_delivery";
  console.info("[pairing] WhatsApp accepted the Session ID message; waiting for its delivery acknowledgement.");

  const deliveryConfirmed = await deliveryAck.waitFor(sentMessage.key.id, 45000);
  if (!deliveryConfirmed) {
    if (requestState) {
      requestState.sessionIdDelivered = false;
      requestState.status = "delivery_failed";
    }
    console.warn("[pairing] Session ID delivery was not acknowledged before the verification timeout.");
    return;
  }

  console.info("[pairing] WhatsApp confirmed delivery of the Session ID message.");

  try {
    // Persist the final credential snapshot before advertising the handoff.
    console.info("[pairing] Saving the final WhatsApp credential snapshot.");
    await withTimeout(flushAuthSaves(), 30000, "Credential persistence");
    console.info("[pairing] Final WhatsApp credential snapshot saved.");

    console.info("[pairing] Recording Session ID handoff state in Supabase.");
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

    if (updateError) throw updateError;
    if (!updatedSession) throw new Error("Session handoff state was not updated.");

    if (requestState) {
      requestState.sessionIdDelivered = true;
      requestState.status = "connected";
    }
    console.info("[pairing] Session ID handoff recorded successfully in Supabase.");

    // Relinquish the WhatsApp connection so SPIDER-MD is the only active client.
    if (sockets.get(sessionId) === socket) {
      sockets.delete(sessionId);
      try { socket.end(undefined); } catch {}
    }
  } catch (error) {
    if (requestState) {
      requestState.sessionIdDelivered = false;
      requestState.status = "delivery_failed";
    }
    console.error("[pairing] Session ID was sent, but the handoff could not be finalized:", {
      errorName: error?.name || "Error",
      errorMessage: error?.message || "Unknown error",
      statusCode: error?.code || error?.statusCode || null
    });
  }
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
        void deliverSessionCode(sessionId, socket, requestState, flushAuthSaves).catch(() => {
          if (requestState) requestState.status = "delivery_failed";
          console.error("[pairing] Session handoff could not safely complete because authentication was not fully saved.");
        });
      }
    }

    if (connection === "close") {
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

  const requestCleanup = setTimeout(() => requests.delete(requestId), 10 * 60 * 1000);
  requestCleanup.unref?.();

  const expiry = setTimeout(() => {
    const current = requests.get(requestId);
    if (current && !["connected", "delivery_failed"].includes(current.status)) {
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