// FILE: screenTargets.test.ts
// Purpose: Unit, security, geometry, and 1080p performance tests for pure-TS screen
//          target detection and irreversible black-box cover redaction.

import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";

import {
  applyCoverRedaction,
  detectScreenTargets,
  findBestScreenTargetAtPoint,
  type RgbaColor,
  type ScreenRgbaBitmap,
  type ScreenTargetBox,
} from "./screenTargets";

function createCanvas(width: number, height: number, bg: RgbaColor): ScreenRgbaBitmap {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.byteLength; i += 4) {
    rgba[i] = bg[0];
    rgba[i + 1] = bg[1];
    rgba[i + 2] = bg[2];
    rgba[i + 3] = bg[3];
  }
  return { width, height, rgba };
}

function fillRect(
  bitmap: ScreenRgbaBitmap,
  x: number,
  y: number,
  width: number,
  height: number,
  color: RgbaColor,
): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(bitmap.width, Math.ceil(x + width));
  const y1 = Math.min(bitmap.height, Math.ceil(y + height));
  for (let py = y0; py < y1; py += 1) {
    const row = py * bitmap.width * 4;
    for (let px = x0; px < x1; px += 1) {
      const off = row + px * 4;
      bitmap.rgba[off] = color[0];
      bitmap.rgba[off + 1] = color[1];
      bitmap.rgba[off + 2] = color[2];
      bitmap.rgba[off + 3] = color[3];
    }
  }
}

function drawSyntheticTextLine(
  bitmap: ScreenRgbaBitmap,
  x: number,
  y: number,
  glyphCount: number,
  glyphWidth: number,
  glyphHeight: number,
  gap: number,
  color: RgbaColor,
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } {
  for (let i = 0; i < glyphCount; i += 1) {
    const gx = x + i * (glyphWidth + gap);
    fillRect(bitmap, gx, y, glyphWidth, glyphHeight, color);
  }
  return {
    x,
    y,
    width: glyphCount * glyphWidth + Math.max(0, glyphCount - 1) * gap,
    height: glyphHeight,
  };
}

function assertNonDegenerateTarget(target: ScreenTargetBox, bitmap: ScreenRgbaBitmap): void {
  expect(Number.isInteger(target.x)).toBe(true);
  expect(Number.isInteger(target.y)).toBe(true);
  expect(Number.isInteger(target.width)).toBe(true);
  expect(Number.isInteger(target.height)).toBe(true);
  expect(target.x).toBeGreaterThanOrEqual(0);
  expect(target.y).toBeGreaterThanOrEqual(0);
  expect(target.width).toBeGreaterThan(0);
  expect(target.height).toBeGreaterThan(0);
  expect(target.x + target.width).toBeLessThanOrEqual(bitmap.width);
  expect(target.y + target.height).toBeLessThanOrEqual(bitmap.height);
  expect(target.confidence).toBeGreaterThan(0);
  expect(target.confidence).toBeLessThanOrEqual(1);
}

