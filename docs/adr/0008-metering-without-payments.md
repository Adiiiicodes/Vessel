# ADR-0008 — Metering without payments

**Status:** accepted · **Date:** 2026-09-03

## Context

Vessel meters. Every LLM call writes an `llm_call_events` row with its real
provider cost; `RunChargeService` sums those rows when a run finishes and asks
the wallet to debit the credits they come to; the compute meter (T110) charges a
running container its rent every fifteen minutes whether or not anybody prompted
it; and every movement lands in `ledger_transactions` and `usage_events`, keyed
so a retry replays instead of double-charging. That machinery works and it was
expensive to get right — T110's calibration of the credit/cost ratio is pinned by
its own test file precisely because the number is easy to "fix" and impossible to
notice being wrong.

Underneath it sat a second system, left over from the API's earlier design: a
payment-acceptance surface. Two gateways (Razorpay for
India, Dodo Payments as merchant-of-record elsewhere), a `GatewayService` to
choose between them by country, subscription checkout, plan changes with
proration previews, top-up purchase, a customer portal, PAYG mandates, and
thirty-one webhook handlers behind two unauthenticated routes that verified HMAC
signatures against secrets held in the environment.

**None of it has ever been used here, and none of it ever will be.** This is a
final-year portfolio project. It has no merchant account, no company behind it,
no legal ability to take a payment and no intention of doing so.

Between the two systems was a gap, and the gap was the whole problem. ADR-0007
closed M5 with a bill that reflects what work costs — but a user who registered
through the public route got **no `wallets` row at all**, and the `plans` table
is empty, so nothing ever created one. `WalletService.deductCredits` locked the
wallet row, found nothing, and returned `NOT_ENOUGH_CREDITS`. `RunChargeService`
logged `run_charge_refused` and returned.

And the run had already happened.

That is the shape of it: the run executes, the provider bills the operator for
real money, the charge is refused, `runs.credits_charged` stays 0, the ledger
records nothing, and the only trace is a warning line. The metering was correct
and the wallet it metered into did not exist. Three registered users on this
deployment were in exactly that state.

The obvious fix — "install the gateway, sell a plan" — is not available and not
wanted. The second obvious fix — "turn the metering off" — throws away the part
that works and, worse, is not even a fix: a run that should not bill is decided
upstream by its terminal status, and switching the meter off would simply make
the operator's spend invisible instead of unbilled.

## Decision

**Keep the metering. Fund it with a grant. Remove the payment acceptance.**

1. **The metering stays, unchanged** — wallets, the ledger, usage events, the
   run charge, the compute meter, and the plan-features lookup that reads
   `plans`. Nothing about what a run costs or how that becomes credits moves.

2. **Every wallet is opened with a starter grant.** `STARTER_GRANT_CREDITS`,
   default **500**, written as a real `ledger_transactions` row of a new
   `starter_grant` type in the same transaction that inserts the `wallets` row.
   Credit now enters a wallet in exactly one way, and the books balance.

   Users are created by the **Go auth service**, which knows nothing about
   wallets and deliberately still does not: teaching authd this API's billing
   invariants for the sake of one INSERT is a service boundary crossed for no
   reason. The wallet is instead opened **lazily**, by whoever first needs it —
   the first charge (`WalletService.deductCredits`) or the first balance read
   (`GET /billing/wallet`). That also retro-fixes every account that registered
   before this existed, with no backfill to run.

   Because the seam runs on every charge for the rest of a user's life,
   idempotence is the design, in three layers: `wallets_user_id_key` plus
   `ON CONFLICT (user_id) DO NOTHING`, so exactly one caller inserts and exactly
   one grants; the wallet row and its ledger entry in one transaction, so a
   funded wallet never lacks the row explaining it; and
   `ledger_starter_grant_once` (migration 0013), a partial unique index that
   holds the guarantee against paths this method does not control.

   **Why 500.** At the calibrated basis (`BILLING_COST_CENTS_PER_CREDIT` = 4,
   `BILLING_MARGIN_BPS` = 3000) one credit is four cents of marked-up provider
   cost, so 500 credits is roughly $15 of raw LLM spend. In measured numbers: a
   $0.02 chat turn bills 1 credit (the floor), a first generation measured
   between $0.13 and $0.89 bills 5 to 29, and a running workspace bills 4 credits
   an hour. So the grant is about 500 chat turns, or 17 of the most expensive
   generations on record, or 125 hours of container time. Comfortably many runs
   for a stranger trying the product, and — the half that matters when nobody is
   ever going to pay it back — a **ceiling** on how much of the operator's money
   one stranger can spend.

