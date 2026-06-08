import { useEffect, useRef, useState } from "react";
import {
  Action,
  ActionPanel,
  Clipboard,
  Color,
  Detail,
  Icon,
  LaunchProps,
  getPreferenceValues,
  showToast,
  Toast,
} from "@raycast/api";
import { fetchVideoMeta, parseYouTubeId, VideoMeta, watchUrl } from "./lib/youtube";
import {
  assembleTranscript,
  ChunkState,
  fmt,
  planChunks,
  runTranscription,
  TranscribeConfig,
} from "./lib/transcription";

interface Prefs {
  apiKey: string;
  model: string;
  timestamps: boolean;
  diarize: boolean;
  chunkMinutes: string;
  concurrency: string;
  language: string;
}

type Phase = "resolving" | "transcribing" | "done" | "error";

export default function Command(props: LaunchProps<{ arguments: { url: string } }>) {
  const prefs = getPreferenceValues<Prefs>();

  const [phase, setPhase] = useState<Phase>("resolving");
  const [error, setError] = useState<string>("");
  const [meta, setMeta] = useState<VideoMeta | null>(null);
  const [videoUrl, setVideoUrl] = useState<string>("");
  const [states, setStates] = useState<ChunkState[]>([]);

  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const abort = new AbortController();

    (async () => {
      try {
        // 1. Resolve the URL from the argument or the clipboard.
        const input = props.arguments.url?.trim() || (await Clipboard.readText())?.trim() || "";
        const id = parseYouTubeId(input);
        if (!id) {
          throw new Error(
            input
              ? `Couldn't find a YouTube video ID in:\n\n\`${input}\``
              : "No URL provided and the clipboard is empty. Pass a YouTube URL as an argument or copy one first.",
          );
        }
        const url = watchUrl(id);
        if (mounted.current) setVideoUrl(url);

        // 2. Read duration so long videos can be chunked.
        const toast = await showToast({ style: Toast.Style.Animated, title: "Reading video info…" });
        const videoMeta = await fetchVideoMeta(id, abort.signal);
        if (!mounted.current) return;
        setMeta(videoMeta);

        const chunkSeconds = (parseInt(prefs.chunkMinutes, 10) || 20) * 60;
        const chunks = planChunks(videoMeta.durationSeconds, chunkSeconds);

        const config: TranscribeConfig = {
          apiKey: prefs.apiKey,
          model: prefs.model || "gemini-3.5-flash",
          fileUri: url,
          durationSeconds: videoMeta.durationSeconds,
          chunkSeconds,
          concurrency: parseInt(prefs.concurrency, 10) || 3,
          timestamps: prefs.timestamps,
          diarize: prefs.diarize,
          language: prefs.language || "",
        };

        setPhase("transcribing");
        toast.title =
          chunks.length > 1
            ? `Transcribing ${chunks.length} chunks…`
            : "Transcribing…";

        // 3. Run, streaming progress into the UI.
        const final = await runTranscription(
          config,
          chunks,
          (s) => {
            if (mounted.current) setStates(s);
          },
          abort.signal,
        );

        if (!mounted.current) return;
        const failed = final.filter((s) => s.status === "error").length;
        setPhase("done");
        if (failed > 0) {
          toast.style = Toast.Style.Failure;
          toast.title = `Done with ${failed} failed chunk${failed > 1 ? "s" : ""}`;
        } else {
          toast.style = Toast.Style.Success;
          toast.title = "Transcription complete";
        }
      } catch (err) {
        if (abort.signal.aborted || !mounted.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        setPhase("error");
        await showToast({ style: Toast.Style.Failure, title: "Transcription failed", message: msg.slice(0, 200) });
      }
    })();

    return () => {
      mounted.current = false;
      abort.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const transcript = assembleTranscript(states);
  const doneCount = states.filter((s) => s.status === "done").length;
  const total = states.length;
  const isLoading = phase === "resolving" || phase === "transcribing";

  const markdown = buildMarkdown(phase, error, meta, transcript, doneCount, total);

  return (
    <Detail
      isLoading={isLoading}
      navigationTitle={navTitle(phase, meta, doneCount, total)}
      markdown={markdown}
      metadata={<Metadata phase={phase} meta={meta} doneCount={doneCount} total={total} model={prefs.model} />}
      actions={
        <ActionPanel>
          {transcript && (
            <>
              <Action.CopyToClipboard title="Copy Transcript" content={transcript} icon={Icon.Clipboard} />
              <Action.Paste title="Paste Transcript" content={transcript} icon={Icon.Text} />
              <Action.CopyToClipboard
                title="Copy Without Timestamps"
                content={stripTimestamps(transcript)}
                icon={Icon.Clipboard}
                shortcut={{ modifiers: ["cmd", "shift"], key: "c" }}
              />
            </>
          )}
          {videoUrl && <Action.OpenInBrowser title="Open Video" url={videoUrl} icon={Icon.Globe} />}
        </ActionPanel>
      }
    />
  );
}

function Metadata({
  phase,
  meta,
  doneCount,
  total,
  model,
}: {
  phase: Phase;
  meta: VideoMeta | null;
  doneCount: number;
  total: number;
  model: string;
}) {
  return (
    <Detail.Metadata>
      {meta?.title && <Detail.Metadata.Label title="Title" text={meta.title} />}
      <Detail.Metadata.Label
        title="Duration"
        text={meta?.durationSeconds ? fmt(meta.durationSeconds) : "Unknown"}
      />
      <Detail.Metadata.Label title="Model" text={model || "gemini-3.5-flash"} />
      {total > 0 && (
        <Detail.Metadata.Label
          title="Progress"
          text={total > 1 ? `${doneCount}/${total} chunks` : phase === "done" ? "Complete" : "Working…"}
        />
      )}
      <Detail.Metadata.TagList title="Status">
        <Detail.Metadata.TagList.Item
          text={statusText(phase)}
          color={phase === "error" ? Color.Red : phase === "done" ? Color.Green : Color.Yellow}
        />
      </Detail.Metadata.TagList>
    </Detail.Metadata>
  );
}

function statusText(phase: Phase): string {
  switch (phase) {
    case "resolving":
      return "Reading info";
    case "transcribing":
      return "Transcribing";
    case "done":
      return "Done";
    case "error":
      return "Error";
  }
}

function navTitle(phase: Phase, meta: VideoMeta | null, doneCount: number, total: number): string {
  if (phase === "transcribing" && total > 1) return `Transcribing ${doneCount}/${total}…`;
  if (meta?.title) return meta.title;
  return "YouTube Exact Transcript";
}

function buildMarkdown(
  phase: Phase,
  error: string,
  meta: VideoMeta | null,
  transcript: string,
  doneCount: number,
  total: number,
): string {
  if (phase === "error") {
    return `# Couldn't transcribe\n\n${error}\n\n---\n\n_Tip: make sure the video is public (not private/unlisted) and your Gemini API key is valid._`;
  }

  const header = meta?.title ? `# ${meta.title}\n\n` : "";

  if (!transcript) {
    if (phase === "resolving") return `${header}_Reading video info…_`;
    const prog = total > 1 ? ` (chunk ${doneCount + 1}/${total})` : "";
    return `${header}_Transcribing${prog}… first results will appear shortly._`;
  }

  let banner = "";
  if (phase === "transcribing") {
    banner =
      total > 1
        ? `> ⏳ Transcribing… ${doneCount}/${total} chunks done.\n\n`
        : `> ⏳ Transcribing…\n\n`;
  }

  return `${header}${banner}${transcript}`;
}

function stripTimestamps(text: string): string {
  return text
    .replace(/\[(?:\d{1,2}:)?\d{1,2}:\d{2}\]\s*/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}
