import prismaClientPkg from "@prisma/client";
const { Amenity, PropertyType } = prismaClientPkg;
import { z } from "zod";
import { sanitizeString } from "../../shared/utils/sanitize.js";
import { isOwnStorageUrl } from "../../shared/lib/storage.js";

// Both-or-neither: a lone latitude/longitude can't place a pin on the map.
function refineCoordPair(val: { latitude?: number; longitude?: number }, ctx: z.RefinementCtx) {
  const hasLat = val.latitude !== undefined;
  const hasLng = val.longitude !== undefined;
  if (hasLat !== hasLng) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "latitude and longitude must both be provided or both omitted",
      path: hasLat ? ["longitude"] : ["latitude"],
    });
  }
}

export const createPropertySchema = z
  .object({
    title: z.string().min(5).max(200),
    description: z.string().trim().min(20).transform(sanitizeString),
    type: z.nativeEnum(PropertyType),
    city: z.string().min(2).max(100),
    country: z.string().min(2).max(100),
    district: z.string().min(2).max(100).optional(),
    street: z.string().trim().min(2).max(200),
    houseNumber: z.string().trim().min(1).max(20).optional(),
    apartment: z.string().trim().min(1).max(20).optional(),
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
    pricePerNight: z.number().positive().max(100000),
    maxGuests: z.number().int().positive().max(50),
    petsAllowed: z.boolean().default(false),
    infantsAllowed: z.boolean().default(true),
    checkInTime: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Must be HH:MM (24h)")
      .optional(),
    checkOutTime: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Must be HH:MM (24h)")
      .optional(),
    amenities: z.array(z.nativeEnum(Amenity)).max(20).default([]),
    // Accept temp upload paths; worker resolves final URLs asynchronously.
    rawImagePaths: z.array(z.string()).max(10).default([]),
  })
  .superRefine(refineCoordPair);

export const updatePropertySchema = z
  .object({
    title: z.string().min(5).max(200).optional(),
    description: z.string().trim().min(20).transform(sanitizeString).optional(),
    type: z.nativeEnum(PropertyType).optional(),
    city: z.string().min(2).max(100).optional(),
    country: z.string().min(2).max(100).optional(),
    district: z.string().min(2).max(100).nullish(),
    street: z.string().trim().min(2).max(200).optional(),
    // Nullable so hosts can clear a house/apartment number they added by mistake.
    houseNumber: z.string().trim().min(1).max(20).nullish(),
    apartment: z.string().trim().min(1).max(20).nullish(),
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
    pricePerNight: z.number().positive().max(100000).optional(),
    maxGuests: z.number().int().positive().max(50).optional(),
    petsAllowed: z.boolean().optional(),
    infantsAllowed: z.boolean().optional(),
    checkInTime: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Must be HH:MM (24h)")
      .nullish(),
    checkOutTime: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Must be HH:MM (24h)")
      .nullish(),
    amenities: z.array(z.nativeEnum(Amenity)).max(20).optional(),
    // Only URLs we served ourselves: anything else would later reach the
    // storage-delete path or render as a host-chosen external image.
    images: z
      .array(
        z
          .string()
          .url()
          .refine(isOwnStorageUrl, { message: "Image must be hosted on our storage" }),
      )
      .max(10)
      .optional(),
  })
  .superRefine(refineCoordPair);

// Search filters shared by the paginated list endpoint and the map-markers
// endpoint (which needs the same filtering but no sort/pagination).
const searchFilterShape = {
  city: z.string().optional(),
  country: z.string().optional(),
  district: z.string().optional(),
  ownerId: z.string().uuid().optional(),
  type: z.nativeEnum(PropertyType).optional(),
  // Accepts CSV and repeated query params for amenities.
  amenities: z
    .preprocess(
      (val) => (typeof val === "string" ? val.split(",") : val),
      z.array(z.nativeEnum(Amenity)).optional(),
    )
    .optional(),
  minPrice: z.coerce.number().positive().optional(),
  maxPrice: z.coerce.number().positive().optional(),
  maxGuests: z.coerce.number().int().positive().optional(),
  // Filters are one-directional: true narrows to allowing listings,
  // absent/false imposes no constraint.
  petsAllowed: z
    .preprocess((v) => (typeof v === "string" ? v === "true" : v), z.boolean().optional())
    .optional(),
  infantsAllowed: z
    .preprocess((v) => (typeof v === "string" ? v === "true" : v), z.boolean().optional())
    .optional(),
  checkIn: z.coerce.date().optional(),
  checkOut: z.coerce.date().optional(),
  minLat: z.coerce.number().min(-90).max(90).optional(),
  maxLat: z.coerce.number().min(-90).max(90).optional(),
  minLng: z.coerce.number().min(-180).max(180).optional(),
  maxLng: z.coerce.number().min(-180).max(180).optional(),
};

function refineSearchFilters(
  val: {
    checkIn?: Date;
    checkOut?: Date;
    minLat?: number;
    maxLat?: number;
    minLng?: number;
    maxLng?: number;
  },
  ctx: z.RefinementCtx,
) {
  const hasIn = val.checkIn !== undefined;
  const hasOut = val.checkOut !== undefined;
  if (hasIn !== hasOut) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "checkIn and checkOut must both be provided or both omitted",
      path: hasIn ? ["checkOut"] : ["checkIn"],
    });
  }
  if (hasIn && hasOut && val.checkIn! >= val.checkOut!) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "checkIn must be before checkOut",
      path: ["checkIn"],
    });
  }

  // Bounding box is all-or-nothing: a partial box can't bound a search.
  const bboxFields = [
    ["minLat", val.minLat] as const,
    ["maxLat", val.maxLat] as const,
    ["minLng", val.minLng] as const,
    ["maxLng", val.maxLng] as const,
  ];
  const presentCount = bboxFields.filter(([, v]) => v !== undefined).length;
  if (presentCount > 0 && presentCount < bboxFields.length) {
    for (const [field, v] of bboxFields) {
      if (v === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "minLat, maxLat, minLng, maxLng must all be provided or all omitted",
          path: [field],
        });
      }
    }
  }
  if (presentCount === bboxFields.length) {
    if (val.minLat! > val.maxLat!) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "minLat must not exceed maxLat",
        path: ["minLat"],
      });
    }
    if (val.minLng! > val.maxLng!) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "minLng must not exceed maxLng",
        path: ["minLng"],
      });
    }
  }
}

export const propertyQuerySchema = z
  .object({
    ...searchFilterShape,
    sort: z.enum(["price_asc", "price_desc", "newest"]).default("newest"),
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().positive().max(100).default(10),
  })
  .superRefine(refineSearchFilters);

export const mapMarkersQuerySchema = z.object(searchFilterShape).superRefine(refineSearchFilters);

export const addressSuggestQuerySchema = z.object({
  // min 2, not 3: real city prefixes like "Ky" already rank well.
  q: z.string().trim().min(2).max(200),
  limit: z.coerce.number().int().min(1).max(10).default(5),
  kind: z.enum(["street", "city"]).default("street"),
  country: z.string().trim().min(2).max(100).optional(),
  city: z.string().trim().min(2).max(100).optional(),
});
