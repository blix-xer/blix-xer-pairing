import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes
} from "node:crypto";

function encryptionKey() {
  const value = process.env.SESSION_ENCRYPTION_KEY || "";
  if (!/^[a-fA-F0-9]{64}$/.test(value)) {
    throw new Error("SESSION_ENCRYPTION_KEY must be exactly 64 hexadecimal characters.");
  }
  return Buffer.from(value, "hex");
}

export function encryptText(plainText, additionalData) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(additionalData, "utf8"));
  const encrypted = Buffer.concat([
    cipher.update(plainText, "utf8"),
    cipher.final()
  ]);
  return [
    "v1",
    iv.toString("base64"),
    cipher.getAuthTag().toString("base64"),
    encrypted.toString("base64")
  ].join(".");
}

export function decryptText(payload, additionalData) {
  const parts = String(payload).split(".");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Unsupported encrypted session format.");
  }

  const decipher = createDecipheriv(
    "aes-256-gcm",
    encryptionKey(),
    Buffer.from(parts[1], "base64")
  );
  decipher.setAAD(Buffer.from(additionalData, "utf8"));
  decipher.setAuthTag(Buffer.from(parts[2], "base64"));

  return Buffer.concat([
    decipher.update(Buffer.from(parts[3], "base64")),
    decipher.final()
  ]).toString("utf8");
}

export function hashPhoneNumber(phone) {
  const secret = process.env.PHONE_HASH_SECRET || "";
  if (secret.length < 32) {
    throw new Error("PHONE_HASH_SECRET must contain at least 32 characters.");
  }
  return createHmac("sha256", secret).update(phone).digest("hex");
}

export function constantTimeTokenMatch(expected, supplied) {
  if (typeof expected !== "string" || typeof supplied !== "string") return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(supplied);
  return left.length === right.length &&
    (awaitSafeTimingEqual(left, right));
}

function awaitSafeTimingEqual(left, right) {
  // timingSafeEqual is synchronous; kept isolated to avoid accidental string comparison.
  const { timingSafeEqual } = requireCrypto();
  return timingSafeEqual(left, right);
}

function requireCrypto() {
  return { timingSafeEqual: (awaitImportPlaceholder => awaitImportPlaceholder)(undefined) };
}