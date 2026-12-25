import { NextResponse } from "next/server";
import { mkdtemp, readFile, readdir, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import ytdlp from "yt-dlp-exec";
import ffmpegPath from "ffmpeg-static";

export const runtime = "nodejs";
export const maxDuration = 60;

const CONTENT_TYPES: Record<string, string> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  webm: "video/webm",
  mp4: "video/mp4",
  mkv: "video/x-matroska",
};

const KNOWN_ERRORS: [RegExp, string][] = [
  [/private video/i, "비공개 영상입니다."],
  [/confirm your age|age.restricted/i, "연령 제한 영상이라 로그인 없이 받을 수 없습니다."],
  [/not a bot/i, "유튜브가 봇으로 의심해 차단했습니다. 잠시 후 다시 시도하세요."],
  [/members.only|join this channel/i, "채널 멤버십 전용 영상입니다."],
  [/country|geo.?restrict/i, "이 지역에서는 볼 수 없는 영상입니다."],
  [/video (is )?(unavailable|not available)|has been removed/i, "삭제되었거나 볼 수 없는 영상입니다."],
  [/HTTP Error 429/i, "요청이 너무 많아 차단되었습니다. 잠시 후 다시 시도하세요."],
  [
    /HTTP Error 403|Requested format is not available/i,
    "유튜브가 다운로드를 거부했습니다. npm run update-ytdlp로 yt-dlp를 업데이트해 보세요.",
  ],
  [/Unsupported URL/i, "지원하지 않는 URL입니다."],
  [/getaddrinfo|Failed to resolve|timed out/i, "네트워크 연결에 실패했습니다."],
];

function describeError(err: unknown): string {
  const fallback = "다운로드 중 오류가 발생했습니다.";
  if (!(err instanceof Error)) return fallback;
  // The error message from yt-dlp-exec includes the whole command line, so
  // prefer the "ERROR:" line yt-dlp itself printed.
  const stderr = (err as Error & { stderr?: string }).stderr ?? "";
  const detail = stderr
    .split(/\r?\n/)
    .filter((line) => line.startsWith("ERROR:"))
    .pop()
    ?.replace(/^ERROR:\s*/, "");
  if (!detail) return err.message.split("\n")[0] || fallback;
  const known = KNOWN_ERRORS.find(([pattern]) => pattern.test(detail));
  return known ? `${known[1]} (${detail})` : detail;
}

export async function POST(request: Request) {
  let body: { url?: string; audioOnly?: boolean };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "잘못된 요청입니다." }, { status: 400 });
  }

  const url = body.url?.trim();
  const audioOnly = Boolean(body.audioOnly);

  if (!url) {
    return NextResponse.json({ error: "URL을 입력하세요." }, { status: 400 });
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return NextResponse.json({ error: "유효한 URL이 아닙니다." }, { status: 400 });
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return NextResponse.json({ error: "유효한 URL이 아닙니다." }, { status: 400 });
  }

  const workDir = await mkdtemp(path.join(tmpdir(), "ytdl-"));

  try {
    await ytdlp(url, {
      output: path.join(workDir, "%(title)s.%(ext)s"),
      noPlaylist: true,
      noCheckCertificate: true,
      noWarnings: true,
      restrictFilenames: true,
      ffmpegLocation: ffmpegPath as string,
      // YouTube needs a JS runtime for its challenges; reuse the Node running this server.
      jsRuntimes: `node:${process.execPath}`,
      ...(audioOnly
        ? { extractAudio: true, audioFormat: "mp3", format: "bestaudio/best" }
        : { format: "bestvideo+bestaudio/best" }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

    const files = await readdir(workDir);
    if (files.length === 0) {
      return NextResponse.json(
        { error: "다운로드된 파일을 찾을 수 없습니다." },
        { status: 500 }
      );
    }

    const outputFile = files[0];
    const buffer = await readFile(path.join(workDir, outputFile));
    const ext = path.extname(outputFile).slice(1).toLowerCase();

    return new NextResponse(buffer, {
      headers: {
        "Content-Type": CONTENT_TYPES[ext] ?? "application/octet-stream",
        "Content-Disposition": `attachment; filename="${outputFile}"`,
        "Content-Length": String(buffer.length),
      },
    });
  } catch (err) {
    console.error("download failed:", err);
    return NextResponse.json({ error: describeError(err) }, { status: 500 });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
