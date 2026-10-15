import { Prisma, type PayoutStatus } from "@prisma/client";

export { formatDate } from "../../shared/utils/date.helpers.js";
export {
  getMetadataObject,
  getAuditObject,
  getStripePayloadObject,
  toInputJsonObject,
} from "../../shared/utils/prisma.helpers.js";

export const REFUND_POLICY = {
  autoApproveAfterDays: 7,
  fullRefundAfterHours: 48,
  partialRefundAfterHours: 24,
  partialRefundPercent: 50,
} as const;

// Refund math stays in Decimal end to end: float `total * percent / 100` lands on
// 166.66499... for a 333.33 total and Stripe would be told 16666 while the DB
// stored 166.67.
export function computeRefundAmount(total: Prisma.Decimal, percent: number): Prisma.Decimal {
  return total.mul(percent).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

// PROCESSING is a payout already claimed by a disbursement run: the transfer
// may be on its way even though PAID_OUT is not written yet.
export function isPayoutLocked(status: PayoutStatus): boolean {
  return status === "PAID_OUT" || status === "PROCESSING";
}

export function toStripeCents(amount: Prisma.Decimal): number {
  return amount.mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber();
}

export function toFiniteNumber(value: unknown): number | null {
  const parsed =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;

  return Number.isFinite(parsed) ? parsed : null;
}

export function calculateRefundPolicy(checkIn: Date) {
  const msUntilCheckIn = checkIn.getTime() - Date.now();
  const hoursUntilCheckIn = msUntilCheckIn / (1000 * 60 * 60);
  const daysUntilCheckIn = Math.max(0, Math.ceil(hoursUntilCheckIn / 24));
  const isAutoApprove = daysUntilCheckIn > REFUND_POLICY.autoApproveAfterDays;

  let refundPercent = 0;
  if (hoursUntilCheckIn > REFUND_POLICY.fullRefundAfterHours) {
    refundPercent = 100;
  } else if (hoursUntilCheckIn >= REFUND_POLICY.partialRefundAfterHours) {
    refundPercent = REFUND_POLICY.partialRefundPercent;
  }

  return {
    msUntilCheckIn,
    hoursUntilCheckIn,
    daysUntilCheckIn,
    refundPercent,
    isAutoApprove,
  };
}
