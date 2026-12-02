/**
 * Seiton.id Zero-HP Bank/Merchant Email Mutation Poller (Google Apps Script)
 *
 * Cara setup (100% cloud, tanpa aplikasi HP Android):
 * 1. Buka https://script.google.com memakai akun Gmail yang menerima email notifikasi mutasi bank/merchant.
 * 2. Paste skrip ini, lalu buka Project Settings -> Script Properties dan tambahkan:
 *    - SEITON_INGEST_URL : https://seiton-order-bot.<subdomain>.workers.dev/api/v1/mutations/email-ingest
 *    - SEITON_DEVICE_TOKEN : dt_... (dibuat dari Admin Dashboard -> Metode Pembayaran -> Buat Device Token)
 * 3. Jalankan fungsi setupPaymentEmailTrigger() sekali untuk mengaktifkan polling otomatis tiap 1 menit.
 */

const SEITON_PROCESSED_LABEL = "Seiton-Mutasi-Diproses";
const SEITON_SEARCH_QUERY =
  'newer_than:1d -label:"Seiton-Mutasi-Diproses" ' +
  '(from:(gobiz.co.id OR gopay.co.id OR gojek.com OR jago.com OR seabank.co.id OR bca.co.id OR klikbca.com OR bankmandiri.co.id OR bri.co.id OR bni.co.id OR bankbsi.co.id OR dana.id OR ovo.id OR shopee.co.id) ' +
  'AND ("pembayaran" OR "QRIS" OR "dana masuk" OR "uang masuk" OR "transfer masuk" OR "payment received"))';

function setupPaymentEmailTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  for (const t of triggers) {
    if (t.getHandlerFunction() === "pollBankPaymentEmails") {
      ScriptApp.deleteTrigger(t);
    }
  }
  ScriptApp.newTrigger("pollBankPaymentEmails")
    .timeBased()
    .everyMinutes(1)
    .create();
  Logger.log("Trigger pollBankPaymentEmails (setiap 1 menit) aktif.");
}

function getOrCreateProcessedLabel_() {
  return GmailApp.getUserLabelByName(SEITON_PROCESSED_LABEL)
    || GmailApp.createLabel(SEITON_PROCESSED_LABEL);
}

function pollBankPaymentEmails() {
  const props = PropertiesService.getScriptProperties();
  const ingestUrl = String(props.getProperty("SEITON_INGEST_URL") || "").trim();
  const deviceToken = String(props.getProperty("SEITON_DEVICE_TOKEN") || "").trim();
  if (!ingestUrl || !deviceToken) {
    throw new Error("Set Script Properties SEITON_INGEST_URL dan SEITON_DEVICE_TOKEN terlebih dahulu.");
  }

  const processedLabel = getOrCreateProcessedLabel_();
  const threads = GmailApp.search(SEITON_SEARCH_QUERY, 0, 20);
  if (!threads.length) return;

  for (const thread of threads) {
    const messages = thread.getMessages();
    let allHandled = true;
    for (const msg of messages) {
      const payload = {
        from: msg.getFrom(),
        subject: msg.getSubject(),
        text: msg.getPlainBody().slice(0, 4000),
        message_id: msg.getHeader("Message-ID") || msg.getId(),
        received_at: msg.getDate().toISOString()
      };
      const response = UrlFetchApp.fetch(ingestUrl, {
        method: "post",
        contentType: "application/json",
        headers: {
          "X-Device-Token": deviceToken
        },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      });
      const code = response.getResponseCode();
      if (code < 200 || code >= 300) {
        allHandled = false;
        Logger.log("Gagal mengirim email " + payload.message_id + " -> HTTP " + code);
      }
    }
    if (allHandled) {
      thread.addLabel(processedLabel);
    }
  }
}
