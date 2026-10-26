import { describe, expect, it } from "vitest";
import {
  getUsersQuerySchema,
  requestEmailChangeSchema,
} from "../../modules/users/user.validators.js";
import { emailSchema } from "../../modules/auth/auth.validators.js";

describe("getUsersQuerySchema.isDeleted", () => {
  it('parses "false" as false (z.coerce.boolean made it true)', () => {
    expect(getUsersQuerySchema.parse({ isDeleted: "false" }).isDeleted).toBe(false);
  });

  it('parses "true" as true', () => {
    expect(getUsersQuerySchema.parse({ isDeleted: "true" }).isDeleted).toBe(true);
  });

  it("leaves it undefined when absent", () => {
    expect(getUsersQuerySchema.parse({}).isDeleted).toBeUndefined();
  });

  it("rejects other values", () => {
    expect(getUsersQuerySchema.safeParse({ isDeleted: "maybe" }).success).toBe(false);
  });
});

describe("email normalization", () => {
  it("normalizes newEmail on email change", () => {
    expect(requestEmailChangeSchema.parse({ newEmail: "  Foo@X.com " }).newEmail).toBe("foo@x.com");
  });

  it("exports one schema that trims, lowercases and validates", () => {
    expect(emailSchema.parse(" A@B.io ")).toBe("a@b.io");
    expect(emailSchema.safeParse("not-an-email").success).toBe(false);
  });
});
