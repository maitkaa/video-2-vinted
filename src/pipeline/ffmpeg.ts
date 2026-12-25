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

export interface StreamResult {
  stderr: string;
  /** Total stdout bytes seen. */
  bytes: number;
}

/**
 * Spawn a binary and hand every stdout chunk to `onStdout` as it arrives (nothing is buffered here, so
 * output size is unbounded — e.g. raw frames of an hour-long video). Rejects with a readable error when the
 * binary is missing, exits non-zero (with the stderr tail) or `onStdout` throws (the child is killed).
 */
export function runStreaming(bin: string, args: string[], onStdout: (chunk: Buffer) => void): Promise<StreamResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let bytes = 0;
    let failed = false;
    const fail = (err: unknown) => {
      if (failed) return;
      failed = true;
      child.kill("SIGKILL");
      reject(err);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (failed) return;
      bytes += chunk.length;
      try {
        onStdout(chunk);
      } catch (err) {
        fail(err);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 20_000) stderr = stderr.slice(-10_000);
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        fail(new AppError(`Could not find \`${bin}\`. Install ffmpeg (https://ffmpeg.org) or set FFMPEG_PATH/FFPROBE_PATH.`, 500, "missing_dependency"));
      } else fail(err);
    });
    child.on("close", (code) => {
      if (failed) return;
      if (code === 0) resolve({ stderr, bytes });
      else {
        failed = true;
        const tail = stderr.trim().split("\n").slice(-6).join("\n");
        reject(new AppError(`${bin} exited with code ${code}: ${tail}`, 500, "pipeline_error"));
      }
    });
  });
}

/**
 * Spawn a binary, collecting stdout as a Buffer (for small outputs: single frames, ffprobe JSON).
 * Rejects with a readable error on failure. Use `runStreaming` for large/unbounded output.
 */
export async function run(bin: string, args: string[], { maxStdoutBytes = 1024 * 1024 * 1024 } = {}): Promise<RunResult> {
  const chunks: Buffer[] = [];
  let size = 0;
  const { stderr } = await runStreaming(bin, args, (chunk) => {
    size += chunk.length;
    if (size > maxStdoutBytes) throw new AppError(`${bin} produced more than ${maxStdoutBytes} bytes of output`, 500, "pipeline_error");
    chunks.push(chunk);
  });
  return { stdout: Buffer.concat(chunks), stderr };
}

/**
 * Reassembles fixed-size frames from an arbitrary chunked byte stream (a chunk may end mid-frame, or hold
 * many frames). Only one partial frame is ever carried between chunks. Every emitted frame is a fresh copy,
 * so consumers may keep it without pinning the (larger) source chunk.
 */
export class FrameAssembler {
  private partial: Uint8Array;
  private filled = 0;
  /** Number of complete frames emitted so far. */
  count = 0;

  constructor(
    readonly frameSize: number,
    private readonly onFrame: (frame: Uint8Array, index: number) => void,
  ) {
    if (!Number.isInteger(frameSize) || frameSize <= 0) throw new Error("frameSize must be a positive integer");
    this.partial = new Uint8Array(frameSize);
  }

  push(chunk: Uint8Array): void {
    let off = 0;
    while (off < chunk.length) {
      const take = Math.min(this.frameSize - this.filled, chunk.length - off);
      this.partial.set(chunk.subarray(off, off + take), this.filled);
      this.filled += take;
      off += take;
      if (this.filled === this.frameSize) {
        const frame = this.partial;
        this.partial = new Uint8Array(this.frameSize);
        this.filled = 0;
        this.onFrame(frame, this.count++);
      }
    }
  }

  /** Bytes of an incomplete trailing frame (dropped, like a truncated last frame). */
  get pendingBytes(): number {
    return this.filled;
  }
}
