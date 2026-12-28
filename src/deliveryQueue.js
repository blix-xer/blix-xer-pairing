import { getSupabase } from "./database.js";

export const DELIVERY_STEPS = Object.freeze([1, 2, 3]);

export function deliveryMessageForStep(step, sessionCode) {
  if (step === 1) {
    return "Hey user, if you encounter any problems, report it by joining the given link\n\nhttps://chat.whatsapp.com/LgfqVRkygU892mQxtCFWVM?s=cl&p=a&iam=2";
  }
  if (step === 2) return sessionCode;
  if (step === 3) return "For any assistance, contact: +918075298454";
  throw new Error("Unknown Session ID delivery step.");
}

export function retryDelayMs(attempts) {
  const count = Math.max(1, Math.min(10, Number(attempts) || 1));
  return Math.min(15 * 60 * 1000, 5000 * (2 ** (count - 1)));
}

export async function ensureDeliveryQueue(sessionId) {
  const rows = DELIVERY_STEPS.map((step) => ({ session_id: sessionId, step }));
  const { error } = await getSupabase()
    .from("whatsapp_session_deliveries")
    .upsert(rows, { onConflict: "session_id,step", ignoreDuplicates: true });
  if (error) throw new Error("Could not initialize the persistent Session ID delivery queue.");
}

export async function claimNextDelivery(sessionId, workerId) {
  const { data, error } = await getSupabase().rpc("claim_whatsapp_session_delivery", {
    p_session_id: sessionId,
    p_worker_id: workerId,
    p_lease_seconds: 90
  });
  if (error) throw new Error("Could not claim the next Session ID delivery message.");
  return Array.isArray(data) ? (data[0] || null) : (data || null);
}

async function updateClaimedDelivery(delivery, workerId, changes, failureMessage) {
  const { data, error } = await getSupabase()
    .from("whatsapp_session_deliveries")
    .update({ ...changes, updated_at: new Date().toISOString() })
    .eq("id", delivery.id)
    .eq("lease_owner", workerId)
    .select("id")
    .maybeSingle();
  if (error || !data) throw new Error(failureMessage);
}

export async function markDeliveryAwaitingAck(delivery, workerId, messageId) {
  await updateClaimedDelivery(delivery, workerId, {
    state: "awaiting_ack",
    whatsapp_message_id: messageId
  }, "Could not persist the WhatsApp message acknowledgement state.");
}


export async function markDeliveryCompleteByMessageId(messageId) {
  if (!messageId) return false;
  const { data, error } = await getSupabase()
    .from("whatsapp_session_deliveries")
    .update({
      state: "delivered",
      delivered_at: new Date().toISOString(),
      lease_owner: null,
      lease_expires_at: null,
      last_error: null,
      updated_at: new Date().toISOString()
    })
    .eq("whatsapp_message_id", messageId)
    .neq("state", "delivered")
    .select("id")
    .maybeSingle();
  if (error) throw new Error("Could not persist the late WhatsApp delivery acknowledgement.");
  if (data) return true;

  const { data: existing, error: lookupError } = await getSupabase()
    .from("whatsapp_session_deliveries")
    .select("state")
    .eq("whatsapp_message_id", messageId)
    .maybeSingle();
  if (lookupError || existing?.state !== "delivered") {
    throw new Error("The WhatsApp acknowledgement did not match a persisted delivery record.");
  }
  return true;
}

export async function markDeliveryComplete(delivery, workerId) {
  await updateClaimedDelivery(delivery, workerId, {
    state: "delivered",
    delivered_at: new Date().toISOString(),
    lease_owner: null,
    lease_expires_at: null,
    last_error: null
  }, "Could not persist the confirmed WhatsApp message delivery.");
}

export async function scheduleDeliveryRetry(delivery, workerId, reason) {
  const delay = retryDelayMs(delivery.attempts);
  await updateClaimedDelivery(delivery, workerId, {
    state: "pending",
    next_attempt_at: new Date(Date.now() + delay).toISOString(),
    lease_owner: null,
    lease_expires_at: null,
    last_error: String(reason || "Delivery was not acknowledged.").slice(0, 300)
  }, "Could not persist the Session ID delivery retry.");
  return delay;
}

export async function isDeliveryQueueComplete(sessionId) {
  const { data, error } = await getSupabase()
    .from("whatsapp_session_deliveries")
    .select("step,state")
    .eq("session_id", sessionId);
  if (error) throw new Error("Could not verify the Session ID delivery queue.");
  return DELIVERY_STEPS.every((step) =>
    (data || []).some((row) => row.step === step && row.state === "delivered")
  );
}
