import {
  PANEL_ORIGIN,
  MAX_BODY_CHARS,
  isMailboxActive,
  responseJson,
  securityHeaders,
  clean,
  randomHex,
  mailboxAddress,
  createBuyerViewerToken,
  parseBuyerViewerToken,
  verifyBuyerViewerToken,
  decryptMessagePayload,
  readJson
} from "./core.mjs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VIEWER_STYLES = `
:root{color-scheme:light;--page:#F7F5EF;--surface:#FFFFFF;--surface-soft:#F2F0E8;--sage:#E7EDE4;--line:#DFE1DC;--line-strong:#C8CBC3;--ink:#1F2937;--ink-soft:#354253;--muted:#525C68;--brand:#FF6B35;--accent:#B94A22;--accent-strong:#9A3B19;--accent-text:#A94420;--ok-bg:#E7F6EC;--ok-fg:#14532D;--ok-line:#B7E4C7;--danger:#991B1B;--danger-bg:#FEF1F2;--danger-line:#F5C2C7;--r-sm:8px;--r-md:12px;--r-lg:16px;--shadow:0 8px 24px rgba(31,41,55,.06)}
*,*::before,*::after{box-sizing:border-box}
html{min-width:320px;-webkit-text-size-adjust:100%}
body{margin:0;min-height:100vh;background:var(--page);color:var(--ink);font:15px/1.55 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;text-rendering:optimizeLegibility}
a{color:var(--accent-text);text-decoration:none}
a:hover{text-decoration:underline;text-underline-offset:3px}
button{font:inherit;color:inherit;cursor:pointer}
button:disabled{cursor:wait;opacity:.6}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
[hidden],.hidden{display:none!important}
.wrap{width:min(100% - 32px,780px);margin:0 auto;padding:22px 0 48px}
.nav{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:28px;padding-bottom:16px;border-bottom:1px solid var(--line)}
.brand{display:inline-flex;align-items:center;gap:11px;color:var(--ink);font-weight:800;letter-spacing:-.02em;text-decoration:none!important}
.mark{width:36px;height:36px;display:grid;place-items:center;border-radius:10px;background:var(--brand);color:var(--ink);font-size:18px;font-weight:900;letter-spacing:-.04em}
.brand small{display:block;color:var(--muted);font-size:12px;font-weight:500;letter-spacing:0}
.pill{display:inline-flex;align-items:center;gap:7px;padding:6px 11px;border-radius:999px;border:1px solid var(--ok-line);background:var(--ok-bg);color:var(--ok-fg);font-size:12px;font-weight:700}
.pill.bad{border-color:var(--danger-line);background:var(--danger-bg);color:var(--danger)}
.card{background:var(--surface);border:1px solid var(--line);border-top:4px solid var(--brand);border-radius:var(--r-lg);padding:24px;box-shadow:var(--shadow)}
.eyebrow{display:inline-block;color:var(--accent-text);font-size:12px;font-weight:800;letter-spacing:.08em;text-transform:uppercase}
.inbox-top{display:flex;justify-content:space-between;align-items:flex-start;gap:18px;padding-bottom:16px;border-bottom:1px solid var(--line)}
.inbox-title h1{margin:4px 0 6px;font-size:24px;line-height:1.15;letter-spacing:-.03em}
.address{color:var(--accent-text);font:600 13px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;overflow-wrap:anywhere}
.inbox-tools{display:flex;flex-wrap:wrap;gap:8px}
.primary{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:40px;border:1px solid var(--accent);border-radius:var(--r-sm);padding:8px 14px;background:var(--accent);color:#FFFFFF;font-size:13px;font-weight:700;transition:background .15s,border-color .15s}
.primary:hover{background:var(--accent-strong);border-color:var(--accent-strong)}
.secondary{display:inline-flex;align-items:center;justify-content:center;min-height:40px;border:1px solid var(--line-strong);border-radius:var(--r-sm);padding:8px 13px;background:var(--surface);color:var(--ink);font-size:13px;font-weight:700;transition:background .15s,border-color .15s}
.secondary:hover{background:var(--surface-soft);border-color:#9DA4AE}
.inbox-meta{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 0;color:var(--muted);font-size:13px;font-variant-numeric:tabular-nums}
.status{min-height:20px;margin:0 0 12px;color:var(--muted);font-size:13px;font-weight:600}
.status.error{color:var(--danger)}
.mail-list{display:grid;gap:12px}
.mail{padding:16px;border:1px solid var(--line);border-radius:var(--r-md);background:var(--surface)}
.mailtop{display:flex;justify-content:space-between;gap:14px;align-items:flex-start}
.mailtop strong{display:block;font-size:15px;font-weight:750;overflow-wrap:anywhere}
.meta{margin-top:4px;color:var(--muted);font-size:12px;font-variant-numeric:tabular-nums}
.otp{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:14px;padding:12px 14px;background:var(--ok-bg);border:1px solid var(--ok-line);border-radius:var(--r-sm)}
.otp-label{display:block;color:var(--ok-fg);font-size:11px;font-weight:800;letter-spacing:.06em}
.otp code{display:block;margin-top:3px;color:var(--ok-fg);font:800 24px/1.15 ui-monospace,SFMono-Regular,Consolas,monospace;font-variant-numeric:tabular-nums;letter-spacing:.12em}
.otp .secondary{flex:0 0 auto;border-color:var(--ok-line);color:var(--ok-fg)}
.message-body{margin-top:12px;border-top:1px solid var(--line);padding-top:10px}
.message-body summary{width:max-content;max-width:100%;cursor:pointer;color:var(--accent-text);font-size:13px;font-weight:700}
.body{white-space:pre-wrap;overflow-wrap:anywhere;margin:10px 0 0;padding:12px;border:1px solid var(--line);border-radius:var(--r-sm);background:var(--surface-soft);color:var(--ink);font:13px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace;max-height:280px;overflow:auto}
.empty{padding:34px 18px;text-align:center;border:1px dashed var(--line-strong);border-radius:var(--r-md);color:var(--muted);font-size:13px;background:var(--surface-soft)}
.empty strong{display:block;margin-bottom:4px;color:var(--ink);font-size:15px}
.error-box{padding:24px 18px;border:1px solid var(--danger-line);border-radius:var(--r-md);background:var(--danger-bg);color:var(--danger);font-size:14px;line-height:1.6}
.error-box strong{display:block;font-size:16px;margin-bottom:6px}
.notice{margin:16px 0 0;color:var(--ink-soft);font-size:13px;line-height:1.6;padding:12px 15px;border:1px solid #D3DDD0;border-radius:var(--r-md);background:var(--sage)}
.foot{margin-top:24px;padding-top:14px;border-top:1px solid var(--line);color:var(--muted);font-size:12px;line-height:1.6}
@media(max-width:600px){.wrap{width:min(100% - 24px,780px);padding:16px 0 32px}.card{padding:18px}.inbox-top{display:block}.inbox-tools{margin-top:14px}.inbox-tools button{flex:1;min-height:44px}.mailtop{display:block}.mailtop>span{display:block;margin-top:5px}.otp code{font-size:20px}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;transition-duration:.01ms!important}}
`;

const VIEWER_SCRIPT = `
const $ = (id) => document.getElementById(id);
const state = { token: "", email: "", timer: null, refreshing: false };

function setStatus(message, bad = false) {
  const node = $("inboxStatus");
  if (!node) return;
  node.textContent = message || "";
  node.className = bad ? "status error" : "status";
}

function setLiveBadge(text, bad = false) {
  const pill = $("livePill");
  if (!pill) return;
  pill.textContent = text;
  pill.className = bad ? "pill bad" : "pill";
}

async function copyText(value) {
  if (!value) return;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(value);
    } else {
      const field = document.createElement("textarea");
      field.value = value;
      field.setAttribute("readonly", "");
      field.style.position = "fixed";
      field.style.opacity = "0";
      document.body.append(field);
      field.select();
      const ok = document.execCommand("copy");
      field.remove();
      if (!ok) throw new Error("copy_failed");
    }
    setStatus("Berhasil disalin ke clipboard.");
  } catch {
    setStatus("Tidak bisa menyalin otomatis. Pilih lalu salin teks secara manual.", true);
  }
}

function renderMessages(messages) {
  const list = $("mailList");
  list.replaceChildren();
  if (!messages.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    const h = document.createElement("strong");
    h.textContent = "Belum ada email OTP masuk";
    empty.append(h, document.createTextNode("Kirim permintaan kode OTP ke alamat email di atas. Halaman ini memperbarui otomatis setiap 5 detik."));
    list.append(empty);
    return;
  }
  for (const m of messages) {
    const card = document.createElement("article");
    card.className = "mail";
    const top = document.createElement("div");
    top.className = "mailtop";
    const left = document.createElement("div");
    const subject = document.createElement("strong");
    subject.textContent = m.subject || "(Tanpa subjek)";
    const sender = document.createElement("div");
    sender.className = "meta";
    sender.textContent = "Dari " + (m.sender || "pengirim tidak diketahui");
    left.append(subject, sender);
    const date = document.createElement("span");
    date.className = "meta";
    date.textContent = new Date(Number(m.received_at)).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" });
    top.append(left, date);
    card.append(top);

    if (m.verification_code) {
      const row = document.createElement("div");
      row.className = "otp";
      const val = document.createElement("div");
      const lbl = document.createElement("span");
      lbl.className = "otp-label";
      lbl.textContent = "KODE VERIFIKASI";
      const code = document.createElement("code");
      code.textContent = m.verification_code;
      val.append(lbl, code);
      const btn = document.createElement("button");
      btn.className = "secondary";
      btn.type = "button";
      btn.textContent = "Salin kode";
      btn.addEventListener("click", () => copyText(m.verification_code));
      row.append(val, btn);
      card.append(row);
    }

    const details = document.createElement("details");
    details.className = "message-body";
    const summary = document.createElement("summary");
    summary.textContent = "Lihat isi email";
    const body = document.createElement("pre");
    body.className = "body";
    body.textContent = m.body_text || "Isi pesan tidak tersedia.";
    details.append(summary, body);
    card.append(details);
    list.append(card);
  }
}

function showFatalError(message) {
  stopPolling();
  setLiveBadge("Tidak aktif", true);
  $("inboxActive").classList.add("hidden");
  $("errorBox").classList.remove("hidden");
  $("errorMessage").textContent = message || "Link inbox tidak valid atau sudah kedaluwarsa.";
}

function stopPolling() {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

async function fetchViewer(feedback = false) {
  if (state.refreshing || !state.token) return;
  state.refreshing = true;
  const btn = $("refreshInbox");
  if (btn) btn.disabled = true;
  try {
    const res = await fetch("/api/public/viewer", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ token: state.token }),
      cache: "no-store"
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || "Gagal memuat inbox.");
      err.status = res.status;
      throw err;
    }
    state.email = data.mailbox?.email || "";
    $("inboxAddress").textContent = state.email || "-";
    $("copyInboxAddress").disabled = !state.email;
    const msgs = Array.isArray(data.messages) ? data.messages : [];
    $("messageCount").textContent = String(msgs.length);
    $("lastRefresh").textContent = "Diperbarui " + new Date().toLocaleTimeString("id-ID");
    setLiveBadge("Auto-refresh 5 detik", false);
    renderMessages(msgs);
    setStatus(feedback ? "Inbox sudah diperbarui." : "");
  } catch (error) {
    if (error.status === 400 || error.status === 401 || error.status === 403 || error.status === 404 || error.status === 410) {
      showFatalError(error.message);
    } else {
      setStatus("Koneksi terganggu. Mencoba memuat ulang otomatis...", true);
    }
  } finally {
    state.refreshing = false;
    if (btn) btn.disabled = false;
  }
}

