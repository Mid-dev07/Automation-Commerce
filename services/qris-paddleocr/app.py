"""FastAPI inference server for custom/fine-tuned PaddleOCR QRIS receipt verification."""

from __future__ import annotations

import base64
import hmac
import io
import os
from typing import Any

import cv2
import numpy as np
from fastapi import FastAPI, Header, HTTPException
from PIL import Image
from pydantic import BaseModel, Field

from receipt_parser import parse_qris_receipt_blocks

OCR_SECRET = os.getenv("PADDLE_OCR_SECRET", "").strip()
REC_MODEL_DIR = os.getenv("PADDLE_REC_MODEL_DIR", "").strip() or None
DET_MODEL_DIR = os.getenv("PADDLE_DET_MODEL_DIR", "").strip() or None
REC_CHAR_DICT_PATH = os.getenv("PADDLE_REC_CHAR_DICT_PATH", "").strip() or None
MODEL_VERSION = os.getenv("PADDLE_OCR_MODEL_VERSION", "ppocrv4-id-qris").strip()
USE_GPU = os.getenv("PADDLE_USE_GPU", "false").lower() == "true"

SUSPICIOUS_EDITORS = ("photoshop", "gimp", "canva", "picsart", "snapseed", "lightroom", "pixelmator", "figma")

app = FastAPI(title="Seiton QRIS PaddleOCR Service", version="1.0.0")
_ocr_engine: Any = None


class OcrReceiptRequest(BaseModel):
    image_base64: str = Field(..., min_length=16)
    mime_type: str = Field(default="image/jpeg", max_length=64)
    expected_amount: int | None = None
    merchant_name: str = Field(default="", max_length=120)
    order_id: str = Field(default="", max_length=80)


def get_ocr_engine() -> Any:
    global _ocr_engine
    if _ocr_engine is not None:
        return _ocr_engine
    from paddleocr import PaddleOCR

    kwargs: dict[str, Any] = {
        "use_angle_cls": True,
        "lang": "en",
        "use_gpu": USE_GPU,
        "show_log": False,
        "det_limit_side_len": 1600,
    }
    if REC_MODEL_DIR:
        kwargs["rec_model_dir"] = REC_MODEL_DIR
    if DET_MODEL_DIR:
        kwargs["det_model_dir"] = DET_MODEL_DIR
    if REC_CHAR_DICT_PATH:
        kwargs["rec_char_dict_path"] = REC_CHAR_DICT_PATH

    _ocr_engine = PaddleOCR(**kwargs)
    return _ocr_engine


def inspect_image_metadata_warnings(raw_bytes: bytes) -> list[str]:
    warnings: list[str] = []
    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            info_text = " ".join(str(v) for v in (img.info or {}).values()).lower()
            exif = img.getexif()
            if exif:
                info_text += " " + " ".join(str(v) for v in exif.values()).lower()
            for editor in SUSPICIOUS_EDITORS:
                if editor in info_text:
                    warnings.append(f"EDITED_IMAGE_METADATA_{editor.upper()}")
                    break
            if img.width < 240 or img.height < 240:
                warnings.append("IMAGE_RESOLUTION_TOO_LOW")
    except Exception:
        warnings.append("IMAGE_METADATA_UNREADABLE")
    return warnings


def preprocess_receipt_image(raw_bytes: bytes) -> np.ndarray:
    arr = np.frombuffer(raw_bytes, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("IMAGE_DECODE_FAILED")

    h, w = img.shape[:2]
    # Upscale small phone screenshots so thin Rupiah digits and RRN codes stay crisp
    if max(h, w) < 1200:
        scale = 1200.0 / float(max(h, w))
        img = cv2.resize(img, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)

    # Dark-mode e-wallet receipts (e.g. dark GoPay/Jago/DANA): enhance local contrast via LAB CLAHE
    lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB)
    l_ch, a_ch, b_ch = cv2.split(lab)
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
    l_enhanced = clahe.apply(l_ch)
    enhanced = cv2.cvtColor(cv2.merge((l_enhanced, a_ch, b_ch)), cv2.COLOR_LAB2BGR)
    return enhanced


def _verify_secret(supplied: str | None) -> None:
    if not OCR_SECRET:
        raise HTTPException(status_code=503, detail="PADDLE_OCR_SECRET_NOT_CONFIGURED")
    if not supplied or not hmac.compare_digest(supplied.strip(), OCR_SECRET):
        raise HTTPException(status_code=401, detail="UNAUTHORIZED")


@app.get("/health")
def health() -> dict[str, Any]:
    return {
        "ok": True,
        "service": "seiton-qris-paddleocr",
        "model_version": MODEL_VERSION,
        "custom_rec_model": bool(REC_MODEL_DIR),
        "custom_det_model": bool(DET_MODEL_DIR),
        "use_gpu": USE_GPU,
    }


@app.post("/ocr/qris-receipt")
def ocr_qris_receipt(
    req: OcrReceiptRequest,
    x_ocr_secret: str | None = Header(default=None, alias="X-OCR-Secret"),
) -> dict[str, Any]:
    _verify_secret(x_ocr_secret)
    try:
        raw_bytes = base64.b64decode(req.image_base64, validate=True)
    except Exception as exc:
        raise HTTPException(status_code=400, detail="INVALID_BASE64") from exc

    if not raw_bytes or len(raw_bytes) > 5 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="IMAGE_SIZE_INVALID")

    meta_warnings = inspect_image_metadata_warnings(raw_bytes)
    try:
        image = preprocess_receipt_image(raw_bytes)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    engine = get_ocr_engine()
    ocr_result = engine.ocr(image, cls=True)
    lines = ocr_result[0] if ocr_result and isinstance(ocr_result[0], list) else []

    parsed = parse_qris_receipt_blocks(
        lines,
        merchant_hint=req.merchant_name,
        extra_warnings=meta_warnings,
    )
    return {
        "ok": True,
        "model_version": MODEL_VERSION,
        "extraction": parsed["extraction"],
        "quality_warnings": parsed["quality_warnings"],
        "line_count": parsed["line_count"],
    }
