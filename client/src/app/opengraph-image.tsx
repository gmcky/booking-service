import { ImageResponse } from "next/og";

export const alt = "GMCK Booking: find and book unique places to stay";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

// Colors mirror the light/dark oklch tokens in globals.css (dark background, light foreground).
export default function OpengraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          padding: "80px",
          background: "#1f1f1f",
          color: "#f7f7f7",
        }}
      >
        <div style={{ fontSize: 32, color: "#a3a3a3", marginBottom: 24 }}>GMCK Booking</div>
        <div style={{ fontSize: 80, fontWeight: 700, lineHeight: 1.1 }}>
          Find and book unique places to stay
        </div>
      </div>
    ),
    { ...size },
  );
}
