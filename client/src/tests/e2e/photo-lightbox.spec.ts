import path from "node:path";
import { test, expect, type Page } from "@playwright/test";

// Runs standalone: the property API is mocked, so no backend on :3000 is needed.
// Set E2E_SHOT_DIR to save screenshots there; unset, the spec only asserts.
const SHOT_DIR = process.env.E2E_SHOT_DIR;
const PROPERTY_ID = "prop-e2e-lightbox";
const PHOTO_COUNT = 6;
// Real tracked screenshots stand in for listing photos, so the lightbox shows
// something a reviewer can judge (a flat placeholder proves nothing).
// Not the listing or home screenshots: those look like the page behind the
// lightbox, so a screenshot could not prove the page is covered.
const PHOTO_FILES = ["browse-map.webp", "mobile-home.webp"].map((name) =>
  path.join(__dirname, "../../../../docs/screenshots", name),
);

const property = {
  id: PROPERTY_ID,
  title: "Lightbox test loft",
  description: "A loft used to exercise the photo lightbox.",
  type: "APARTMENT",
  city: "Kyiv",
  country: "Ukraine",
  district: null,
  street: "Khreshchatyk",
  houseNumber: "1",
  apartment: null,
  latitude: 50.45,
  longitude: 30.52,
  images: Array.from({ length: PHOTO_COUNT }, (_, i) => `https://images.unsplash.com/photo-lightbox-${i + 1}`),
  pricePerNight: "120.00",
  maxGuests: 2,
  petsAllowed: false,
  infantsAllowed: false,
  checkInTime: "15:00",
  checkOutTime: "11:00",
  amenities: [],
  averageRating: null,
  reviewCount: 0,
  ownerId: "owner-e2e",
  isActive: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  owner: { id: "owner-e2e", firstName: "Olena", lastName: "K.", avatarUrl: null },
  reviews: [],
};

async function mockApi(page: Page) {
  // next/image fetches photos through the app server. Pick a real file per
  // photo number so flipping through the lightbox shows different pictures.
  await page.route("**/_next/image**", (route) => {
    const source = new URL(route.request().url()).searchParams.get("url") ?? "";
    const n = Number(/photo-lightbox-(\d+)/.exec(source)?.[1] ?? 1);
    return route.fulfill({
      status: 200,
      contentType: "image/webp",
      path: PHOTO_FILES[(n - 1) % PHOTO_FILES.length],
    });
  });
  // Playwright matches the most recently registered route first, so the
  // catch-all must come before the specific property route.
  await page.route("**/api/v1/**", (route) =>
    route.fulfill({ status: 404, contentType: "application/json", body: '{"message":"not mocked"}' }),
  );
  await page.route(`**/api/v1/properties/${PROPERTY_ID}`, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(property) }),
  );
}

async function shot(page: Page, name: string) {
  if (!SHOT_DIR) return;
  // A screenshot taken mid-fade shows the photo ghosted over the page.
  await page.waitForFunction(
    () =>
      document
        .querySelector("[role=dialog]")
        ?.getAnimations({ subtree: true })
        .every((a) => a.playState !== "running") ?? true,
  );
  await page.screenshot({ path: path.join(SHOT_DIR, name) });
}

function counter(page: Page, text: string) {
  return page.getByText(text, { exact: true });
}

// Visible photo n is matched by alt; the hidden neighbour that warms it by src.
function photoDecoded(page: Page, n: number, neighbour = false) {
  return page.evaluate(
    ({ n, neighbour }) => {
      const selector = neighbour
        ? `[role=dialog] img[src*="photo-lightbox-${n}"]`
        : `[role=dialog] img[alt$="photo ${n}"]`;
      return [...document.querySelectorAll<HTMLImageElement>(selector)].some(
        (img) => img.complete && img.naturalWidth > 0,
      );
    },
    { n, neighbour },
  );
}

async function openDetail(page: Page) {
  await mockApi(page);
  await page.goto(`/properties/${PROPERTY_ID}`);
  await expect(page.getByRole("button", { name: "Show all photos" })).toBeVisible({ timeout: 20_000 });
}

test.describe("photo lightbox, desktop 1360x900", () => {
  test.use({ viewport: { width: 1360, height: 900 } });

  test("Show all photos opens at the first photo; buttons and arrow keys flip it", async ({ page }) => {
    await openDetail(page);
    await page.getByRole("button", { name: "Show all photos" }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(counter(page, `1 / ${PHOTO_COUNT}`)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Previous photo" })).toHaveCount(0);

    await dialog.getByRole("button", { name: "Next photo" }).click();
    await expect(counter(page, `2 / ${PHOTO_COUNT}`)).toBeVisible();
    await shot(page, "desktop-lightbox-2.png");

    // Photo 3 is warmed while photo 2 shows, so the flip must find it decoded.
    await expect.poll(() => photoDecoded(page, 3, true)).toBe(true);
    await page.keyboard.press("ArrowRight");
    await expect(counter(page, `3 / ${PHOTO_COUNT}`)).toBeVisible();
    expect(await photoDecoded(page, 3)).toBe(true);
    await page.keyboard.press("ArrowLeft");
    await expect(counter(page, `2 / ${PHOTO_COUNT}`)).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("button", { name: "Show all photos" })).toBeFocused();
  });

  test("clicking a grid tile opens the lightbox at that photo", async ({ page }) => {
    await openDetail(page);
    await page.getByRole("button", { name: "Open photo 3" }).click();

    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(counter(page, `3 / ${PHOTO_COUNT}`)).toBeVisible();
  });

  test("the last photo hides the next button", async ({ page }) => {
    await openDetail(page);
    await page.getByRole("button", { name: "Show all photos" }).click();
    for (let i = 1; i < PHOTO_COUNT; i++) await page.keyboard.press("ArrowRight");

    await expect(counter(page, `${PHOTO_COUNT} / ${PHOTO_COUNT}`)).toBeVisible();
    await expect(page.getByRole("button", { name: "Next photo" })).toHaveCount(0);
    await shot(page, "desktop-lightbox-last.png");
  });
});

test.describe("photo lightbox, mobile 390x844 touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  // Touch input goes through CDP so the browser emits real touch pointer events.
  async function swipe(page: Page, fromX: number, toX: number) {
    const y = 420;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: fromX, y }] });
    const steps = 10;
    for (let i = 1; i <= steps; i++) {
      const x = fromX + ((toX - fromX) * i) / steps;
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  test("horizontal swipes flip the photo; buttons still work", async ({ page }) => {
    await openDetail(page);
    await page.getByRole("button", { name: "Show all photos" }).click();
    await expect(counter(page, `1 / ${PHOTO_COUNT}`)).toBeVisible();
    await shot(page, "mobile-lightbox-1.png");

    // The tap runs before the swipes: a swipe leaves the touch-pan-y container
    // in a fling, and Chrome spends the next tap stopping that fling instead
    // of clicking the button.
    await page.getByRole("button", { name: "Next photo" }).tap();
    await expect(counter(page, `2 / ${PHOTO_COUNT}`)).toBeVisible();
    await shot(page, "mobile-lightbox-2.png");

    await swipe(page, 300, 100);
    await expect(counter(page, `3 / ${PHOTO_COUNT}`)).toBeVisible();

    await swipe(page, 100, 300);
    await expect(counter(page, `2 / ${PHOTO_COUNT}`)).toBeVisible();
  });
});
