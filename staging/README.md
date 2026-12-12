# Cloudflare Workers Builds staging bootstrap

This branch is for the separate `seiton-order-staging` Worker only. The initial build verifies GitHub-to-Cloudflare delivery; it does not run commerce code. The root Wrangler config has no production bindings, credentials, routes, crons, public workers.dev domain or public previews. Do not merge this staging config into main or the backend repair PR.

Use branch `staging/cf-builds` for the staging project. Grant GitHub repository access only to Automation-Commerce as needed. Add separate synthetic D1/KV and stubbed messaging before enabling the commerce application. Never add production bindings to this Worker.
