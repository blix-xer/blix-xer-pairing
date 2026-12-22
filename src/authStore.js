import {
  BufferJSON,
  initAuthCreds,
  makeCacheableSignalKeyStore,
  proto
} from "@whiskeysockets/baileys";
import pino from "pino";
import { getSupabase } from "./sessionManager.js";
import { decryptText, encryptText } from "./security.js";

const logger = pino({ level: "silent" });

function serialize(value) {
  return JSON.stringify(value, BufferJSON.replacer);
}

function deserialize(value) {
  return JSON.parse(value, BufferJSON.reviver);
}

export async function createDatabaseAuthState(sessionId) {
  const supabase = getSupabase();
  const { data: session, error } = await supabase
    .from("whatsapp_sessions")
    .select("encrypted_creds")
    .eq("id", sessionId)
    .single();

  if (error) throw new Error("Could not load the saved WhatsApp session.");

  const creds = session.encrypted_creds
    ? deserialize(decryptText(session.encrypted_creds, `${sessionId}:creds`))
    : initAuthCreds();

  const keys = {
    async get(type, ids) {
      if (!ids.length) return {};
      const { data, error: readError } = await supabase
        .from("whatsapp_session_keys")
        .select("key_id, encrypted_value")
        .eq("session_id", sessionId)
        .eq("key_type", type)
        .in("key_id", ids);

      if (readError) throw new Error("Could not read WhatsApp encryption keys.");

      const result = {};
      for (const row of data || []) {
        const context = `${sessionId}:key:${type}:${row.key_id}`;
        let value = deserialize(decryptText(row.encrypted_value, context));
        if (type === "app-state-sync-key") {
          value = proto.Message.AppStateSyncKeyData.fromObject(value);
        }
        result[row.key_id] = value;
      }
      return result;
    },

    async set(data) {
      for (const [type, entries] of Object.entries(data)) {
        for (const [keyId, value] of Object.entries(entries)) {
          const query = supabase
            .from("whatsapp_session_keys")
            .delete()
            .eq("session_id", sessionId)
            .eq("key_type", type)
            .eq("key_id", keyId);

          if (value === null) {
            const { error: deleteError } = await query;
            if (deleteError) throw new Error("Could not delete a WhatsApp session key.");
            continue;
          }

          const context = `${sessionId}:key:${type}:${keyId}`;
          const encryptedValue = encryptText(serialize(value), context);
          const { error: writeError } = await supabase
            .from("whatsapp_session_keys")
            .upsert({
              session_id: sessionId,
              key_type: type,
              key_id: keyId,
              encrypted_value: encryptedValue,
              updated_at: new Date().toISOString()
            });

          if (writeError) throw new Error("Could not save a WhatsApp session key.");
        }
      }
    },

    async clear() {
      const { error: clearError } = await supabase
        .from("whatsapp_session_keys")
        .delete()
        .eq("session_id", sessionId);
      if (clearError) throw new Error("Could not clear WhatsApp session keys.");
    }
  };

  return {
    state: {
      creds,
      keys: makeCacheableSignalKeyStore(keys, logger)
    },
    async saveCreds() {
      const encryptedCreds = encryptText(
        serialize(creds),
        `${sessionId}:creds`
      );
      const { error: saveError } = await supabase
        .from("whatsapp_sessions")
        .update({
          encrypted_creds: encryptedCreds,
          updated_at: new Date().toISOString()
        })
        .eq("id", sessionId);

      if (saveError) throw new Error("Could not save WhatsApp credentials.");
    }
  };
}