# Cloudflare migration runbook

Personal fork deployment: Cloudflare Workers (OpenNext) + R2 + Images,
Neon Postgres via Hyperdrive, Upstash Redis (rate limiting), Infisical
for all configuration. GitHub repo: `hirawatt/photos`.

## Resources

| Thing | Value |
| --- | --- |
| GitHub repo | `hirawatt/photos` (branch `cloudflare-migration` until cutover) |
| Worker | `photos` (`wrangler.jsonc`), custom domain at cutover |
| Cloudflare account | `HTECH` (`1ec08bb41446b56feb7efe6ff70af272`) |
| R2 photo bucket | `hirawat` (pre-existing; public `pub-*.r2.dev`) |
| R2 cache bucket | `hirawat` bucket under `incremental-cache/` prefix (existing R2 token is scoped to this bucket; a separate `photos-cache` bucket was created but is unused) |
| Hyperdrive | `photos-neon` (`95d671e983a84bd68b0a4fbfcb8df37e`) → Neon direct endpoint |
| Neon project | `fragrant-dream-907555` (`aws-ap-southeast-1`, PG 15) |
| Infisical project | `photos` (`4b753ee9-5762-4f60-9d38-a62cb9720be4`, slug `photos-k-c-on`), envs `dev`/`staging`/`prod` |
| Domain | `photos.hirawat.in` |

Schema/data unchanged: same Neon DB, same R2 bucket/URLs. No data migration
was needed (production storage was already R2).

## Infisical

Source of truth for every env var (imported from Vercel: 37 prod + 29 dev
config vars, plus `AUTH_URL`).

**Intentionally skipped** — these Vercel "sensitive" vars cannot be
pulled by CLI/MCP and are not valued enough to recover manually:

| Var | Why skippable |
| --- | --- |
| `REDIS_URL`, `KV_REST_API_READ_ONLY_TOKEN` | Never read by app code |
| `KV_URL` | Redundant; `KV_REST_API_URL` fallback exists |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Only used for Upstash rate-limiting. Without them the limiter no-ops (sign-in attempts unlimited). Mitigate at cutover with a Cloudflare WAF rate-limit rule on `POST /api/auth/callback/credentials`, or later rotate (not copy) the token in the Upstash console into Infisical |
| `OPENAI_SECRET_KEY` | Only used for AI text/color generation; skipping disables AI features, uploads unaffected. Mint a fresh key in the OpenAI dashboard anytime |

`AUTH_URL` is set per env: `http://localhost:8787` (dev),
`https://photos.hirawat.in` (prod). It must be set before building:
cookie naming differs between route handlers and the OpenNext middleware
bundle when it is derived per-context.

`CLOUDFLARE_WEB_ANALYTICS_TOKEN` is optional: create the site in
Cloudflare Web Analytics after cutover and store the beacon token here.

## GitHub Actions (zero stored secrets)

`.github/workflows/deploy.yml` (runs on `main` only) authenticates to
Infisical via GitHub OIDC — no secrets stored in GitHub. One-time setup:

1. Infisical dashboard → project `photos` → Access Control → Machine
   Identities → create identity (e.g. `github-actions`) → Authentication
   → OIDC: bind GitHub (`repo:hirawatt/photos` subject, main branch).
   Project role must allow reading `prod` secrets.
2. GitHub repo → Settings → Secrets and variables → **Variables**:
   add `INFISICAL_IDENTITY_ID` = the machine identity's UUID
   (identifier, not a credential).
3. Cloudflare dashboard → API Tokens → create token (Workers Scripts
   Edit, Workers R2 Storage Edit, Hyperdrive Edit, and for the custom
   domain Zone DNS Edit + Workers Routes Edit on `hirawat.in`) →
   store it in Infisical `prod` as `CLOUDFLARE_API_TOKEN`.

Flow per deploy: OIDC → Infisical injects `prod` env (incl.
`CLOUDFLARE_API_TOKEN`) → OpenNext build (`NEXT_PUBLIC_*` inlined) →
`opennextjs-cloudflare deploy --keep-vars` → `wrangler secret bulk`
from a temp Infisical export (file shredded).

## Local development

```sh
# Infisical machine identity for local use (values live outside the repo)
export INFISICAL_TOKEN=$(infisical login --method=universal-auth \
  --client-id="$(cat ~/.config/opencode/credentials/infisical-client-id)" \
  --client-secret="$(cat ~/.config/opencode/credentials/infisical-client-secret)" \
  --silent --plain)

infisical secrets-manager secrets export \
  --projectId=4b753ee9-5762-4f60-9d38-a62cb9720be4 --env=dev \
  --format=dotenv > .env.local

pnpm dev       # next dev (bindings via initOpenNextCloudflareForDev)
pnpm preview   # build is separate; serves .open-next in workerd
pnpm exec opennextjs-cloudflare build
```

