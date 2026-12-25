import { constants } from "fs";
import { copyFile, mkdir, rm, writeFile } from "fs/promises";
import path from "path";
import { sanitizeFilename } from "./audio-split";

const LYRICS_DIR = "C:\\hdata\\music-studio";
const TITLE_MAX_CHARS = 60;

/**
 * Saves the lyrics as a text file named after their first line, next to a copy
 * of the audio under the same name, and returns both paths. Existing files are
 * kept: if either name is taken, both get " (2)", " (3)", ...
 */
export async function saveLyrics(text: string, audioPath: string): Promise<string[]> {
  const firstLine = text.split("\n")[0].slice(0, TITLE_MAX_CHARS);
  // Windows doesn't allow names ending in a dot or space.
  const title = sanitizeFilename(firstLine.replace(/[. ]+$/, ""));
  const content = text.replace(/\n/g, "\r\n") + "\r\n";

  await mkdir(LYRICS_DIR, { recursive: true });
  for (let n = 1; ; n++) {
    const base = path.join(LYRICS_DIR, n === 1 ? title : `${title} (${n})`);
    const textTarget = `${base}.txt`;
    const audioTarget = `${base}${path.extname(audioPath).toLowerCase()}`;

    try {
      await copyFile(audioPath, audioTarget, constants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
    try {
      await writeFile(textTarget, content, { encoding: "utf8", flag: "wx" });
      return [textTarget, audioTarget];
    } catch (err) {
      await rm(audioTarget, { force: true }); // the copy made just above
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}
