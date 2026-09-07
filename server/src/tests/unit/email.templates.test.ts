import { beforeEach, describe, expect, it, vi } from "vitest";

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn() }));

// The worker boots a BullMQ Worker, an SMTP transport and Sentry at import
// time; stub them so only the template rendering is exercised.
vi.mock("../../instrument.js", () => ({}));
vi.mock("bullmq", () => ({
  Worker: class {
    on() {
      return this;
    }
  },
}));
vi.mock("../../shared/lib/redis.js", () => ({ redisConnection: {} }));
vi.mock("nodemailer", () => ({
  default: { createTransport: () => ({ sendMail }) },
}));
vi.mock("../../shared/lib/prisma.js", () => ({
  prisma: { user: { findUnique: vi.fn().mockResolvedValue(null) } },
}));

import { processEmail } from "../../workers/email.worker.js";
import { escapeHtml } from "../../shared/utils/html-escape.js";

const EVIL = '<a href="https://evil.example">x</a>';
const EVIL_ESCAPED = "&lt;a href=&quot;https://evil.example&quot;&gt;x&lt;/a&gt;";

async function render(name: string, data: Record<string, unknown>) {
  await processEmail({ id: "1", name, data } as never);
  expect(sendMail).toHaveBeenCalledTimes(1);
  return sendMail.mock.calls[0]![0] as { text: string; html: string; subject: string };
}

describe("escapeHtml", () => {
  it("escapes all five HTML-significant characters", () => {
    expect(escapeHtml(`& < > " '`)).toBe("&amp; &lt; &gt; &quot; &#39;");
  });

  it("escapes ampersands first so entities are not corrupted", () => {
    expect(escapeHtml("<b>")).toBe("&lt;b&gt;");
  });

  it("leaves plain text untouched", () => {
    expect(escapeHtml("Cozy loft in Kyiv")).toBe("Cozy loft in Kyiv");
  });

  it("renders null and undefined as an empty string", () => {
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(undefined)).toBe("");
  });
});

describe("email templates escape user-controlled text in html", () => {
  beforeEach(() => {
    sendMail.mockReset();
    sendMail.mockResolvedValue(undefined);
  });

  it("booking-created-host", async () => {
    const mail = await render("booking-created-host", {
      bookingId: "b1",
      hostEmail: "host@example.com",
      hostFirstName: "Host",
      guestFirstName: EVIL,
      guestLastName: "<b>L</b>",
      propertyTitle: EVIL,
      propertyCity: "<i>Kyiv</i>",
      checkIn: "2026-01-01",
      checkOut: "2026-01-03",
      nights: 2,
      guests: 2,
    });

    expect(mail.html).toContain(EVIL_ESCAPED);
    expect(mail.html).toContain("&lt;i&gt;Kyiv&lt;/i&gt;");
    expect(mail.html).not.toContain(EVIL);
    expect(mail.html).not.toContain("<i>");
    expect(mail.text).toContain(EVIL);
    expect(mail.subject).toContain(EVIL);
  });

  it("payment-success-guest", async () => {
    const mail = await render("payment-success-guest", {
      paymentId: "p1",
      bookingId: "b1",
      guestEmail: "guest@example.com",
      guestFirstName: EVIL,
      propertyTitle: EVIL,
      checkIn: "2026-01-01",
      checkOut: "2026-01-03",
      amountPaid: 100,
      currency: "USD",
    });

    expect(mail.html).toContain(EVIL_ESCAPED);
    expect(mail.html).not.toContain(EVIL);
    expect(mail.text).toContain(EVIL);
  });

  it("review-received-host escapes the review comment", async () => {
    const mail = await render("review-received-host", {
      reviewId: "r1",
      hostEmail: "host@example.com",
      hostFirstName: "Host",
      propertyTitle: EVIL,
      guestFirstName: "Guest",
      guestLastName: EVIL,
      rating: 5,
      comment: EVIL,
    });

    expect(mail.html).toContain(EVIL_ESCAPED);
    expect(mail.html).not.toContain(EVIL);
    expect(mail.text).toContain(`Comment: ${EVIL}`);
  });

  it("review-reported-admin escapes reporter name and reason", async () => {
    const mail = await render("review-reported-admin", {
      adminEmail: "admin@example.com",
      adminFirstName: "Admin",
      reviewId: "r1",
      propertyTitle: EVIL,
      reporterFullName: EVIL,
      reporterEmail: "reporter@example.com",
      reason: EVIL,
    });

    expect(mail.html).not.toContain(EVIL);
    expect(mail.html.split(EVIL_ESCAPED).length - 1).toBe(3);
    expect(mail.text).toContain(`Reason: ${EVIL}`);
  });

  it("host-cancel-requested-guest escapes the host's reason", async () => {
    const mail = await render("host-cancel-requested-guest", {
      bookingId: "b1",
      guestEmail: "guest@example.com",
      guestFirstName: "Guest",
      propertyTitle: "Loft",
      checkIn: "2026-01-01",
      checkOut: "2026-01-03",
      reason: EVIL,
    });

    expect(mail.html).toContain(EVIL_ESCAPED);
    expect(mail.html).not.toContain(EVIL);
  });

  it("refund-requested-admin escapes an optional reason", async () => {
    const base = {
      adminEmail: "admin@example.com",
      adminFirstName: "Admin",
      paymentId: "p1",
      bookingId: "b1",
      guestFullName: "Guest",
      guestEmail: "guest@example.com",
      propertyTitle: "Loft",
      checkIn: "2026-01-01",
      checkOut: "2026-01-03",
      refundPercent: 50,
      refundAmount: 10,
    };

    const withReason = await render("refund-requested-admin", { ...base, reason: EVIL });
    expect(withReason.html).toContain(EVIL_ESCAPED);
    expect(withReason.html).not.toContain(EVIL);

    sendMail.mockClear();
    const without = await render("refund-requested-admin", { ...base, reason: null });
    expect(without.html).toContain("Not provided");
  });
});
