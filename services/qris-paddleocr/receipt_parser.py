"""Layout-aware Indonesian QRIS payment receipt parser for PaddleOCR output.

Designed to work with PaddleOCR bounding-box tuples ``(box, text, confidence)``
as well as plain-text lines. Keeps all field extraction deterministic so it can
be unit-tested without loading heavy inference weights.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime, timezone, timedelta
from typing import Any, Iterable, Sequence

MAX_QRIS_AMOUNT = 10_000_000

ID_MONTHS = {
    "jan": 1, "januari": 1, "january": 1,
    "feb": 2, "februari": 2, "february": 2,
    "mar": 3, "maret": 3, "march": 3,
    "apr": 4, "april": 4,
    "mei": 5, "may": 5,
    "jun": 6, "juni": 6, "june": 6,
    "jul": 7, "juli": 7, "july": 7,
    "agu": 8, "agt": 8, "agustus": 8, "aug": 8, "august": 8,
    "sep": 9, "sept": 9, "september": 9,
    "okt": 10, "oktober": 10, "oct": 10, "october": 10,
    "nov": 11, "november": 11,
    "des": 12, "desember": 12, "dec": 12, "december": 12,
}

TZ_OFFSETS = {
    "WIB": "+07:00",
    "WITA": "+08:00",
    "WIT": "+09:00",
}

TOTAL_LABELS = (
    "total bayar",
    "total pembayaran",
    "total transaksi",
    "total transfer",
    "jumlah bayar",
    "jumlah pembayaran",
    "nominal pembayaran",
    "nominal transaksi",
    "nominal",
    "total",
    "jumlah",
)

IGNORED_AMOUNT_LABELS = (
    "biaya admin",
    "biaya layanan",
    "biaya transaksi",
    "admin fee",
    "saldo",
    "balance",
    "cashback",
    "diskon",
    "promo",
    "potongan",
    "poin",
    "coins",
    "koin",
)

MERCHANT_LABELS = (
    "nama merchant",
    "merchant",
    "penerima",
    "bayar ke",
    "pembayaran ke",
    "transfer ke",
    "tujuan",
    "dibayar ke",
    "paid to",
    "merchant name",
)

REF_PATTERNS = (
    re.compile(r"\b(?:RRN|No\.?\s*Ref(?:erensi)?|Nomor\s*Ref(?:erensi)?|Ref(?:erence)?\s*(?:ID|No)?|ID\s*Transaksi|Kode\s*Transaksi|Retrieval\s*Ref)\s*[:#-]?\s*([A-Z0-9][A-Z0-9_-]{5,39})\b", re.IGNORECASE),
    re.compile(r"\b([0-9]{12,20})\b"),
)

CURRENCY_RE = re.compile(
    r"(?:(?:RP|IDR)\.?\s*)?([0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,]00)?|[0-9]{4,8}(?:[.,]00)?)\b",
    re.IGNORECASE,
)

EXPLICIT_CURRENCY_RE = re.compile(
    r"\b(?:RP|IDR)\.?\s*([0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,]00)?|[0-9]{1,8}(?:[.,]00)?)\b",
    re.IGNORECASE,
)

APP_PATTERNS = (
    ("GoPay", re.compile(r"\bgopay\b|\bgobiz\b|\bgojek\b", re.IGNORECASE)),
    ("DANA", re.compile(r"\bdana\b", re.IGNORECASE)),
    ("BCA", re.compile(r"\bm-?bca\b|\bmybca\b|\bbca\s+mobile\b|\bbank\s+bca\b", re.IGNORECASE)),
    ("BRI", re.compile(r"\bbrimo\b|\bbank\s+bri\b|\bbri\b", re.IGNORECASE)),
    ("Mandiri", re.compile(r"\blivin\b|\bmandiri\b", re.IGNORECASE)),
    ("SeaBank", re.compile(r"\bseabank\b", re.IGNORECASE)),
    ("Bank Jago", re.compile(r"\bbank\s+jago\b|\bjago\b", re.IGNORECASE)),
    ("ShopeePay", re.compile(r"\bshopeepay\b|\bshopee\b", re.IGNORECASE)),
    ("OVO", re.compile(r"\bovo\b", re.IGNORECASE)),
    ("BNI", re.compile(r"\bwondr\b|\bbni\s+mobile\b|\bbank\s+bni\b", re.IGNORECASE)),
    ("BSI", re.compile(r"\bbyond\b|\bbsi\s+mobile\b|\bbank\s+syariah\b", re.IGNORECASE)),
    ("LinkAja", re.compile(r"\blinkaja\b", re.IGNORECASE)),
)


@dataclass
class OcrBlock:
    text: str
    confidence: float
    x_min: float = 0.0
    y_center: float = 0.0
    height: float = 20.0


def parse_idr_int(raw: str) -> int | None:
    text = re.sub(r"^(?:IDR|RP)\.?\s*", "", str(raw or "").strip(), flags=re.IGNORECASE)
    text = re.sub(r"\s+", "", text)
    if not text:
        return None
    if re.fullmatch(r"\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?", text):
        parts = text.split(",")
        if len(parts) == 2 and not re.fullmatch(r"0{1,2}", parts[1]):
            return None
        text = parts[0].replace(".", "")
    elif re.fullmatch(r"\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?", text):
        parts = text.split(".")
        if len(parts) == 2 and not re.fullmatch(r"0{1,2}", parts[1]):
            return None
        text = parts[0].replace(",", "")
    elif re.fullmatch(r"\d+[.,]\d{2}", text):
        if not text.endswith(("00",)):
            return None
        text = text[:-3]
    if not text.isdigit():
        return None
    val = int(text)
    if val <= 0 or val > MAX_QRIS_AMOUNT:
        return None
    return val


def normalize_ocr_blocks(raw_items: Sequence[Any]) -> list[OcrBlock]:
    blocks: list[OcrBlock] = []
    for idx, item in enumerate(raw_items or []):
        if isinstance(item, OcrBlock):
            if item.text.strip():
                blocks.append(item)
            continue
        if isinstance(item, dict):
            txt = str(item.get("text", "")).strip()
            if not txt:
                continue
            conf = float(item.get("confidence", 0.9))
            box = item.get("box")
            x_min, y_center, height = _box_metrics(box, idx)
            blocks.append(OcrBlock(txt, conf, x_min, y_center, height))
            continue
        if isinstance(item, (list, tuple)) and len(item) >= 2:
            if isinstance(item[0], (list, tuple)) and len(item[0]) == 4:
                box = item[0]
                if isinstance(item[1], (list, tuple)) and len(item[1]) >= 2:
                    txt, conf = str(item[1][0]).strip(), float(item[1][1])
                elif len(item) >= 3:
                    txt, conf = str(item[1]).strip(), float(item[2])
                else:
                    txt, conf = str(item[1]).strip(), 0.9
                if txt:
                    x_min, y_center, height = _box_metrics(box, idx)
                    blocks.append(OcrBlock(txt, conf, x_min, y_center, height))
                continue
        txt = str(item or "").strip()
        if txt:
            blocks.append(OcrBlock(txt, 0.9, 0.0, float(idx * 30), 20.0))
    return blocks


def _box_metrics(box: Any, fallback_idx: int) -> tuple[float, float, float]:
    try:
        xs = [float(pt[0]) for pt in box]
        ys = [float(pt[1]) for pt in box]
        x_min = min(xs)
        y_min, y_max = min(ys), max(ys)
        return x_min, (y_min + y_max) / 2.0, max(8.0, y_max - y_min)
    except Exception:
        return 0.0, float(fallback_idx * 30), 20.0


def group_blocks_into_rows(blocks: Sequence[OcrBlock]) -> list[list[OcrBlock]]:
    if not blocks:
        return []
    ordered = sorted(blocks, key=lambda b: (b.y_center, b.x_min))
    rows: list[list[OcrBlock]] = []
    for block in ordered:
        placed = False
        for row in rows:
            avg_y = sum(b.y_center for b in row) / len(row)
            tol = max(12.0, min(b.height for b in row) * 0.65)
            if abs(block.y_center - avg_y) <= tol:
                row.append(block)
                placed = True
                break
        if not placed:
            rows.append([block])
    for row in rows:
        row.sort(key=lambda b: b.x_min)
    rows.sort(key=lambda r: sum(b.y_center for b in r) / len(r))
    return rows


def extract_payment_status(full_text: str) -> str:
    lower = full_text.lower()
    if any(k in lower for k in ("transaksi gagal", "pembayaran gagal", "transfer gagal", "dibatalkan", "ditolak", "failed", "expired", "kedaluwarsa")):
        return "FAILED"
    if any(k in lower for k in ("sedang diproses", "menunggu pembayaran", "pending", "processing", "dalam proses")):
        return "PENDING"
    if any(k in lower for k in ("pembayaran berhasil", "transaksi berhasil", "transfer berhasil", "berhasil dibayar", "sukses", "berhasil", "payment successful", "succeeded", "completed", "lunas")):
        return "SUCCESS"
    return "UNKNOWN"


def extract_payer_app(full_text: str) -> str:
    for app_name, pattern in APP_PATTERNS:
        if pattern.search(full_text):
            return app_name
    return ""


def extract_datetime_iso(rows_text: Sequence[str]) -> str:
    combined = "\n".join(rows_text)
    # Pattern 1: 02 Des 2026, 21:45(:10)? (WIB|WITA|WIT)?
    m1 = re.search(
        r"\b(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})(?:[,.\s•|-]+(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?)?(?:\s*(WIB|WITA|WIT))?\b",
        combined,
        re.IGNORECASE,
    )
    if m1:
        day, mon_str, year = int(m1.group(1)), m1.group(2).lower(), int(m1.group(3))
        month = ID_MONTHS.get(mon_str)
        if month and 1 <= day <= 31 and 2020 <= year <= 2035:
            hour = int(m1.group(4) or 0)
            minute = int(m1.group(5) or 0)
            second = int(m1.group(6) or 0)
            tz = TZ_OFFSETS.get((m1.group(7) or "WIB").upper(), "+07:00")
            if 0 <= hour <= 23 and 0 <= minute <= 59 and 0 <= second <= 59:
                return f"{year:04d}-{month:02d}-{day:02d}T{hour:02d}:{minute:02d}:{second:02d}{tz}"

    # Pattern 2: DD/MM/YYYY HH:MM(:SS)? or DD-MM-YYYY
    m2 = re.search(
        r"\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})[,\s•|-]+(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?(?:\s*(WIB|WITA|WIT))?\b",
        combined,
        re.IGNORECASE,
    )
    if m2:
        day, month, year = int(m2.group(1)), int(m2.group(2)), int(m2.group(3))
        hour, minute, second = int(m2.group(4)), int(m2.group(5)), int(m2.group(6) or 0)
        tz = TZ_OFFSETS.get((m2.group(7) or "WIB").upper(), "+07:00")
        if 1 <= month <= 12 and 1 <= day <= 31 and 0 <= hour <= 23 and 0 <= minute <= 59:
            return f"{year:04d}-{month:02d}-{day:02d}T{hour:02d}:{minute:02d}:{second:02d}{tz}"

    # Pattern 3: YYYY-MM-DD HH:MM(:SS)?
    m3 = re.search(
        r"\b(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\s*(WIB|WITA|WIT))?\b",
        combined,
        re.IGNORECASE,
    )
    if m3:
        tz = TZ_OFFSETS.get((m3.group(7) or "WIB").upper(), "+07:00")
        sec = m3.group(6) or "00"
        return f"{m3.group(1)}-{m3.group(2)}-{m3.group(3)}T{m3.group(4)}:{m3.group(5)}:{sec}{tz}"
    return ""


def extract_reference(rows_text: Sequence[str]) -> str:
    for line in rows_text:
        m = REF_PATTERNS[0].search(line)
        if m:
            candidate = m.group(1).strip()
            if not candidate.upper().startswith(("RP", "IDR")):
                return candidate[:120]
    for idx, line in enumerate(rows_text):
        lower = line.lower()
        if any(k in lower for k in ("rrn", "no. ref", "no ref", "referensi", "id transaksi", "kode transaksi")):
            if idx + 1 < len(rows_text):
                nxt = re.sub(r"[^A-Za-z0-9_-]", "", rows_text[idx + 1].strip())
                if 6 <= len(nxt) <= 40:
                    return nxt
    return ""


def extract_merchant_name(rows: Sequence[Sequence[OcrBlock]], merchant_hint: str = "") -> str:
    rows_text = [" ".join(b.text for b in r).strip() for r in rows]

    # 1. Explicit key-value row (label on left, merchant on right) or next row
    for idx, row in enumerate(rows):
        row_text = rows_text[idx]
        lower = row_text.lower()
        for label in MERCHANT_LABELS:
            if label in lower:
                after = re.split(re.escape(label), row_text, maxsplit=1, flags=re.IGNORECASE)[-1]
                after = re.sub(r"^[\s:.-]+", "", after).strip()
                if len(after) >= 3 and not EXPLICIT_CURRENCY_RE.search(after):
                    return after[:100]
                if idx + 1 < len(rows_text):
                    nxt = rows_text[idx + 1].strip()
                    if len(nxt) >= 3 and not EXPLICIT_CURRENCY_RE.search(nxt):
                        return nxt[:100]

    # 2. If merchant_hint was passed, verify exact token overlap in OCR text (never invent!)
    if merchant_hint:
        hint_tokens = [t for t in re.split(r"[^A-Z0-9]+", merchant_hint.upper()) if len(t) >= 3]
        if hint_tokens:
            for line in rows_text:
                line_tokens = set(re.split(r"[^A-Z0-9]+", line.upper()))
                if all(tok in line_tokens for tok in hint_tokens):
                    return line[:100]
    return ""


def extract_amount_with_score(rows: Sequence[Sequence[OcrBlock]]) -> tuple[int | None, float, list[str]]:
    warnings: list[str] = []
    scored_candidates: list[tuple[int, int, float]] = []  # (priority, amount, conf)
    rows_text = [" ".join(b.text for b in r).strip() for r in rows]

    for idx, row in enumerate(rows):
        line = rows_text[idx]
        lower = line.lower()
        row_conf = sum(b.confidence for b in row) / max(1, len(row))
        if any(bad in lower for bad in IGNORED_AMOUNT_LABELS):
            continue

        is_total_row = any(lbl in lower for lbl in TOTAL_LABELS)
        explicit_matches = EXPLICIT_CURRENCY_RE.findall(line)
        raw_matches = explicit_matches if explicit_matches else (CURRENCY_RE.findall(line) if is_total_row else [])

        for raw_num in raw_matches:
            val = parse_idr_int(raw_num)
            if val is None:
                continue
            priority = 3 if (is_total_row and explicit_matches) else (2 if is_total_row else 1)
            scored_candidates.append((priority, val, row_conf))

        # Handle split label on row i, currency amount directly below on row i+1
        if is_total_row and not raw_matches and idx + 1 < len(rows):
            nxt_line = rows_text[idx + 1]
            nxt_conf = sum(b.confidence for b in rows[idx + 1]) / max(1, len(rows[idx + 1]))
            for raw_num in EXPLICIT_CURRENCY_RE.findall(nxt_line) or CURRENCY_RE.findall(nxt_line):
                val = parse_idr_int(raw_num)
                if val is not None:
                    scored_candidates.append((3, val, nxt_conf))

    if not scored_candidates:
        return None, 0.0, ["AMOUNT_NOT_FOUND"]

    max_priority = max(c[0] for c in scored_candidates)
    top = [c for c in scored_candidates if c[0] == max_priority]
    unique_top_amounts = {c[1] for c in top}
    if max_priority >= 2 and len(unique_top_amounts) > 1:
        warnings.append("MULTIPLE_CONFLICTING_TOTALS")

    # Prefer highest confidence, then largest total amount among top-priority rows
    best = max(top, key=lambda c: (round(c[2], 3), c[1]))
    return best[1], best[2], warnings


def parse_qris_receipt_blocks(
    raw_items: Sequence[Any],
    *,
    merchant_hint: str = "",
    extra_warnings: Iterable[str] = (),
) -> dict[str, Any]:
    blocks = normalize_ocr_blocks(raw_items)
    warnings = list(dict.fromkeys(w for w in extra_warnings if w))
    if len(blocks) < 2:
        warnings.append("SPARSE_OCR_TEXT")

    rows = group_blocks_into_rows(blocks)
    rows_text = [" ".join(b.text for b in r).strip() for r in rows]
    full_text = "\n".join(rows_text)

    amount, amount_conf, amount_warnings = extract_amount_with_score(rows)
    warnings.extend(w for w in amount_warnings if w not in warnings)

    merchant_name = extract_merchant_name(rows, merchant_hint=merchant_hint)
    tx_datetime = extract_datetime_iso(rows_text)
    tx_ref = extract_reference(rows_text)
    payment_status = extract_payment_status(full_text)
    payer_app = extract_payer_app(full_text)

    mean_conf = sum(b.confidence for b in blocks) / len(blocks) if blocks else 0.0
    combined_conf = round((amount_conf * 0.6 + mean_conf * 0.4) if amount is not None else mean_conf * 0.5, 4)
    if combined_conf < 0.70 and "LOW_OCR_CONFIDENCE" not in warnings:
        warnings.append("LOW_OCR_CONFIDENCE")

    return {
        "extraction": {
            "amount": amount,
            "merchant_name": merchant_name or None,
            "transaction_datetime": tx_datetime or None,
            "transaction_reference": tx_ref or None,
            "payment_status": payment_status,
            "payer_app": payer_app or None,
            "confidence": combined_conf,
        },
        "quality_warnings": warnings,
        "line_count": len(rows_text),
        "raw_lines": rows_text[:40],
    }
