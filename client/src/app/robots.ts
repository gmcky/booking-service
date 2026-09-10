import type { MetadataRoute } from "next";

// Duplicated in sitemap.ts and layout.tsx metadataBase; no shared config exists yet.
const SITE_URL = "https://booking.gmcky.dev";

// Signed-in areas live under the (app) route group; their URLs are listed here
// because route groups don't appear in the path.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: ["/admin", "/bookings", "/favorites", "/host", "/profile"],
    },
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
