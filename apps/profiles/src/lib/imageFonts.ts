// Fonts for the share images. next/og ships only Geist Regular; the poster sets its number
// and sentence in Instrument Serif and the receipt is monospaced, so those load from Google
// Fonts as TTF (the format next/og reads) and stay cached for the isolate's lifetime. A
// failed load falls back to the default font rather than failing the image.

import { discardResponseBody, readBoundedArrayBuffer, readBoundedText } from "./httpResponseBounds";

const FONT_FETCH_TIMEOUT_MS = 5_000;
const MAX_FONT_CSS_BYTES = 128 * 1024;
const MAX_FONT_TTF_BYTES = 4 * 1024 * 1024;
const MAX_FONT_CACHE_ENTRIES = 32;

export type ImageFont = {
  name: string;
  data: ArrayBuffer;
  weight: 300 | 400 | 500 | 600 | 700;
  style: "normal";
};

type FontRequest = { family: string; weights: readonly ImageFont["weight"][] };

const cache = new Map<string, Promise<ImageFont[]>>();

/** `font-weight: 400; … src: url(…ttf)` pairs out of a Google Fonts css2 stylesheet. */
export function parseFontFaces(css: string): { weight: number; url: string }[] {
  const faces: { weight: number; url: string }[] = [];
  for (const block of css.split("@font-face").slice(1)) {
    const weight = /font-weight:\s*(\d+)/u.exec(block)?.[1];
    const url = /src:\s*url\((https:\/\/fonts\.gstatic\.com\/[^)]+\.ttf)\)/u.exec(block)?.[1];
    if (weight && url) faces.push({ weight: Number(weight), url });
  }
  return faces;
}

/** An HTTP error page is not a font: throw so the caller falls back instead of caching it. */
async function fetchOk(url: string): Promise<Response> {
  const response = await fetch(url, { signal: AbortSignal.timeout(FONT_FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    await discardResponseBody(response);
    throw new Error(`Font request failed with HTTP ${response.status}`);
  }
  return response;
}

async function load({ family, weights }: FontRequest): Promise<ImageFont[]> {
  const query = `${family.replaceAll(" ", "+")}:wght@${weights.join(";")}`;
  const wantedWeights = new Set<number>(weights);
  // No browser user agent: css2 then answers with TTF sources.
  const css = await readBoundedText(
    await fetchOk(`https://fonts.googleapis.com/css2?family=${query}`),
    MAX_FONT_CSS_BYTES,
  );
  return Promise.all(
    parseFontFaces(css)
      .filter((face) => wantedWeights.has(face.weight))
      .map(async (face) => ({
        name: family,
        data: await readBoundedArrayBuffer(await fetchOk(face.url), MAX_FONT_TTF_BYTES),
        weight: face.weight as ImageFont["weight"],
        style: "normal" as const,
      })),
  );
}

export async function imageFonts(requests: readonly FontRequest[]): Promise<ImageFont[]> {
  const loaded = await Promise.all(
    requests.map((request) => {
      const key = `${request.family}:${request.weights.join(",")}`;
      let pending = cache.get(key);
      if (!pending) {
        const entry = load(request).catch(() => {
          if (cache.get(key) === entry) cache.delete(key);
          return [];
        });
        pending = entry;
        while (cache.size >= MAX_FONT_CACHE_ENTRIES) {
          cache.delete(cache.keys().next().value!);
        }
        cache.set(key, pending);
      }
      return pending;
    }),
  );
  return loaded.flat();
}
