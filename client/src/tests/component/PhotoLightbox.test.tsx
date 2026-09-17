import { describe, it, expect, vi } from "vitest";
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PhotoLightbox } from "@/components/property/photo-lightbox";

const IMAGES = ["uploads/a.jpg", "uploads/b.jpg", "uploads/c.jpg"];

function Harness({ startIndex = 0, onClose = () => {} }: { startIndex?: number; onClose?: () => void }) {
  const [open, setOpen] = useState(true);
  const [index, setIndex] = useState(startIndex);
  return (
    <PhotoLightbox
      images={IMAGES}
      title="Seaside flat"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) onClose();
      }}
      index={index}
      onIndexChange={setIndex}
    />
  );
}

describe("PhotoLightbox", () => {
  it("opens at the requested photo with a counter", () => {
    render(<Harness startIndex={1} />);

    expect(screen.getByText("2 / 3")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Seaside flat photo 2" })).toBeInTheDocument();
  });

  it("moves one photo at a time with the prev and next buttons", async () => {
    const user = userEvent.setup();
    render(<Harness startIndex={1} />);

    await user.click(screen.getByRole("button", { name: "Next photo" }));
    expect(screen.getByText("3 / 3")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Previous photo" }));
    await user.click(screen.getByRole("button", { name: "Previous photo" }));
    expect(screen.getByText("1 / 3")).toBeInTheDocument();
  });

  it("hides the previous button on the first photo and the next button on the last", () => {
    const { unmount } = render(<Harness startIndex={0} />);
    expect(screen.queryByRole("button", { name: "Previous photo" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next photo" })).toBeInTheDocument();
    unmount();

    render(<Harness startIndex={2} />);
    expect(screen.queryByRole("button", { name: "Next photo" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous photo" })).toBeInTheDocument();
  });

  it("flips with the left and right arrow keys", async () => {
    const user = userEvent.setup();
    render(<Harness startIndex={0} />);

    await user.keyboard("{ArrowRight}");
    expect(screen.getByText("2 / 3")).toBeInTheDocument();

    await user.keyboard("{ArrowLeft}");
    expect(screen.getByText("1 / 3")).toBeInTheDocument();
  });

  it("closes on Escape", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  describe("swipes", () => {
    // The handlers sit on the touch-pan-y wrapper; fireEvent is used because
    // jsdom has no touch input.
    function swipe(dx: number, dy = 0, pointerType = "touch") {
      const area = screen.getByRole("dialog").querySelector<HTMLElement>(".touch-pan-y") as HTMLElement;
      fireEvent.pointerDown(area, { pointerId: 1, pointerType, clientX: 200, clientY: 300 });
      fireEvent.pointerUp(area, { pointerId: 1, pointerType, clientX: 200 + dx, clientY: 300 + dy });
    }

    it("flips to the next photo on a leftward touch swipe", () => {
      render(<Harness startIndex={0} />);
      swipe(-80);
      expect(screen.getByText("2 / 3")).toBeInTheDocument();
    });

    it("flips to the previous photo on a rightward touch swipe", () => {
      render(<Harness startIndex={1} />);
      swipe(80);
      expect(screen.getByText("1 / 3")).toBeInTheDocument();
    });

    it("ignores a touch drag shorter than the threshold", () => {
      render(<Harness startIndex={1} />);
      swipe(30);
      expect(screen.getByText("2 / 3")).toBeInTheDocument();
    });

    it("ignores mouse drags, which would otherwise flip while selecting text", () => {
      render(<Harness startIndex={1} />);
      swipe(-80, 0, "mouse");
      expect(screen.getByText("2 / 3")).toBeInTheDocument();
    });

    it("ignores a mostly vertical gesture so page scrolling does not flip", () => {
      render(<Harness startIndex={1} />);
      swipe(-60, 120);
      expect(screen.getByText("2 / 3")).toBeInTheDocument();
    });
  });

  it("shows the last photo when the list shrinks below the current index", () => {
    const lightbox = (images: string[]) => (
      <PhotoLightbox
        images={images}
        title="Seaside flat"
        index={2}
        onIndexChange={() => {}}
        open
        onOpenChange={() => {}}
      />
    );
    const { rerender } = render(lightbox(IMAGES));
    rerender(lightbox(IMAGES.slice(0, 2)));

    expect(screen.getByText("2 / 2")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Seaside flat photo 2" })).toBeInTheDocument();
  });
});
