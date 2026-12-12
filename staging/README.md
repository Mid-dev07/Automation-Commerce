# Cloudflare Workers Builds staging bootstrap

This branch is for the separate `seiton-order-staging` Worker only. The initial build verifies GitHub-to-Cloudflare delivery; it does not run commerce code. The root Wrangler config has no production bindings, credentials, routes, crons, public workers.dev domain or public previews. Do not merge this staging config into main or the backend repair PR.

Use branch `staging/cf-builds` for the staging project. Grant GitHub repository access only to Automation-Commerce as needed. Add separate synthetic D1/KV and stubbed messaging before enabling the commerce application. Never add production bindings to this Worker.

## Synthetic CI gate

From the repo root run `npm --prefix staging ci && npm --prefix staging test`.
The gate bundles the current backend Worker and drives it through workerd with
fresh in-memory D1 and Durable Objects. It checks the Telegram customer menu
and QRIS payment matching, a failed receipt with successful digital delivery,
and idempotent handling of a repeated payment event. Telegram is simulated;
the harness does not forward requests to any provider and uses no live tokens,
customers, payment accounts, or Cloudflare database bindings.

The published staging Worker remains the connection-check marker, without
a public route. These assertions run during the CI job; they do not claim
verification of live Telegram, real settlement, or remote D1.