$("refreshInbox").addEventListener("click", () => fetchViewer(true));
$("copyInboxAddress").addEventListener("click", () => copyText(state.email));

const initialError = ($("viewerRoot").dataset.initialError || "").trim();
const segments = window.location.pathname.split("/").filter(Boolean);
if (initialError) {
  showFatalError(initialError);
} else if (segments[0] === "view" && segments[1]) {
  state.token = decodeURIComponent(segments[1]).trim();
  fetchViewer(false).then(() => {
    if (!$("errorBox").classList.contains("hidden")) return;
    stopPolling();
    state.timer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      fetchViewer(false);
    }, 5000);
  });
} else {
  showFatalError("Link inbox tidak lengkap. Pastikan kamu membuka link utuh dari file akun.");
}
`;

function escapeAttr(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function renderBuyerViewerPage(nonce, { status = 200, initialError = "" } = {}) {
  const safeNonce = String(nonce || "").replace(/[^a-f0-9]/g, "");
  const q = String.fromCharCode(39);
  const html = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><meta name="theme-color" content="#F7F5EF"><title>SeitonMail — Inbox OTP</title><style nonce="${safeNonce}">${VIEWER_STYLES}</style></head><body><main id="viewerRoot" class="wrap" data-initial-error="${escapeAttr(initialError)}">
<header class="nav"><div class="brand"><span class="mark">S</span><span>SeitonMail<small>Inbox OTP Pembeli</small></span></div><span id="livePill" class="pill">Menghubungkan...</span></header>
<section class="card">
<div id="errorBox" class="error-box hidden"><strong>Inbox tidak dapat dibuka</strong><div id="errorMessage"></div></div>
<div id="inboxActive">
<div class="inbox-top"><div class="inbox-title"><span class="eyebrow">Inbox OTP</span><h1>Email masuk</h1><div id="inboxAddress" class="address">Memuat alamat email...</div></div><div class="inbox-tools"><button id="copyInboxAddress" class="secondary" type="button" disabled>Salin alamat</button><button id="refreshInbox" class="primary" type="button">Perbarui</button></div></div>
<div class="inbox-meta"><span><strong id="messageCount">0</strong> pesan masuk</span><span id="lastRefresh">Menghubungkan...</span></div>
<p id="inboxStatus" class="status" role="status" aria-live="polite"></p>
<div id="mailList" class="mail-list"><div class="empty"><strong>Memuat inbox...</strong>Mohon tunggu sebentar.</div></div>
<p class="notice">Halaman ini khusus hanya-baca untuk menerima kode OTP akun yang kamu beli. Biarkan terbuka dan kode verifikasi akan muncul otomatis tanpa perlu login.</p>
</div>
</section>
<footer class="foot">SeitonMail OTP Viewer — hanya menampilkan email masuk untuk alamat ini. Jangan bagikan tautan inbox ini ke orang lain.</footer>
</main><script nonce="${safeNonce}">${VIEWER_SCRIPT}</script></body></html>`;

  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "X-Robots-Tag": "noindex, nofollow",
      "Content-Security-Policy":
        "default-src " + q + "none" + q +
        "; style-src " + q + "nonce-" + safeNonce + q +
        "; script-src " + q + "nonce-" + safeNonce + q +
        "; connect-src " + q + "self" + q +
        "; img-src data:; base-uri " + q + "none" + q +
        "; form-action " + q + "self" + q +
        "; frame-ancestors " + q + "none" + q
    }
  });
}

