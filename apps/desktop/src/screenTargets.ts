// FILE: screenTargets.ts
// Purpose: Pure-TypeScript zero-permission RGBA screen target detector (panels,
//          controls, text lines) and irreversible black-box cover redactor.
// Layer: Desktop headless vision / privacy utility (cross-platform, zero OS permissions)
// Exports: detectScreenTargets, findBestScreenTargetAtPoint, applyCoverRedaction

export interface ScreenRgbaBitmap {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

export interface ScreenRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type ScreenTargetKind = "panel" | "control" | "text-line";

export interface ScreenTargetBox extends ScreenRect {
  readonly kind: ScreenTargetKind;
  readonly confidence: number;
}

export type RgbaColor = readonly [number, number, number, number];

export interface DetectScreenTargetsOptions {
  /** Maximum working width/height before clean downsampling (default: 640). */
  readonly maxWorkingDimension?: number;
  /** Minimum RGB edge contrast in [1, 255] to treat a pixel as an edge (default: 18). */
  readonly edgeThreshold?: number;
  /** Maximum number of ranked target boxes to return (default: 128). */
  readonly maxTargets?: number;
  /** Minimum box width in source pixels (default: 12). */
  readonly minTargetWidth?: number;
  /** Minimum box height in source pixels (default: 8). */
  readonly minTargetHeight?: number;
}

export const MAX_BITMAP_DIMENSION = 16_384;
export const MAX_BITMAP_PIXELS = 64_000_000;
export const DEFAULT_MAX_WORKING_DIMENSION = 640;
export const DEFAULT_EDGE_THRESHOLD = 18;
export const DEFAULT_MAX_TARGETS = 128;
export const DEFAULT_REDACTION_COLOR: RgbaColor = [0, 0, 0, 255];

interface RawComponent {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly pixelCount: number;
  readonly edgeStrengthSum: number;
  readonly borderPixelCount: number;
  readonly topEdgeCount: number;
  readonly bottomEdgeCount: number;
  readonly leftEdgeCount: number;
  readonly rightEdgeCount: number;
  readonly interiorPixelCount: number;
}

interface GlyphBox {
  readonly compIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly strength: number;
}

function validateBitmap(bitmap: ScreenRgbaBitmap): void {
  if (typeof bitmap !== "object" || bitmap === null) {
    throw new TypeError("Bitmap must be a non-null object.");
  }
  const { width, height, rgba } = bitmap;
  if (!Number.isInteger(width) || width <= 0 || width > MAX_BITMAP_DIMENSION) {
    throw new RangeError(
      `Bitmap width must be an integer in [1, ${MAX_BITMAP_DIMENSION}], got ${String(width)}.`,
    );
  }
  if (!Number.isInteger(height) || height <= 0 || height > MAX_BITMAP_DIMENSION) {
    throw new RangeError(
      `Bitmap height must be an integer in [1, ${MAX_BITMAP_DIMENSION}], got ${String(height)}.`,
    );
  }
  const totalPixels = width * height;
  if (totalPixels > MAX_BITMAP_PIXELS) {
    throw new RangeError(`Bitmap pixel count ${totalPixels} exceeds maximum ${MAX_BITMAP_PIXELS}.`);
  }
  if (!(rgba instanceof Uint8Array)) {
    throw new TypeError("Bitmap rgba buffer must be a Uint8Array.");
  }
  const expectedByteLength = totalPixels * 4;
  if (rgba.byteLength !== expectedByteLength) {
    throw new RangeError(
      `Bitmap rgba byteLength (${rgba.byteLength}) does not match width * height * 4 (${expectedByteLength}).`,
    );
  }
}

function validateFillColor(fillColor: RgbaColor): RgbaColor {
  if (!Array.isArray(fillColor) || fillColor.length !== 4) {
    throw new RangeError("Redaction fillColor must be a 4-element RGBA tuple.");
  }
  for (let i = 0; i < 4; i += 1) {
    const channel = fillColor[i];
    if (typeof channel !== "number" || !Number.isInteger(channel) || channel < 0 || channel > 255) {
      throw new RangeError(
        `Redaction fillColor channel[${i}] must be an integer in [0, 255], got ${String(channel)}.`,
      );
    }
  }
  return fillColor;
}

function clamp01(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Downsamples an RGBA bitmap into compact working RGB + intra-cell contrast buffers.
 * Bounds work to O(workWidth * workHeight) independent of 4K/5K source dimensions.
 */
function buildWorkingGrid(
  bitmap: ScreenRgbaBitmap,
  maxWorkingDimension: number,
): {
  readonly workWidth: number;
  readonly workHeight: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rBuf: Uint8Array;
  readonly gBuf: Uint8Array;
  readonly bBuf: Uint8Array;
  readonly intraContrast: Uint8Array;
} {
  const { width, height, rgba } = bitmap;
  const maxDim = Math.max(width, height);
  const scale = maxDim > maxWorkingDimension ? maxDim / maxWorkingDimension : 1;
  const workWidth = Math.max(1, Math.round(width / scale));
  const workHeight = Math.max(1, Math.round(height / scale));
  const scaleX = width / workWidth;
  const scaleY = height / workHeight;
  const count = workWidth * workHeight;

  const rBuf = new Uint8Array(count);
  const gBuf = new Uint8Array(count);
  const bBuf = new Uint8Array(count);
  const intraContrast = new Uint8Array(count);

  if (scale === 1) {
    for (let i = 0; i < count; i += 1) {
      const offset = i << 2;
      rBuf[i] = rgba[offset]!;
      gBuf[i] = rgba[offset + 1]!;
      bBuf[i] = rgba[offset + 2]!;
    }
    return { workWidth, workHeight, scaleX: 1, scaleY: 1, rBuf, gBuf, bBuf, intraContrast };
  }

  // For downsampled frames, sample up to 4 points per cell so 1px-2px high-contrast
  // UI hairlines and glyphs still leave an edge signature while keeping O(workPixels) cost.
  const stepX = Math.max(1, Math.floor(scaleX * 0.5));
  const stepY = Math.max(1, Math.floor(scaleY * 0.5));
  const rowStride = width << 2;
  const maxXIdx = width - 1;
  const maxYIdx = height - 1;

  // Precompute column byte offsets once so the inner loop avoids per-pixel Math.floor/Math.min.
  const sx0Off = new Int32Array(workWidth);
  const sx1Off = new Int32Array(workWidth);
  for (let wx = 0; wx < workWidth; wx += 1) {
    const sx0 = Math.min(maxXIdx, Math.floor(wx * scaleX));
    const sx1 = Math.min(maxXIdx, sx0 + stepX);
    sx0Off[wx] = sx0 << 2;
    sx1Off[wx] = sx1 << 2;
  }

  for (let wy = 0; wy < workHeight; wy += 1) {
    const sy0 = Math.min(maxYIdx, Math.floor(wy * scaleY));
    const sy1 = Math.min(maxYIdx, sy0 + stepY);
    const rowOff0 = sy0 * rowStride;
    const rowOff1 = sy1 * rowStride;
    const dstRow = wy * workWidth;

    for (let wx = 0; wx < workWidth; wx += 1) {
      const col0 = sx0Off[wx]!;
      const col1 = sx1Off[wx]!;
      const o00 = rowOff0 + col0;
      const o10 = rowOff0 + col1;
      const o01 = rowOff1 + col0;
      const o11 = rowOff1 + col1;

      const r00 = rgba[o00]!;
      const g00 = rgba[o00 + 1]!;
      const b00 = rgba[o00 + 2]!;
      const r10 = rgba[o10]!;
      const g10 = rgba[o10 + 1]!;
      const b10 = rgba[o10 + 2]!;
      const r01 = rgba[o01]!;
      const g01 = rgba[o01 + 1]!;
      const b01 = rgba[o01 + 2]!;
      const r11 = rgba[o11]!;
      const g11 = rgba[o11 + 1]!;
      const b11 = rgba[o11 + 2]!;

      const idx = dstRow + wx;
      rBuf[idx] = (r00 + r10 + r01 + r11) >> 2;
      gBuf[idx] = (g00 + g10 + g01 + g11) >> 2;
      bBuf[idx] = (b00 + b10 + b01 + b11) >> 2;

      let minR = r00;
      let maxR = r00;
      if (r10 < minR) minR = r10;
      else if (r10 > maxR) maxR = r10;
      if (r01 < minR) minR = r01;
      else if (r01 > maxR) maxR = r01;
      if (r11 < minR) minR = r11;
      else if (r11 > maxR) maxR = r11;

      let minG = g00;
      let maxG = g00;
      if (g10 < minG) minG = g10;
      else if (g10 > maxG) maxG = g10;
      if (g01 < minG) minG = g01;
      else if (g01 > maxG) maxG = g01;
      if (g11 < minG) minG = g11;
      else if (g11 > maxG) maxG = g11;

      let minB = b00;
      let maxB = b00;
      if (b10 < minB) minB = b10;
      else if (b10 > maxB) maxB = b10;
      if (b01 < minB) minB = b01;
      else if (b01 > maxB) maxB = b01;
      if (b11 < minB) minB = b11;
      else if (b11 > maxB) maxB = b11;

      let contrast = maxR - minR;
      const dg = maxG - minG;
      if (dg > contrast) contrast = dg;
      const db = maxB - minB;
      if (db > contrast) contrast = db;
      intraContrast[idx] = contrast;
    }
  }

  return { workWidth, workHeight, scaleX, scaleY, rBuf, gBuf, bBuf, intraContrast };
}

function computeEdgeMapFromRgba(
  width: number,
  height: number,
  rgba: Uint8Array,
  edgeThreshold: number,
): Uint8Array {
  const count = width * height;
  const edgeStrength = new Uint8Array(count);
  const lastX = width - 1;
  const lastY = height - 1;
  const rowByteStride = width << 2;

  for (let y = 0; y < lastY; y += 1) {
    const row = y * width;
    let off = y * rowByteStride;
    for (let x = 0; x < lastX; x += 1) {
      const r = rgba[off]!;
      const g = rgba[off + 1]!;
      const b = rgba[off + 2]!;

      const rr = rgba[off + 4]!;
      const rg = rgba[off + 5]!;
      const rb = rgba[off + 6]!;
      let maxDiff = r >= rr ? r - rr : rr - r;
      let d = g >= rg ? g - rg : rg - g;
      if (d > maxDiff) maxDiff = d;
      d = b >= rb ? b - rb : rb - b;
      if (d > maxDiff) maxDiff = d;

      const downOff = off + rowByteStride;
      const drVal = rgba[downOff]!;
      const dgVal = rgba[downOff + 1]!;
      const dbVal = rgba[downOff + 2]!;
      d = r >= drVal ? r - drVal : drVal - r;
      if (d > maxDiff) maxDiff = d;
      d = g >= dgVal ? g - dgVal : dgVal - g;
      if (d > maxDiff) maxDiff = d;
      d = b >= dbVal ? b - dbVal : dbVal - b;
      if (d > maxDiff) maxDiff = d;

      if (maxDiff >= edgeThreshold) {
        edgeStrength[row + x] = maxDiff;
      }
      off += 4;
    }

    // Rightmost column: only downward neighbor exists.
    const r = rgba[off]!;
    const g = rgba[off + 1]!;
    const b = rgba[off + 2]!;
    const downOff = off + rowByteStride;
    const drVal = rgba[downOff]!;
    const dgVal = rgba[downOff + 1]!;
    const dbVal = rgba[downOff + 2]!;
    let maxDiff = r >= drVal ? r - drVal : drVal - r;
    let d = g >= dgVal ? g - dgVal : dgVal - g;
    if (d > maxDiff) maxDiff = d;
    d = b >= dbVal ? b - dbVal : dbVal - b;
    if (d > maxDiff) maxDiff = d;
    if (maxDiff >= edgeThreshold) {
      edgeStrength[row + lastX] = maxDiff;
    }
  }

  // Bottom row: only rightward neighbor exists.
  const bottomRow = lastY * width;
  let off = lastY * rowByteStride;
  for (let x = 0; x < lastX; x += 1) {
    const r = rgba[off]!;
    const g = rgba[off + 1]!;
    const b = rgba[off + 2]!;
    const rr = rgba[off + 4]!;
    const rg = rgba[off + 5]!;
    const rb = rgba[off + 6]!;
    let maxDiff = r >= rr ? r - rr : rr - r;
    let d = g >= rg ? g - rg : rg - g;
    if (d > maxDiff) maxDiff = d;
    d = b >= rb ? b - rb : rb - b;
    if (d > maxDiff) maxDiff = d;
    if (maxDiff >= edgeThreshold) {
      edgeStrength[bottomRow + x] = maxDiff;
    }
    off += 4;
  }

  return edgeStrength;
}

/**
 * Computes color-aware edge strength (Chebyshev RGB neighbor diff + intra-cell contrast).
 */
function computeEdgeMap(
  workWidth: number,
  workHeight: number,
  rBuf: Uint8Array,
  gBuf: Uint8Array,
  bBuf: Uint8Array,
  intraContrast: Uint8Array,
  edgeThreshold: number,
): Uint8Array {
  const count = workWidth * workHeight;
  const edgeStrength = new Uint8Array(count);
  const lastX = workWidth - 1;
  const lastY = workHeight - 1;

  for (let y = 0; y < lastY; y += 1) {
    const row = y * workWidth;
    const nextRow = row + workWidth;

    for (let x = 0; x < lastX; x += 1) {
      const idx = row + x;
      const r = rBuf[idx]!;
      const g = gBuf[idx]!;
      const b = bBuf[idx]!;
      let maxDiff = intraContrast[idx]!;

      const right = idx + 1;
      const rr = rBuf[right]!;
      const rg = gBuf[right]!;
      const rb = bBuf[right]!;
      let d = r >= rr ? r - rr : rr - r;
      if (d > maxDiff) maxDiff = d;
      d = g >= rg ? g - rg : rg - g;
      if (d > maxDiff) maxDiff = d;
      d = b >= rb ? b - rb : rb - b;
      if (d > maxDiff) maxDiff = d;

      const down = nextRow + x;
      const drVal = rBuf[down]!;
      const dgVal = gBuf[down]!;
      const dbVal = bBuf[down]!;
      d = r >= drVal ? r - drVal : drVal - r;
      if (d > maxDiff) maxDiff = d;
      d = g >= dgVal ? g - dgVal : dgVal - g;
      if (d > maxDiff) maxDiff = d;
      d = b >= dbVal ? b - dbVal : dbVal - b;
      if (d > maxDiff) maxDiff = d;

      if (maxDiff >= edgeThreshold) {
        edgeStrength[idx] = maxDiff;
      }
    }

    // Rightmost column
    const idx = row + lastX;
    const r = rBuf[idx]!;
    const g = gBuf[idx]!;
    const b = bBuf[idx]!;
    let maxDiff = intraContrast[idx]!;
    const down = nextRow + lastX;
    const drVal = rBuf[down]!;
    const dgVal = gBuf[down]!;
    const dbVal = bBuf[down]!;
    let d = r >= drVal ? r - drVal : drVal - r;
    if (d > maxDiff) maxDiff = d;
    d = g >= dgVal ? g - dgVal : dgVal - g;
    if (d > maxDiff) maxDiff = d;
    d = b >= dbVal ? b - dbVal : dbVal - b;
    if (d > maxDiff) maxDiff = d;
    if (maxDiff >= edgeThreshold) {
      edgeStrength[idx] = maxDiff;
    }
  }

  // Bottom row
  const bottomRow = lastY * workWidth;
  for (let x = 0; x < lastX; x += 1) {
    const idx = bottomRow + x;
    const r = rBuf[idx]!;
    const g = gBuf[idx]!;
    const b = bBuf[idx]!;
    let maxDiff = intraContrast[idx]!;
    const right = idx + 1;
    const rr = rBuf[right]!;
    const rg = gBuf[right]!;
    const rb = bBuf[right]!;
    let d = r >= rr ? r - rr : rr - r;
    if (d > maxDiff) maxDiff = d;
    d = g >= rg ? g - rg : rg - g;
    if (d > maxDiff) maxDiff = d;
    d = b >= rb ? b - rb : rb - b;
    if (d > maxDiff) maxDiff = d;
    if (maxDiff >= edgeThreshold) {
      edgeStrength[idx] = maxDiff;
    }
  }
  const cornerIdx = bottomRow + lastX;
  const cornerDiff = intraContrast[cornerIdx]!;
  if (cornerDiff >= edgeThreshold) {
    edgeStrength[cornerIdx] = cornerDiff;
  }

  return edgeStrength;
}

/**
 * Extracts 8-connected components from the thresholded edge map using an iterative
 * flat-array BFS so deep components never risk stack overflow.
 */
function extractEdgeComponents(
  workWidth: number,
  workHeight: number,
  edgeStrength: Uint8Array,
): RawComponent[] {
  const count = workWidth * workHeight;
  const visited = new Uint8Array(count);
  // maxWorkingDimension is clamped to [64, 2048], so x and y fit in 12 bits each.
  // Packing (y << 12) | x eliminates all modulo/division from BFS and border scans.
  const queue = new Int32Array(count);
  const components: RawComponent[] = [];
  const lastX = workWidth - 1;
  const lastY = workHeight - 1;

  for (let startY = 0; startY < workHeight; startY += 1) {
    const startRow = startY * workWidth;
    for (let startX = 0; startX < workWidth; startX += 1) {
      const startIdx = startRow + startX;
      const startStrength = edgeStrength[startIdx]!;
      if (startStrength === 0 || visited[startIdx] !== 0) continue;

      let qHead = 0;
      let qTail = 1;
      visited[startIdx] = 1;
      queue[0] = (startY << 12) | startX;

      let minX = startX;
      let maxX = startX;
      let minY = startY;
      let maxY = startY;
      let edgeStrengthSum = startStrength;

      while (qHead < qTail) {
        const packed = queue[qHead]!;
        qHead += 1;

        const x = packed & 0xfff;
        const y = packed >> 12;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;

        const yStart = y > 0 ? y - 1 : 0;
        const yEnd = y < lastY ? y + 1 : lastY;
        const xStart = x > 0 ? x - 1 : 0;
        const xEnd = x < lastX ? x + 1 : lastX;

        for (let ny = yStart; ny <= yEnd; ny += 1) {
          const nRow = ny * workWidth;
          const packedY = ny << 12;
          for (let nx = xStart; nx <= xEnd; nx += 1) {
            const nIdx = nRow + nx;
            const nStrength = edgeStrength[nIdx]!;
            if (nStrength !== 0 && visited[nIdx] === 0) {
              visited[nIdx] = 1;
              edgeStrengthSum += nStrength;
              queue[qTail] = packedY | nx;
              qTail += 1;
            }
          }
        }
      }

      const pixelCount = qTail;
      // Skip single-pixel isolated specks early.
      if (pixelCount < 2) continue;

      const compW = maxX - minX + 1;
      const compH = maxY - minY + 1;
      const borderMargin = compW >= 12 && compH >= 12 ? 2 : 1;
      const topLimit = minY + borderMargin;
      const bottomLimit = maxY - borderMargin;
      const leftLimit = minX + borderMargin;
      const rightLimit = maxX - borderMargin;

      let borderPixelCount = 0;
      let topEdgeCount = 0;
      let bottomEdgeCount = 0;
      let leftEdgeCount = 0;
      let rightEdgeCount = 0;
      let interiorPixelCount = 0;

      for (let i = 0; i < pixelCount; i += 1) {
        const packed = queue[i]!;
        const x = packed & 0xfff;
        const y = packed >> 12;

        const nearTop = y <= topLimit;
        const nearBottom = y >= bottomLimit;
        const nearLeft = x <= leftLimit;
        const nearRight = x >= rightLimit;

        if (nearTop) topEdgeCount += 1;
        if (nearBottom) bottomEdgeCount += 1;
        if (nearLeft) leftEdgeCount += 1;
        if (nearRight) rightEdgeCount += 1;

        if (nearTop || nearBottom || nearLeft || nearRight) {
          borderPixelCount += 1;
        } else {
          interiorPixelCount += 1;
        }
      }

      components.push({
        minX,
        minY,
        maxX,
        maxY,
        pixelCount,
        edgeStrengthSum,
        borderPixelCount,
        topEdgeCount,
        bottomEdgeCount,
        leftEdgeCount,
        rightEdgeCount,
        interiorPixelCount,
      });
    }
  }

  return components;
}

/**
 * Merges horizontally-adjacent glyph-like components into unified horizontal text lines.
 * Returns both the detected lines and the set of raw component indices consumed by them.
 */
function clusterGlyphsIntoTextLines(
  glyphs: readonly GlyphBox[],
  bitmapWidth: number,
  bitmapHeight: number,
  minTargetWidth: number,
  minTargetHeight: number,
  maxLineHeight: number,
): { readonly lines: ScreenTargetBox[]; readonly consumedCompIndices: Set<number> } {
  const consumedCompIndices = new Set<number>();
  if (glyphs.length < 2) return { lines: [], consumedCompIndices };

  const sorted = glyphs.toSorted((a, b) => a.y - b.y || a.x - b.x);
  const visited = new Uint8Array(sorted.length);
  const results: ScreenTargetBox[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    if (visited[i] === 1) continue;
    const seed = sorted[i]!;
    visited[i] = 1;

    // Collect candidates on the same horizontal baseline band, then sort left-to-right
    // to split into distinct runs separated by wide horizontal gaps (e.g., columns).
    const bandMembers: number[] = [i];
    const seedMidY = seed.y + seed.height * 0.5;

    for (let j = i + 1; j < sorted.length; j += 1) {
      if (visited[j] === 1) continue;
      const cand = sorted[j]!;
      if (cand.y > seed.y + seed.height * 1.5) break;
      const candMidY = cand.y + cand.height * 0.5;
      const maxH = Math.max(seed.height, cand.height);
      const minH = Math.min(seed.height, cand.height);
      const overlap =
        Math.min(seed.y + seed.height, cand.y + cand.height) - Math.max(seed.y, cand.y);
      if (
        minH >= maxH * 0.45 &&
        (overlap >= minH * 0.4 || Math.abs(candMidY - seedMidY) <= maxH * 0.55)
      ) {
        bandMembers.push(j);
      }
    }

    bandMembers.sort((aIdx, bIdx) => sorted[aIdx]!.x - sorted[bIdx]!.x);

    // Partition band into horizontally contiguous text-line runs.
    let runStart = 0;
    while (runStart < bandMembers.length) {
      const firstIdx = bandMembers[runStart]!;
      const first = sorted[firstIdx]!;
      let minX = first.x;
      let minY = first.y;
      let maxX = first.x + first.width;
      let maxY = first.y + first.height;
      let sumH = first.height;
      let strengthSum = first.strength;
      let countInRun = 1;
      const runMembers: number[] = [firstIdx];

      let cursor = runStart + 1;
      while (cursor < bandMembers.length) {
        const nextIdx = bandMembers[cursor]!;
        const next = sorted[nextIdx]!;
        const avgH = sumH / countInRun;
        const maxGap = Math.max(12, Math.min(48, avgH * 2));
        const horizontalGap = next.x - maxX;
        if (horizontalGap > maxGap) break;

        if (next.x < minX) minX = next.x;
        if (next.y < minY) minY = next.y;
        if (next.x + next.width > maxX) maxX = next.x + next.width;
        if (next.y + next.height > maxY) maxY = next.y + next.height;
        sumH += next.height;
        strengthSum += next.strength;
        countInRun += 1;
        runMembers.push(nextIdx);
        cursor += 1;
      }

      if (countInRun >= 2) {
        const x = Math.max(0, Math.floor(minX));
        const y = Math.max(0, Math.floor(minY));
        const x1 = Math.min(bitmapWidth, Math.ceil(maxX));
        const y1 = Math.min(bitmapHeight, Math.ceil(maxY));
        const width = x1 - x;
        const height = y1 - y;

        if (
          width >= Math.max(minTargetWidth, height * 1.4) &&
          height >= minTargetHeight &&
          height <= maxLineHeight
        ) {
          for (const idx of runMembers) {
            visited[idx] = 1;
            consumedCompIndices.add(sorted[idx]!.compIndex);
          }
          const avgStrength = clamp01(strengthSum / countInRun / 160);
          const countBoost = clamp01(countInRun / 8);
          const confidence = Number(
            clamp01(0.45 + avgStrength * 0.35 + countBoost * 0.2).toFixed(4),
          );
          results.push({
            x,
            y,
            width,
            height,
            kind: "text-line",
            confidence,
          });
        }
      }

      runStart = cursor;
    }
  }

  return { lines: results, consumedCompIndices };
}

function kindSpecificityRank(kind: ScreenTargetKind): number {
  switch (kind) {
    case "control":
      return 2;
    case "text-line":
      return 2;
    case "panel":
      return 1;
  }
}

function clampFiniteInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const candidate = value !== undefined && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(min, Math.min(max, candidate));
}

/**
 * Detects ranked UI target bounding boxes (`panel`, `control`, `text-line`) from a raw
 * RGBA screen bitmap using pure-TS edge-contrast connected components and horizontal
 * glyph-line clustering. Requires zero OS accessibility permissions.
 */
export function detectScreenTargets(
  bitmap: ScreenRgbaBitmap,
  options?: DetectScreenTargetsOptions,
): ScreenTargetBox[] {
  validateBitmap(bitmap);

  const maxWorkingDimension = clampFiniteInt(
    options?.maxWorkingDimension,
    DEFAULT_MAX_WORKING_DIMENSION,
    64,
    2048,
  );
  const edgeThreshold = clampFiniteInt(options?.edgeThreshold, DEFAULT_EDGE_THRESHOLD, 1, 255);
  const maxTargets = clampFiniteInt(options?.maxTargets, DEFAULT_MAX_TARGETS, 1, 1024);
  const minTargetWidth = clampFiniteInt(options?.minTargetWidth, 12, 4, MAX_BITMAP_DIMENSION);
  const minTargetHeight = clampFiniteInt(options?.minTargetHeight, 8, 4, MAX_BITMAP_DIMENSION);

  const maxDim = Math.max(bitmap.width, bitmap.height);
  let workWidth: number;
  let workHeight: number;
  let scaleX: number;
  let scaleY: number;
  let edgeStrength: Uint8Array;
  if (maxDim <= maxWorkingDimension) {
    workWidth = bitmap.width;
    workHeight = bitmap.height;
    scaleX = 1;
    scaleY = 1;
    edgeStrength = computeEdgeMapFromRgba(workWidth, workHeight, bitmap.rgba, edgeThreshold);
  } else {
    const grid = buildWorkingGrid(bitmap, maxWorkingDimension);
    workWidth = grid.workWidth;
    workHeight = grid.workHeight;
    scaleX = grid.scaleX;
    scaleY = grid.scaleY;
    edgeStrength = computeEdgeMap(
      workWidth,
      workHeight,
      grid.rBuf,
      grid.gBuf,
      grid.bBuf,
      grid.intraContrast,
      edgeThreshold,
    );
  }
  const rawComponents = extractEdgeComponents(workWidth, workHeight, edgeStrength);

  const bitmapArea = bitmap.width * bitmap.height;
  const dpiScale = Math.max(1, Math.max(bitmap.width, bitmap.height) / 1920);
  const panelMinArea = Math.max(8_000, Math.floor(bitmapArea * 0.035));
  const panelMinWidth = Math.max(110, Math.floor(110 * dpiScale));
  const panelMinHeight = Math.max(75, Math.floor(75 * dpiScale));
  const maxGlyphHeight = Math.round(28 * dpiScale);
  const maxControlHeight = Math.round(180 * dpiScale);

  const candidates: ScreenTargetBox[] = [];
  const glyphCandidates: GlyphBox[] = [];

  // Pass 1: collect compact glyph candidates and cluster horizontal text lines first
  // so constituent glyph chunks are not redundantly emitted as standalone controls.
  for (let compIndex = 0; compIndex < rawComponents.length; compIndex += 1) {
    const comp = rawComponents[compIndex]!;
    const srcX = Math.max(0, Math.floor(comp.minX * scaleX));
    const srcY = Math.max(0, Math.floor(comp.minY * scaleY));
    const srcX1 = Math.min(bitmap.width, Math.ceil((comp.maxX + 1) * scaleX));
    const srcY1 = Math.min(bitmap.height, Math.ceil((comp.maxY + 1) * scaleY));
    const srcW = srcX1 - srcX;
    const srcH = srcY1 - srcY;
    if (srcW <= 0 || srcH <= 0) continue;

    const isGlyphSized =
      srcH >= Math.max(5, minTargetHeight - 2) &&
      srcH <= maxGlyphHeight &&
      srcW >= 2 &&
      srcW <= Math.max(Math.round(28 * dpiScale), srcH * 2.4);
    if (isGlyphSized) {
      glyphCandidates.push({
        compIndex,
        x: srcX,
        y: srcY,
        width: srcW,
        height: srcH,
        strength: comp.edgeStrengthSum / comp.pixelCount,
      });
    }
  }

  const { lines: textLines, consumedCompIndices } = clusterGlyphsIntoTextLines(
    glyphCandidates,
    bitmap.width,
    bitmap.height,
    minTargetWidth,
    minTargetHeight,
    Math.round(64 * dpiScale),
  );
  for (const line of textLines) {
    candidates.push(line);
  }

  // Pass 2: classify structural components (panels, controls, single-span text lines).
  for (let compIndex = 0; compIndex < rawComponents.length; compIndex += 1) {
    if (consumedCompIndices.has(compIndex)) continue;
    const comp = rawComponents[compIndex]!;
    if (comp.pixelCount < 4) continue;

    const workBoxW = comp.maxX - comp.minX + 1;
    const workBoxH = comp.maxY - comp.minY + 1;
    const srcX = Math.max(0, Math.floor(comp.minX * scaleX));
    const srcY = Math.max(0, Math.floor(comp.minY * scaleY));
    const srcX1 = Math.min(bitmap.width, Math.ceil((comp.maxX + 1) * scaleX));
    const srcY1 = Math.min(bitmap.height, Math.ceil((comp.maxY + 1) * scaleY));
    const srcW = srcX1 - srcX;
    const srcH = srcY1 - srcY;
    if (srcW < minTargetWidth || srcH < minTargetHeight) continue;

    const srcArea = srcW * srcH;
    // Ignore degenerate full-screen outer-border wrap (> 98% of frame).
    if (srcArea > bitmapArea * 0.98) continue;

    const avgEdge = comp.edgeStrengthSum / comp.pixelCount;
    const workPerimeter = Math.max(1, 2 * (workBoxW + workBoxH));
    const borderCoverage = clamp01(comp.borderPixelCount / workPerimeter);
    const sideSupport =
      (comp.topEdgeCount >= Math.max(2, workBoxW * 0.45) ? 1 : 0) +
      (comp.bottomEdgeCount >= Math.max(2, workBoxW * 0.45) ? 1 : 0) +
      (comp.leftEdgeCount >= Math.max(2, workBoxH * 0.45) ? 1 : 0) +
      (comp.rightEdgeCount >= Math.max(2, workBoxH * 0.45) ? 1 : 0);
    const interiorRatio = comp.interiorPixelCount / comp.pixelCount;
    const aspectRatio = srcW / srcH;

    let kind: ScreenTargetKind | null = null;
    let confidence = 0;

    // 1. Single-component horizontal text line (dense internal strokes or very thin wide line).
    if (
      srcH <= Math.round(40 * dpiScale) &&
      aspectRatio >= 2.2 &&
      (interiorRatio >= 0.14 ||
        (srcH <= Math.round(16 * dpiScale) && aspectRatio >= 5 && sideSupport <= 3))
    ) {
      kind = "text-line";
      confidence = clamp01(0.45 + clamp01(avgEdge / 160) * 0.3 + clamp01(interiorRatio * 2) * 0.2);
    } else if (
      // 2. Rectangular panel container (large relative area + strong perimeter support).
      srcW >= panelMinWidth &&
      srcH >= panelMinHeight &&
      srcArea >= panelMinArea &&
      sideSupport >= 3 &&
      borderCoverage >= 0.35
    ) {
      kind = "panel";
      confidence = clamp01(
        0.4 + clamp01(avgEdge / 160) * 0.25 + borderCoverage * 0.25 + (sideSupport / 4) * 0.1,
      );
    } else if (
      // 3. Interactive control (button, input, toggle, chip, icon) with clean bounds.
      sideSupport >= 3 &&
      borderCoverage >= 0.4 &&
      srcH <= maxControlHeight &&
      aspectRatio <= 18 &&
      aspectRatio >= 0.25
    ) {
      kind = "control";
      confidence = clamp01(
        0.45 + clamp01(avgEdge / 160) * 0.25 + borderCoverage * 0.2 + (sideSupport / 4) * 0.1,
      );
    } else if (
      // Compact non-rectangular filled icon/badge control.
      srcW >= minTargetWidth &&
      srcH >= minTargetHeight &&
      srcW <= Math.round(120 * dpiScale) &&
      srcH <= Math.round(96 * dpiScale) &&
      borderCoverage >= 0.3
    ) {
      kind = "control";
      confidence = clamp01(0.35 + clamp01(avgEdge / 180) * 0.3 + borderCoverage * 0.25);
    }

    if (kind !== null) {
      candidates.push({
        x: srcX,
        y: srcY,
        width: srcW,
        height: srcH,
        kind,
        confidence: Number(Math.max(0.05, confidence).toFixed(4)),
      });
    }
  }

  // Deduplicate near-identical boxes of the same kind (e.g. concentric thick borders).
  const sortedCandidates = candidates.toSorted(
    (a, b) =>
      b.confidence - a.confidence ||
      kindSpecificityRank(b.kind) - kindSpecificityRank(a.kind) ||
      a.width * a.height - b.width * b.height ||
      a.y - b.y ||
      a.x - b.x,
  );

  const deduped: ScreenTargetBox[] = [];
  const keptByKind: Record<
    ScreenTargetKind,
    Array<{
      readonly x: number;
      readonly y: number;
      readonly x1: number;
      readonly y1: number;
      readonly area: number;
    }>
  > = {
    panel: [],
    control: [],
    "text-line": [],
  };
  for (const candidate of sortedCandidates) {
    const kept = keptByKind[candidate.kind];
    const candX = candidate.x;
    const candY = candidate.y;
    const candX1 = candX + candidate.width;
    const candY1 = candY + candidate.height;
    const candArea = candidate.width * candidate.height;
    let duplicate = false;
    for (let i = 0; i < kept.length; i += 1) {
      const existing = kept[i]!;
      if (
        candX >= existing.x1 ||
        existing.x >= candX1 ||
        candY >= existing.y1 ||
        existing.y >= candY1
      ) {
        continue;
      }
      // IoU <= min(A, B) / max(A, B), so disparate areas can never reach 0.82.
      if (candArea < existing.area * 0.81 || existing.area < candArea * 0.81) {
        continue;
      }
      const interX0 = candX > existing.x ? candX : existing.x;
      const interY0 = candY > existing.y ? candY : existing.y;
      const interX1 = candX1 < existing.x1 ? candX1 : existing.x1;
      const interY1 = candY1 < existing.y1 ? candY1 : existing.y1;
      const interArea = (interX1 - interX0) * (interY1 - interY0);
      const unionArea = candArea + existing.area - interArea;
      if (unionArea > 0 && interArea / unionArea >= 0.82) {
        duplicate = true;
        break;
      }
    }
    if (duplicate) continue;
    deduped.push(candidate);
    kept.push({ x: candX, y: candY, x1: candX1, y1: candY1, area: candArea });
    if (deduped.length >= maxTargets) break;
  }

  return deduped;
}

/**
 * Hit-tests a point `(x, y)` against detected targets, preferring the tightest enclosing
 * foreground target (`control` or `text-line`) over a large enclosing background `panel`.
 */
export function findBestScreenTargetAtPoint(
  targets: readonly ScreenTargetBox[],
  x: number,
  y: number,
): ScreenTargetBox | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;

