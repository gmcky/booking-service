import { describe, expect, it } from "vitest";
import { cleanEnv } from "envalid";
import { envSpecs } from "../../config/env.schema.js";

const SECRET_32 = "x".repeat(32);

const baseEnv = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://u:p@localhost:5432/db",
  JWT_ACCESS_SECRET: SECRET_32,
  JWT_REFRESH_SECRET: SECRET_32,
  GOOGLE_CLIENT_ID: "client-id.apps.googleusercontent.com",
};

// envalid's default reporter calls process.exit, so collect errors instead.
function parse(source: Record<string, string>) {
  let failed: string[] | null = null;
  const env = cleanEnv(source, envSpecs, {
    reporter: ({ errors }) => {
      const keys = Object.keys(errors);
      if (keys.length > 0) failed = keys;
    },
  });
  return { env, failed: failed as string[] | null };
}

describe("env schema", () => {
  it("accepts 32-character JWT secrets", () => {
    expect(parse(baseEnv).failed).toBeNull();
  });

  it("rejects JWT secrets shorter than 32 characters", () => {
    const { failed } = parse({
      ...baseEnv,
      JWT_ACCESS_SECRET: "x".repeat(31),
      JWT_REFRESH_SECRET: "short",
    });

    expect(failed).toEqual(expect.arrayContaining(["JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET"]));
  });

  it("defaults TRUST_PROXY_HOPS to 1 and parses overrides", () => {
    expect(parse(baseEnv).env.TRUST_PROXY_HOPS).toBe(1);
    expect(parse({ ...baseEnv, TRUST_PROXY_HOPS: "2" }).env.TRUST_PROXY_HOPS).toBe(2);
  });

  it("does not require payment or storage config outside production", () => {
    expect(parse({ ...baseEnv, NODE_ENV: "development" }).failed).toBeNull();
  });

  it("requires Stripe and S3 config in production", () => {
    const { failed } = parse({ ...baseEnv, NODE_ENV: "production" });

    expect(failed).toEqual(
      expect.arrayContaining(["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "S3_BUCKET"]),
    );
  });

  it("rejects empty Stripe and S3 values in production", () => {
    const { failed } = parse({
      ...baseEnv,
      NODE_ENV: "production",
      STRIPE_SECRET_KEY: "",
      STRIPE_WEBHOOK_SECRET: "",
      S3_BUCKET: "",
    });

    expect(failed).toEqual(
      expect.arrayContaining(["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "S3_BUCKET"]),
    );
  });

  it("accepts a fully configured production environment", () => {
    const { failed } = parse({
      ...baseEnv,
      NODE_ENV: "production",
      STRIPE_SECRET_KEY: "sk_live_x",
      STRIPE_WEBHOOK_SECRET: "whsec_x",
      S3_BUCKET: "bucket",
    });

    expect(failed).toBeNull();
  });
});
