/**
 * Orchestrates an exact, verbatim transcription of a YouTube video:
 *   - plans time-based chunks for long videos,
 *   - builds a strict "transcribe verbatim" prompt per chunk,
 *   - runs chunks with bounded concurrency,
 *   - normalizes per-chunk timestamps into absolute video time and stitches.
 */
import { transcribeSegment } from "./gemini";

export interface TranscribeConfig {
  apiKey: string;
  model: string;
  fileUri: string;
  durationSeconds: number | null;
  chunkSeconds: number;
  concurrency: number;
  timestamps: boolean;
  diarize: boolean;
  /** Empty = keep original spoken language. */
  language: string;
}

export interface Chunk {
  index: number;
  startSeconds: number;
  endSeconds: number;
}

export type ChunkStatus = "pending" | "running" | "done" | "error";

export interface ChunkState {
  chunk: Chunk;
  status: ChunkStatus;
  text: string;
  error?: string;
}

/** Splits [0, duration) into adjacent chunks of chunkSeconds. */
export function planChunks(durationSeconds: number | null, chunkSeconds: number): Chunk[] {
  if (!durationSeconds || durationSeconds <= chunkSeconds) {
    // Single-shot: unknown duration or short enough to do in one request.
    return [{ index: 0, startSeconds: 0, endSeconds: durationSeconds ?? 0 }];
  }
  const chunks: Chunk[] = [];
  let start = 0;
  let i = 0;
  while (start < durationSeconds) {
    const end = Math.min(start + chunkSeconds, durationSeconds);
    chunks.push({ index: i++, startSeconds: start, endSeconds: end });
    start = end;
  }
  return chunks;
}

export function buildPrompt(config: TranscribeConfig, chunk: Chunk, isSingleShot: boolean): string {
  const lines: string[] = [];

  lines.push(
    "You are an expert audio transcriptionist. Transcribe the SPOKEN WORDS in this video EXACTLY and VERBATIM.",
  );
  lines.push(
    "Include every word actually spoken — filler words (um, uh, like, you know), repetitions, false starts, and stutters.",
  );
  lines.push(
    "Do NOT summarize, paraphrase, clean up grammar, censor, or add anything that was not said. Do not invent words.",
  );

  if (config.language.trim()) {
    lines.push(`Write the transcript in ${config.language.trim()}.`);
  } else {
    lines.push("Transcribe in the original spoken language. Do not translate.");
  }

  if (config.diarize) {
    lines.push("When multiple speakers are present and distinguishable, prefix turns with 'Speaker 1:', 'Speaker 2:', etc.");
  }

  if (config.timestamps) {
    lines.push(
      "Prefix each sentence or short segment (roughly every 5–15 seconds) with a timestamp in [HH:MM:SS] format.",
    );
    if (!isSingleShot) {
      lines.push(
        "CRITICAL: timestamps must be RELATIVE to the start of THIS audio segment. The very first words you hear are at [00:00:00].",
      );
    }
  } else {
    lines.push("Do NOT include timestamps. Output clean, readable paragraphs.");
  }

  if (!isSingleShot) {
    lines.push(
      `This is ONE segment of a longer video, covering ${fmt(chunk.startSeconds)}–${fmt(chunk.endSeconds)} of the full video. Transcribe ONLY what is spoken within this segment.`,
    );
  }

  lines.push(
    "Output ONLY the transcript text — no preamble, no 'Here is the transcript', no markdown code fences, no commentary.",
  );

  return lines.join("\n");
}

/**
 * Runs chunks with bounded concurrency. `onUpdate` is called whenever any chunk's
 * status changes so the UI can render incremental progress.
 */
export async function runTranscription(
  config: TranscribeConfig,
  chunks: Chunk[],
  onUpdate: (states: ChunkState[]) => void,
  signal?: AbortSignal,
): Promise<ChunkState[]> {
  const states: ChunkState[] = chunks.map((chunk) => ({ chunk, status: "pending", text: "" }));
  const isSingleShot = chunks.length === 1;
  const emit = () => onUpdate(states.map((s) => ({ ...s })));
  emit();

  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= chunks.length) return;
      if (signal?.aborted) return;
      const state = states[i];
      state.status = "running";
      emit();
      try {
        const raw = await transcribeSegment({
          apiKey: config.apiKey,
          model: config.model,
          fileUri: config.fileUri,
          prompt: buildPrompt(config, state.chunk, isSingleShot),
          startSeconds: isSingleShot ? undefined : state.chunk.startSeconds,
          endSeconds: isSingleShot ? undefined : state.chunk.endSeconds,
          signal,
        });
        state.text =
          config.timestamps && !isSingleShot
            ? shiftTimestamps(raw, state.chunk.startSeconds, state.chunk.endSeconds - state.chunk.startSeconds)
            : raw;
        state.status = "done";
      } catch (err) {
        state.status = "error";
        state.error = err instanceof Error ? err.message : String(err);
      }
      emit();
    }
  };

  const n = Math.max(1, Math.min(config.concurrency, chunks.length));
  await Promise.all(Array.from({ length: n }, worker));
  return states;
}

/** Joins completed chunk text in order, leaving gaps for unfinished/errored chunks. */
export function assembleTranscript(states: ChunkState[]): string {
  return states
    .map((s) => {
      if (s.status === "done") return s.text;
      if (s.status === "error") return `\n[⚠️ chunk ${fmt(s.chunk.startSeconds)}–${fmt(s.chunk.endSeconds)} failed: ${s.error}]\n`;
      return "";
    })
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

const TS_RE = /\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\]/g;

/**
 * Adds `offsetSeconds` to every [MM:SS]/[HH:MM:SS] timestamp so per-chunk relative
 * times become absolute. If the model ignored the instruction and already emitted
 * absolute timestamps (max well beyond this chunk's length), leave them untouched.
 */
export function shiftTimestamps(text: string, offsetSeconds: number, chunkDurationSeconds: number): string {
  if (offsetSeconds <= 0) return text;

  let maxTs = 0;
  for (const m of text.matchAll(TS_RE)) {
    maxTs = Math.max(maxTs, tsToSeconds(m));
  }
  // Heuristic: relative timestamps are bounded by the chunk length.
  const looksAbsolute = maxTs > chunkDurationSeconds + 120;
  if (looksAbsolute) return text;

  return text.replace(TS_RE, (full, h, m, s) => {
    const total = tsToSeconds([full, h, m, s] as unknown as RegExpMatchArray) + offsetSeconds;
    return `[${fmt(total)}]`;
  });
}

function tsToSeconds(m: RegExpMatchArray): number {
  const h = m[1] ? parseInt(m[1], 10) : 0;
  const min = parseInt(m[2], 10);
  const sec = parseInt(m[3], 10);
  return h * 3600 + min * 60 + sec;
}

/** Seconds -> HH:MM:SS */
export function fmt(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${pad(h)}:${pad(m)}:${pad(sec)}`;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}
