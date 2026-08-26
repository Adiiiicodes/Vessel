// Payment model — references billing service models
// Full implementation lives in src/services/billing/
// - Topup purchases: BillingRepository.createTopupPurchase()
// - Overflow charges: BillingRepository.createOverflowCharge()
// - Ledger: LedgerTransaction model in src/services/billing/models/ledger.model.ts
export { LedgerTransaction } from '../../billing/models/ledger.model.js';
