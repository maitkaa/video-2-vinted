import { stat } from "node:fs/promises";
import { AppError } from "../util/errors.js";
import { ffprobeBin, run } from "./ffmpeg.js";

export interface ProbeResult {
  durationSec: number;
  fps: number;
  /** Display width/height (rotation metadata applied). */
  width: number;
  height: number;
  codec: string | null;
  rotation: number;
  sizeBytes: number | null;
}

function parseRate(rate: unknown): number {
  if (typeof rate !== "string") return 0;
  const [n, d] = rate.split("/").map(Number);
  if (!n || !Number.isFinite(n)) return 0;
  return d ? n / d : n;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
  tags?: Record<string, string>;
  side_data_list?: Array<{ rotation?: number }>;
}

/** Probe a video with ffprobe: duration, fps, display resolution, codec. */
export async function probeVideo(file: string): Promise<ProbeResult> {
  const { stdout } = await run(ffprobeBin(), [
    "-v", "error",
    "-print_format", "json",
    "-show_format",
    "-show_streams",
    file,
  ]);
  const data = JSON.parse(stdout.toString("utf8")) as {
    streams?: FfprobeStream[];
    format?: { duration?: string; size?: string };
  };
  const video = data.streams?.find((s) => s.codec_type === "video");
  if (!video || !video.width || !video.height) throw new AppError(`No video stream found in ${file}`, 400, "invalid_video");
  const rotationRaw = video.side_data_list?.find((d) => typeof d.rotation === "number")?.rotation ?? Number(video.tags?.rotate ?? 0);
  const rotation = ((Math.round(rotationRaw) % 360) + 360) % 360;
  const swap = rotation === 90 || rotation === 270;
  const durationSec = Number(data.format?.duration ?? video.duration ?? 0) || 0;
  let sizeBytes: number | null = Number(data.format?.size ?? NaN);
  if (!Number.isFinite(sizeBytes)) sizeBytes = (await stat(file).catch(() => null))?.size ?? null;
  return {
    durationSec,
    fps: parseRate(video.avg_frame_rate) || parseRate(video.r_frame_rate),
    width: swap ? video.height : video.width,
    height: swap ? video.width : video.height,
    codec: video.codec_name ?? null,
    rotation,
    sizeBytes,
  };
}
