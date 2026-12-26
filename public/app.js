const statusElement = document.querySelector("#status");
const pairButton = document.querySelector("#pair-button");
const pairForm = document.querySelector("#pair-form");
const resultElement = document.querySelector("#result");
const codeElement = document.querySelector("#pair-code");
const pairStatusElement = document.querySelector("#pair-status");

let pollController = null;

pairForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (pollController) pollController.abort();

  const phoneInput = document.querySelector("#phone").value.trim();
  let phone = phoneInput;
  if (!/^[+\\d\\s().-]+$/.test(phone)) {
    statusElement.textContent = "Enter a valid phone number. You may use +, spaces, brackets, or hyphens.";
    return;
  }
  phone = phone.replace(/[\\s().-]/g, "");
  if (phone.startsWith("+")) phone = phone.slice(1);
  if (phone.startsWith("00")) phone = phone.slice(2);
  if (/^0[6-9]\\d{9}$/.test(phone)) phone = "91" + phone.slice(1);
  else if (/^[6-9]\\d{9}$/.test(phone)) phone = "91" + phone;
  if (!/^\\d{8,15}$/.test(phone)) {
    statusElement.textContent = "Enter a valid international number (8–15 digits), including the country code.";
    return;
  }

  pairButton.disabled = true;
  pairButton.textContent = "REQUESTING CODE…";
  resultElement.hidden = true;
  statusElement.textContent = "Connecting securely. This may take a few seconds.";

  try {
    const response = await fetch("/api/pairing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Pairing request failed.");

    codeElement.textContent = data.code;
    pairStatusElement.textContent = "Open WhatsApp → Linked devices → Link a device → Link with phone number instead.";
    resultElement.hidden = false;
    statusElement.textContent = "Enter this code in WhatsApp on the phone number you submitted. Do not share it.";

    pollController = new AbortController();
    pollStatus(data.requestId, data.accessToken, pollController.signal);
  } catch (error) {
    statusElement.textContent = error.message || "Unable to request a pairing code.";
  } finally {
    pairButton.disabled = false;
    pairButton.textContent = "GENERATE PAIRING CODE";
  }
});

async function pollStatus(requestId, accessToken, signal) {
  const deadline = Date.now() + 5 * 60 * 1000;

  while (Date.now() < deadline && !signal.aborted) {
    try {
      const response = await fetch(`/api/pairing/${encodeURIComponent(requestId)}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: "no-store",
        signal
      });
      if (!response.ok) throw new Error("Pairing status expired. Request a new code.");
      const data = await response.json();

      if (data.status === "connected" && data.sessionIdDelivered) {
        pairStatusElement.textContent = "Connected! Your Session ID has been sent privately to your WhatsApp chat.";
        statusElement.textContent = "WhatsApp pairing completed successfully.";
        codeElement.textContent = "CONNECTED";
        return;
      }
      if (data.status === "syncing") {
        pairStatusElement.textContent = "WhatsApp connected. Syncing securely before creating and sending your Session ID…";
        statusElement.textContent = "Please keep this page open while WhatsApp finishes syncing.";
        codeElement.textContent = "SYNCING…";
      }
      if (data.status === "sending") {
        pairStatusElement.textContent = "✓ WhatsApp connected. ✓ Secure sync complete. Sending your Session ID privately…";
        statusElement.textContent = "Please keep this page open while the private message is sent.";
        codeElement.textContent = "SENDING…";
      }
      if (data.status === "awaiting_delivery") {
        pairStatusElement.textContent = "✓ WhatsApp connected. ✓ Secure sync complete. WhatsApp accepted the message; waiting for device-delivery confirmation…";
        statusElement.textContent = "The Session ID has been submitted to WhatsApp. Keep this page open while delivery is checked.";
        codeElement.textContent = "VERIFYING…";
      }
      if (data.status === "delivery_failed") {
        pairStatusElement.textContent = "✓ WhatsApp connected. ✓ Secure sync complete. Session ID delivery is NOT confirmed. Do not pair again; contact the service administrator.";
        statusElement.textContent = "Your WhatsApp session is connected, but the Session ID message was not confirmed as delivered.";
        codeElement.textContent = "DELIVERY UNCONFIRMED";
        return;
      }
      if (data.status === "failed" || data.status === "logged_out") {
        pairStatusElement.textContent = "Pairing did not complete. Please request a new code.";
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 2500));
    } catch (error) {
      if (signal.aborted) return;
      statusElement.textContent = error.message || "Unable to check pairing status.";
      return;
    }
  }

  if (!signal.aborted) {
    pairStatusElement.textContent = "This pairing request expired. Please request a new code.";
  }
}