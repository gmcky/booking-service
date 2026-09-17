"use client";

import * as React from "react";
import Image from "next/image";
import { LayoutGrid } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PhotoLightbox } from "@/components/property/photo-lightbox";
import { PHOTO_STRIPES, photoUrl } from "@/lib/utils/photo";
import { useOverlayHistory } from "@/lib/hooks/use-overlay-history";
import { cn } from "@/lib/utils";

/**
 * Airbnb-style photo header: one large tile plus up to four small tiles,
 * adapting its grid to the number of available photos. Falls back to the
 * shared "no photo" stripes when the property has none. Any tile, or the
 * "Show all photos" button, opens the lightbox at that photo.
 */
export function PhotoGallery({ images, title }: { images: string[]; title: string }) {
  const [open, setOpen] = React.useState(false);
  const [index, setIndex] = React.useState(0);
  const shown = images.slice(0, 5);

  const openAt = React.useCallback((photoIndex: number) => {
    setIndex(photoIndex);
    setOpen(true);
  }, []);
  const close = React.useCallback(() => setOpen(false), []);

  // The lightbox covers the listing, so Back should return to the listing.
  useOverlayHistory(open, close);

  return (
    <div id="photos" className="relative mb-10 scroll-mt-32">
      <PhotoGrid images={shown} title={title} onOpen={openAt} />
      {images.length > 1 ? (
        <Button
          variant="outline"
          size="sm"
          onClick={() => openAt(0)}
          className="absolute right-4 bottom-4 gap-1.5 border-foreground/20 bg-background/90 shadow-sm backdrop-blur"
        >
          <LayoutGrid className="size-3.5" />
          Show all photos
        </Button>
      ) : null}
      <PhotoLightbox
        images={images}
        title={title}
        index={index}
        onIndexChange={setIndex}
        open={open}
        onOpenChange={setOpen}
      />
    </div>
  );
}

function PhotoGrid({
  images,
  title,
  onOpen,
}: {
  images: string[];
  title: string;
  onOpen: (index: number) => void;
}) {
  const count = images.length;

  if (count === 0) {
    return (
      <div className="grid h-[420px] grid-cols-1 gap-2 overflow-hidden rounded-xl">
        <PhotoTile src={null} title={title} />
      </div>
    );
  }

  if (count === 1) {
    return (
      <div className="grid h-[420px] grid-cols-1 gap-2 overflow-hidden rounded-xl">
        <PhotoTile src={images[0]} title={title} index={0} onOpen={onOpen} priority />
      </div>
    );
  }

  if (count === 2) {
    return (
      <div className="grid h-[420px] grid-cols-2 gap-2 overflow-hidden rounded-xl">
        {images.map((src, i) => (
          <PhotoTile key={i} src={src} title={title} index={i} onOpen={onOpen} />
        ))}
      </div>
    );
  }

  if (count === 3) {
    return (
      <div className="grid h-[420px] grid-cols-2 grid-rows-2 gap-2 overflow-hidden rounded-xl">
        <PhotoTile
          src={images[0]}
          title={title}
          index={0}
          onOpen={onOpen}
          className="row-span-2"
          priority
        />
        <PhotoTile src={images[1]} title={title} index={1} onOpen={onOpen} />
        <PhotoTile src={images[2]} title={title} index={2} onOpen={onOpen} />
      </div>
    );
  }

  // 4-5 photos: one large tile + a 2x2 grid of small tiles (fewer than 4
  // remaining photos just leave the trailing cell empty).
  return (
    <div className="grid h-[420px] grid-cols-4 grid-rows-2 gap-2 overflow-hidden rounded-xl">
      <PhotoTile
        src={images[0]}
        title={title}
        index={0}
        onOpen={onOpen}
        className="col-span-2 row-span-2"
        priority
      />
      {images.slice(1, 5).map((src, i) => (
        <PhotoTile key={i + 1} src={src} title={title} index={i + 1} onOpen={onOpen} />
      ))}
    </div>
  );
}

function PhotoTile({
  src,
  title,
  index,
  onOpen,
  className,
  priority = false,
}: {
  src: string | null;
  title: string;
  /** Position in the gallery, so the lightbox opens at this photo. */
  index?: number;
  onOpen?: (index: number) => void;
  className?: string;
  /** Set on the first tile: it's the LCP element of the listing page. */
  priority?: boolean;
}) {
  // A tile button is labelled "Open photo N", so its image must not repeat the title.
  const isOpenButton = Boolean(src && onOpen && index !== undefined);
  const content = src ? (
    <Image
      src={photoUrl(src)}
      alt={isOpenButton ? "" : title}
      fill
      // Widest case is the large tile in the 4-5 photo layout: half of the
      // 1120px content column.
      sizes="(max-width: 640px) 100vw, 560px"
      priority={priority}
      className="object-cover transition duration-500 ease-out group-hover:scale-[1.04] motion-reduce:transition-none motion-reduce:group-hover:scale-100"
    />
  ) : (
    <span className="font-mono text-[11px] text-muted-foreground">no photo</span>
  );

  const base = cn("group relative flex items-center justify-center overflow-hidden", className);

  if (!src || !onOpen || index === undefined) {
    return (
      <div className={base} style={{ backgroundImage: PHOTO_STRIPES }}>
        {content}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onOpen(index)}
      aria-label={`Open photo ${index + 1}`}
      className={cn(base, "cursor-zoom-in focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none")}
      style={{ backgroundImage: PHOTO_STRIPES }}
    >
      {content}
    </button>
  );
}