describe("detectScreenTargets", () => {
  it("returns empty array for uniform solid frames", () => {
    const blank = createCanvas(320, 240, [24, 24, 28, 255]);
    expect(detectScreenTargets(blank)).toEqual([]);
  });

  it("detects synthetic UI panels, buttons/controls, and horizontal text lines", () => {
    const bitmap = createCanvas(640, 420, [16, 18, 24, 255]);

    // Main dialog panel: (60, 40, 520, 340)
    fillRect(bitmap, 60, 40, 520, 340, [42, 46, 56, 255]);

    // Primary button control inside panel: (100, 90, 140, 38)
    fillRect(bitmap, 100, 90, 140, 38, [37, 99, 235, 255]);

    // Secondary compact control inside panel: (270, 90, 120, 38)
    fillRect(bitmap, 270, 90, 120, 38, [92, 100, 118, 255]);

    // Multi-glyph horizontal text line inside panel: y = 180
    const line1 = drawSyntheticTextLine(bitmap, 100, 180, 14, 8, 14, 4, [235, 240, 248, 255]);

    // Second distinct text line below: y = 230
    const line2 = drawSyntheticTextLine(bitmap, 100, 230, 10, 7, 12, 4, [215, 222, 234, 255]);

    const targets = detectScreenTargets(bitmap);
    expect(targets.length).toBeGreaterThanOrEqual(5);

    for (const target of targets) {
      assertNonDegenerateTarget(target, bitmap);
    }

    const panels = targets.filter((t) => t.kind === "panel");
    const controls = targets.filter((t) => t.kind === "control");
    const textLines = targets.filter((t) => t.kind === "text-line");

    expect(panels.length).toBeGreaterThanOrEqual(1);
    expect(controls.length).toBeGreaterThanOrEqual(2);
    expect(textLines.length).toBeGreaterThanOrEqual(2);

    // Hit-test inside the primary button -> must select control over enclosing panel.
    const buttonHit = findBestScreenTargetAtPoint(targets, 170, 109);
    expect(buttonHit).not.toBeNull();
    expect(buttonHit?.kind).toBe("control");
    expect(buttonHit!.width).toBeLessThan(200);

    // Hit-test inside the first text line -> must select text-line over enclosing panel.
    const line1Hit = findBestScreenTargetAtPoint(
      targets,
      line1.x + Math.floor(line1.width / 2),
      line1.y + Math.floor(line1.height / 2),
    );
    expect(line1Hit).not.toBeNull();
    expect(line1Hit?.kind).toBe("text-line");

    // Hit-test inside the second text line -> must select text-line.
    const line2Hit = findBestScreenTargetAtPoint(
      targets,
      line2.x + Math.floor(line2.width / 2),
      line2.y + Math.floor(line2.height / 2),
    );
    expect(line2Hit).not.toBeNull();
    expect(line2Hit?.kind).toBe("text-line");

    // Hit-test empty padding inside panel -> must fall back to the panel.
    const panelPaddingHit = findBestScreenTargetAtPoint(targets, 500, 320);
    expect(panelPaddingHit).not.toBeNull();
    expect(panelPaddingHit?.kind).toBe("panel");

    // Hit-test outside the panel on bare canvas -> null.
    expect(findBestScreenTargetAtPoint(targets, 10, 10)).toBeNull();
  });

  it("detects isoluminant color buttons via RGB chroma contrast", () => {
    // Background neutral gray luma ~128, button saturated blue with similar luma.
    const bitmap = createCanvas(360, 240, [128, 128, 128, 255]);
    fillRect(bitmap, 100, 90, 140, 44, [80, 130, 250, 255]);

    const targets = detectScreenTargets(bitmap);
    const hit = findBestScreenTargetAtPoint(targets, 170, 112);
    expect(hit).not.toBeNull();
    expect(hit?.kind).toBe("control");
  });

  it("rejects malformed bitmap dimensions and mismatched RGBA buffer lengths", () => {
    expect(() => detectScreenTargets({ width: 0, height: 10, rgba: new Uint8Array(0) })).toThrow(
      RangeError,
    );
    expect(() => detectScreenTargets({ width: -4, height: 10, rgba: new Uint8Array(0) })).toThrow(
      RangeError,
    );
    expect(() =>
      detectScreenTargets({ width: 10.5, height: 10, rgba: new Uint8Array(420) }),
    ).toThrow(RangeError);
    expect(() => detectScreenTargets({ width: 10, height: 10, rgba: new Uint8Array(399) })).toThrow(
      RangeError,
    );
    expect(() => detectScreenTargets({ width: 10, height: 10, rgba: new Uint8Array(404) })).toThrow(
      RangeError,
    );
    expect(() =>
      detectScreenTargets({ width: 10, height: 10, rgba: null as unknown as Uint8Array }),
    ).toThrow(TypeError);
  });

  it("detects targets on a 1920x1080 frame within the CI performance budget", () => {
    const bitmap = createCanvas(1920, 1080, [15, 17, 22, 255]);

    // Sidebar panel
    fillRect(bitmap, 24, 24, 300, 1032, [34, 38, 48, 255]);
    // Main workspace panel
    fillRect(bitmap, 356, 24, 1540, 1032, [28, 32, 42, 255]);
    // Header toolbar buttons
    fillRect(bitmap, 400, 64, 160, 42, [59, 130, 246, 255]);
    fillRect(bitmap, 590, 64, 160, 42, [82, 92, 112, 255]);
    fillRect(bitmap, 780, 64, 180, 42, [16, 185, 129, 255]);
    // Multiple text lines inside main panel
    drawSyntheticTextLine(bitmap, 400, 180, 24, 10, 18, 6, [235, 240, 248, 255]);
    drawSyntheticTextLine(bitmap, 400, 240, 20, 10, 18, 6, [220, 228, 240, 255]);
    drawSyntheticTextLine(bitmap, 400, 300, 18, 10, 18, 6, [205, 214, 228, 255]);

    // Warm up JIT on a downsampled non-empty frame so V8 compiles the downsampling,
    // edge-detection, and BFS loops before timing 1080p throughput.
    const warmup = createCanvas(720, 480, [15, 17, 22, 255]);
    fillRect(warmup, 60, 60, 200, 120, [59, 130, 246, 255]);
    detectScreenTargets(warmup);

    const startedAt = performance.now();
    const targets = detectScreenTargets(bitmap);
    const elapsedMs = performance.now() - startedAt;

    console.info(
      `[screenTargets.perf] 1920x1080 detection completed in ${elapsedMs.toFixed(2)} ms (${targets.length} targets)`,
    );

    expect(elapsedMs).toBeLessThan(250);
    expect(targets.some((t) => t.kind === "panel")).toBe(true);
    expect(targets.some((t) => t.kind === "control")).toBe(true);
    expect(targets.some((t) => t.kind === "text-line")).toBe(true);
    for (const target of targets) {
      assertNonDegenerateTarget(target, bitmap);
    }

    const primaryBtnHit = findBestScreenTargetAtPoint(targets, 480, 85);
    expect(primaryBtnHit?.kind).toBe("control");
  });

  it("cleanly downsamples 4K (3840x2160) frames with bounded work", () => {
    const bitmap = createCanvas(3840, 2160, [18, 20, 26, 255]);
    fillRect(bitmap, 200, 180, 1400, 1200, [48, 52, 64, 255]);
    fillRect(bitmap, 320, 300, 320, 84, [37, 99, 235, 255]);

    const startedAt = performance.now();
    const targets = detectScreenTargets(bitmap);
    const elapsedMs = performance.now() - startedAt;

    console.info(
      `[screenTargets.perf] 3840x2160 detection completed in ${elapsedMs.toFixed(2)} ms (${targets.length} targets)`,
    );

    expect(elapsedMs).toBeLessThan(300);
    expect(findBestScreenTargetAtPoint(targets, 480, 342)?.kind).toBe("control");
    expect(findBestScreenTargetAtPoint(targets, 1200, 1000)?.kind).toBe("panel");
  });
});

