import { OrderCoordinator, transactionReadiness } from "./transaction-layer.js";
import { ADMIN_DASHBOARD_HTML } from "./src/order-bot/dashboard-html.mjs";
import { handlePickupVerificationPage } from "./src/order-bot/pickup.mjs";
import { json } from "./src/order-bot/utils.mjs";
import {
  pruneAdminLoginAttempts,
  pruneAdminWebSessions,
  messagingCoreReady,
  dispatchTelegramMessagingOutbox,
  dispatchOperationalAlerts,
  dispatchSheetsMirrorOutbox,
  dispatchPaymentWebhookDeliveries,
  dispatchPendingQrisReconciliation,
  dispatchExpiredUnpaidOrders,
  handleAdminLogin,
  handleAdminWebSessionRevoke,
  handleAdminPaymentMethods,
  handleAdminPaymentAction,
  handleAdminProductMutation,
  handleAdminOrderStatus,
  handleAdminPaymentProof,
  handleAdminDashboardData,
  handleAdminBotDiagnostics,
  handleAdminActivityAudit,
  handleAdminDashboardExport,
  handleMutationIngest,
  handleEmailMutationIngest,
  handleAdminMutations,
  handleAdminWebhooks,
  handleAdminVault,
  handleAdminVaultExport,
  handleInternalMuseStock,
  handleInternalMuseRunner,
  handleTelegram
} from "./src/order-bot/handlers.mjs";

export { OrderCoordinator };

