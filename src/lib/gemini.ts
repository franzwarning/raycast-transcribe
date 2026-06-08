/**
 * Minimal Gemini REST client for transcribing a YouTube video (or a time slice
 * of one) directly from its URL — Gemini ingests the YouTube URL natively, so
 * nothing is downloaded locally.
 */

const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

export interface TranscribeSegmentParams {
  apiKey: string;
  model: string;
  fileUri: string;
  prompt: string;
  /** Inclusive start of the clip in seconds (omit for the whole video). */
  startSeconds?: number;
  /** Exclusive end of the clip in seconds. */
  endSeconds?: number;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

export class GeminiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "GeminiError";
  }
}

interface GeminiPart {
  text?: string;
}
interface GeminiResponse {
  candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  error?: { message?: string; status?: string; code?: number };
}

/** Transcribes one segment, with retry/backoff on transient failures. */
export async function transcribeSegment(params: TranscribeSegmentParams): Promise<string> {
  const { apiKey, model, fileUri, prompt, startSeconds, endSeconds, maxOutputTokens = 65536, signal } = params;

  const filePart: Record<string, unknown> = { file_data: { file_uri: fileUri } };
  if (startSeconds !== undefined || endSeconds !== undefined) {
    const videoMetadata: Record<string, string> = {};
    if (startSeconds !== undefined) videoMetadata.startOffset = `${Math.max(0, Math.floor(startSeconds))}s`;
    if (endSeconds !== undefined) videoMetadata.endOffset = `${Math.ceil(endSeconds)}s`;
    filePart.video_metadata = videoMetadata;
  }

  const body = {
    contents: [{ parts: [filePart, { text: prompt }] }],
    generationConfig: {
      temperature: 0,
      maxOutputTokens,
      // Low media resolution: ~100 vs ~300 tokens/sec of video. Frames barely
      // matter for transcription, and this lets longer slices fit the context.
      mediaResolution: "MEDIA_RESOLUTION_LOW",
    },
  };

  const url = `${API_BASE}/${encodeURIComponent(model)}:generateContent`;

  const maxAttempts = 4;
  let lastErr: GeminiError | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await once(url, apiKey, body, signal);
    } catch (err) {
      const e = err instanceof GeminiError ? err : new GeminiError(String(err));
      lastErr = e;
      if (!e.retryable || attempt === maxAttempts) throw e;
      await sleep(800 * 2 ** (attempt - 1), signal); // 0.8s, 1.6s, 3.2s
    }
  }
  throw lastErr ?? new GeminiError("Unknown transcription error");
}

async function once(
  url: string,
  apiKey: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw new GeminiError("Cancelled");
    throw new GeminiError(`Network error: ${String(err)}`, undefined, true);
  }

  const text = await res.text();
  let json: GeminiResponse = {};
  try {
    json = text ? (JSON.parse(text) as GeminiResponse) : {};
  } catch {
    // non-JSON body
  }

  if (!res.ok) {
    const msg = json.error?.message || text || res.statusText;
    const retryable = res.status === 429 || res.status >= 500;
    throw new GeminiError(`${res.status} ${msg}`, res.status, retryable);
  }

  if (json.promptFeedback?.blockReason) {
    throw new GeminiError(`Blocked by safety filter: ${json.promptFeedback.blockReason}`);
  }

  const candidate = json.candidates?.[0];
  const out = (candidate?.content?.parts || [])
    .map((p) => p.text || "")
    .join("")
    .trim();

  if (!out) {
    const reason = candidate?.finishReason || "no content";
    // RECITATION/MAX_TOKENS with empty output is occasionally transient.
    throw new GeminiError(`Empty response (finishReason: ${reason})`, undefined, reason === "RECITATION");
  }

  return out;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new GeminiError("Cancelled"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new GeminiError("Cancelled"));
    });
  });
}
