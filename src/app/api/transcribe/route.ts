import { NextResponse } from "next/server";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { TRANSCRIBE_LANGUAGES } from "@/lib/languages";
import { saveLyrics } from "@/lib/save-lyrics";
import { transcribeVocalsText } from "@/lib/transcribe";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(request: Request) {
  const formData = await request.formData();
  const file = formData.get("file");

  if (!(file instanceof File)) {
    return NextResponse.json({ error: "변환할 오디오 파일을 선택하세요." }, { status: 400 });
  }

  const requested = formData.get("language");
  const language =
    typeof requested === "string" && Object.hasOwn(TRANSCRIBE_LANGUAGES, requested)
      ? requested
      : undefined;

  const workDir = await mkdtemp(path.join(tmpdir(), "transcribe-"));
  const inputPath = path.join(workDir, `input${path.extname(file.name) || ".mp3"}`);

  try {
    const arrayBuffer = await file.arrayBuffer();
    await writeFile(inputPath, Buffer.from(arrayBuffer));

    const result = await transcribeVocalsText(inputPath, language);
    if (!result.text) {
      return NextResponse.json(
        {
          error:
            "보컬을 인식하지 못했습니다. 반주만 있거나 음성이 불분명할 수 있어요.",
        },
        { status: 422 }
      );
    }

    // The folder is on the user's own PC, so there is nowhere to save on Vercel.
    if (process.env.VERCEL) return NextResponse.json(result);

    try {
      return NextResponse.json({ ...result, savedPaths: await saveLyrics(result.text, inputPath) });
    } catch (err) {
      // Still return the lyrics: they took minutes to transcribe.
      console.error("saveLyrics failed:", err);
      const saveError = err instanceof Error ? err.message : "알 수 없는 오류";
      return NextResponse.json({ ...result, saveError });
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "변환 중 오류가 발생했습니다.";
    return NextResponse.json({ error: message }, { status: 500 });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
