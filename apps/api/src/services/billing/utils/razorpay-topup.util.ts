// Razorpay top-up INR-paise pricing.
//
// Historically `initiateTopup()` passed the plan's USD-cents top-up rate
// (22/28/35¢, `Plan.topupRateCentsPerCredit()`) straight through as
// `amountPaise` to Razorpay — charging Indian top-up purchasers roughly
// 1/85–1/90th of the intended amount (paise, not cents; confirmed real,
// see roadmap/PROGRESS.md "paise bug" note). No USD→INR exchange rate
// source exists anywhere in this codebase, and inventing one is a
// product/finance decision, not an engineering one.
//
// Until that rate is set, Razorpay top-ups fail closed (reject with a clear
// error) instead of silently under-charging. Ops sets one of these env vars
// once finance provides the real INR-paise-per-credit figures, mirroring
// Plan.topupRateCentsPerCredit()'s three tiers.
export function resolveRazorpayTopupPaisePerCredit(topupRateTier: string): number | null {
  const envKey =
    topupRateTier === 'best' ? 'RAZORPAY_TOPUP_PAISE_PER_CREDIT_BEST' :
    topupRateTier === 'mid' ? 'RAZORPAY_TOPUP_PAISE_PER_CREDIT_MID' :
    'RAZORPAY_TOPUP_PAISE_PER_CREDIT_HIGH';

  const raw = process.env[envKey];
  if (!raw) return null;

  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}
