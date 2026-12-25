import { spawn } from "child_process";
import { homedir, tmpdir } from "os";
import path from "path";
import ffmpegPath from "ffmpeg-static";
import { TRANSCRIBE_LANGUAGES } from "./languages";

const WINDOW_SECONDS = 8;
const TITLE_MAX_CHARS = 30;
// Scan several windows across the start of the track looking for vocals,
// since many songs open with an instrumental intro. Fast-seek (-ss before
// -i) keeps each probe cheap even on long files.
const SCAN_OFFSETS_SEC = [0, 8, 16, 24, 32, 45, 60];
// Cap full-lyrics scanning to a reasonable ceiling (a typical song length)
// so a multi-hour file can't turn into an unbounded number of windows.
const MAX_FULL_SCAN_SECONDS = 8 * 60;
// Points in the track (as a fraction of its length) sampled to detect the language.
const LANGUAGE_PROBE_POSITIONS = [0.25, 0.5, 0.75];
const LANGUAGE_PROBE_SECONDS = 30;
// Only the large model gets sung lyrics (Korean especially) mostly right, but
// it is too big and slow for serverless, so Vercel transcribes with tiny.
// Everywhere, tiny is enough to detect the language.
//
// The two environments also use different libraries: large-v3-turbo needs
// @huggingface/transformers, whose onnxruntime is too big to deploy. Never load
// both in one process, since each brings its own version of the same DLL.
const IS_SERVERLESS = Boolean(process.env.VERCEL);
const SMALL_MODEL = "Xenova/whisper-tiny";
const LARGE_MODEL = "onnx-community/whisper-large-v3-turbo";
const LARGE_WINDOW_SECONDS = 30; // Whisper's native window
const LARGE_TITLE_OFFSETS_SEC = [0, 30, 60];
// The large model holds about 2.5GB of memory, so release it when idle.
const LARGE_IDLE_MS = 2 * 60 * 1000;

function getAudioDuration(inputPath: string): Promise<number> {
  return new Promise((resolve) => {
    // `ffmpeg -i <file>` with no output prints the input's Duration to
    // stderr and exits non-zero (no output specified) — that's fine, we
    // only want the header info, not to decode anything.
    const proc = spawn(ffmpegPath as string, ["-i", inputPath]);
    let stderr = "";
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    proc.on("error", () => resolve(0));
    proc.on("close", () => {
      const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
      if (!match) {
        resolve(0);
        return;
      }
      resolve(Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]));
    });
  });
}

function extractPcmWindow(
  inputPath: string,
  offsetSeconds: number,
  windowSeconds = WINDOW_SECONDS
): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath as string, [
      "-ss",
      String(offsetSeconds),
      "-i",
      inputPath,
      "-t",
      String(windowSeconds),
      "-ar",
      "16000",
      "-ac",
      "1",
      "-f",
      "f32le",
      "-",
    ]);
    const chunks: Buffer[] = [];
    proc.stdout.on("data", (chunk) => chunks.push(chunk));
    proc.on("error", (err) => reject(err));
    proc.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`ffmpeg가 코드 ${code}로 종료되었습니다.`));
        return;
      }
      const buffer = Buffer.concat(chunks);
      const floatCount = Math.floor(buffer.length / 4);
      const aligned = buffer.subarray(0, floatCount * 4);
      resolve(new Float32Array(aligned.buffer, aligned.byteOffset, floatCount));
    });
  });
}

type Transcriber = {
  (audio: Float32Array, options?: Record<string, unknown>): Promise<{ text: string }>;
  processor: (audio: Float32Array) => Promise<{ input_features: unknown }>;
  model: {
    (inputs: Record<string, unknown>): Promise<{ logits: { data: Float32Array } }>;
    generation_config: { lang_to_id: Record<string, number>; decoder_start_token_id?: number };
  };
  tokenizer: { model: { vocab: string[] } };
};

type LargeTranscriber = {
  (
    audio: Float32Array,
    options?: Record<string, unknown>
  ): Promise<{ chunks?: { text: string; timestamp: [number, number | null] }[] }>;
  dispose: () => Promise<unknown>;
};

async function loadLibrary() {
  if (IS_SERVERLESS) {
    const { pipeline, env, Tensor } = await import("@xenova/transformers");
    env.allowLocalModels = false;
    env.cacheDir = path.join(tmpdir(), "transformers-cache");
    return { pipeline: pipeline as unknown as LoadPipeline, Tensor: Tensor as unknown as TensorClass };
  }
  const { pipeline, env, Tensor } = await import("@huggingface/transformers");
  env.allowLocalModels = false;
  // Outside the temp folder, so cleanups don't force a 700MB re-download.
  env.cacheDir = path.join(homedir(), ".cache", "download123-models");
  return { pipeline: pipeline as unknown as LoadPipeline, Tensor: Tensor as unknown as TensorClass };
}

type TensorClass = new (type: string, data: BigInt64Array, dims: number[]) => unknown;

type LoadPipeline = (
  task: string,
  model: string,
  options?: Record<string, unknown>
) => Promise<unknown>;