3. **The payment-acceptance surface is removed**: `GatewayService`, both gateway
   clients, the event adapters, the two webhook routes and the Dodo signature
   verifier, the Razorpay top-up rate util, the abandoned-checkout sweep, and
   thirty-one checkout/webhook methods on `BillingService`. Fifteen gateway
   credentials leave the environment schema with them, along with `APP_BASE_URL`,
   whose only purpose was building payment-return URLs.

   The webhook routes are the sharpest reason to do this rather than leave it
   dormant. They were the **only unauthenticated endpoints on this API**, exempt
   from the Bearer guard by the `/webhooks/` prefix in `route-guard.ts`, and they
   verified signatures against secrets that are empty here. An endpoint that is
   dead is not the same as an endpoint that is gone: dead code with a signature
   check invites somebody to set the secret and make it live.

4. **A subscription still does not authorise spending.** That inversion was
   found and fixed once (a wallet holding 100,000 credits failing its first
   charge because the locked subscription read came back empty), and the comment
   in `wallet.service.ts` saying so is load-bearing. A wallet is a balance; a
   subscription only ever REFILLED one. The grant is a third way to fund a
   balance and changes nothing about who may spend it.

5. **`plans` and `subscriptions` stay in the schema.** They are 0001 baseline
   tables, `PlanFeatureService` still reads `plans` for entitlement flags, and
   dropping them would be churn for its own sake. Both are empty; `GET
   /billing/subscription` answers 404 for everybody, which is the honest answer.

## Consequences

**What a future operator must add back to take money.** Three things, in this
order, and they are not equal in size:

- **A gateway.** The clients, the adapters, the webhook routes and the
  `BillingService` methods that drive them. `git log` has them intact at the
  commit before this ADR, and they were written against real API shapes — but
  they were written for THIS project's earlier merchant setup, and a different
  operator's checkout is a different integration. Recover the shape, not the
  credentials.
- **Plans.** The tables are there and empty. Seeding them re-activates
  `PlanFeatureService`'s tiers and the subscription bootstrap path in `getWallet`
  that is currently unreachable, both of which still work.
- **A decision about the grant.** It is currently the FUNDING MODEL — the only
  way credit exists. The day something sells credit, the grant becomes a signup
  bonus instead, and 500 credits of free provider spend per registration is a
  marketing number rather than a demo affordance. Whoever installs a gateway
  must revisit `STARTER_GRANT_CREDITS` in the same change, or the platform will
  be giving away $15 of LLM spend to every account that signs up.

**What this costs now.** A user who spends the grant cannot get more without an
operator running SQL. `POST /billing/deduct` returns 402 with a message that says
so instead of offering a top-up that would 404. That is the correct behaviour for
a deployment that sells nothing, and it is a real limit: a heavy demo can hit it.

**What it buys.** Runs are billed. `runs.credits_charged` is a real number, the
ledger reconciles with the wallet, `usage_events` records what each run cost the
platform against what it charged, and the operator can see what a stranger's
afternoon cost them — which is the entire point of having built the meter. And
the API's unauthenticated attack surface is now zero routes wide.

## Implementation

| what | where |
|---|---|
| The grant amount, its reader, and why 500 | `apps/api/src/config/env/billing.ts` (`STARTER_GRANT_CREDITS`, `starterGrantCredits()`) |
| Opening a wallet lazily, idempotently, with its ledger row | `apps/api/src/services/billing/wallet.service.ts` (`ensureWallet`) |
| The winner-take-all insert the grant hangs off | `apps/api/src/services/billing/billing.repository.ts` (`createWalletIfAbsent`) |
| The charge path that opens a wallet before it locks one | `apps/api/src/services/billing/wallet.service.ts` (`deductCredits`) |
| The balance read that opens one too | `apps/api/src/services/billing/billing.service.ts` (`getWallet`) |
| One grant per user, enforced by the database | `migrations/0013_starter_grant_once.sql` (+ `rollback/`) |
| The new ledger term | `apps/api/src/services/billing/types/billing.types.ts` (`starter_grant`) |
| What is left of the billing router | `apps/api/src/services/billing/routes/billing.routes.ts`, `routes/index.ts` |
| The metering that did not move | `run-charge.service.ts`, `jobs/compute-meter.job.ts`, `utils/cost-pricing.util.ts`, `plan-features.ts` |
| The webhook prefix that is no longer exempt from the Bearer guard | `apps/api/src/plugins/route-guard.ts` |
| The status check that no longer reports on somebody else's uptime | `apps/api/src/services/status/status.checks.ts` |
| The gateway credentials that left the environment | `apps/api/src/config/env/billing.ts`, `config/env/index.ts`, `config/env/server.ts`, `config/app.config.ts` |
| The sweep that unstuck a checkout nothing can start | `apps/api/src/plugins/scheduler.ts` |
