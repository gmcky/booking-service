import * as Sentry from "@sentry/node";

const dsn = process.env.SENTRY_DSN;

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV ?? "development",
    // Set by the image build; lets Sentry tie an error to the deployed commit.
    release: process.env.GIT_SHA || undefined,
    tracesSampleRate: process.env.NODE_ENV === "production" ? 0.1 : 0,
  });
}
