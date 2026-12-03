"""Prepare & bootstrap training dataset for Indonesian QRIS PP-OCRv4 fine-tuning.

Supports two workflows:
1. Convert real labeled receipt crops (TSV ``relative_img_path\\ttext``) into
   deterministic 85/15 train/val splits filtered to ``id_qris_dict.txt``.
2. Optionally synthesize realistic light-mode & dark-mode Indonesian QRIS receipt
   line crops (Rupiah amounts, merchant names, WIB timestamps, RRN codes) to
   bootstrap recognition accuracy before hundreds of real screenshots exist.
"""

from __future__ import annotations

import argparse
import random
from pathlib import Path

MONTHS = ("Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des")
APPS = ("GoPay", "DANA", "BCA mobile", "BRImo", "Livin' Mandiri", "SeaBank", "Bank Jago", "ShopeePay", "OVO")
STATUSES = ("Pembayaran Berhasil", "Transaksi Berhasil", "Transfer Berhasil", "QRIS Berhasil", "Transaksi Gagal", "Sedang Diproses")


def load_charset(dict_path: Path) -> set[str]:
    chars = set(dict_path.read_text(encoding="utf-8").splitlines())
    chars.add(" ")
    return chars


def filter_and_split_tsv(source_tsv: Path, out_dir: Path, charset: set[str], val_ratio: float = 0.15, seed: int = 42) -> tuple[int, int]:
    rows: list[str] = []
    for raw_line in source_tsv.read_text(encoding="utf-8").splitlines():
        if "\t" not in raw_line:
            continue
        img_rel, label = raw_line.split("\t", 1)
        label = label.strip()
        if not img_rel.strip() or not label or len(label) > 48:
            continue
        if any(ch not in charset for ch in label):
            continue
        rows.append(f"{img_rel.strip()}\t{label}")

    rng = random.Random(seed)
    rng.shuffle(rows)
    val_count = max(1, int(len(rows) * val_ratio)) if len(rows) > 1 else 0
    val_rows = rows[:val_count]
    train_rows = rows[val_count:]

    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "rec_gt_train.txt").write_text("\n".join(train_rows) + ("\n" if train_rows else ""), encoding="utf-8")
    (out_dir / "rec_gt_val.txt").write_text("\n".join(val_rows) + ("\n" if val_rows else ""), encoding="utf-8")
    return len(train_rows), len(val_rows)


def generate_synthetic_samples(out_dir: Path, count: int = 400, seed: int = 42) -> Path:
    from PIL import Image, ImageDraw, ImageFont

    rng = random.Random(seed)
    img_dir = out_dir / "synth_crops"
    img_dir.mkdir(parents=True, exist_ok=True)
    tsv_path = out_dir / "synth_labels.tsv"
    lines: list[str] = []

    font = ImageFont.load_default()
    for idx in range(count):
        kind = idx % 5
        if kind == 0:
            nominal = rng.randint(1_001, 2_500_999)
            formatted = f"{nominal:,}".replace(",", ".")
            prefix = rng.choice(["Rp ", "Rp", "IDR ", "Total Bayar Rp "])
            suffix = rng.choice(["", ",00"])
            text = f"{prefix}{formatted}{suffix}"
        elif kind == 1:
            day = rng.randint(1, 28)
            mon = rng.choice(MONTHS)
            yr = rng.choice([2025, 2026])
            hh, mm, ss = rng.randint(0, 23), rng.randint(0, 59), rng.randint(0, 59)
            text = f"{day:02d} {mon} {yr}, {hh:02d}:{mm:02d}:{ss:02d} WIB"
        elif kind == 2:
            rrn = "".join(str(rng.randint(0, 9)) for _ in range(12))
            text = rng.choice([f"No. Ref {rrn}", f"RRN: {rrn}", f"ID Transaksi {rrn}"])
        elif kind == 3:
            text = rng.choice(STATUSES)
        else:
            text = f"{rng.choice(APPS)} - SEITON.ID"

        dark_mode = rng.random() < 0.45
        bg = (rng.randint(15, 35), rng.randint(15, 38), rng.randint(18, 42)) if dark_mode else (rng.randint(240, 255), rng.randint(240, 255), rng.randint(240, 255))
        fg = (rng.randint(220, 255), rng.randint(220, 255), rng.randint(220, 255)) if dark_mode else (rng.randint(10, 45), rng.randint(10, 45), rng.randint(10, 45))

        img = Image.new("RGB", (320, 48), color=bg)
        draw = ImageDraw.Draw(img)
        draw.text((rng.randint(6, 16), rng.randint(12, 20)), text, fill=fg, font=font)
        rel_path = f"synth_crops/sample_{idx:05d}.png"
        img.save(out_dir / rel_path)
        lines.append(f"{rel_path}\t{text}")

    tsv_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return tsv_path


def main() -> None:
    parser = argparse.ArgumentParser(description="Prepare Indonesian QRIS PaddleOCR recognition dataset.")
    parser.add_argument("--source-tsv", type=Path, help="Existing labeled TSV (rel_path\\ttext).")
    parser.add_argument("--generate-synth", type=int, default=0, help="Number of synthetic line crops to generate.")
    parser.add_argument("--dict", type=Path, default=Path(__file__).with_name("id_qris_dict.txt"))
    parser.add_argument("--out-dir", type=Path, default=Path("./dataset"))
    args = parser.parse_args()

    charset = load_charset(args.dict)
    source = args.source_tsv
    if args.generate_synth > 0:
        source = generate_synthetic_samples(args.out_dir, count=args.generate_synth)
    if not source or not source.exists():
        raise SystemExit("Berikan --source-tsv yang valid atau --generate-synth N.")

    train_n, val_n = filter_and_split_tsv(source, args.out_dir, charset)
    print(f"Dataset siap: train={train_n}, val={val_n} -> {args.out_dir}")


if __name__ == "__main__":
    main()
