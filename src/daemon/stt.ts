import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ROOT } from "../paths.js";

const run = promisify(execFile);
let seq = 0;

export interface SttConfig {
  whisperBin: string;
  ffmpegBin: string;
  model: string;
  vocabHint?: string;
}

function modelPath(cfg: SttConfig): string {
  return cfg.model.startsWith("/") ? cfg.model : join(ROOT, cfg.model);
}

// Transcribe a raw PCM buffer (48kHz, stereo, signed 16-bit LE — Discord's
// decoded voice format) into text via local Whisper. Swappable: replace the
// body to use Apple's Speech framework or another engine behind this signature.
export async function transcribePcm(pcm: Buffer, cfg: SttConfig): Promise<string> {
  const base = join(tmpdir(), `biblo-vc-${process.pid}-${seq++}`);
  const pcmPath = `${base}.pcm`;
  const wavPath = `${base}.wav`;
  await writeFile(pcmPath, pcm);
  const opts = {
    maxBuffer: 32 * 1024 * 1024,
    timeout: 120_000,
    killSignal: "SIGKILL" as const,
  };
  try {
    await run(
      cfg.ffmpegBin,
      [
        "-nostdin", "-y", "-f", "s16le", "-ar", "48000", "-ac", "2", "-i", pcmPath,
        "-ar", "16000", "-ac", "1", wavPath,
      ],
      opts,
    );
    const whisperArgs = ["-m", modelPath(cfg), "-f", wavPath, "-nt", "-t", "4"];
    if (cfg.vocabHint) whisperArgs.push("--prompt", cfg.vocabHint);
    const { stdout } = await run(cfg.whisperBin, whisperArgs, opts);
    return stdout.replace(/\s+/g, " ").trim();
  } finally {
    unlink(pcmPath).catch(() => {});
    unlink(wavPath).catch(() => {});
  }
}