function isHtmlBrowserNavigation(request) {
  if (request.method !== "GET") return false;
  if (request.headers.get("Authorization")) return false;
  const accept = (request.headers.get("Accept") || "").toLowerCase();
  return accept.includes("text/html");
}

function extractLegacyMachineViewerAliasId(url) {
  const path = url.pathname;
  if (path === "/api/v1/machine/messages" || path === "/api/v1/machine/messages/") {
    const id = clean(url.searchParams.get("mailboxId") || url.searchParams.get("aliasId"), 64);
    return UUID_RE.test(id) ? id.toLowerCase() : "";
  }
  const match = path.match(/^\/api\/v1\/machine\/(?:mailboxes|aliases)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/messages)?\/?$/i);
  return match ? match[1].toLowerCase() : "";
}

async function handleLegacyMachineViewerRedirect(request, url, env) {
  const aliasId = extractLegacyMachineViewerAliasId(url);
  if (!aliasId || !env?.MAIL_DB) {
    return renderBuyerViewerPage(randomHex(32), {
      status: 404,
      initialError: "Link inbox tidak valid atau tidak ditemukan."
    });
  }
  const alias = await env.MAIL_DB.prepare(
    "SELECT a.id,a.slug,a.status,a.created_at,a.expires_at " +
    "FROM mail_aliases a JOIN mail_machine_aliases m ON m.alias_id=a.id " +
    "WHERE a.id=? LIMIT 1"
  ).bind(aliasId).first();

  if (!alias) {
    return renderBuyerViewerPage(randomHex(32), {
      status: 404,
      initialError: "Inbox tidak ditemukan. Pastikan kamu membuka tautan utuh dari file akun."
    });
  }
  if (!isMailboxActive(alias)) {
    return renderBuyerViewerPage(randomHex(32), {
      status: 410,
      initialError: "Inbox sudah tidak aktif atau kedaluwarsa. Hubungi admin jika membutuhkan bantuan."
    });
  }

  const viewerToken = await createBuyerViewerToken(env, alias.id, alias.created_at);
  return new Response(null, {
    status: 302,
    headers: securityHeaders({
      Location: "/view/" + encodeURIComponent(viewerToken)
    })
  });
}

