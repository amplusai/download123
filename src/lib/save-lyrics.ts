import { mkdir, writeFile } from "fs/promises";
import path from "path";
import { sanitizeFilename } from "./audio-split";

const LYRICS_DIR = "C:\\hdata\\music-studio";
const TITLE_MAX_CHARS = 60;

/**
 * Saves the lyrics as a text file named after their first line and returns its
 * path. Existing files are kept: a repeated title gets " (2)", " (3)", ...
 */
export async function saveLyrics(text: string): Promise<string> {
  const firstLine = text.split("\n")[0].slice(0, TITLE_MAX_CHARS);
  // Windows doesn't allow names ending in a dot or space.
  const title = sanitizeFilename(firstLine.replace(/[. ]+$/, ""));
  const content = text.replace(/\n/g, "\r\n") + "\r\n";

  await mkdir(LYRICS_DIR, { recursive: true });
  for (let n = 1; ; n++) {
    const filePath = path.join(LYRICS_DIR, n === 1 ? `${title}.txt` : `${title} (${n}).txt`);
    try {
      await writeFile(filePath, content, { encoding: "utf8", flag: "wx" });
      return filePath;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}
