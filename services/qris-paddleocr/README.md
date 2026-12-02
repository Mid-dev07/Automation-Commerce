# Seiton Custom PaddleOCR QRIS Receipt Service

Layanan OCR khusus struk pembayaran QRIS Indonesia (GoPay, DANA, BCA, BRI, Mandiri, SeaBank, Bank Jago, ShopeePay, OVO) berbasis **PaddleOCR PP-OCRv4** dengan dukungan **fine-tuned recognition weights**, preprocessing gambar dark-mode (CLAHE), deteksi metadata editor gambar (Photoshop/Canva/GIMP/Snapseed), dan layout-aware parser.

## 1. Menjalankan Server Inference (Docker / VPS)
```bash
cd services/qris-paddleocr
docker build -t seiton-qris-paddleocr .
docker run -d --name seiton-qris-paddleocr -p 8080:8080 \
  -e PADDLE_OCR_SECRET="<RANDOM_SECRET_MIN_32_CHAR>" \
  -e PADDLE_OCR_MODEL_VERSION="ppocrv4-id-qris-v1" \
  -v $(pwd)/inference:/app/inference:ro \
  seiton-qris-paddleocr
```

Jika sudah memiliki hasil fine-tuning, tambahkan env:
- `-e PADDLE_REC_MODEL_DIR=/app/inference/rec_ppocr_v4_id_qris`
- `-e PADDLE_REC_CHAR_DICT_PATH=/app/train/id_qris_dict.txt`

Ekspos ke HTTPS (misalnya via Cloudflare Tunnel `cloudflared` atau Nginx + TLS), lalu hubungkan ke Worker `seiton-order-bot`:
```bash
npx wrangler secret put PADDLE_OCR_SECRET
# dan set var/secret:
# PADDLE_OCR_URL=https://ocr.domain-anda.com/ocr/qris-receipt
# QRIS_OCR_AUTO_APPROVE_MAX_AMOUNT=150000  (opsional batas aman nominal auto-approve OCR)
```
Worker akan memakai **PaddleOCR sebagai primary** dan otomatis **fallback ke Workers AI** jika server OCR sedang timeout/down.

## 2. Fine-Tuning Model Recognition pada Dataset Struk Indonesia
1. Kumpulkan 200–1.000 potongan baris struk asli (nominal `Rp ...`, nama merchant, tanggal WIB, RRN, status berhasil/gagal) ke TSV `rel_path\ttext`, atau bootstrap awal dengan generator sintetis:
   ```bash
   python train/prepare_dataset.py --generate-synth 1000 --out-dir ./dataset
   ```
2. Clone repositori resmi `PaddleOCR` dan unduh bobot pretrained `en_PP-OCRv4_rec_train`, lalu jalankan fine-tuning:
   ```bash
   python PaddleOCR/tools/train.py -c train/finetune_rec_id.yml
   ```
3. Export checkpoint terbaik ke format inference ringan:
   ```bash
   python PaddleOCR/tools/export_model.py \
     -c train/finetune_rec_id.yml \
     -o Global.pretrained_model=./output/rec_ppocr_v4_id_qris/best_accuracy \
        Global.save_inference_dir=./inference/rec_ppocr_v4_id_qris
   ```

## 3. Uji Lokal Parser (Tanpa GPU / Tanpa Download Model)
```bash
python -m unittest discover -s . -p "test_*.py" -v
```
