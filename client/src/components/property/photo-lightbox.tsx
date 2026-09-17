"use client";

import * as React from "react";
import Image from "next/image";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { photoUrl } from "@/lib/utils/photo";

const SWIPE_THRESHOLD_PX = 50;

/**
 * One photo at a time on a dark backdrop. Index is controlled by the caller so
 * the gallery can open it at any photo and keep its place across close/reopen.
 */
export function PhotoLightbox({
  images,
  title,
  index,
  onIndexChange,
  open,
  onOpenChange,
}: {
  images: string[];
  title: string;
  index: number;
  onIndexChange: (index: number) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const count = images.length;
  const hasPrev = index > 0;
  const hasNext = index < count - 1;

  const go = React.useCallback(
    (delta: number) => {
      const next = index + delta;
      if (next >= 0 && next < count) onIndexChange(next);
    },
    [index, count, onIndexChange],
  );

  React.useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft") go(-1);
      else if (event.key === "ArrowRight") go(1);
    };
    // Capture phase: the dialog's focus handling stops arrow keys from
    // bubbling past the popup, so a bubble-phase listener never sees them.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, go]);

  // Mouse drags are not swipes: a click-drag selects text and would flip the
  // photo under the cursor, so only touch and pen gestures count.
  const swipeRef = React.useRef<{ pointerId: number; x: number } | null>(null);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="inset-0 top-0 left-0 flex h-dvh max-h-dvh w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none bg-black p-0 text-white ring-0 motion-reduce:data-closed:animate-none motion-reduce:data-open:animate-none sm:max-w-none [&_[data-slot=dialog-close]]:z-20 [&_[data-slot=dialog-close]]:text-white [&_[data-slot=dialog-close]]:hover:bg-white/10"
      >
        <DialogTitle className="sr-only">{title} · photo {index + 1} of {count}</DialogTitle>
        <DialogDescription className="sr-only">Use the arrow keys or swipe to browse photos</DialogDescription>

        {/* The scrim keeps the counter and close button readable over a white photo. */}
        <div
          aria-live="polite"
          aria-atomic="true"
          className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-14 items-center justify-center bg-gradient-to-b from-black/60 to-transparent text-sm tabular-nums text-white/80"
        >
          {index + 1} / {count}
        </div>

        <div
          className="relative min-h-0 flex-1 touch-pan-y overflow-hidden"
          onPointerDown={(event) => {
            if (event.pointerType === "mouse") return;
            swipeRef.current = { pointerId: event.pointerId, x: event.clientX };
          }}
          onPointerUp={(event) => {
            const start = swipeRef.current;
            swipeRef.current = null;
            if (!start || start.pointerId !== event.pointerId) return;
            const dx = event.clientX - start.x;
            if (dx <= -SWIPE_THRESHOLD_PX) go(1);
            else if (dx >= SWIPE_THRESHOLD_PX) go(-1);
          }}
          onPointerCancel={() => {
            swipeRef.current = null;
          }}
        >
          <div
            key={index}
            className="absolute inset-0 animate-in fade-in-0 duration-200 motion-reduce:animate-none"
          >
            <Image
              src={photoUrl(images[index])}
              alt={`${title} photo ${index + 1}`}
              fill
              sizes="100vw"
              className="object-contain"
            />
          </div>

          {/* Rendered hidden rather than preloaded with `new Image()`: that fetches
              the original, while a flip requests the optimized /_next/image URL. */}
          {[index - 1, index + 1]
            .filter((i) => i >= 0 && i < count)
            .map((i) => (
              <Image
                key={i}
                src={photoUrl(images[i])}
                alt=""
                fill
                sizes="100vw"
                loading="eager"
                className="hidden"
              />
            ))}

          {hasPrev ? (
            <Button
              variant="secondary"
              size="icon-lg"
              aria-label="Previous photo"
              onClick={() => go(-1)}
              className="absolute top-1/2 left-3 z-10 -translate-y-1/2 rounded-full bg-white/90 text-foreground shadow-md hover:bg-white sm:left-6"
            >
              <ChevronLeft />
            </Button>
          ) : null}

          {hasNext ? (
            <Button
              variant="secondary"
              size="icon-lg"
              aria-label="Next photo"
              onClick={() => go(1)}
              className="absolute top-1/2 right-3 z-10 -translate-y-1/2 rounded-full bg-white/90 text-foreground shadow-md hover:bg-white sm:right-6"
            >
              <ChevronRight />
            </Button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