describe("findBestScreenTargetAtPoint", () => {
  it("prefers tightest enclosing control or text-line over larger panel and breaks ties deterministically", () => {
    const panel: ScreenTargetBox = {
      x: 10,
      y: 10,
      width: 500,
      height: 400,
      kind: "panel",
      confidence: 0.99,
    };
    const outerControl: ScreenTargetBox = {
      x: 40,
      y: 40,
      width: 200,
      height: 60,
      kind: "control",
      confidence: 0.8,
    };
    const innerTextLine: ScreenTargetBox = {
      x: 50,
      y: 56,
      width: 120,
      height: 16,
      kind: "text-line",
      confidence: 0.72,
    };

    const targets = [panel, outerControl, innerTextLine];

    expect(findBestScreenTargetAtPoint(targets, 80, 62)).toEqual(innerTextLine);
    expect(findBestScreenTargetAtPoint(targets, 210, 62)).toEqual(outerControl);
    expect(findBestScreenTargetAtPoint(targets, 400, 300)).toEqual(panel);
    expect(findBestScreenTargetAtPoint(targets, 5, 5)).toBeNull();
    expect(findBestScreenTargetAtPoint(targets, Number.NaN, 50)).toBeNull();
    expect(findBestScreenTargetAtPoint(targets, 50, Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("applyCoverRedaction", () => {
  it("irreversibly overwrites redacted pixels with opaque black without mutating input", () => {
    const bitmap = createCanvas(120, 80, [200, 150, 100, 255]);
    // Paint bright secret payload inside (20, 15, 50, 25).
    fillRect(bitmap, 20, 15, 50, 25, [255, 255, 0, 255]);
    const originalSnapshot = new Uint8Array(bitmap.rgba);

    const redacted = applyCoverRedaction(bitmap, [{ x: 20, y: 15, width: 50, height: 25 }]);

    // Input buffer must remain completely untouched.
    expect(bitmap.rgba).toEqual(originalSnapshot);
    expect(redacted.rgba).not.toBe(bitmap.rgba);

    // Every single pixel inside the redacted rect must be pure opaque black [0, 0, 0, 255],
    // and every pixel outside must match the original canvas bit-for-bit.
    let insideViolations = 0;
    let outsideViolations = 0;
    for (let y = 0; y < bitmap.height; y += 1) {
      for (let x = 0; x < bitmap.width; x += 1) {
        const off = (y * bitmap.width + x) * 4;
        const inside = x >= 20 && x < 70 && y >= 15 && y < 40;
        if (inside) {
          if (
            redacted.rgba[off] !== 0 ||
            redacted.rgba[off + 1] !== 0 ||
            redacted.rgba[off + 2] !== 0 ||
            redacted.rgba[off + 3] !== 255
          ) {
            insideViolations += 1;
          }
        } else if (
          redacted.rgba[off] !== originalSnapshot[off] ||
          redacted.rgba[off + 1] !== originalSnapshot[off + 1] ||
          redacted.rgba[off + 2] !== originalSnapshot[off + 2] ||
          redacted.rgba[off + 3] !== originalSnapshot[off + 3]
        ) {
          outsideViolations += 1;
        }
      }
    }
    expect(insideViolations).toBe(0);
    expect(outsideViolations).toBe(0);

    // Proof that a redacted region leaves zero detectable sub-structure inside the black cover.
    const secretPanel = createCanvas(320, 200, [0, 0, 0, 255]);
    const secretLine = drawSyntheticTextLine(
      secretPanel,
      40,
      80,
      12,
      8,
      14,
      4,
      [255, 255, 255, 255],
    );
    expect(detectScreenTargets(secretPanel).some((t) => t.kind === "text-line")).toBe(true);
    const covered = applyCoverRedaction(secretPanel, [secretLine]);
    expect(detectScreenTargets(covered)).toEqual([]);
  });

  it("clamps out-of-bounds, negative, fractional, and empty rectangles cleanly", () => {
    const bitmap = createCanvas(40, 30, [90, 120, 150, 255]);
    const customFill: RgbaColor = [12, 34, 56, 255];

    const redacted = applyCoverRedaction(
      bitmap,
      [
        // Overflows top-left
        { x: -10, y: -5, width: 15, height: 10 },
        // Overflows bottom-right
        { x: 35, y: 25, width: 50, height: 50 },
        // Completely outside
        { x: 100, y: 100, width: 20, height: 20 },
        { x: -50, y: -50, width: 10, height: 10 },
        // Zero / negative dimensions (no-op)
        { x: 10, y: 10, width: 0, height: 10 },
        { x: 10, y: 10, width: 10, height: -5 },
        // Fractional rect expands conservatively outward to [10, 13) x [10, 12)
        { x: 10.4, y: 10.7, width: 2.1, height: 1.1 },
      ],
      customFill,
    );

    // Top-left clamped [0..5) x [0..5)
    expect(Array.from(redacted.rgba.slice(0, 4))).toEqual([12, 34, 56, 255]);
    // Bottom-right pixel (39, 29)
    const brOff = (29 * 40 + 39) * 4;
    expect(Array.from(redacted.rgba.slice(brOff, brOff + 4))).toEqual([12, 34, 56, 255]);
    // Conservative outward fractional pixel (10, 10) and (12, 11)
    const fracStart = (10 * 40 + 10) * 4;
    const fracEnd = (11 * 40 + 12) * 4;
    expect(Array.from(redacted.rgba.slice(fracStart, fracStart + 4))).toEqual([12, 34, 56, 255]);
    expect(Array.from(redacted.rgba.slice(fracEnd, fracEnd + 4))).toEqual([12, 34, 56, 255]);
    // Untouched pixel (20, 15)
    const untouched = (15 * 40 + 20) * 4;
    expect(Array.from(redacted.rgba.slice(untouched, untouched + 4))).toEqual([90, 120, 150, 255]);
  });

  it("rejects invalid bitmaps, non-finite rect values, and invalid fill colors", () => {
    const valid = createCanvas(10, 10, [255, 255, 255, 255]);

    expect(() =>
      applyCoverRedaction({ width: 10, height: 10, rgba: new Uint8Array(10) }, []),
    ).toThrow(RangeError);
    expect(() =>
      applyCoverRedaction(valid, [{ x: Number.NaN, y: 0, width: 5, height: 5 }]),
    ).toThrow(RangeError);
    expect(() => applyCoverRedaction(valid, [], [0, 0, 256, 255])).toThrow(RangeError);
    expect(() => applyCoverRedaction(valid, [], [0, 0, 0, 12.5])).toThrow(RangeError);
  });
});