  let best: ScreenTargetBox | null = null;
  let bestRank = -1;
  let bestArea = Number.POSITIVE_INFINITY;

  for (const target of targets) {
    if (target.width <= 0 || target.height <= 0) continue;
    if (
      x < target.x ||
      x >= target.x + target.width ||
      y < target.y ||
      y >= target.y + target.height
    ) {
      continue;
    }

    const rank = kindSpecificityRank(target.kind);
    const area = target.width * target.height;

    if (
      best === null ||
      rank > bestRank ||
      (rank === bestRank && area < bestArea) ||
      (rank === bestRank && area === bestArea && target.confidence > best.confidence) ||
      (rank === bestRank &&
        area === bestArea &&
        target.confidence === best.confidence &&
        (target.y < best.y || (target.y === best.y && target.x < best.x)))
    ) {
      best = target;
      bestRank = rank;
      bestArea = area;
    }
  }

  return best;
}

/**
 * Produces an isolated redacted copy of `bitmap` with every pixel inside each clamped
 * cover rectangle permanently overwritten with `fillColor` (default opaque black `[0, 0, 0, 255]`).
 * Never mutates the input bitmap buffer.
 */
export function applyCoverRedaction(
  bitmap: ScreenRgbaBitmap,
  rects: readonly ScreenRect[],
  fillColor: RgbaColor = DEFAULT_REDACTION_COLOR,
): ScreenRgbaBitmap {
  validateBitmap(bitmap);
  const [fillR, fillG, fillB, fillA] = validateFillColor(fillColor);

  const outputRgba = new Uint8Array(bitmap.rgba);
  const { width, height } = bitmap;
  // Pack the RGBA tuple in native endianness so each row fill executes as a
  // single 32-bit TypedArray.fill with zero intermediate row buffer allocation.
  const fillSample = new Uint8Array([fillR, fillG, fillB, fillA]);
  const fillPixel32 = new Uint32Array(fillSample.buffer)[0]!;
  const output32 = new Uint32Array(outputRgba.buffer, outputRgba.byteOffset, width * height);

  for (const rect of rects) {
    if (
      !Number.isFinite(rect.x) ||
      !Number.isFinite(rect.y) ||
      !Number.isFinite(rect.width) ||
      !Number.isFinite(rect.height)
    ) {
      throw new RangeError(
        "Redaction rectangle coordinates and dimensions must be finite numbers.",
      );
    }
    if (rect.width <= 0 || rect.height <= 0) continue;

    // Conservative outward rounding ensures sub-pixel coordinates never leak edge pixels.
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(width, Math.ceil(rect.x + rect.width));
    const y1 = Math.min(height, Math.ceil(rect.y + rect.height));
    if (x0 >= x1 || y0 >= y1) continue;

    for (let y = y0; y < y1; y += 1) {
      const rowStart = y * width;
      output32.fill(fillPixel32, rowStart + x0, rowStart + x1);
    }
  }

  return {
    width,
    height,
    rgba: outputRgba,
  };
}