`pnpm dev`/`preview` scripts pass
`POSTGRES_URL_NON_POOLING` as the local Hyperdrive connection string
(points at the Neon dev DB). Compatibility date must stay ≥ 2025-10-01
(older dates lack `WeakRef`, which breaks NextAuth page rendering).

⚠️ OpenNext bakes build-time env into the worker bundle (and snapshots
process env into Worker vars at deploy). Never build/deploy with a
Vercel-pulled `.env.production.local` — its `[SENSITIVE]` placeholders
for KV/OpenAI vars get baked in and break sign-in at runtime. Regenerate
it from Infisical (`--env=prod --format=dotenv`) before prod builds, and
stash `.env*` files away during `opennextjs-cloudflare deploy` so no
plain vars are deployed (secrets come from `wrangler secret bulk`).

## Cutover checklist

Status 2026-12-11: executed via manual deploy from a workstation
(Vercel builds frozen via `commandForIgnoringBuildStep=exit 0`).
GitHub OIDC activation still pending — pushes to `main` fail the
deploy workflow at the Infisical auth step until done.

1. Complete the OIDC setup (above) and verify the workflow's Infisical
   injection on a manual `workflow_dispatch` run. Skip-listed vars (see
   Infisical section) stay absent by design.
2. Add a Cloudflare WAF rate-limit rule for sign-in
   (`POST /api/auth/callback/credentials`, ~5/min/IP) to replace the
   skipped Upstash limiter.
3. Freeze Vercel: in the Vercel project settings, disable automatic
   deployments for `main` (or disconnect the Git production branch), so
   the old deployment stays intact as rollback. Note: this codebase's
   non-main branches only produce Vercel preview deployments.
4. Merge `cloudflare-migration` → `main` and watch the deploy
   workflow. First deploy goes to `workers.dev`.
5. Smoke on the `workers.dev` URL: home, photo page, OG image, sign-in,
   admin upload (EXIF/blur/GPS-strip/derivatives), `/_next/image`.
6. Uncomment `routes` (custom domain `photos.hirawat.in`) in
   `wrangler.jsonc`, commit, redeploy (workflow). Lower DNS TTL first if
   the zone uses long TTLs. Note: `hirawat.in`'s zone in this account
   currently returns no DNS records via API while `photos` resolves
   through Cloudflare-proxied addresses — verify in the dashboard which
   account holds the `photos` record before attaching the custom domain.
7. Verify R2 CORS allows the prod origin for browser presigned PUTs.
8. Watch `wrangler tail` / Workers Logs for ~30 minutes.

Rollback: point DNS back to Vercel (project untouched). DB writes made
on Cloudflare during the window are not replayed — keep the freeze
window short and avoid uploads until DNS has flipped.

## Known limitations / notes

- Images binding input limit is 20MB: optimized derivatives for originals
  over that fall back to the original bytes (serving still optimizes via
  `next/image`); blur/resize base64 variants degrade to empty.
- OpenNext warns Node.js middleware (this app's `proxy.ts`) is
  experimental on Cloudflare; auth there works via the split config in
  `src/auth/config.ts` + `AUTH_URL` (see above).
- `sharp` is dev-only now (tests). Runtime image work uses the Images
  binding (`src/platforms/images.ts`); GPS stripping is lossless via
  piexifjs (`src/photo/server.ts`).
- Postgres access is per-request `Client` over Hyperdrive
  (`src/platforms/postgres.ts`); direct `POSTGRES_URL` remains the
  fallback for scripts/tests/plain `next dev`.
- `@vercel/blob` storage adapter is retained until decommission below,
  but no `BLOB_READ_WRITE_TOKEN` is configured.

## Decommission (1–2 weeks after cutover)

- Delete the Vercel project `photos`; revoke its tokens.
- Remove `@vercel/blob` adapter + route, `src/platforms/vercel.ts`
  bypass helper, and now-dead `VERCEL_*` env reads in `src/app/config.ts`.
- Prune the 6 sensitive Vercel KV vars from Infisical only if rate
  limiting moves off Upstash (it stays on Upstash for now).
- Rotate the Infisical machine-identity access token used during setup
  (it was printed once by the CLI login flow).
