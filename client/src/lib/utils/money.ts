const wholePriceFormatter = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

const centPriceFormatter = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Prisma Decimal fields are serialized as strings over the wire. */
export function parseDecimal(value: string): number {
  return Number(value);
}

/**
 * Converts a decimal string or number to integer cents without float multiplication.
 * Sub-cent digits round half-up, matching how the server rounds charges.
 */
export function toCents(value: string | number): number {
  const decimal = typeof value === "number" ? value.toFixed(2) : value;
  const match = /^(\d+)(?:\.(\d+))?$/.exec(decimal.trim());
  if (!match) throw new Error(`Invalid decimal amount: ${value}`);

  const [, whole, fraction = ""] = match;
  const cents = (fraction + "00").slice(0, 2);
  const roundUp = Number(fraction[2] ?? "0") >= 5 ? 1 : 0;
  return Number(whole) * 100 + Number(cents) + roundUp;
}

export function fromCents(cents: number): number {
  return cents / 100;
}

/** Rounds half-up in cents; `percent` is a whole number from the refund policy. */
export function percentOfCents(cents: number, percent: number): number {
  return Math.round((cents * percent) / 100);
}

export function estimateSubtotal(nights: number, pricePerNight: string | number): number {
  return fromCents(nights * toCents(pricePerNight));
}

export function formatPrice(value: string | number): string {
  const amount = typeof value === "string" ? parseDecimal(value) : value;
  return Number.isInteger(amount)
    ? wholePriceFormatter.format(amount)
    : centPriceFormatter.format(amount);
}

export function formatRating(value: string | number | null): string | null {
  if (value === null) return null;
  const amount = typeof value === "string" ? parseDecimal(value) : value;
  return amount.toFixed(2);
}
