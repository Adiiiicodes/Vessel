-- 0013_starter_grant_once.sql — one starter grant per user, enforced by the
-- database rather than by anybody remembering to check (ADR-0008).
--
-- WHAT THE GRANT IS. This deployment accepts no payment, so the credits a
-- wallet is opened with are the only credits that ever enter it.
-- `WalletService.ensureWallet` writes them: one `wallets` row and one
-- `ledger_transactions` row with `transaction_type = 'starter_grant'`, in one
-- transaction, the first time anything needs that user's wallet.
--
-- WHY AN INDEX WHEN THE INSERT ALREADY GUARDS IT. `wallets_user_id_key` (0001
-- baseline) plus `ON CONFLICT (user_id) DO NOTHING` already means exactly one
-- caller inserts the wallet and therefore exactly one writes the grant — for
-- THAT code path. This index is the same guarantee stated where it cannot be
-- coded around: a future backfill script, an operator's psql session, or a
-- second seam that grants credits without looking first. Double-funding is the
-- one bug in this area that is invisible (nothing errors, the balance is just
-- wrong and the ledger agrees with it), so it is worth a constraint rather than
-- a convention.
--
-- PARTIAL, on purpose. `ledger_transactions` is an append-only audit trail with
-- many rows per user — every charge is one — so a plain UNIQUE(user_id) would
-- be catastrophic. The predicate confines the constraint to the one transaction
-- type that must occur at most once, and Postgres will only use the index for
-- queries carrying that predicate, which is exactly the lookup the grant does.
--
-- APPLYING THIS TO A DATABASE THAT ALREADY DOUBLE-GRANTED will fail with a
-- unique violation naming the duplicate rows. That is the intended behaviour:
-- the duplicates are a real accounting error and want a human, not a silent
-- de-duplication. No such rows exist on this deployment (the grant is younger
-- than this migration).

CREATE UNIQUE INDEX IF NOT EXISTS ledger_starter_grant_once
    ON public.ledger_transactions (user_id)
    WHERE transaction_type = 'starter_grant';
