// Maintenance domain types — PM6 ($10/app/month maintenance product).
// See DODO_PAYMENTS_INTEGRATION_PLAN.md §6.1 / §13.1 and
// microdolphin-pricing.md "Maintenance Plan" for the product requirement.
//
// Design: ONE Dodo subscription per customer with `quantity` = number of
// maintained apps (migration 048_app_maintenance_v2.sql). Two DB tables:
//   maintenance_subscriptions      — parent, one per user
//   app_maintenance_subscriptions  — child, one per maintained project

export type MaintenanceParentStatus = 'pending' | 'active' | 'past_due' | 'cancelled';
export type MaintenanceAppStatus = 'pending' | 'active' | 'cancelled';

/** Cents charged per app per month — matches migration 002's original default. */
export const MAINTENANCE_MONTHLY_PRICE_CENTS = 1000;

/** Grace window before an unmaintained app is taken offline (plan: 7d Free / 30d paid). */
export const MAINTENANCE_GRACE_DAYS_FREE = 7;
export const MAINTENANCE_GRACE_DAYS_PAID = 30;

export interface MaintenanceSubscriptionRecord {
  id: string;
  user_id: string;
  provider: string;
  dodo_subscription_id: string | null;
  quantity: number;
  status: MaintenanceParentStatus;
  cancel_at_period_end: boolean;
  current_period_start: Date | null;
  current_period_end: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface AppMaintenanceRecord {
  id: string;
  project_id: string;
  user_id: string;
  provider: string;
  status: MaintenanceAppStatus;
  monthly_price_cents: number;
  maintenance_subscription_id: string | null;
  activated_at: Date;
  cancelled_at: Date | null;
  expires_at: Date | null;
  current_period_start: Date;
  current_period_end: Date;
  created_at: Date;
  updated_at: Date;
}

/** Row shape for listForUser — the app row joined with its project title. */
export interface MaintainedAppRecord extends AppMaintenanceRecord {
  project_title: string | null;
}

// ─── Named errors ────────────────────────────────────────────────────────────
// AppError codes this domain raises. Kept as string constants (not an enum)
// to match the rest of the billing domain's convention of passing a bare
// `{ code, statusCode }` literal to `AppError`.

export const MAINTENANCE_ERROR_CODES = {
  /** dodo_products has no active 'maintenance' row for this environment (plan §6.2 discipline). */
  PRODUCT_NOT_CONFIGURED: 'DODO_PRODUCT_NOT_CONFIGURED',
  /**
   * India/Razorpay users are routed to Razorpay for every other billing
   * flow (gateway.service.ts pickGateway), but maintenance has no Razorpay
   * implementation — a plain quantity-based Dodo subscription doesn't have
   * a Razorpay equivalent built. Fail loudly rather than silently no-op.
   * Known gap — see the task report.
   */
  RAZORPAY_NOT_SUPPORTED: 'MAINTENANCE_RAZORPAY_NOT_SUPPORTED',
  PROJECT_NOT_FOUND: 'MAINTENANCE_PROJECT_NOT_FOUND',
  NOT_MAINTAINED: 'MAINTENANCE_NOT_ACTIVE',
  CUSTOMER_EMAIL_MISSING: 'DODO_CUSTOMER_EMAIL_MISSING',
} as const;
