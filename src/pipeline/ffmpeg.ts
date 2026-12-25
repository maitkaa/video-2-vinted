import { spawn } from "node:child_process";
import { AppError } from "../util/errors.js";

export function ffmpegBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.FFMPEG_PATH || "ffmpeg";
}

export function ffprobeBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.FFPROBE_PATH || "ffprobe";
}

export interface RunResult {
  stdout: Buffer;
  stderr: string;
}

/** Spawn a binary, collecting stdout as a Buffer. Rejects with a readable error on failure. */
export function run(bin: string, args: string[], { maxStdoutBytes = 1024 * 1024 * 1024 } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxStdoutBytes) {
        child.kill("SIGKILL");
        reject(new AppError(`${bin} produced more than ${maxStdoutBytes} bytes of output`, 500, "pipeline_error"));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 20_000) stderr = stderr.slice(-10_000);
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        reject(new AppError(`Could not find \`${bin}\`. Install ffmpeg (https://ffmpeg.org) or set FFMPEG_PATH/FFPROBE_PATH.`, 500, "missing_dependency"));
      } else reject(err);
    });
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout: Buffer.concat(chunks), stderr });
      else {
        const tail = stderr.trim().split("\n").slice(-6).join("\n");
        reject(new AppError(`${bin} exited with code ${code}: ${tail}`, 500, "pipeline_error"));
      }
    });
  });
}
