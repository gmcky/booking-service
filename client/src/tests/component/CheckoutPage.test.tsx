import * as React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import CheckoutPage from "@/app/checkout/page";
import { ApiError } from "@/lib/api/unwrap";
import { useAuthStore } from "@/lib/auth/store";

let searchParams = new URLSearchParams();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => searchParams,
}));

vi.mock("@/lib/api/bookings", () => ({
  bookingApi: {
    byId: vi.fn(),
    create: vi.fn(),
    createPaymentIntent: vi.fn(),
  },
}));

vi.mock("@/lib/api/properties", () => ({
  propertyApi: { byId: vi.fn() },
}));

vi.mock("@/lib/stripe", () => ({ getStripe: () => Promise.resolve(null) }));

vi.mock("@stripe/react-stripe-js", () => ({
  Elements: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PaymentElement: () => <div data-testid="payment-element" />,
  useStripe: () => null,
  useElements: () => null,
}));

import { bookingApi } from "@/lib/api/bookings";
import { propertyApi } from "@/lib/api/properties";

const property = {
  id: "prop-1",
  title: "Pine Ridge Cabin",
  city: "Austin",
  images: [],
  maxGuests: 4,
  pricePerNight: "100",
};

function pendingBooking(id: string) {
  return {
    id,
    propertyId: "prop-1",
    checkIn: "2027-03-10T00:00:00.000Z",
    checkOut: "2027-03-12T00:00:00.000Z",
    guests: 2,
    totalPrice: "200",
    status: "PENDING",
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function renderPage(strict = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // Fresh elements per call: re-rendering the same element object would bail
  // out and never re-read the mocked search params.
  const tree = () => {
    const page = (
      <QueryClientProvider client={client}>
        <CheckoutPage />
      </QueryClientProvider>
    );
    return strict ? <React.StrictMode>{page}</React.StrictMode> : page;
  };
  const utils = render(tree());
  return { ...utils, rerenderPage: () => utils.rerender(tree()) };
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  searchParams = new URLSearchParams();
  useAuthStore.setState({ status: "authed" });
  vi.mocked(propertyApi.byId).mockResolvedValue(property as never);
  vi.mocked(bookingApi.createPaymentIntent).mockResolvedValue({ clientSecret: "cs_test" });
});

describe("CheckoutPage resume cancellation", () => {
  it("does not create a payment intent when unmounted before the booking loads", async () => {
    searchParams = new URLSearchParams({ bookingId: "b1" });
    const slow = deferred<unknown>();
    vi.mocked(bookingApi.byId).mockReturnValue(slow.promise as never);

    const { unmount } = renderPage();
    await waitFor(() => expect(bookingApi.byId).toHaveBeenCalledWith("b1"));
    unmount();
    await act(async () => {
      slow.resolve(pendingBooking("b1"));
    });

    expect(bookingApi.createPaymentIntent).not.toHaveBeenCalled();
  });

  it("ignores a stale booking after the bookingId param changes", async () => {
    searchParams = new URLSearchParams({ bookingId: "b1" });
    const first = deferred<unknown>();
    vi.mocked(bookingApi.byId).mockImplementation(((id: string) =>
      id === "b1" ? first.promise : Promise.resolve(pendingBooking(id))) as never);

    const { rerenderPage } = renderPage();
    await waitFor(() => expect(bookingApi.byId).toHaveBeenCalledWith("b1"));

    searchParams = new URLSearchParams({ bookingId: "b2" });
    rerenderPage();
    await waitFor(() => expect(bookingApi.createPaymentIntent).toHaveBeenCalledWith("b2"));

    await act(async () => {
      first.resolve(pendingBooking("b1"));
    });

    expect(bookingApi.createPaymentIntent).toHaveBeenCalledTimes(1);
    expect(bookingApi.createPaymentIntent).not.toHaveBeenCalledWith("b1");
  });

  it("creates the intent exactly once under StrictMode double effects", async () => {
    searchParams = new URLSearchParams({ bookingId: "b1" });
    vi.mocked(bookingApi.byId).mockResolvedValue(pendingBooking("b1") as never);

    renderPage(true);

    await waitFor(() => expect(bookingApi.createPaymentIntent).toHaveBeenCalledWith("b1"));
    await act(async () => {});
    expect(bookingApi.createPaymentIntent).toHaveBeenCalledTimes(1);
  });
});

describe("CheckoutPage error messages", () => {
  async function submitWithCreateError(err: Error) {
    searchParams = new URLSearchParams({
      propertyId: "prop-1",
      checkIn: "2027-03-10",
      checkOut: "2027-03-12",
      guests: "2",
    });
    vi.mocked(bookingApi.create).mockRejectedValue(err);
    renderPage();
    const button = await screen.findByRole("button", { name: /continue to payment/i });
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);
  }

  it("maps a known conflict to a friendly message", async () => {
    await submitWithCreateError(new ApiError("Property not available for selected dates"));
    expect(await screen.findByText(/no longer available/i)).toBeInTheDocument();
    expect(screen.queryByText("Property not available for selected dates")).not.toBeInTheDocument();
  });

  it("hides raw status-line messages behind a generic one", async () => {
    await submitWithCreateError(new ApiError("Request failed (500)"));
    expect(await screen.findByText(/couldn.t set up your payment/i)).toBeInTheDocument();
    expect(screen.queryByText("Request failed (500)")).not.toBeInTheDocument();
  });

  it("maps a payment intent failure to a friendly message", async () => {
    searchParams = new URLSearchParams({ bookingId: "b1" });
    vi.mocked(bookingApi.byId).mockResolvedValue(pendingBooking("b1") as never);
    vi.mocked(bookingApi.createPaymentIntent).mockRejectedValue(
      new ApiError("Payment provider error"),
    );
    renderPage();
    expect(await screen.findByText(/payment setup is unavailable/i)).toBeInTheDocument();
    expect(screen.queryByText("Payment provider error")).not.toBeInTheDocument();
  });
});
