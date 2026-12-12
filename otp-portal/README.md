# Seiton.id — Portal Mailbox Privat

Worker terpisah untuk menampilkan email masuk pada mailbox yang didaftarkan dan diotorisasi oleh pemilik domain.

## Runtime yang sedang digunakan

- Entry point produksi: `index.js`.
- Modul MIME/email: `email-parser.js`.
- `worker.js` lama tetap disimpan sebagai implementasi historis; bukan entry point produksi saat ini.
- Compatibility date: `2026-11-13`, dengan `nodejs_compat`.
- Worker: `seiton-otp-portal`; custom domain: `otp.seiton.biz.id`.

## Bindings produksi

- Durable Object: `MAILBOX_INDEX` → class `MailboxIndex` (namespace SQLite yang sudah ada).
- KV: `MUSE_KV` dan `OTP_KV`.
- Vars: `OTP_ALLOWED_DOMAINS`, `OTP_PORTAL_URL`.
- Secrets: `OTP_EMAIL_ENCRYPTION_KEY`, `OTP_INTERNAL_SECRET`.

Nilai secret tidak boleh dimasukkan ke Git. Namespace Durable Object telah terdeteksi di Cloudflare; sebelum deploy melalui Wrangler, cocokkan kembali riwayat migrasi class dengan konfigurasi deploy karena metadata migrasi tidak tersedia dari pembacaan binding runtime.

## Keamanan

- Email hanya disimpan untuk mailbox yang telah didaftarkan dan diotorisasi.
- Token mailbox tidak disimpan mentah; yang disimpan adalah hash.
- Isi email dienkripsi AES-GCM sebelum disimpan ke KV.
- Pesan memiliki TTL 3600 detik.
- Portal tidak boleh membuka inbox hanya berdasarkan alamat email.
- Email Routing catch-all tetap nonaktif sampai fallback domain, allowlist mailbox, dan QA end-to-end disetujui.

## Pemeriksaan operasional

- `GET /health` tetap memakai respons lama. Nilai `ready` di sini hanya menandakan
  Worker menjawab, bukan bukti bahwa email masuk.
- `GET /internal/readiness` memerlukan autentikasi internal yang sama seperti
  rute internal lain. Tanpa autentikasi yang sah: 401. Dengan autentikasi:
  200 bila antarmuka binding yang diperlukan tersedia, daftar domain tidak kosong
  dan kunci enkripsi dapat diimpor; 503 bila pemeriksaan konfigurasi gagal.
  Respons tidak merinci konfigurasi mana yang gagal. Pemeriksaan ini tidak
  mengakses data KV, memanggil Durable Object, atau mengirim email.
- Nilai `inbound_email_routing: "unverified"` selalu dipertahankan. Sebelum
  mengaktifkan alur OTP, gunakan staging terisolasi dan mailbox sintetis untuk
  menguji provisioning, penerimaan pesan uji yang diizinkan, rotasi, pencabutan,
  dan penolakan akses lama. Jangan mengaktifkan routing hanya berdasarkan HTTP 200.

## Operasional

Jangan mengaktifkan catch-all atau mengubah aturan Email Routing sebagai bagian dari rekonsiliasi source. Uji provisioning, rotate, revoke, dan pembacaan inbox hanya pada mailbox uji sebelum rilis produksi.
