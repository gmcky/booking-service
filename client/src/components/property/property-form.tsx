"use client";

import * as React from "react";
import { useLatest } from "@/lib/hooks/use-latest";
import Image from "next/image";
import dynamic from "next/dynamic";
import { useMutation } from "@tanstack/react-query";
import { ChevronDown, Upload, AlertCircle, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  propertyApi,
  type AddressSuggestion,
  type PropertyType,
  type Amenity,
} from "@/lib/api/properties";
import { amenityLabel } from "@/lib/api/labels";
import { PHOTO_STRIPES, photoUrl } from "@/lib/utils/photo";
import { AutocompleteInput } from "@/components/property/autocomplete-input";
import { useAddressSuggestions } from "@/lib/hooks/use-address-suggestions";

// maplibre is client-only; keep it out of the server bundle.
const LocationPinMap = dynamic(
  () => import("@/components/property/location-pin-map").then((m) => m.LocationPinMap),
  { ssr: false },
);
import { matchCountries } from "@/lib/utils/countries";

const TYPES: { value: PropertyType; label: string }[] = [
  { value: "HOUSE", label: "House" },
  { value: "APARTMENT", label: "Apartment" },
  { value: "HOTEL_ROOM", label: "Hotel room" },
  { value: "MEETING_ROOM", label: "Meeting room" },
];

const CURATED_AMENITIES: Amenity[] = [
  "WIFI",
  "KITCHEN",
  "POOL",
  "PARKING",
  "FIREPLACE",
  "PET_FRIENDLY",
  "AIR_CONDITIONING",
  "TV",
  "WASHER",
  "SMOKE_ALARM",
  "CARBON_MONOXIDE_ALARM",
];

const MAX_PHOTOS = 10;
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"];

export interface PropertyFormValues {
  title: string;
  description: string;
  street: string;
  /** Empty inputs come out as null so edits can clear the field. */
  houseNumber: string | null;
  apartment: string | null;
  district: string | null;
  city: string;
  country: string;
  /** Set only from a picked autocomplete suggestion; any manual edit to an
   *  address field clears them and the backend geocoder takes over. */
  latitude: number | null;
  longitude: number | null;
  maxGuests: number;
  pricePerNight: number;
  type: PropertyType;
  petsAllowed: boolean;
  infantsAllowed: boolean;
  /** Empty inputs come out as null so edits can clear the field. */
  checkInTime: string | null;
  checkOutTime: string | null;
  amenities: string[];
  rawImagePaths: string[];
}

export interface PropertyFormInitial {
  title: string;
  description: string;
  street: string;
  houseNumber: string | null;
  apartment: string | null;
  district: string | null;
  city: string;
  country: string;
  latitude?: number | null;
  longitude?: number | null;
  maxGuests: number;
  pricePerNight: string;
  type: PropertyType;
  petsAllowed: boolean;
  infantsAllowed: boolean;
  checkInTime: string | null;
  checkOutTime: string | null;
  amenities: Amenity[];
  images: string[];
}

interface UploadedPhoto {
  path: string;
  previewUrl: string;
}

