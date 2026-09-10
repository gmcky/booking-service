import type { MetadataRoute } from "next";

// Duplicated in robots.ts and layout.tsx metadataBase; no shared config exists yet.
const SITE_URL = "https://booking.gmcky.dev";

const PUBLIC_ROUTES = [
  "",
  "/browse",
  "/login",
  "/register",
  "/forgot-password",
  "/terms",
  "/privacy",
  "/support",
];

export default function sitemap(): MetadataRoute.Sitemap {
  return PUBLIC_ROUTES.map((path) => ({
    url: `${SITE_URL}${path}`,
    changeFrequency: "weekly",
  }));
}
