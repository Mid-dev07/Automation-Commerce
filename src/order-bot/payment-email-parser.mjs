import { extractIdrAmountFromText, sha256Hex } from "./payment-mutations.mjs";

export const DEFAULT_TRUSTED_EMAIL_DOMAINS = Object.freeze([
  "gojek.com",
  "gobiz.co.id",
  "gopay.co.id",
  "jago.com",
  "seabank.co.id",
  "bca.co.id",
  "klikbca.com",
  "bankmandiri.co.id",
  "bri.co.id",
  "bni.co.id",
  "bankbsi.co.id",
  "dana.id",
  "ovo.id",
  "shopee.co.id",
  "linkaja.id"
]);

const EMAIL_INCOMING_KEYWORDS = [
  "pembayaran masuk",
  "pembayaran diterima",
  "pembayaran berhasil diterima",
  "pembayaran qris",
  "transaksi qris",
  "dana masuk",
  "uang masuk",
  "saldo masuk",
  "transfer masuk",
  "kredit rekening",
  "berhasil menerima",
  "menerima pembayaran",
  "menerima dana",
  "menerima transfer",
  "payment received",
  "incoming transfer",
  "qris payment received",
  "anda menerima",
  "kamu menerima"
];

const EMAIL_REJECT_KEYWORDS = [
  "transfer keluar",
  "pembayaran berhasil ke",
  "berhasil transfer ke",
  "debit rekening",
  "penarikan dana",
  "pencairan dana",
  "settlement harian",
  "laporan harian",
  "laporan transaksi harian",
  "rekap transaksi",
  "ringkasan transaksi",
  "daily settlement",
  "daily summary",
  "kode otp",
  "one time password",
  "jangan bagikan",
  "cashback",
  "promo",
  "voucher",
  "gagal",
  "ditolak",
  "dibatalkan",
  "expired",
  "kedaluwarsa"
];

function clean(value, max = 512) {
  return String(value ?? "").trim().slice(0, max);
}

export function extractEmailAddress(rawFrom) {
  const text = clean(rawFrom, 320);
  if (!text) return "";
  const angle = text.match(/<([^<>@\s]+@[^<>@\s]+)>/);
  const candidate = (angle ? angle[1] : text.match(/([^\s<>@,;:"']+@[^\s<>@,;:"']+)/)?.[1] || "").toLowerCase().trim();
  return candidate;
}

export function extractEmailDomain(rawFrom) {
  const email = extractEmailAddress(rawFrom);
  const at = email.lastIndexOf("@");
  return at > 0 ? email.slice(at + 1) : "";
}

export function isTrustedBankEmailSender(rawFrom, extraAllowlistCsv = "") {
  const domain = extractEmailDomain(rawFrom);
  if (!domain) return false;
  const extra = String(extraAllowlistCsv || "")
    .split(",")
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
  if (extra.includes("*")) return true;
  const email = extractEmailAddress(rawFrom);
  for (const allowed of [...DEFAULT_TRUSTED_EMAIL_DOMAINS, ...extra]) {
    if (allowed.includes("@")) {
      if (email === allowed) return true;
    } else if (domain === allowed || domain.endsWith("." + allowed)) {
      return true;
    }
  }
  return false;
}

function detectEmailBankProvider(domain, combinedText) {
  const hay = `${domain} ${combinedText}`.toLowerCase();
  if (/gobiz|gopay|gojek/.test(hay)) return "email:gopay_merchant";
  if (/jago/.test(hay)) return "email:bank_jago";
  if (/seabank/.test(hay)) return "email:seabank";
  if (/bca|klikbca/.test(hay)) return "email:bca";
  if (/mandiri|livin/.test(hay)) return "email:mandiri";
  if (/bri\.co|brimo/.test(hay)) return "email:bri";
  if (/bni\.co/.test(hay)) return "email:bni";
  if (/bankbsi|\bbsi\b/.test(hay)) return "email:bsi";
  if (/dana\.id/.test(hay)) return "email:dana";
  if (/ovo\.id/.test(hay)) return "email:ovo";
  if (/shopee/.test(hay)) return "email:shopee";
  return domain ? `email:${domain.slice(0, 60)}` : "email:bank_alert";
}

function extractTransactionReference(text) {
  const input = clean(text, 4000);
  const m = input.match(/\b(?:RRN|No\.?\s*Ref(?:erensi)?|Ref(?:erence)?\s*(?:ID|No)?|ID\s*Transaksi)\s*[:#-]?\s*([A-Z0-9_-]{6,40})\b/i);
  return m ? m[1] : "";
}

export function parsePaymentAlertEmail(payload, options = {}) {
  const from = clean(payload?.from || payload?.sender, 320);
  const subject = clean(payload?.subject || payload?.title, 300);
  const body = clean(payload?.text || payload?.body || payload?.body_text, 4000);
  const messageId = clean(payload?.message_id || payload?.notification_id || payload?.id, 200);
  const receivedAt = clean(payload?.received_at, 64);
  const domain = extractEmailDomain(from);
  const sourceApp = detectEmailBankProvider(domain, `${subject} ${body}`);
  const combined = `${subject}\n${body}`.trim();
  const lower = combined.toLowerCase();

  if (!combined) {
    return { accepted: false, reason: "EMPTY_EMAIL", sourceApp, from, title: subject, body, amount: null, reference: "", messageId, receivedAt };
  }

  const requireTrustedSender = options?.requireTrustedSender !== false;
  if (requireTrustedSender && !isTrustedBankEmailSender(from, options?.extraTrustedSenders || "")) {
    return { accepted: false, reason: "UNTRUSTED_EMAIL_SENDER", sourceApp, from, title: subject, body, amount: null, reference: "", messageId, receivedAt };
  }

  for (const rejectWord of EMAIL_REJECT_KEYWORDS) {
    if (lower.includes(rejectWord)) {
      return { accepted: false, reason: "NON_INCOMING_EMAIL", sourceApp, from, title: subject, body, amount: null, reference: "", messageId, receivedAt };
    }
  }

  const hasIncoming = EMAIL_INCOMING_KEYWORDS.some(word => lower.includes(word));
  if (!hasIncoming) {
    return { accepted: false, reason: "NO_INCOMING_KEYWORD", sourceApp, from, title: subject, body, amount: null, reference: "", messageId, receivedAt };
  }

  const amount = extractIdrAmountFromText(combined);
  if (amount === null) {
    return { accepted: false, reason: "AMOUNT_NOT_FOUND", sourceApp, from, title: subject, body, amount: null, reference: "", messageId, receivedAt };
  }

  const reference = extractTransactionReference(combined);
  return {
    accepted: true,
    reason: "PARSED",
    sourceApp,
    from,
    title: subject.slice(0, 200),
    body: body.slice(0, 1000),
    amount,
    reference,
    messageId,
    receivedAt
  };
}

export async function buildEmailMutationDedupeKey(parsed) {
  if (parsed.messageId) {
    return sha256Hex(`email_mid:${parsed.messageId}`);
  }
  if (parsed.reference) {
    return sha256Hex(`email_ref:${parsed.sourceApp}:${parsed.reference}:${parsed.amount ?? ""}`);
  }
  const normalized = `${parsed.sourceApp}|${parsed.amount ?? ""}|${parsed.title.toLowerCase()}|${parsed.body.slice(0, 300).toLowerCase()}`;
  return sha256Hex(`email_msg:${normalized}`);
}