let largePromise: Promise<LargeTranscriber> | null = null;
let largeUsers = 0;
let largeIdleTimer: NodeJS.Timeout | undefined;

async function withLargeTranscriber<T>(run: (t: LargeTranscriber) => Promise<T>): Promise<T> {
  clearTimeout(largeIdleTimer);
  largeUsers += 1;
  try {
    largePromise ??= loadLibrary().then(
      ({ pipeline }) =>
        pipeline("automatic-speech-recognition", LARGE_MODEL, {
          dtype: "q4",
          device: "cpu",
        }) as Promise<LargeTranscriber>
    );
    let transcriber: LargeTranscriber;
    try {
      transcriber = await largePromise;
    } catch (err) {
      largePromise = null; // let the next request retry a failed download
      throw err;
    }
    return await run(transcriber);
  } finally {
    largeUsers -= 1;
    if (largeUsers === 0) {
      clearTimeout(largeIdleTimer);
      largeIdleTimer = setTimeout(() => {
        const idle = largePromise;
        largePromise = null;
        idle?.then((t) => t.dispose()).catch(() => {});
      }, LARGE_IDLE_MS);
      largeIdleTimer.unref();
    }
  }
}

/**
 * Transcribes one window with the large model. Whisper often leaves out a line
 * that the end of the window cuts off, so `next` resumes right after the last
 * complete line rather than a full window later. Returns null past the end of
 * the file.
 */
async function transcribeLargeWindow(
  transcriber: LargeTranscriber,
  inputPath: string,
  offset: number,
  limit: number,
  language: string
): Promise<{ lines: string[]; next: number } | null> {
  const pcm = await extractPcmWindow(inputPath, offset, LARGE_WINDOW_SECONDS);
  if (pcm.length < 16000 / 2) return null;

  const { chunks = [] } = await transcriber(pcm, {
    language,
    task: "transcribe",
    return_timestamps: true,
    max_new_tokens: 224,
  });

  let next = offset + LARGE_WINDOW_SECONDS;
  const last = chunks.at(-1);
  if (last && next < limit) {
    const [start, end] = last.timestamp;
    if (end === null || end >= LARGE_WINDOW_SECONDS - 0.5) {
      if (start >= LARGE_WINDOW_SECONDS / 2) {
        chunks.pop();
        next = offset + start;
      }
    } else if (end >= LARGE_WINDOW_SECONDS / 2) {
      next = offset + end;
    }
  }
  return { lines: chunks.map((c) => cleanTranscript(c.text)).filter((l) => l.length > 1), next };
}

// Lazily loaded and cached across warm invocations of the same serverless instance.
let transcriberPromise: Promise<Transcriber> | null = null;

async function getTranscriber(): Promise<Transcriber> {
  if (!transcriberPromise) {
    transcriberPromise = (async () => {
      const { pipeline } = await loadLibrary();
      const options = IS_SERVERLESS ? undefined : { dtype: "q8", device: "cpu" };
      return (await pipeline("automatic-speech-recognition", SMALL_MODEL, options)) as Transcriber;
    })();
  }
  return transcriberPromise;
}

/**
 * Detects the sung language. transformers.js has no language detection and
 * falls back to English, so run Whisper's own detection step by hand: feed only
 * the start token and compare the scores of the language tokens.
 */
async function detectLanguage(
  transcriber: Transcriber,
  inputPath: string,
  duration: number
): Promise<string> {
  const { Tensor } = await loadLibrary();
  const config = transcriber.model.generation_config;
  const languages = Object.keys(TRANSCRIBE_LANGUAGES);
  const totals = languages.map(() => 0);

  const offsets = duration > 0 ? LANGUAGE_PROBE_POSITIONS.map((p) => p * duration) : [0, 30, 60];
  for (const offset of offsets) {
    try {
      const pcm = await extractPcmWindow(inputPath, offset, LANGUAGE_PROBE_SECONDS);
      if (pcm.length === 0) continue;
      const { input_features } = await transcriber.processor(pcm);
      const startToken = BigInt(config.decoder_start_token_id ?? 50258);
      const { logits } = await transcriber.model({
        input_features,
        decoder_input_ids: new Tensor("int64", BigInt64Array.of(startToken), [1, 1]),
      });
      const scores = languages.map((l) => logits.data[config.lang_to_id[`<|${l}|>`]]);
      const max = Math.max(...scores);
      const exps = scores.map((s) => Math.exp(s - max));
      const sum = exps.reduce((a, b) => a + b, 0);
      exps.forEach((e, i) => (totals[i] += e / sum));
    } catch (err) {
      console.error(`detectLanguage: probe at ${offset}s failed:`, err);
    }
  }

  const best = Math.max(...totals);
  return best > 0 ? languages[totals.indexOf(best)] : "en";
}

let bracketTokens: number[][] | null = null;

// Tokens for brackets and notes, which Whisper uses for captions like "[Music]".
function getBracketTokens(transcriber: Transcriber): number[][] {
  bracketTokens ??= transcriber.tokenizer.model.vocab.flatMap((token, id) =>
    /[[\]()♪]/.test(token) ? [[id]] : []
  );
  return bracketTokens;
}