async function handlePublicViewerGet(request, env) {
  const origin = request.headers.get("Origin");
  const requestOrigin = new URL(request.url).origin;
  if (origin && origin !== requestOrigin && origin !== PANEL_ORIGIN) {
    return responseJson({ ok: false, error: "Origin tidak valid." }, 403);
  }
  if (!env?.MAIL_DB) {
    return responseJson({ ok: false, error: "Layanan inbox belum siap." }, 503);
  }
  let body;
  try {
    body = await readJson(request, 2048);
  } catch {
    return responseJson({ ok: false, error: "Permintaan viewer tidak valid." }, 400);
  }
  const parsed = parseBuyerViewerToken(body?.token);
  if (!parsed) {
    return responseJson({ ok: false, error: "Link inbox tidak valid." }, 400);
  }

  const alias = await env.MAIL_DB.prepare(
    "SELECT a.id,a.slug,a.status,a.created_at,a.expires_at " +
    "FROM mail_aliases a JOIN mail_machine_aliases m ON m.alias_id=a.id " +
    "WHERE a.id=? LIMIT 1"
  ).bind(parsed.aliasId).first();

  if (!alias) {
    return responseJson({ ok: false, error: "Link inbox tidak valid atau tidak ditemukan." }, 404);
  }
  const valid = await verifyBuyerViewerToken(env, parsed.token, alias.created_at);
  if (!valid) {
    return responseJson({ ok: false, error: "Link inbox tidak valid atau tidak ditemukan." }, 404);
  }
  if (!isMailboxActive(alias)) {
    return responseJson({ ok: false, error: "Inbox sudah tidak aktif atau kedaluwarsa." }, 410);
  }

  const result = await env.MAIL_DB.prepare(
    "SELECT id,received_at,payload_iv,payload_ciphertext FROM mail_messages " +
    "WHERE alias_id=? ORDER BY received_at DESC, id DESC LIMIT 50"
  ).bind(alias.id).all();

  const messages = await Promise.all((result.results || []).map(async (row) => {
    const payload = await decryptMessagePayload(env, alias.id, row.payload_iv, row.payload_ciphertext);
    return {
      id: row.id,
      sender: clean(payload.sender, 254),
      subject: clean(payload.subject, 300),
      body_text: clean(payload.body_text, MAX_BODY_CHARS),
      verification_code: payload.verification_code ? clean(payload.verification_code, 32) : null,
      received_at: Number(row.received_at)
    };
  }));

  return responseJson({
    ok: true,
    mailbox: {
      email: mailboxAddress(alias.slug),
      expires_at: Number(alias.expires_at)
    },
    messages
  });
}

export {
  renderBuyerViewerPage,
  isHtmlBrowserNavigation,
  extractLegacyMachineViewerAliasId,
  handleLegacyMachineViewerRedirect,
  handlePublicViewerGet
};
