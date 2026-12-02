const MUTATION_EARLY_GRACE_MS = 2 * 60_000;
const MUTATION_LATE_GRACE_MS = 10 * 60_000;
const DEFAULT_QRIS_WINDOW_MS = 30 * 60_000;

export async function expireStaleQrisPaymentsD1(db, nowIso = new Date().toISOString()) {
  if (!db) return { expired: 0 };
  try {
    const res = await db.prepare(
      `UPDATE qris_payments
       SET status = 'FAILED', raw_provider_status = 'EXPIRED', updated_at = ?
       WHERE status NOT IN ('PAID', 'FAILED')
         AND (
           (expires_at <> '' AND expires_at <= ?)
           OR EXISTS (
             SELECT 1 FROM orders o
             WHERE o.order_id = qris_payments.order_id
               AND UPPER(o.status) IN ('DIBATALKAN', 'CANCELLED', 'CANCELED')
           )
         )`
    ).bind(nowIso, nowIso).run();
    return { expired: Number(res?.meta?.changes || 0) };
  } catch {
    return { expired: 0 };
  }
}

export async function findMatchingUnmatchedMutationD1(db, expectedAmount, createdAtIso, expiresAtIso = "") {
  if (!db) return null;
  const amount = Number(expectedAmount);
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;

  const createdMs = Date.parse(String(createdAtIso || ""));
  const expiresMs = Date.parse(String(expiresAtIso || ""));
  const minMs = Number.isFinite(createdMs) ? createdMs - MUTATION_EARLY_GRACE_MS : Date.now() - DEFAULT_QRIS_WINDOW_MS;
  const maxMs = Number.isFinite(expiresMs)
    ? expiresMs + MUTATION_LATE_GRACE_MS
    : (Number.isFinite(createdMs) ? createdMs + DEFAULT_QRIS_WINDOW_MS + MUTATION_LATE_GRACE_MS : Date.now() + MUTATION_LATE_GRACE_MS);

  const minIso = new Date(minMs).toISOString();
  const maxIso = new Date(maxMs).toISOString();

  try {
    return await db.prepare(
      `SELECT mutation_id, device_id, source_app, title, body, extracted_amount, received_at
       FROM payment_mutations
       WHERE match_status = 'UNMATCHED'
         AND extracted_amount = ?
         AND received_at >= ?
         AND received_at <= ?
       ORDER BY received_at DESC LIMIT 1`
    ).bind(amount, minIso, maxIso).first();
  } catch {
    return null;
  }
}

export async function reconcileSingleQrisOrder(env, orderId, hooks = {}) {
  if (!env?.DB || !orderId) return { status: "UNAVAILABLE" };
  const nowIso = new Date().toISOString();
  await expireStaleQrisPaymentsD1(env.DB, nowIso);

  const row = await env.DB.prepare(
    `SELECT qp.order_id, qp.provider_order_id, qp.base_amount, qp.unique_code, qp.expected_amount,
            qp.status AS qris_status, qp.expires_at, qp.created_at,
            o.status AS order_status, o.payment_confirmation_status
     FROM qris_payments qp
     JOIN orders o ON o.order_id = qp.order_id
     WHERE qp.order_id = ? LIMIT 1`
  ).bind(String(orderId)).first();

  if (!row) return { status: "NOT_FOUND" };
  if (String(row.qris_status).toUpperCase() === "PAID" || String(row.payment_confirmation_status || "").toUpperCase() === "DISETUJUI") {
    return { status: "ALREADY_PAID" };
  }
  const orderStatus = String(row.order_status || "").toUpperCase();
  if (["DIBATALKAN", "CANCELLED", "CANCELED"].includes(orderStatus) || String(row.qris_status).toUpperCase() === "FAILED") {
    return { status: "EXPIRED" };
  }

  const mutation = await findMatchingUnmatchedMutationD1(env.DB, row.expected_amount, row.created_at, row.expires_at);
  if (!mutation) return { status: "PENDING" };

  if (typeof hooks.approveByMutation !== "function") {
    return { status: "MATCH_FOUND_NO_APPROVER", mutation };
  }

  const actor = "qris-reconcile:" + String(mutation.device_id || mutation.source_app || "auto").slice(0, 60);
  const approved = await hooks.approveByMutation(
    env,
    String(row.order_id),
    {
      mutationId: String(mutation.mutation_id),
      sourceApp: String(mutation.source_app || "reconciler"),
      amount: Number(mutation.extracted_amount)
    },
    actor
  );

  await env.DB.prepare(
    "UPDATE payment_mutations SET match_status='MATCHED', matched_order_id=?, match_note='AUTO_RECONCILED', processed_at=? WHERE mutation_id=?"
  ).bind(String(row.order_id), new Date().toISOString(), String(mutation.mutation_id)).run();

  if (!approved.alreadyApproved && typeof hooks.onApproved === "function") {
    await hooks.onApproved(env, approved, row, {
      sourceApp: String(mutation.source_app || ""),
      mutationId: String(mutation.mutation_id)
    }, actor);
  }

  return {
    status: "MATCHED",
    orderId: String(row.order_id),
    receiptCode: String(approved.receipt_code || ""),
    alreadyApproved: Boolean(approved.alreadyApproved),
    mutationId: String(mutation.mutation_id)
  };
}

export async function reconcilePendingQrisPayments(env, hooks = {}, limit = 25) {
  if (!env?.DB) return { expiredQris: 0, checked: 0, matched: 0 };
  const nowIso = new Date().toISOString();
  const { expired: expiredQris } = await expireStaleQrisPaymentsD1(env.DB, nowIso);

  let pendingRows = [];
  try {
    const res = await env.DB.prepare(
      `SELECT qp.order_id
       FROM qris_payments qp
       JOIN orders o ON o.order_id = qp.order_id
       WHERE qp.status NOT IN ('PAID', 'FAILED')
         AND UPPER(o.status) NOT IN ('DIBATALKAN', 'CANCELLED', 'CANCELED')
         AND COALESCE(UPPER(o.payment_confirmation_status), '') <> 'DISETUJUI'
       ORDER BY qp.created_at ASC LIMIT ?`
    ).bind(Math.max(1, Math.min(50, Number(limit) || 25))).all();
    pendingRows = res?.results || [];
  } catch {
    return { expiredQris, checked: 0, matched: 0 };
  }

  let matched = 0;
  for (const item of pendingRows) {
    try {
      const outcome = await reconcileSingleQrisOrder(env, String(item.order_id), hooks);
      if (outcome.status === "MATCHED") matched++;
    } catch (error) {
      console.warn(JSON.stringify({
        level: "warn",
        event: "qris_reconcile_order_failed",
        order_id: String(item.order_id),
        message: String(error?.message || error).slice(0, 180)
      }));
    }
  }
  return { expiredQris, checked: pendingRows.length, matched };
}
