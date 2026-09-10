import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site";

// Signed-in areas live under the (app) route group; their URLs are listed here
// because route groups don't appear in the path. Checkout, confirmation and the
// token pages sit outside (app) but are per-user, so they stay out of the index too.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: [
        "/admin",
        "/bookings",
        "/favorites",
        "/host",
        "/profile",
        "/checkout",
        "/confirmation",
        "/reset-password",
        "/verify-email",
      ],
    },
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