function cleanTranscript(text: string): string {
  return text
    .trim()
    // Whisper emits bracketed non-speech tags like "(upbeat music)" or
    // "[Music]" for instrumental sections; strip those out so an
    // instrumental window can't masquerade as recognized vocals.
    .replace(/[([][^)\]]*[)\]]/g, "")
    // Stock phrase Whisper makes up over Korean instrumentals.
    .replace(/구독과 좋아요[^.!?\n]*[.!?]?/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[\\/:*?"<>|]/g, "");
}

async function transcribeWindow(
  transcriber: Transcriber,
  inputPath: string,
  offsetSeconds: number,
  language: string,
  options: Record<string, unknown> = {}
): Promise<string | null> {
  const pcm = await extractPcmWindow(inputPath, offsetSeconds);
  if (pcm.length === 0) return null; // seeked past the end of the file

  const result = await transcriber(pcm, {
    language,
    task: "transcribe",
    // Whisper tends to loop on the same phrase over music.
    no_repeat_ngram_size: 5,
    max_new_tokens: 64,
    ...options,
  });

  return cleanTranscript(result.text ?? "");
}

/**
 * Best-effort: scans a handful of windows across the start of the track
 * (to skip past instrumental intros) and transcribes each with Whisper,
 * using its own silence/no-speech detection as a cheap vocal-vs-instrument
 * classifier — the first window that yields real recognized text wins.
 * Returns "" if no window produced usable text, so callers can fall back
 * to a generic name.
 */
export async function guessTitleFromAudio(inputPath: string): Promise<string> {
  let transcriber: Transcriber;
  try {
    transcriber = await getTranscriber();
  } catch (err) {
    console.error("guessTitleFromAudio: failed to load model:", err);
    return "";
  }

  const language = await detectLanguage(
    transcriber,
    inputPath,
    await getAudioDuration(inputPath)
  );

  if (!IS_SERVERLESS) {
    try {
      return await withLargeTranscriber(async (large) => {
        for (const offset of LARGE_TITLE_OFFSETS_SEC) {
          const result = await transcribeLargeWindow(large, inputPath, offset, 0, language);
          if (!result) break;
          if (result.lines.length > 0) return result.lines.join(" ").slice(0, TITLE_MAX_CHARS);
        }
        return "";
      });
    } catch (err) {
      console.error("guessTitleFromAudio: large model failed:", err);
      return "";
    }
  }

  for (const offset of SCAN_OFFSETS_SEC) {
    try {
      const text = await transcribeWindow(transcriber, inputPath, offset, language);
      if (text === null) break; // seeked past the end of the file
      if (text) return text.slice(0, TITLE_MAX_CHARS);
    } catch (err) {
      console.error(`guessTitleFromAudio: window at ${offset}s failed:`, err);
    }
  }

  return "";
}

/**
 * Best-effort: transcribes the whole track (capped at MAX_FULL_SCAN_SECONDS)
 * in consecutive windows and stitches the recognized text together, so the
 * full lyrics come back instead of just whatever the first vocal window
 * caught. The language is detected from the track unless one is given.
 * Returns empty text if no window produced usable text.
 */
export async function transcribeVocalsText(
  inputPath: string,
  requestedLanguage?: string
): Promise<{ text: string; language: string }> {
  let transcriber: Transcriber;
  try {
    transcriber = await getTranscriber();
  } catch (err) {
    console.error("transcribeVocalsText: failed to load model:", err);
    return { text: "", language: requestedLanguage ?? "" };
  }

  const duration = await getAudioDuration(inputPath);
  const scanLimit = duration > 0 ? Math.min(duration, MAX_FULL_SCAN_SECONDS) : MAX_FULL_SCAN_SECONDS;
  const language = requestedLanguage ?? (await detectLanguage(transcriber, inputPath, duration));

  if (!IS_SERVERLESS) {
    const lines = await withLargeTranscriber(async (large) => {
      const all: string[] = [];
      for (let offset = 0; offset < scanLimit; ) {
        const result = await transcribeLargeWindow(large, inputPath, offset, scanLimit, language);
        if (!result) break;
        all.push(...result.lines);
        offset = result.next;
      }
      return all;
    });
    return { text: lines.join("\n"), language };
  }

  // Whisper often wraps sung lines in brackets, which cleanTranscript would
  // then drop as captions, so forbid them when we want every lyric.
  const options = { bad_words_ids: getBracketTokens(transcriber) };

  const lines: string[] = [];
  for (let offset = 0; offset < scanLimit; offset += WINDOW_SECONDS) {
    try {
      const text = await transcribeWindow(transcriber, inputPath, offset, language, options);
      if (text === null) break; // seeked past the end of the file
      // Instrumental windows come out as a stray single character.
      if (text.length > 1) lines.push(text);
    } catch (err) {
      console.error(`transcribeVocalsText: window at ${offset}s failed:`, err);
    }
  }

  return { text: lines.join("\n"), language };
}
