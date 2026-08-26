// Wallet domain model — user credit balances
import type { WalletDto } from '../types/billing.dto.js';
// Credit rollover (plan §14.5): `rollover_credits_remaining`/`rollover_expires_at`
// live on `WalletRecordWithRollover` (billing.repository.ts), not on
// `WalletRecord` (billing.types.ts) — that file is out of scope for this
// change beyond its one sanctioned `TransactionType` addition. See that
// type's doc comment for the full rationale.
import type { WalletRecordWithRollover } from '../billing.repository.js';

export class Wallet {
  private constructor(
    public readonly id: string,
    public readonly userId: string,
    public readonly monthlyCreditsRemaining: number,
    public readonly topupCreditsRemaining: number,
    public readonly frozen: boolean,
    public readonly updatedAt: Date,
    /** Credit rollover (plan §14.5) — Business's one-month carry-forward bucket. 0 on every other plan. */
    public readonly rolloverCreditsRemaining: number = 0,
    /** When the current rollover balance expires; null when there's nothing carried. */
    public readonly rolloverExpiresAt: Date | null = null,
  ) {
    Object.freeze(this);
  }

  static fromRecord(r: WalletRecordWithRollover): Wallet {
    return new Wallet(
      r.id,
      r.user_id,
      r.monthly_credits_remaining,
      r.topup_credits_remaining,
      r.frozen ?? false,
      r.updated_at,
      r.rollover_credits_remaining ?? 0,
      r.rollover_expires_at ?? null,
    );
  }

  // Rollover credits ARE folded into totalCredits/hasEnoughCredits/toDto().
  // Rollover is spendable — WalletService.deductCredits' cascade already
  // spends it (monthly -> rollover -> topup -> PAYG, see that method's
  // docstring). Excluding it here would under-report the user's real balance
  // and, worse, make the pre-generation wallet check
  // (`BillingService.estimateAndCheckWallet`, exposed as
  // `GET /billing/wallet/check`) refuse a generation the user can actually
  // afford — the same money the deduction cascade would happily draw on.
  get totalCredits(): number {
    return this.monthlyCreditsRemaining + this.rolloverCreditsRemaining + this.topupCreditsRemaining;
  }

  hasEnoughCredits(required: number): boolean {
    return this.totalCredits >= required;
  }

  toDto(): WalletDto {
    return {
      monthly_credits_remaining: this.monthlyCreditsRemaining,
      topup_credits_remaining: this.topupCreditsRemaining,
      total_credits: this.totalCredits,
      rollover_credits_remaining: this.rolloverCreditsRemaining,
      rollover_expires_at: this.rolloverExpiresAt ? this.rolloverExpiresAt.toISOString() : null,
    };
  }
}
