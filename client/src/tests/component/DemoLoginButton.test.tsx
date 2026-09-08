import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LoginForm } from "@/components/auth/LoginForm";
import { endpoints } from "@/lib/api/endpoints";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("@/components/auth/google-sign-in-button", () => ({
  GoogleSignInButton: () => null,
}));

vi.mock("@/lib/api/endpoints", () => ({
  endpoints: { login: vi.fn() },
}));

describe("LoginForm demo account", () => {
  beforeEach(() => vi.clearAllMocks());

  it("signs in with the demo credentials when the demo button is clicked", async () => {
    (endpoints.login as ReturnType<typeof vi.fn>).mockResolvedValue({
      accessToken: "token",
      user: { id: "1", email: "demo@booking.dev" },
    });

    render(<LoginForm />);
    await userEvent.click(screen.getByRole("button", { name: "Use demo account" }));

    await waitFor(() => expect(endpoints.login).toHaveBeenCalledTimes(1));
    expect(endpoints.login).toHaveBeenCalledWith({
      email: "demo@booking.dev",
      password: "demo1234",
    });
  });
});
