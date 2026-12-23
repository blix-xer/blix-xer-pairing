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

  const phone = document.querySelector("#phone").value.trim();
  if (!/^[0-9]{8,15}$/.test(phone)) {
    statusElement.textContent = "Enter 8–15 digits, including your country code.";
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
        pairStatusElement.textContent = "WhatsApp is ready. Preparing and sending your Session ID privately…";
        statusElement.textContent = "Sending your Session ID to your WhatsApp chat.";
        codeElement.textContent = "SENDING…";
      }
      if (data.status === "awaiting_delivery") {
        pairStatusElement.textContent = "Session ID sent. Waiting for WhatsApp to confirm delivery…";
        statusElement.textContent = "Keep this page open while delivery is confirmed.";
        codeElement.textContent = "VERIFYING…";
      }
      if (data.status === "delivery_failed") {
        pairStatusElement.textContent = "WhatsApp connected, but delivery confirmation did not arrive. Keep this page open and contact the service administrator before trying again.";
        statusElement.textContent = "Connection succeeded, but the private Session ID message needs attention.";
        codeElement.textContent = "CONNECTED";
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