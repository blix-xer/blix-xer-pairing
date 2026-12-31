const statusElement = document.querySelector("#status");
const pairButton = document.querySelector("#pair-button");
const pairForm = document.querySelector("#pair-form");
const resultElement = document.querySelector("#result");
const resultLabel = document.querySelector("#result-label");
const qrImageElement = document.querySelector("#qr-image");
const codeElement = document.querySelector("#pair-code");
const pairStatusElement = document.querySelector("#pair-status");
const phoneField = document.querySelector("#phone-field");
const phoneInput = document.querySelector("#phone");
const qrModeButton = document.querySelector("#qr-mode");
const codeModeButton = document.querySelector("#code-mode");

let selectedMode = "qr";
let pollController = null;
let lastQrImage = null;

function selectMode(mode) {
  selectedMode = mode;
  const isQr = mode === "qr";
  qrModeButton.classList.toggle("selected", isQr);
  codeModeButton.classList.toggle("selected", !isQr);
  qrModeButton.setAttribute("aria-pressed", String(isQr));
  codeModeButton.setAttribute("aria-pressed", String(!isQr));
  phoneField.hidden = isQr;
  phoneInput.required = !isQr;
  pairButton.textContent = isQr ? "GENERATE QR CODE" : "GENERATE PAIRING CODE";
  resultElement.hidden = true;
  lastQrImage = null;
  statusElement.textContent = isQr
    ? "Generate a QR code, then scan it using WhatsApp Linked devices."
    : "Enter your WhatsApp number to request a one-time pairing code.";
  if (pollController) pollController.abort();
}

qrModeButton.addEventListener("click", () => selectMode("qr"));
codeModeButton.addEventListener("click", () => selectMode("code"));

pairForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (pollController) pollController.abort();

  let phone = "";
  if (selectedMode === "code") {
    phone = phoneInput.value.trim();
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
  }

  pairButton.disabled = true;
  pairButton.textContent = selectedMode === "qr" ? "GENERATING QR CODE…" : "REQUESTING CODE…";
  resultElement.hidden = true;
  statusElement.textContent = selectedMode === "qr"
    ? "Connecting securely and preparing your QR code…"
    : "Connecting securely. This may take a few seconds.";

  try {
    const response = await fetch(selectedMode === "qr" ? "/api/qr" : "/api/pairing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(selectedMode === "qr" ? {} : { phone }),
      cache: "no-store"
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Pairing request failed.");

    if (selectedMode === "qr") {
      resultLabel.textContent = "SCAN THIS QR WITH WHATSAPP";
      lastQrImage = data.qrImage;
      qrImageElement.src = data.qrImage;
      qrImageElement.hidden = false;
      codeElement.hidden = true;
      pairStatusElement.textContent = "WhatsApp → Linked devices → Link a device. Scan this QR code.";
      statusElement.textContent = "Keep this page open until WhatsApp confirms the connection.";
    } else {
      resultLabel.textContent = "YOUR PAIRING CODE";
      qrImageElement.hidden = true;
      codeElement.textContent = data.code;
      codeElement.hidden = false;
      pairStatusElement.textContent = "WhatsApp → Linked devices → Link a device → Link with phone number instead.";
      statusElement.textContent = "Enter this code in WhatsApp on the phone number you submitted. Do not share it.";
    }

    resultElement.hidden = false;
    pollController = new AbortController();
    void pollStatus(data.requestId, data.accessToken, pollController.signal);
  } catch (error) {
    statusElement.textContent = error.message || "Unable to start pairing.";
  } finally {
    pairButton.disabled = false;
    pairButton.textContent = selectedMode === "qr" ? "GENERATE QR CODE" : "GENERATE PAIRING CODE";
  }
});

async function pollStatus(requestId, accessToken, signal) {
  const deadline = Date.now() + 60 * 60 * 1000;

  while (Date.now() < deadline && !signal.aborted) {
    try {
      const response = await fetch(`/api/pairing/${encodeURIComponent(requestId)}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: "no-store",
        signal
      });
      if (!response.ok) throw new Error("Pairing status expired. Start a new request.");
      const data = await response.json();

      if (selectedMode === "qr" && data.qrImage && data.qrImage !== lastQrImage) {
        lastQrImage = data.qrImage;
        qrImageElement.src = data.qrImage;
        qrImageElement.hidden = false;
      }

      if (data.status === "connected" && data.sessionIdDelivered) {
        pairStatusElement.textContent = "Connected. WhatsApp accepted your Session ID for private delivery to your own chat.";
        statusElement.textContent = "WhatsApp pairing completed successfully. Your linked session is ready.";
        qrImageElement.hidden = true;
        codeElement.textContent = "CONNECTED";
        codeElement.hidden = false;
        return;
      }
      if (data.status === "syncing") {
        pairStatusElement.textContent = "WhatsApp connected. Saving your encrypted session before the Session ID handoff…";
        statusElement.textContent = "Please wait while the secure handoff completes.";
        qrImageElement.hidden = true;
        codeElement.textContent = "SYNCING…";
        codeElement.hidden = false;
      }
      if (data.status === "sending") {
        pairStatusElement.textContent = "Secure session saved. Sending your Session ID privately to your own WhatsApp chat…";
        statusElement.textContent = "Please wait for the private message.";
        qrImageElement.hidden = true;
        codeElement.textContent = "SENDING…";
        codeElement.hidden = false;
      }
      if (data.status === "awaiting_delivery") {
        pairStatusElement.textContent = "WhatsApp is connected. The service is safely completing the one-time Session ID handoff.";
        statusElement.textContent = "Please keep this page open while delivery completes.";
        qrImageElement.hidden = true;
        codeElement.textContent = "DELIVERING…";
        codeElement.hidden = false;
      }
      if (data.status === "delivery_failed") {
        pairStatusElement.textContent = "WhatsApp connected, but the one-time Session ID handoff could not be confirmed.";
        statusElement.textContent = "Do not create another session immediately. Check the WhatsApp chat and service status first.";
        qrImageElement.hidden = true;
        codeElement.textContent = "DELIVERY ISSUE";
        codeElement.hidden = false;
        return;
      }
      if (data.status === "failed" || data.status === "logged_out") {
        pairStatusElement.textContent = "This pairing attempt did not complete. You can start a new attempt.";
        statusElement.textContent = "Pairing attempt ended before the session was connected.";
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
    pairStatusElement.textContent = "The status check expired. Start a new pairing request if the device was not linked.";
  }
}

selectMode("qr");