export default {
  async scheduled(controller, env) {
    try {
      await pruneAdminLoginAttempts(env);
    } catch {
      console.warn(JSON.stringify({ level:"warn", event:"admin_login_attempt_cleanup_failed" }));
    }
    try {
      await pruneAdminWebSessions(env);
    } catch {
      console.warn(JSON.stringify({ level:"warn", event:"admin_web_session_cleanup_failed" }));
    }
    // Surface failed outbox batches only after unrelated scheduled tasks finish.
    const failedBatches = [];
    function reportBatchFailures() {
      if (failedBatches.length) throw new Error("Scheduled outbox failure: " + failedBatches.join(", "));
    }
    try {
      if (await messagingCoreReady(env)) {
        const messaging = await dispatchTelegramMessagingOutbox(env, 20);
        if (messaging.claimed) {
          console.log(JSON.stringify({level:"info",event:"messaging_outbox_batch",cron:controller.cron,...messaging}));
        }
      }
    } catch {
      failedBatches.push("telegram");
    }
    const state = await transactionReadiness(env);
    if (!state.ready) return reportBatchFailures();
    try {
      const expired = await dispatchExpiredUnpaidOrders(env);
      if (expired.expired) {
        console.log(JSON.stringify({level:"info",event:"unpaid_orders_auto_expired",cron:controller.cron,...expired}));
      }
    } catch (error) {
      console.warn(JSON.stringify({level:"warn",event:"unpaid_orders_auto_expire_failed",message:String(error?.message||error).slice(0,200)}));
    }
    try {
      const alerts = await dispatchOperationalAlerts(env);
      if (alerts.sent) console.log(JSON.stringify({level:"info",event:"operational_alerts_sent",cron:controller.cron,...alerts}));
    } catch(error) {
      console.warn(JSON.stringify({level:"warn",event:"operational_alerts_failed",message:String(error?.message||error).slice(0,200)}));
    }
    try {
      const result = await dispatchSheetsMirrorOutbox(env, 20);
      if (result.claimed) {
        console.log(JSON.stringify({level:"info",event:"sheet_mirror_outbox_batch",cron:controller.cron,...result}));
      }
    } catch {
      failedBatches.push("sheets");
    }
    try {
      const reconciled = await dispatchPendingQrisReconciliation(env, 25);
      if (reconciled.matched || reconciled.expiredQris) {
        console.log(JSON.stringify({level:"info",event:"qris_auto_reconciled",cron:controller.cron,...reconciled}));
      }
    } catch (error) {
      console.warn(JSON.stringify({level:"warn",event:"qris_auto_reconcile_failed",message:String(error?.message||error).slice(0,200)}));
    }
    try {
      const webhooks = await dispatchPaymentWebhookDeliveries(env, 20);
      if (webhooks.claimed || webhooks.failed) {
        console.log(JSON.stringify({level:"info",event:"payment_webhook_batch",cron:controller.cron,...webhooks}));
      }
    } catch (error) {
      console.warn(JSON.stringify({level:"warn",event:"payment_webhook_dispatch_failed",message:String(error?.message||error).slice(0,200)}));
    }
    reportBatchFailures();
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/pickup") {
      return handlePickupVerificationPage(request, env);
    }
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/admin")) {
      return new Response(ADMIN_DASHBOARD_HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'self' https://cdn.jsdelivr.net; img-src 'self' https: blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'" } });
    }
    if (request.method === "POST" && url.pathname === "/api/admin/login") return handleAdminLogin(request, env);
    if (request.method === "POST" && url.pathname === "/api/admin/session/revoke") return handleAdminWebSessionRevoke(request, env);
    if ((request.method === "GET" || request.method === "POST") && url.pathname === "/api/admin/payment-methods") {
      return handleAdminPaymentMethods(request, env);
    }
    if (request.method === "POST" && url.pathname === "/api/admin/payment") return handleAdminPaymentAction(request, env);
    if (request.method === "POST" && url.pathname === "/api/admin/products") return handleAdminProductMutation(request, env);
    if (request.method === "POST" && url.pathname === "/api/admin/order-status") return handleAdminOrderStatus(request, env);
    if (request.method === "GET" && url.pathname === "/api/admin/proof") return handleAdminPaymentProof(request, env);
    if (request.method === "GET" && url.pathname === "/api/admin/data") {
      return handleAdminDashboardData(request, env);
    }
    if (request.method === "GET" && url.pathname === "/api/admin/bot/diagnostics") {
      return handleAdminBotDiagnostics(request, env);
    }
    if (request.method === "GET" && url.pathname === "/api/admin/activity-audit") {
      return handleAdminActivityAudit(request, env);
    }
    if (request.method === "GET" && url.pathname === "/api/admin/export") {
      return handleAdminDashboardExport(request, env);
    }
    if ((request.method === "GET" || request.method === "POST") && url.pathname === "/api/admin/mutations") {
      return handleAdminMutations(request, env);
    }
    if ((request.method === "GET" || request.method === "POST") && url.pathname === "/api/admin/webhooks") {
      return handleAdminWebhooks(request, env);
    }
    if ((request.method === "GET" || request.method === "POST") && url.pathname === "/api/admin/vault") {
      return handleAdminVault(request, env);
    }
    if (request.method === "GET" && url.pathname === "/api/admin/vault/export") {
      return handleAdminVaultExport(request, env);
    }
    if ((request.method === "GET" || request.method === "POST" || request.method === "DELETE") && (url.pathname === "/api/internal/muse-stock" || url.pathname === "/api/v1/inventory")) {
      return handleInternalMuseStock(request, env);
    }
    if ((request.method === "GET" || request.method === "POST") && url.pathname === "/api/internal/muse-runner") {
      return handleInternalMuseRunner(request, env);
    }
    if (request.method === "POST" && url.pathname === "/api/v1/mutations/ingest") {
      return handleMutationIngest(request, env);
    }
    if (request.method === "POST" && url.pathname === "/api/v1/mutations/email-ingest") {
      return handleEmailMutationIngest(request, env);
    }
    if (request.method === "GET" && url.pathname === "/health") {
      const tx = await transactionReadiness(env);
      return json({ ok: true, service: "seiton-order-bot",
        transaction_store: tx.ready ? "READY" : tx.configured ? "MIGRATION_REQUIRED" : "LEGACY",
        time: new Date().toISOString() });
    }
    if (request.method === "POST" && url.pathname === "/telegram") {
      return handleTelegram(request, env, ctx);
    }
    return json({ ok: false, error: "Not found" }, 404);
  }
};