export function PropertyForm({
  initial,
  submitLabel,
  pendingLabel,
  pending,
  formError: parentError,
  onSubmit,
}: {
  initial?: PropertyFormInitial;
  submitLabel: string;
  pendingLabel: string;
  pending: boolean;
  formError: string;
  onSubmit: (values: PropertyFormValues) => void;
}) {
  const isEdit = Boolean(initial);
  const [title, setTitle] = React.useState(initial?.title ?? "");
  const [description, setDescription] = React.useState(initial?.description ?? "");
  const [street, setStreet] = React.useState(initial?.street ?? "");
  const [houseNumber, setHouseNumber] = React.useState(initial?.houseNumber ?? "");
  const [apartment, setApartment] = React.useState(initial?.apartment ?? "");
  const [district, setDistrict] = React.useState(initial?.district ?? "");
  const [city, setCity] = React.useState(initial?.city ?? "");
  // The last street suggestion the host picked. Fields display its local
  // names; on submit its `en` canonical is sent instead of the visible
  // text, plus the exact coordinates while `pickPinned` holds. Typing a
  // house number keeps the pick (numbers are language-neutral, the English
  // street/city stay right) but un-pins the coordinates so the geocoder
  // re-resolves at house precision; editing any other address field drops
  // the pick entirely — the typed address goes out as-is and the backend
  // geocoder resolves and anglicizes it.
  const [picked, setPicked] = React.useState<AddressSuggestion | null>(null);
  const [pickPinned, setPickPinned] = React.useState(false);
  // A host-adjusted pin. On edit, seeded from the saved coordinates; it wins
  // over the geocoded pin and is cleared when the address changes.
  const [manualCoords, setManualCoords] = React.useState<{
    latitude: number;
    longitude: number;
  } | null>(
    initial?.latitude != null && initial?.longitude != null
      ? { latitude: initial.latitude, longitude: initial.longitude }
      : null,
  );
  const [country, setCountry] = React.useState(initial?.country ?? "");
  const [maxGuests, setMaxGuests] = React.useState(initial ? String(initial.maxGuests) : "");
  const [price, setPrice] = React.useState(initial ? String(Number(initial.pricePerNight)) : "");
  const [type, setType] = React.useState<PropertyType>(initial?.type ?? "HOUSE");
  // Defaults mirror the backend's create schema (petsAllowed: false, infantsAllowed: true).
  const [petsAllowed, setPetsAllowed] = React.useState(initial?.petsAllowed ?? false);
  const [infantsAllowed, setInfantsAllowed] = React.useState(initial?.infantsAllowed ?? true);
  const [checkInTime, setCheckInTime] = React.useState(initial?.checkInTime ?? "");
  const [checkOutTime, setCheckOutTime] = React.useState(initial?.checkOutTime ?? "");
  const [amenities, setAmenities] = React.useState<string[]>(initial?.amenities ?? []);
  const [uploaded, setUploaded] = React.useState<UploadedPhoto[]>([]);
  const [photoError, setPhotoError] = React.useState("");
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [localError, setLocalError] = React.useState("");
  const fileInputRef = React.useRef<HTMLInputElement>(null);

  // Union so an edited listing keeps showing amenities outside the curated set.
  const amenityOptions = React.useMemo(() => {
    const extras = (initial?.amenities ?? []).filter((a) => !CURATED_AMENITIES.includes(a));
    return [...CURATED_AMENITIES, ...extras];
  }, [initial]);

  const uploadMutation = useMutation({
    mutationFn: (files: File[]) => propertyApi.uploadImages(files),
    onError: (err) => setPhotoError((err as Error).message),
  });

  async function onFilesChosen(list: FileList | null) {
    setPhotoError("");
    if (!list || list.length === 0) return;
    const files = Array.from(list);
    if (fileInputRef.current) fileInputRef.current.value = "";

    if (files.some((f) => !PHOTO_TYPES.includes(f.type))) {
      setPhotoError("Only JPEG, PNG, or WebP images are allowed.");
      return;
    }
    if (files.some((f) => f.size > MAX_PHOTO_BYTES)) {
      setPhotoError("Each photo must be 5MB or smaller.");
      return;
    }
    if (uploaded.length + files.length > MAX_PHOTOS) {
      setPhotoError(`Up to ${MAX_PHOTOS} photos per listing.`);
      return;
    }

    const previews = files.map((f) => URL.createObjectURL(f));
    try {
      const { paths } = await uploadMutation.mutateAsync(files);
      setUploaded((prev) => [
        ...prev,
        ...paths.map((path, i) => ({ path, previewUrl: previews[i] })),
      ]);
    } catch {
      previews.forEach((url) => URL.revokeObjectURL(url));
    }
  }

  function removePhoto(path: string) {
    setUploaded((prev) => {
      const photo = prev.find((p) => p.path === path);
      if (photo) URL.revokeObjectURL(photo.previewUrl);
      return prev.filter((p) => p.path !== path);
    });
  }

  // Revoke preview object URLs still held at unmount (e.g. after the
  // post-publish redirect) — removePhoto only covers manual removal.
  const uploadedRef = useLatest(uploaded);
  React.useEffect(
    () => () => {
      uploadedRef.current.forEach((p) => URL.revokeObjectURL(p.previewUrl));
    },
    [uploadedRef],
  );

  // Country suggestions are a client-side match over the ISO list; city and
  // street go through the global geocoding provider, narrowed by whatever
  // the host already picked above them.
  const countrySuggestions = React.useMemo(
    () => matchCountries(country).map((label) => ({ label })),
    [country],
  );
  const citySuggestions = useAddressSuggestions(
    city,
    React.useCallback(
      (q: string) => propertyApi.suggestAddresses(q, { kind: "city", country }),
      [country],
    ),
  );
  const streetSuggestions = useAddressSuggestions(
    street,
    React.useCallback(
      (q: string) => propertyApi.suggestAddresses(q, { kind: "street", country, city }),
      [country, city],
    ),
    3,
  );

  // City the street block was auto-filled for. Lets a later city pick tell
  // "street belongs to another city, clear it" apart from "host typed the
  // street by hand, keep it". Null once the host edits the street manually.
  const streetPickCityRef = React.useRef<string | null>(null);

  function dropPick() {
    setPicked(null);
    setPickPinned(false);
    // Address changed — the saved/manual pin no longer matches; geocoder re-resolves.
    setManualCoords(null);
  }

  /** A street block auto-filled for one city is invalid the moment the
   *  city (or country) changes — picked or typed. Manually typed streets
   *  are left alone. */
  function clearAutoFilledStreet(keepFor?: string) {
    if (!streetPickCityRef.current || streetPickCityRef.current === keepFor) return;
    setStreet("");
    setHouseNumber("");
    setDistrict("");
    streetPickCityRef.current = null;
  }

  function pickCity(s: AddressSuggestion) {
    clearAutoFilledStreet(s.city);
    setCity(s.city);
    setCountry(s.country);
    dropPick();
  }

  function pickStreet(s: AddressSuggestion) {
    // Full overwrite, including clears: a leftover house number from a
    // previous street would silently mismatch the pinned coordinates.
    setStreet(s.street ?? "");
    setHouseNumber(s.houseNumber ?? "");
    setDistrict(s.district ?? "");
    setCity(s.city);
    setCountry(s.country);
    setPicked(s);
    setPickPinned(true);
    // A fresh geocoded pin supersedes any earlier manual adjustment.
    setManualCoords(null);
    streetPickCityRef.current = s.city;
  }

  function toggleAmenity(value: string) {
    setAmenities((prev) =>
      prev.includes(value) ? prev.filter((a) => a !== value) : [...prev, value],
    );
  }

  function validate(): boolean {
    const next: Record<string, string> = {};
    if (title.trim().length < 5) next.title = "Title must be at least 5 characters.";
    if (description.trim().length < 20) next.description = "Write at least 20 characters.";
    if (street.trim().length < 2) next.street = "Enter a street.";
    if (city.trim().length < 2) next.city = "Enter a city.";
    if (country.trim().length < 2) next.country = "Enter a country.";
    if (!(Number(maxGuests) > 0)) next.maxGuests = "Set max guests.";
    if (!(Number(price) > 0)) next.price = "Set a nightly price.";
    setErrors(next);
    return Object.keys(next).length === 0;
  }

  // Effective pin: a manual adjustment wins, else the geocoded pick's point.
  const pinLatitude = manualCoords ? manualCoords.latitude : picked && pickPinned ? picked.latitude : null;
  const pinLongitude = manualCoords
    ? manualCoords.longitude
    : picked && pickPinned
      ? picked.longitude
      : null;

  function onSubmitClick() {
    setLocalError("");
    if (!validate()) {
      setLocalError("Fix the highlighted fields before saving.");
      return;
    }
    // A live pick submits its English canonical; coordinates ride along
    // only while still pinned (a typed house number un-pins them so the
    // geocoder re-resolves at house precision). Without a pick the typed
    // text goes out and the backend geocoder resolves and anglicizes it.
    onSubmit({
      title: title.trim(),
      description: description.trim(),
      street: picked ? (picked.en.street ?? picked.street ?? "") : street.trim(),
      houseNumber: houseNumber.trim() || null,
      apartment: apartment.trim() || null,
      district: picked ? picked.en.district : district.trim() || null,
      city: picked ? picked.en.city : city.trim(),
      country: picked ? picked.en.country : country.trim(),
      latitude: pinLatitude,
      longitude: pinLongitude,
      maxGuests: Number(maxGuests),
      pricePerNight: Number(price),
      type,
      petsAllowed,
      infantsAllowed,
      checkInTime: checkInTime.trim() || null,
      checkOutTime: checkOutTime.trim() || null,
      amenities,
      rawImagePaths: uploaded.map((p) => p.path),
    });
  }

  const formError = localError || parentError;

  return (
    <>
      <div className="flex flex-col gap-5">
        <Card className="p-6">
          <h2 className="mb-[18px] text-[17px] font-semibold tracking-tight">Basics</h2>
          <div className="flex flex-col gap-4">
            <Field label="Title" htmlFor="title" error={errors.title}>
              <Input
                id="title"
                placeholder="e.g. Pine Ridge Cabin"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                aria-invalid={Boolean(errors.title)}
              />
            </Field>
            <Field label="Description" htmlFor="desc" error={errors.description}>
              <textarea
                id="desc"
                placeholder="Describe the space, the setting, and what makes it special."
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                aria-invalid={Boolean(errors.description)}
                className="min-h-24 w-full resize-y rounded-lg border border-border bg-background px-3 py-2.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive"
              />
            </Field>
          </div>
        </Card>

        <Card className="p-6">
          <h2 className="mb-[18px] text-[17px] font-semibold tracking-tight">Location</h2>
          <div className="flex flex-col gap-4">
            <Field label="Country" htmlFor="country" error={errors.country}>
              <AutocompleteInput
                id="country"
                placeholder="Ukraine"
                value={country}
                invalid={Boolean(errors.country)}
                suggestions={countrySuggestions}
                onValueChange={(v) => {
                  setCountry(v);
                  clearAutoFilledStreet();
                  dropPick();
                }}
                onPick={(s) => {
                  setCountry(s.label);
                  clearAutoFilledStreet();
                  dropPick();
                }}
              />
            </Field>
            <Field label="City" htmlFor="city" error={errors.city}>
              <AutocompleteInput
                id="city"
                placeholder="Kyiv"
                value={city}
                invalid={Boolean(errors.city)}
                suggestions={citySuggestions}
                onValueChange={(v) => {
                  setCity(v);
                  clearAutoFilledStreet();
                  dropPick();
                }}
                onPick={pickCity}
              />
            </Field>
            <div className="grid gap-3.5 sm:grid-cols-[minmax(0,1fr)_100px_100px]">
              <Field label="Street" htmlFor="street" error={errors.street}>
                <AutocompleteInput
                  id="street"
                  placeholder="Khreshchatyk Street"
                  value={street}
                  invalid={Boolean(errors.street)}
                  suggestions={streetSuggestions}
                  onValueChange={(v) => {
                    setStreet(v);
                    dropPick();
                    streetPickCityRef.current = null;
                  }}
                  onPick={pickStreet}
                />
              </Field>
              <Field label="House no." htmlFor="house">
                <Input
                  id="house"
                  placeholder="22"
                  value={houseNumber}
                  onChange={(e) => {
                    setHouseNumber(e.target.value);
                    // Numbers are language-neutral: the pick's English
                    // street/city stay valid, only the pin is stale now.
                    setPickPinned(false);
                  }}
                />
              </Field>
              <Field label="Apt" htmlFor="apt">
                <Input
                  id="apt"
                  placeholder="Optional"
                  value={apartment}
                  onChange={(e) => setApartment(e.target.value)}
                />
              </Field>
            </div>
            <Field label="District (optional)" htmlFor="district">
              <Input
                id="district"
                placeholder="e.g. Podil"
                value={district}
                onChange={(e) => {
                  setDistrict(e.target.value);
                  // District is part of the pick's canonical — editing it
                  // switches submission back to the typed-text path.
                  dropPick();
                }}
              />
            </Field>
            <p className="text-[13px] text-muted-foreground">
              We place your listing on the map from this address. The more
              precise it is, the more accurate the pin.
            </p>
            {pinLatitude != null && pinLongitude != null ? (
              <div className="flex flex-col gap-1.5">
                <p className="text-[13px] text-muted-foreground">
                  Drag the pin or click the map to fine-tune the exact spot.
                </p>
                <LocationPinMap
                  key={picked && pickPinned ? `${picked.latitude},${picked.longitude}` : "base"}
                  latitude={pinLatitude}
                  longitude={pinLongitude}
                  onChange={setManualCoords}
                />
              </div>
            ) : null}
          </div>
        </Card>

        <Card className="p-6">
          <h2 className="mb-[18px] text-[17px] font-semibold tracking-tight">Details</h2>
          <div className="grid gap-3.5 sm:grid-cols-3">
            <Field label="Max guests" htmlFor="guests" error={errors.maxGuests}>
              <Input
                id="guests"
                type="number"
                min={1}
                placeholder="6"
                value={maxGuests}
                onChange={(e) => setMaxGuests(e.target.value)}
                aria-invalid={Boolean(errors.maxGuests)}
              />
            </Field>
            <Field label="Price / night" htmlFor="price" error={errors.price}>
              <Input
                id="price"
                type="number"
                min={1}
                placeholder="248"
                value={price}
                onChange={(e) => setPrice(e.target.value)}
                aria-invalid={Boolean(errors.price)}
              />
            </Field>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="type">Property type</Label>
              <span className="relative flex items-center">
                <select
                  id="type"
                  value={type}
                  onChange={(e) => setType(e.target.value as PropertyType)}
                  className="h-8 w-full cursor-pointer appearance-none rounded-lg border border-border bg-background pr-7 pl-3 text-sm outline-none"
                >
                  {TYPES.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
                <ChevronDown className="pointer-events-none absolute right-2 size-[15px] text-muted-foreground" />
              </span>
            </div>
          </div>
        </Card>

        <Card className="p-6">
          <h2 className="mb-4 text-[17px] font-semibold tracking-tight">House rules</h2>
          <div className="flex flex-col gap-3">
            <label className="flex cursor-pointer items-center justify-between gap-3 text-sm">
              Pets allowed
              <Switch checked={petsAllowed} onCheckedChange={setPetsAllowed} />
            </label>
            <label className="flex cursor-pointer items-center justify-between gap-3 text-sm">
              Suitable for infants
              <Switch checked={infantsAllowed} onCheckedChange={setInfantsAllowed} />
            </label>
            <div className="grid gap-3.5 sm:grid-cols-2">
              <Field label="Check-in after" htmlFor="checkInTime">
                <Input
                  id="checkInTime"
                  type="time"
                  value={checkInTime}
                  onChange={(e) => setCheckInTime(e.target.value)}
                />
              </Field>
              <Field label="Checkout before" htmlFor="checkOutTime">
                <Input
                  id="checkOutTime"
                  type="time"
                  value={checkOutTime}
                  onChange={(e) => setCheckOutTime(e.target.value)}
                />
              </Field>
            </div>
          </div>
        </Card>

        <Card className="p-6">
          <h2 className="mb-4 text-[17px] font-semibold tracking-tight">Amenities</h2>
          <div className="grid gap-x-6 gap-y-1 sm:grid-cols-3">
            {amenityOptions.map((a) => (
              <label key={a} className="flex cursor-pointer items-center gap-2.5 py-1.5 text-sm">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={amenities.includes(a)}
                  onChange={() => toggleAmenity(a)}
                />
                {amenityLabel(a)}
              </label>
            ))}
          </div>
        </Card>

        <Card className="p-6">
          <h2 className="mb-4 text-[17px] font-semibold tracking-tight">Photos</h2>
          {isEdit ? (
            <>
              {initial!.images.length > 0 ? (
                <div className="mb-3 grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-2.5">
                  {initial!.images.map((src) => (
                    <div
                      key={src}
                      className="relative flex aspect-[4/3] items-center justify-center overflow-hidden rounded-lg"
                      style={{ backgroundImage: PHOTO_STRIPES }}
                    >
                      <Image
                        src={photoUrl(src)}
                        alt=""
                        fill
                        sizes="160px"
                        className="object-cover"
                      />
                    </div>
                  ))}
                </div>
              ) : null}
              <p className="text-sm text-muted-foreground">
                Changing photos on an existing listing isn&apos;t supported yet.
              </p>
            </>
          ) : (
            <>
              {uploaded.length > 0 ? (
                <div className="mb-3 grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-2.5">
                  {uploaded.map((photo) => (
                    <div key={photo.path} className="group relative aspect-[4/3] overflow-hidden rounded-lg">
                      {/* Blob URL from the file the host just picked: the
                          image optimizer can only fetch http(s), so this one
                          stays a plain img until the upload has a real URL. */}
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={photo.previewUrl} alt="" className="size-full object-cover" />
                      <button
                        type="button"
                        aria-label="Remove photo"
                        onClick={() => removePhoto(photo.path)}
                        className="absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded-full bg-background/90 text-foreground shadow-sm hover:bg-background"
                      >
                        <X className="size-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploadMutation.isPending || uploaded.length >= MAX_PHOTOS}
                className="flex w-full flex-col items-center rounded-lg border border-dashed border-border px-7 py-7 text-center transition-colors hover:border-ring disabled:opacity-60"
              >
                <div className="mb-3 flex size-11 items-center justify-center rounded-full border border-border text-muted-foreground">
                  {uploadMutation.isPending ? (
                    <Loader2 className="size-5 animate-spin" />
                  ) : (
                    <Upload className="size-5" />
                  )}
                </div>
                <div className="text-sm font-medium">
                  {uploadMutation.isPending ? "Uploading…" : "Click to add photos"}
                </div>
                <div className="mt-0.5 text-[13px] text-muted-foreground">
                  JPEG, PNG or WebP up to 5MB each, {MAX_PHOTOS} max
                </div>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept={PHOTO_TYPES.join(",")}
                multiple
                hidden
                onChange={(e) => onFilesChosen(e.target.files)}
              />
              {photoError ? (
                <p className="mt-2 text-[13px] text-destructive">{photoError}</p>
              ) : null}
            </>
          )}
        </Card>
      </div>

      <div className="fixed inset-x-0 bottom-0 z-20 border-t border-border bg-background/90 backdrop-blur">
        <div className="mx-auto flex max-w-[760px] items-center gap-3 px-6 py-3.5">
          {formError ? (
            <span className="inline-flex items-center gap-1.5 text-[13px] text-destructive">
              <AlertCircle className="size-[15px]" />
              {formError}
            </span>
          ) : null}
          <div className="ml-auto flex items-center gap-2.5">
            <Button onClick={onSubmitClick} disabled={pending || uploadMutation.isPending}>
              {pending ? (
                <>
                  <Loader2 className="mr-2 animate-spin" />
                  {pendingLabel}
                </>
              ) : (
                submitLabel
              )}
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}

function Field({
  label,
  htmlFor,
  error,
  children,
}: {
  label: string;
  htmlFor: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {error ? <span className="text-[13px] text-destructive">{error}</span> : null}
    </div>
  );
}
