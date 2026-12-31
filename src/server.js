import "dotenv/config";
import express from "express";
import QRCode from "qrcode";
import helmet from "helmet";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startPairing, startQrPairing, getPairingStatus, markSessionLoggedOut, restoreSessions } from "./sessionManager.js";
import { isConfigured } from "./database.js";
import { normalizePhone } from "./phoneNumber.js";
import { hashPhoneNumber } from "./security.js";

const app = express();
const port = Number(process.env.PORT || 3000);
const filename = fileURLToPath(import.meta.url);
const dirname = path.dirname(filename);
const projectRoot = path.resolve(dirname, "..");

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", "data:"],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"]
    }
  }
}));
app.use(express.json({ limit: "8kb" }));

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  // A moderate IP-wide safety ceiling; do not let a carrier/NAT address
  // shared by many legitimate users exhaust the two-attempt pairing quota.
  limit: 300,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many requests. Please try again later." }
});

const pairingLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  // Mobile carriers may place many unrelated Indian users behind one public
  // IP. Apply the stricter pairing quota to the normalized phone number,
  // hashed before it is used as a rate-limit key.
  keyGenerator: request => {
    try {
      const phone = normalizePhone(
        typeof request.body?.phone === "string" ? request.body.phone : ""
      );
      return "phone:" + hashPhoneNumber(phone);
    } catch {
      return ipKeyGenerator(request.ip);
    }
  },
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Pairing limit reached for this number. Please wait before trying again." }
});

app.get("/api/health", (_request, response) => {
  response.set("Cache-Control", "no-store");
  response.json({ ok: true, service: "blix-xer-pairing", pairingConfigured: isConfigured() });
});

app.use("/api", apiLimiter);

app.post("/api/session/logout", async (request, response) => {
  response.set("Cache-Control", "no-store");
  const sessionCode = request.get("authorization")?.replace(/^Bearer\s+/i, "") || "";
  try {
    const updated = await markSessionLoggedOut(sessionCode);
    if (!updated) return response.status(401).json({ status: false, error: "Session ID is invalid or inactive." });
    console.info("[pairing] Confirmed WhatsApp logout recorded.");
    return response.json({ status: true });
  } catch (error) {
    console.error("[pairing] Could not record WhatsApp logout:", error?.message || "Unknown error");
    return response.status(503).json({ status: false, error: "Could not update the session status." });
  }
});

app.post("/api/pairing", pairingLimiter, async (request, response) => {
  response.set("Cache-Control", "no-store");
  try {
    const phone = normalizePhone(typeof request.body?.phone === "string" ? request.body.phone : "");
    const result = await startPairing(phone);
    response.status(201).json(result);
  } catch (error) {
    const status = Number(error?.statusCode) || 400;
    response.status(status).json({ error: error?.publicMessage || "Unable to start pairing. Please try again later." });
  }
});

app.post("/api/qr", pairingLimiter, async (_request, response) => {
  response.set("Cache-Control", "no-store");
  try {
    const result = await startQrPairing();
    const qrImage = await QRCode.toDataURL(result.qr, {
      errorCorrectionLevel: "M",
      margin: 2,
      width: 300
    });
    response.status(201).json({
      requestId: result.requestId,
      accessToken: result.accessToken,
      qrImage
    });
  } catch (error) {
    const status = Number(error?.statusCode) || 400;
    response.status(status).json({ error: error?.publicMessage || "Unable to start QR pairing. Please try again later." });
  }
});

app.get("/api/pairing/:requestId", async (request, response) => {
  response.set("Cache-Control", "no-store");
  const token = request.get("authorization")?.replace(/^Bearer\\s+/i, "") || "";
  const result = getPairingStatus(request.params.requestId, token);
  if (!result) return response.status(404).json({ error: "Pairing request expired or not found." });

  const { qr, ...status } = result;
  if (qr) {
    status.qrImage = await QRCode.toDataURL(qr, {
      errorCorrectionLevel: "M",
      margin: 2,
      width: 300
    });
  }
  response.json(status);
});

app.use(express.static(path.join(projectRoot, "public"), {
  extensions: ["html"],
  maxAge: 0,
  setHeaders(response) {
    response.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    response.setHeader("Pragma", "no-cache");
    response.setHeader("Expires", "0");
  }
}));

app.use((request, response) => {
  if (request.path.startsWith("/api/")) {
    return response.status(404).json({ error: "API route not found." });
  }
  return response.status(404).send("Page not found.");
});

app.listen(port, "0.0.0.0", () => {
  console.log(`BLIX-XER pairing service listening on port ${port}`);
  if (isConfigured()) {
    void restoreSessions().catch(() => {
      console.error("Saved sessions could not be restored. Check server configuration and database availability.");
    });
  } else {
    console.warn("Pairing is disabled until Supabase and encryption environment variables are configured.");
  }
});
