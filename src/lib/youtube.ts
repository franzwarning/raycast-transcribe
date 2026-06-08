/**
 * YouTube helpers — parsing IDs and reading metadata (duration/title) without
 * requiring the YouTube Data API. Duration is scraped from the public watch page,
 * which is needed so we can chunk very long videos by time.
 */

const DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/** Extracts the 11-character video ID from any common YouTube URL form. */
export function parseYouTubeId(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;

  // Bare 11-char ID
  if (/^[a-zA-Z0-9_-]{11}$/.test(raw)) return raw;

  let url: URL;
  try {
    url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  } catch {
    return null;
  }

  const host = url.hostname.replace(/^www\.|^m\./, "");

  // youtu.be/<id>
  if (host === "youtu.be") {
    const id = url.pathname.split("/").filter(Boolean)[0];
    return isId(id) ? id : null;
  }

  if (host.endsWith("youtube.com") || host.endsWith("youtube-nocookie.com")) {
    // watch?v=<id>
    const v = url.searchParams.get("v");
    if (isId(v)) return v as string;

    // /shorts/<id>, /embed/<id>, /live/<id>, /v/<id>
    const parts = url.pathname.split("/").filter(Boolean);
    const idx = parts.findIndex((p) => ["shorts", "embed", "live", "v"].includes(p));
    if (idx >= 0 && isId(parts[idx + 1])) return parts[idx + 1];
  }

  return null;
}

function isId(s: string | null | undefined): s is string {
  return !!s && /^[a-zA-Z0-9_-]{11}$/.test(s);
}

/** Canonical watch URL — the form Gemini's file_uri accepts most reliably. */
export function watchUrl(id: string): string {
  return `https://www.youtube.com/watch?v=${id}`;
}

export interface VideoMeta {
  id: string;
  title: string | null;
  /** Duration in seconds, or null if it could not be determined. */
  durationSeconds: number | null;
  isLive: boolean;
}

/** Fetches duration + title by scraping the public watch page. No API key needed. */
export async function fetchVideoMeta(id: string, signal?: AbortSignal): Promise<VideoMeta> {
  const meta: VideoMeta = { id, title: null, durationSeconds: null, isLive: false };

  try {
    const res = await fetch(watchUrl(id), {
      headers: {
        "User-Agent": DESKTOP_UA,
        "Accept-Language": "en-US,en;q=0.9",
        // Skips the EU consent interstitial so the player JSON is present.
        Cookie: "CONSENT=YES+1; SOCS=CAI",
      },
      signal,
    });
    const html = await res.text();

    const durMatch = html.match(/"lengthSeconds":"(\d+)"/);
    if (durMatch) meta.durationSeconds = parseInt(durMatch[1], 10) || null;

    const titleMatch =
      html.match(/<meta\s+name="title"\s+content="([^"]*)"/i) ||
      html.match(/<meta\s+property="og:title"\s+content="([^"]*)"/i);
    if (titleMatch) meta.title = decodeHtml(titleMatch[1]);

    if (/"isLiveContent":true/.test(html) && !durMatch) meta.isLive = true;
  } catch {
    // Network/parse failure — caller falls back to a single-shot transcription.
  }

  return meta;
}

function decodeHtml(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\\u0026/g, "&");
}
