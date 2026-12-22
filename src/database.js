import { createClient } from "@supabase/supabase-js";

let supabaseClient;

export function isConfigured() {
  return Boolean(
    process.env.SUPABASE_URL &&
    (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY) &&
    /^[a-fA-F0-9]{64}$/.test(process.env.SESSION_ENCRYPTION_KEY || "") &&
    (process.env.PHONE_HASH_SECRET || "").length >= 32
  );
}

export function getSupabase() {
  if (!isConfigured()) throw new Error("Pairing service is not configured.");
  if (!supabaseClient) {
    const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
    supabaseClient = createClient(process.env.SUPABASE_URL, key, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }
    });
  }
  return supabaseClient;
}