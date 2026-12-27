import { ImageResponse } from "next/og";
import { formatCompact, formatDays } from "@qooqi/profile-ui/formatting";
import {
  QOOQI_LOGO_HEIGHT,
  QOOQI_LOGO_PATHS,
  QOOQI_LOGO_VIEWBOX,
  QOOQI_LOGO_WIDTH,
} from "@qooqi/profile-ui/logo";
import { buildHeatmapCells } from "../../lib/heatmapCells";
import { fetchPublicProfile, type PublicProfile } from "../../lib/publicProfile";
import { handleFromParam } from "../../lib/handleParam";
import { drawableAvatar } from "../../lib/imageAvatar";

export const alt = "Qooqi profile";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

// satori has no CSS variables, so the heatmap ramp is hardcoded at its computed hex values.
const HEATMAP_RAMP = ["#f8f8f8", "#d8e6fd", "#b0cbfa", "#79a8f8", "#3b82f6"] as const;
const INK = "#0f172a";
const MUTED = "#94a3b8";

const HEATMAP_WEEKS = 26;
const CELL = 34;
const GAP = 6;

type Params = { params: Promise<{ handle: string }> };

function QooqiMark({ edge }: { edge: number }) {
  return (
    <svg
      viewBox={QOOQI_LOGO_VIEWBOX}
      width={Math.round(edge * (QOOQI_LOGO_WIDTH / QOOQI_LOGO_HEIGHT))}
      height={edge}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      {QOOQI_LOGO_PATHS.map((path) => (
        <path key={path} d={path} fill="#334155" />
      ))}
    </svg>
  );
}

function BrandCluster() {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
      <QooqiMark edge={40} />
      <span style={{ fontSize: 34, color: "#475569", letterSpacing: "-0.02em" }}>Qooqi</span>
    </div>
  );
}

function genericCard() {
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: "#ffffff",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
        <QooqiMark edge={72} />
        <span style={{ fontSize: 64, color: INK, letterSpacing: "-0.02em" }}>Qooqi</span>
      </div>
    </div>,
    { ...size, headers: { "Cache-Control": "private, no-store" } },
  );
}

function initialsOf(displayName: string): string {
  return displayName
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}

function heatmapColumns(profile: PublicProfile): number[][] {
  const cells = buildHeatmapCells(profile.heatmap, profile.localToday);
  const slots: number[] = [];
  for (let index = 0; index < cells[0]!.weekday; index += 1) {
    slots.push(0);
  }
  for (const cell of cells) {
    slots.push(cell.intensity);
  }
  const total = HEATMAP_WEEKS * 7;
  const trailing = slots.slice(-total);
  const columns: number[][] = [];
  for (let index = 0; index < trailing.length; index += 7) {
    columns.push(trailing.slice(index, index + 7));
  }
  return columns;
}

export default async function OgImage({ params }: Params) {
  const handle = handleFromParam((await params).handle);
  if (!handle) return genericCard();
  const profile = await fetchPublicProfile(handle).catch(() => null);
  if (!profile) return genericCard();

  const avatar = await drawableAvatar(profile.avatarUrl);
  const columns = heatmapColumns(profile);
  const topModel = profile.models.toSorted((a, b) => b.tokens - a.tokens)[0]?.model ?? "—";
  const stats = [
    { value: formatCompact(profile.lifetimeTokens), label: "lifetime tokens" },
    { value: profile.peakDay ? formatCompact(profile.peakDay.tokens) : "—", label: "peak day" },
    { value: formatDays(profile.currentStreakDays), label: "current streak" },
    { value: topModel, label: "top model" },
  ];

  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        gap: 48,
        padding: "0 72px",
        backgroundColor: "#ffffff",
        color: INK,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 32,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 24, minWidth: 0 }}>
          {avatar ? (
            <img
              src={avatar}
              width={88}
              height={88}
              style={{ borderRadius: 9999, objectFit: "cover" }}
            />
          ) : (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: 88,
                height: 88,
                borderRadius: 9999,
                backgroundColor: profile.avatarColor,
                color: "#ffffff",
                fontSize: 34,
                fontWeight: 500,
              }}
            >
              {initialsOf(profile.displayName)}
            </div>
          )}
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontSize: 40, fontWeight: 400, letterSpacing: "-0.02em" }}>
              {profile.displayName}
            </span>
            <span style={{ fontSize: 24, color: MUTED }}>@{profile.handle}</span>
          </div>
        </div>
        <BrandCluster />
      </div>

      <div style={{ display: "flex", gap: GAP }}>
        {columns.map((column, columnIndex) => (
          <div key={columnIndex} style={{ display: "flex", flexDirection: "column", gap: GAP }}>
            {column.map((intensity, rowIndex) => (
              <div
                key={rowIndex}
                style={{
                  width: CELL,
                  height: CELL,
                  borderRadius: 6,
                  backgroundColor: HEATMAP_RAMP[intensity] ?? HEATMAP_RAMP[0],
                }}
              />
            ))}
          </div>
        ))}
      </div>

      <div style={{ display: "flex" }}>
        {stats.map((stat) => (
          <div
            key={stat.label}
            style={{ display: "flex", flex: 1, flexDirection: "column", gap: 6 }}
          >
            <span style={{ fontSize: 36, fontWeight: 400, letterSpacing: "-0.02em" }}>
              {stat.value}
            </span>
            <span style={{ fontSize: 20, color: MUTED }}>{stat.label}</span>
          </div>
        ))}
      </div>
    </div>,
    { ...size, headers: { "Cache-Control": "private, no-store" } },
  );
}
