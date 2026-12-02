import { validateWebhookTargetUrl } from "./payment-webhooks.mjs";

const DEFAULT_PADDLE_TIMEOUT_MS = 10_000;

function clean(value, max = 256) {
  return String(value ?? "").trim().slice(0, max);
}

export function isPaddleOcrConfigured(env) {
  const url = clean(env?.PADDLE_OCR_URL, 1024);
  const secret = clean(env?.PADDLE_OCR_SECRET, 256);
  if (!url || !secret) return false;
  return validateWebhookTargetUrl(url).ok;
}

export function getOcrAutoApproveMaxAmount(env) {
  const raw = clean(env?.QRIS_OCR_AUTO_APPROVE_MAX_AMOUNT, 32);
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

export async function runPaddleReceiptOcr(env, input, fetchImpl = fetch) {
  const rawUrl = clean(env?.PADDLE_OCR_URL, 1024);
  const secret = clean(env?.PADDLE_OCR_SECRET, 256);
  const urlCheck = validateWebhookTargetUrl(rawUrl);
  if (!urlCheck.ok || !secret) {
    return { status: "FALLBACK", engine: "paddleocr", reason: "PADDLE_OCR_NOT_CONFIGURED" };
  }

  const timeoutMs = Math.max(
    2000,
    Math.min(25_000, Number(env?.PADDLE_OCR_TIMEOUT_MS || DEFAULT_PADDLE_TIMEOUT_MS) || DEFAULT_PADDLE_TIMEOUT_MS)
  );

  const payload = {
    image_base64: String(input?.imageBase64 || ""),
    mime_type: clean(input?.mimeType || "image/jpeg", 64),
    expected_amount: Number.isSafeInteger(Number(input?.expectedAmount)) ? Number(input.expectedAmount) : null,
    merchant_name: clean(input?.merchantName || "", 120),
    order_id: clean(input?.orderId || "", 80)
  };

  if (!payload.image_base64) {
    return { status: "FALLBACK", engine: "paddleocr", reason: "IMAGE_BASE64_MISSING" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(urlCheck.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "Seiton-OrderBot-OCR/1.0",
        "X-OCR-Secret": secret
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    if (!response.ok) {
      return {
        status: "FALLBACK",
        engine: "paddleocr",
        reason: `PADDLE_OCR_HTTP_${response.status}`
      };
    }

    let data;
    try {
      data = await response.json();
    } catch {
      return { status: "FALLBACK", engine: "paddleocr", reason: "PADDLE_OCR_INVALID_JSON" };
    }

    if (!data || data.ok !== true || !data.extraction || typeof data.extraction !== "object") {
      return {
        status: "FALLBACK",
        engine: "paddleocr",
        reason: clean(data?.error || "PADDLE_OCR_MALFORMED_RESPONSE", 120)
      };
    }

    const ext = data.extraction;
    const rawConf = Number(ext.confidence);
    const qualityWarnings = Array.isArray(data.quality_warnings)
      ? data.quality_warnings.map(w => clean(w, 80)).filter(Boolean).slice(0, 10)
      : [];

    return {
      status: "EXTRACTED",
      engine: "paddleocr",
      modelVersion: clean(data.model_version || "paddleocr-custom", 80),
      qualityWarnings,
      extraction: {
        amount: ext.amount ?? ext.amount_idr ?? null,
        merchant_name: clean(ext.merchant_name || "", 100),
        transaction_datetime: clean(ext.transaction_datetime || ext.transaction_at || "", 100),
        transaction_reference: clean(ext.transaction_reference || ext.reference || "", 120),
        payment_status: clean(ext.payment_status || "UNKNOWN", 40).toUpperCase(),
        payer_app: clean(ext.payer_app || "", 60),
        confidence: Number.isFinite(rawConf) ? Math.max(0, Math.min(1, rawConf)) : null
      },
      reason: ""
    };
  } catch (error) {
    const isAbort = error?.name === "AbortError";
    return {
      status: "FALLBACK",
      engine: "paddleocr",
      reason: isAbort ? "PADDLE_OCR_TIMEOUT" : clean(error?.message || "PADDLE_OCR_NETWORK_ERROR", 120)
    };
  } finally {
    clearTimeout(timer);
  }
}
