// ─── Server-side video delivery-spec enforcement (Phase 3) ──────────────────
// The client compressor (client/src/lib/videoCompressor.ts) targets:
//   ~2.5 Mbps H.264 video + 128 kbps AAC audio, max 1080x1920, faststart MP4.
// But client compression is best-effort: unsupported browsers and ANY
// compression error silently upload the raw camera original (Phase 2 proved
// a 25.7 Mbps / 152 MB original is stored byte-identical). This module is
// the server-side safety net: probe every upload with ffprobe, and if it
// exceeds the delivery spec, transcode it with ffmpeg before it is stored.

import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export const DELIVERY_SPEC = {
  maxVideoBitrate: 2_500_000, // bits/sec, matches client compressor target
  audioBitrate: 128_000,
  maxWidth: 1080,
  maxHeight: 1920,
} as const;

export interface VideoProbe {
  videoCodec: string | null;
  audioCodec: string | null;
  width: number;
  height: number;
  /** Video stream bitrate in bits/sec (falls back to overall format bitrate). */
  videoBitrate: number | null;
  durationSeconds: number | null;
  formatName: string;
}

export async function probeVideo(filePath: string): Promise<VideoProbe> {
  const { stdout } = await execFileAsync(
    "ffprobe",
    ["-v", "error", "-show_streams", "-show_format", "-of", "json", filePath],
    { maxBuffer: 16 * 1024 * 1024 }
  );
  const parsed = JSON.parse(stdout);
  const streams: any[] = parsed.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video");
  const a = streams.find((s) => s.codec_type === "audio");
  const videoBitrate = v?.bit_rate
    ? Number(v.bit_rate)
    : parsed.format?.bit_rate
      ? Number(parsed.format.bit_rate)
      : null;
  return {
    videoCodec: v?.codec_name ?? null,
    audioCodec: a?.codec_name ?? null,
    width: v?.width ?? 0,
    height: v?.height ?? 0,
    videoBitrate,
    durationSeconds: parsed.format?.duration
      ? Number(parsed.format.duration)
      : null,
    formatName: parsed.format?.format_name ?? "",
  };
}

/** Returns whether the probed file exceeds the delivery spec, and why. */
export function exceedsDeliverySpec(p: VideoProbe): {
  exceeds: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (p.videoCodec !== "h264") {
    reasons.push(`video codec ${p.videoCodec ?? "none"} != h264`);
  }
  // 10% tolerance on bitrate: VBV overshoot means an encoder running AT
  // the 2.5 Mbps target (ours, or the client's WebCodecs one) produces
  // files whose measured stream bitrate lands slightly above 2.5 Mbps.
  // Without the tolerance the safety net would re-transcode its own
  // output forever; with it, the 25.7 Mbps bypass case (10x over) is
  // still caught decisively.
  const bitrateCeiling = DELIVERY_SPEC.maxVideoBitrate * 1.1;
  if (p.videoBitrate != null && p.videoBitrate > bitrateCeiling) {
    reasons.push(
      `video bitrate ${(p.videoBitrate / 1_000_000).toFixed(1)} Mbps > 2.5 Mbps`
    );
  }
  if (p.width > DELIVERY_SPEC.maxWidth || p.height > DELIVERY_SPEC.maxHeight) {
    reasons.push(
      `dimensions ${p.width}x${p.height} exceed ${DELIVERY_SPEC.maxWidth}x${DELIVERY_SPEC.maxHeight}`
    );
  }
  if (p.audioCodec && p.audioCodec !== "aac") {
    reasons.push(`audio codec ${p.audioCodec} != aac`);
  }
  return { exceeds: reasons.length > 0, reasons };
}

/**
 * Transcode to the delivery spec: H.264 @ 2.5 Mbps + AAC @ 128 kbps,
 * scaled to fit within 1080x1920 (never upscaled), faststart MP4.
 */
export async function transcodeToDeliverySpec(
  inputPath: string,
  outputPath: string
): Promise<void> {
  const vf =
    `scale=w='min(${DELIVERY_SPEC.maxWidth},iw)':h='min(${DELIVERY_SPEC.maxHeight},ih)'` +
    `:force_original_aspect_ratio=decrease:force_divisible_by=2`;
  await execFileAsync(
    "ffmpeg",
    [
      "-y",
      "-i", inputPath,
      "-map", "0:v:0",
      // First audio stream ONLY: iPhone files also carry an undecodable
      // Apple spatial-audio (apac) track; mapping all audio streams makes
      // ffmpeg fail with "no decoder found for: none".
      "-map", "0:a:0?",
      "-vf", vf,
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-b:v", String(DELIVERY_SPEC.maxVideoBitrate),
      "-maxrate", String(DELIVERY_SPEC.maxVideoBitrate),
      "-bufsize", String(DELIVERY_SPEC.maxVideoBitrate * 2),
      "-c:a", "aac",
      "-b:a", String(DELIVERY_SPEC.audioBitrate),
      "-movflags", "+faststart",
      outputPath,
    ],
    { maxBuffer: 64 * 1024 * 1024 }
  );
}

/** One-line human summary of a probe, for logs. */
export function describeProbe(p: VideoProbe): string {
  const br =
    p.videoBitrate != null
      ? `${(p.videoBitrate / 1_000_000).toFixed(2)} Mbps`
      : "bitrate n/a";
  return `${p.width}x${p.height}, ${p.videoCodec ?? "no video"}, ${br}`;
}
