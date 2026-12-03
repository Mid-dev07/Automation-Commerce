import unittest
from receipt_parser import parse_qris_receipt_blocks


class TestQrisReceiptParser(unittest.TestCase):
    def test_gopay_layout_ignores_admin_fee_and_extracts_total_and_rrn(self):
        blocks = [
            ([[20, 20], [280, 20], [280, 50], [20, 50]], ("Pembayaran Berhasil", 0.99)),
            ([[20, 70], [180, 70], [180, 95], [20, 95]], ("GoPay QRIS", 0.98)),
            ([[20, 120], [160, 120], [160, 145], [20, 145]], ("Nama Merchant", 0.97)),
            ([[200, 120], [380, 120], [380, 145], [200, 145]], ("SEITON.ID STORE", 0.96)),
            ([[20, 170], [150, 170], [150, 195], [20, 195]], ("Biaya Admin", 0.98)),
            ([[250, 170], [340, 170], [340, 195], [250, 195]], ("Rp 0", 0.99)),
            ([[20, 220], [160, 220], [160, 248], [20, 248]], ("Total Bayar", 0.99)),
            ([[230, 220], [390, 220], [390, 248], [230, 248]], ("Rp 50.007", 0.99)),
            ([[20, 275], [360, 275], [360, 300], [20, 300]], ("02 Des 2026, 21:45:10 WIB", 0.96)),
            ([[20, 320], [380, 320], [380, 345], [20, 345]], ("No. Ref: RRN202612029981", 0.97)),
        ]
        res = parse_qris_receipt_blocks(blocks, merchant_hint="SEITON.ID")
        ext = res["extraction"]
        self.assertEqual(ext["amount"], 50007)
        self.assertEqual(ext["merchant_name"], "SEITON.ID STORE")
        self.assertEqual(ext["payment_status"], "SUCCESS")
        self.assertEqual(ext["payer_app"], "GoPay")
        self.assertEqual(ext["transaction_datetime"], "2026-12-02T21:45:10+07:00")
        self.assertEqual(ext["transaction_reference"], "RRN202612029981")
        self.assertGreaterEqual(ext["confidence"], 0.95)
        self.assertEqual(res["quality_warnings"], [])

    def test_failed_status_and_edited_warning_preserved(self):
        blocks = [
            {"text": "Transaksi Gagal", "confidence": 0.95, "box": [[10, 10], [200, 10], [200, 35], [10, 35]]},
            {"text": "Total Transaksi Rp 25.003", "confidence": 0.94, "box": [[10, 60], [260, 60], [260, 85], [10, 85]]},
            {"text": "DANA", "confidence": 0.97, "box": [[10, 100], [100, 100], [100, 125], [10, 125]]},
        ]
        res = parse_qris_receipt_blocks(blocks, extra_warnings=["EDITED_IMAGE_METADATA_PHOTOSHOP"])
        self.assertEqual(res["extraction"]["payment_status"], "FAILED")
        self.assertEqual(res["extraction"]["amount"], 25003)
        self.assertEqual(res["extraction"]["payer_app"], "DANA")
        self.assertIn("EDITED_IMAGE_METADATA_PHOTOSHOP", res["quality_warnings"])

    def test_split_row_label_and_value_bca(self):
        blocks = [
            {"text": "m-BCA", "confidence": 0.96, "box": [[10, 10], [120, 10], [120, 30], [10, 30]]},
            {"text": "Pembayaran QRIS Berhasil", "confidence": 0.97, "box": [[10, 50], [260, 50], [260, 75], [10, 75]]},
            {"text": "Penerima", "confidence": 0.96, "box": [[10, 100], [120, 100], [120, 125], [10, 125]]},
            {"text": "SEITON DIGITAL", "confidence": 0.95, "box": [[10, 135], [220, 135], [220, 160], [10, 160]]},
            {"text": "Total Pembayaran", "confidence": 0.98, "box": [[10, 185], [200, 185], [200, 210], [10, 210]]},
            {"text": "IDR 125,019.00", "confidence": 0.98, "box": [[10, 220], [220, 220], [220, 245], [10, 245]]},
            {"text": "02/12/2026 22:05:00 WIB", "confidence": 0.95, "box": [[10, 270], [260, 270], [260, 295], [10, 295]]},
        ]
        res = parse_qris_receipt_blocks(blocks)
        ext = res["extraction"]
        self.assertEqual(ext["amount"], 125019)
        self.assertEqual(ext["merchant_name"], "SEITON DIGITAL")
        self.assertEqual(ext["payer_app"], "BCA")
        self.assertEqual(ext["transaction_datetime"], "2026-12-02T22:05:00+07:00")


if __name__ == "__main__":
    unittest.main()
