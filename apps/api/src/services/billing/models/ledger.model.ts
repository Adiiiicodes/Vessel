// Ledger transaction model — immutable audit trail of every credit movement
import type {
  LedgerTransactionRecord,
  LedgerDirection,
  TransactionType,
  CreditSource,
} from '../types/billing.types.js';
import type { LedgerEntryDto } from '../types/billing.dto.js';

export class LedgerTransaction {
  private constructor(
    public readonly id: string,
    public readonly userId: string,
    public readonly walletId: string | null,
    public readonly subscriptionId: string | null,
    public readonly amountCredits: number,
    public readonly direction: LedgerDirection,
    public readonly transactionType: TransactionType,
    public readonly creditSource: CreditSource,
    public readonly paygMultiplierApplied: number,
    public readonly referenceType: string | null,
    public readonly referenceId: string | null,
    public readonly metadata: Record<string, unknown> | null,
    public readonly createdAt: Date,
  ) {
    Object.freeze(this);
  }

  static fromRecord(r: LedgerTransactionRecord): LedgerTransaction {
    return new LedgerTransaction(
      r.id,
      r.user_id,
      r.wallet_id,
      r.subscription_id,
      r.amount_credits,
      r.direction,
      r.transaction_type,
      r.credit_source,
      Number(r.payg_multiplier_applied),
      r.reference_type,
      r.reference_id,
      r.metadata,
      r.created_at,
    );
  }

  toDto(): LedgerEntryDto {
    return {
      id: this.id,
      amount_credits: this.amountCredits,
      direction: this.direction,
      transaction_type: this.transactionType,
      credit_source: this.creditSource,
      created_at: this.createdAt.toISOString(),
    };
  }
}
