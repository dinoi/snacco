import { z } from "zod";
import fs from "fs";
import os from "os";
import path from "path";
import {
  probeVideo,
  exceedsDeliverySpec,
  transcodeToDeliverySpec,
  describeProbe,
} from "./videoProcessing";
const COOKIE_NAME = "session_token";

import { systemRouter } from "./_core/systemRouter";
import { protectedProcedure, publicProcedure, router } from "./_core/trpc";
import * as db from "./db-postgres";
import * as storage from "./storage";
import { TRPCError } from "@trpc/server";

// ─── In-memory chunk registry ─────────────────────────────────────────────────
// Tracks which chunks have been received for each upload session.
// Key: uploadId  Value: { totalChunks, received: Set<number>, dir: string }
const chunkRegistry = new Map<string, { totalChunks: number; received: Set<number>; dir: string }>();

function getChunkDir(uploadId: string): string {
  return path.join("/tmp", `snacco_upload_${uploadId}`);
}

function chunkPath(dir: string, index: number): string {
  return path.join(dir, `chunk_${String(index).padStart(6, "0")}`);
}

// ─── Admin guard ──────────────────────────────────────────────────────
// Owner GitHub IDs that always get admin access
const OWNER_GITHUB_IDS = ["github_13192487", "github_23373907"];

const adminProcedure = protectedProcedure.use(({ ctx, next }) => {
  const isOwner = OWNER_GITHUB_IDS.includes(ctx.user.openId) ||
    (process.env.OWNER_OPEN_ID && ctx.user.openId === process.env.OWNER_OPEN_ID);
  if (ctx.user.role !== "admin" && !isOwner) throw new TRPCError({ code: "FORBIDDEN" });
  return next({ ctx });
});

// ─── Video URL resolver ──────────────────────────────────────────────────
// Railway S3 buckets are private — generate presigned URLs so the browser
// fetches video directly from Tigris CDN (no proxy bottleneck).
// Presigned URLs expire in 24h, matching the Cache-Control max-age.

async function resolveVideoUrl<T extends { demoVideoUrl: string; demoVideoKey: string; tutorialVideoUrl: string; tutorialVideoKey: string; thumbnailUrl?: string | null; thumbnailKey?: string | null; tutorialThumbnailUrl?: string | null; tutorialThumbnailKey?: string | null }>(tutorial: T): Promise<T> {
  const EXPIRY = 86400; // 24 hours
  const demoUrl = tutorial.demoVideoKey
    ? await storage.storageGetSignedUrl(tutorial.demoVideoKey, EXPIRY)
    : tutorial.demoVideoUrl;
  const tutorialUrl = tutorial.tutorialVideoKey
    ? await storage.storageGetSignedUrl(tutorial.tutorialVideoKey, EXPIRY)
    : tutorial.tutorialVideoUrl;
  // Resolve thumbnail: use presigned URL if key exists (same as videos)
  const thumbUrl = tutorial.thumbnailKey
    ? await storage.storageGetSignedUrl(tutorial.thumbnailKey, EXPIRY)
    : tutorial.thumbnailUrl ?? null;
  // Resolve tutorial thumbnail (first frame of tutorial video)
  const tutThumbUrl = tutorial.tutorialThumbnailKey
    ? await storage.storageGetSignedUrl(tutorial.tutorialThumbnailKey, EXPIRY)
    : tutorial.tutorialThumbnailUrl ?? null;
  return {
    ...tutorial,
    demoVideoUrl: demoUrl,
    tutorialVideoUrl: tutorialUrl,
    thumbnailUrl: thumbUrl,
    tutorialThumbnailUrl: tutThumbUrl,
  };
}

export const appRouter = router({
  system: systemRouter,

  // ─── Auth ───────────────────────────────────────────────────────────
  auth: router({
    me: publicProcedure.query(opts => {
      const user = opts.ctx.user;
      if (!user) return null;
      const isOwner = OWNER_GITHUB_IDS.includes(user.openId) ||
        (process.env.OWNER_OPEN_ID && user.openId === process.env.OWNER_OPEN_ID);
      if (isOwner && user.role !== "admin") {
        return { ...user, role: "admin" as const };
      }
      return user;
    }),
    logout: publicProcedure.mutation(({ ctx }) => {
      ctx.res.clearCookie(COOKIE_NAME, { httpOnly: true, secure: true, sameSite: 'lax', maxAge: -1 });
      return { success: true } as const;
    }),
  }),

  // ─── Tokens ─────────────────────────────────────────────────────────
  tokens: router({
    getBalance: protectedProcedure.query(async ({ ctx }) => {
      const user = await db.getUserById(ctx.user.id);
      return { balance: user?.tokenBalance ?? 0 };
    }),

    getHistory: protectedProcedure.query(async ({ ctx }) => {
      return db.getTokenHistory(ctx.user.id);
    }),

    // Claim free tokens (20 tokens, available when balance is 0)
    claimFree: protectedProcedure.mutation(async ({ ctx }) => {
      const user = await db.getUserById(ctx.user.id);
      if ((user?.tokenBalance ?? 0) > 0) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You still have tokens remaining" });
      }
      await db.adjustTokens(ctx.user.id, 20, "Free token refill");
      return { success: true, newBalance: 20 };
    }),

    // Admin: adjust tokens for any user
    adminAdjust: adminProcedure
      .input(z.object({ userId: z.number(), amount: z.number(), reason: z.string().min(1) }))
      .mutation(async ({ ctx, input }) => {
        await db.adjustTokens(input.userId, input.amount, input.reason);
        return { success: true };
      }),

    // Admin: get all transactions
    adminGetAll: adminProcedure.query(async () => {
      return db.getAllTokenTransactions();
    }),
  }),

  // ─── Users ──────────────────────────────────────────────────────────
  users: router({
    setCreatorMode: protectedProcedure
      .input(z.object({ isCreator: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        await db.setCreatorMode(ctx.user.id, input.isCreator);
        return { success: true };
      }),

    // Admin
    adminList: adminProcedure.query(async () => {
      return db.getAllUsers();
    }),

    adminGetTokenHistory: adminProcedure
      .input(z.object({ userId: z.number() }))
      .query(async ({ input }) => {
        return db.getTokenHistory(input.userId);
      }),
  }),

  // ─── Tutorials ──────────────────────────────────────────────────────
  tutorials: router({
    // Public feed
    feed: publicProcedure.query(async () => {
      const tutorials = await db.getPublishedTutorials();
      return Promise.all(tutorials.map(resolveVideoUrl));
    }),

    // Single tutorial detail
    get: publicProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input }) => {
        const tutorial = await db.getTutorialById(input.id);
        if (!tutorial) throw new TRPCError({ code: "NOT_FOUND" });
        return await resolveVideoUrl(tutorial);
      }),

    // Chapters for a tutorial
    getChapters: publicProcedure
      .input(z.object({ tutorialId: z.number() }))
      .query(async ({ input }) => {
        return db.getChaptersByTutorialId(input.tutorialId);
      }),

    // Check if current user has unlocked a tutorial
    isUnlocked: protectedProcedure
      .input(z.object({ tutorialId: z.number() }))
      .query(async ({ ctx, input }) => {
        const unlocked = await db.isUserTutorialUnlocked(ctx.user.id, input.tutorialId);
        return { unlocked };
      }),

    // Unlock a tutorial (spend tokens)
    unlock: protectedProcedure
      .input(z.object({ tutorialId: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const already = await db.isUserTutorialUnlocked(ctx.user.id, input.tutorialId);
        if (already) return { success: true, alreadyOwned: true };

        const tutorial = await db.getTutorialById(input.tutorialId);
        if (!tutorial || !tutorial.isPublished) throw new TRPCError({ code: "NOT_FOUND" });

        const user = await db.getUserById(ctx.user.id);
        if (!user) throw new TRPCError({ code: "UNAUTHORIZED" });
        if (user.tokenBalance < tutorial.tokenPrice) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Insufficient tokens" });
        }

        await db.adjustTokens(ctx.user.id, -tutorial.tokenPrice, `Unlocked tutorial: ${tutorial.title}`);
        await db.unlockTutorial(ctx.user.id, input.tutorialId, tutorial.tokenPrice);
        return { success: true, alreadyOwned: false };
      }),

    // Library: all unlocked tutorials for current user
    library: protectedProcedure.query(async ({ ctx }) => {
      const tutorials = await db.getUnlockedTutorials(ctx.user.id);
      return Promise.all(tutorials.map(resolveVideoUrl));
    }),

    // Creator: get my tutorials
    myTutorials: protectedProcedure.query(async ({ ctx }) => {
      const tutorials = await db.getTutorialsByCreator(ctx.user.id);
      return Promise.all(tutorials.map(resolveVideoUrl));
    }),

    // ── Chunked upload: receive one chunk at a time ──────────────────
    // Client sends base64-encoded chunks sequentially. Each chunk is written
    // to /tmp. When the final chunk arrives, all chunks are reassembled and
    // uploaded to S3 via storagePut (server-side, no CORS issues).
    uploadChunk: protectedProcedure
      .input(z.object({
        uploadId: z.string().min(1),       // unique per upload session (nanoid)
        chunkIndex: z.number().int().min(0),
        totalChunks: z.number().int().min(1),
        chunkData: z.string(),             // base64-encoded chunk bytes
        fileName: z.string(),
        mimeType: z.string().default("video/mp4"),
        type: z.enum(["demo", "tutorial"]),
      }))
      .mutation(async ({ ctx, input }) => {
        const { uploadId, chunkIndex, totalChunks, chunkData } = input;
        const dir = getChunkDir(uploadId);

        // Create temp dir on first chunk
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        // Write chunk to disk
        const buf = Buffer.from(chunkData, "base64");
        fs.writeFileSync(chunkPath(dir, chunkIndex), buf);

        // Track received chunks
        let entry = chunkRegistry.get(uploadId);
        if (!entry) {
          entry = { totalChunks, received: new Set(), dir };
          chunkRegistry.set(uploadId, entry);
        }
        entry.received.add(chunkIndex);

        const isLast = entry.received.size === totalChunks;

        if (!isLast) {
          return { done: false, received: entry.received.size, total: totalChunks };
        }

        // All chunks received — reassemble and upload to S3
        try {
          const parts: Buffer[] = [];
          for (let i = 0; i < totalChunks; i++) {
            parts.push(fs.readFileSync(chunkPath(dir, i)));
          }
          let fullBuffer = Buffer.concat(parts);

          // ── Phase 3 fix 2: server-side transcode safety net ──────────
          // Same enforcement as /api/upload-video: probe the reassembled
          // file and transcode with ffmpeg if it exceeds the delivery
          // spec (~2.5 Mbps H.264 + AAC, max 1080x1920, faststart MP4),
          // so a client-compression bypass can no longer put a raw
          // camera original into storage.
          let effectiveMime = input.mimeType || "video/mp4";
          let effectiveName = input.fileName;
          let wasTranscoded = false;
          const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "snacco-chunk-"));
          try {
            const inPath = path.join(workDir, "input.bin");
            const outPath = path.join(workDir, "delivery.mp4");
            fs.writeFileSync(inPath, fullBuffer);
            try {
              const probe = await probeVideo(inPath);
              const { exceeds, reasons } = exceedsDeliverySpec(probe);
              if (exceeds) {
                const t0 = Date.now();
                await transcodeToDeliverySpec(inPath, outPath);
                fullBuffer = fs.readFileSync(outPath);
                wasTranscoded = true;
                effectiveMime = "video/mp4";
                effectiveName = effectiveName.replace(/\.[^.]+$/, "") + ".mp4";
                console.log(
                  `[ChunkedUpload] Transcoded to delivery spec (${reasons.join("; ")}) in ${((Date.now() - t0) / 1000).toFixed(1)}s`
                );
              } else {
                console.log(
                  `[ChunkedUpload] Already within delivery spec — no transcode (${describeProbe(probe)})`
                );
              }
            } catch (e) {
              console.warn(
                "[ChunkedUpload] Delivery-spec probe/transcode failed, uploading original:",
                (e as Error).message
              );
            }

            // Move moov atom to front (fast-start) for instant playback.
            // Phase 3 fix 1: gate now accepts video/quicktime as well as
            // video/mp4. Skipped when transcoded (ffmpeg wrote +faststart).
            // Only process files under 200MB to stay within 512MB Railway RAM limit
            if (!wasTranscoded) {
              const MAX_FASTSTART_SIZE = 200 * 1024 * 1024;
              if (
                fullBuffer.length <= MAX_FASTSTART_SIZE &&
                (effectiveMime === "video/mp4" || effectiveMime === "video/quicktime" || !input.mimeType)
              ) {
                try {
                  const { faststart } = await import("@fyreware/moov-faststart");
                  const optimized = faststart(fullBuffer);
                  if (optimized && optimized.length > 0) {
                    fullBuffer = Buffer.from(optimized);
                    console.log(`[ChunkedUpload] Moov atom moved to front (${(fullBuffer.length / 1024 / 1024).toFixed(1)}MB)`);
                  }
                } catch (e) {
                  console.warn("[ChunkedUpload] Fast-start skipped:", (e as Error).message);
                }
              } else if (fullBuffer.length > MAX_FASTSTART_SIZE) {
                console.log(`[ChunkedUpload] Skipping fast-start for large file (${(fullBuffer.length / 1024 / 1024).toFixed(1)}MB > 200MB)`);
              }
            }
          } finally {
            try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
          }

          const safeName = effectiveName.replace(/[^a-zA-Z0-9._-]/g, "_");
          const inputKey = `videos/${ctx.user.id}/${input.type}/${Date.now()}_${safeName}`;

          // storagePut appends its own hash suffix and returns the real { key, url }
          const { key: storedKey, url } = await storage.storagePut(inputKey, fullBuffer, effectiveMime);

          // Clean up temp files
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
          chunkRegistry.delete(uploadId);

          return { done: true, url, key: storedKey };
        } catch (err: any) {
          // Clean up on error too
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
          chunkRegistry.delete(uploadId);
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `Upload assembly failed: ${err?.message}` });
        }
      }),

    // ── Legacy presignUpload kept for reference (not used by client) ──
    presignUpload: protectedProcedure
      .input(z.object({
        fileName: z.string(),
        mimeType: z.string().default("video/mp4"),
        type: z.enum(["demo", "tutorial"]),
      }))
      .mutation(async ({ ctx, input }) => {
        const { ENV } = await import("./_core/env");
        const forgeUrl = ENV.forgeApiUrl.replace(/\/+$/, "");
        const forgeKey = ENV.forgeApiKey;

        const hash = Math.random().toString(36).slice(2, 10);
        const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
        const key = `videos/${ctx.user.id}/${input.type}/${Date.now()}_${safeName}_${hash}`;

        const presignUrl = new URL("v1/storage/presign/put", forgeUrl + "/");
        presignUrl.searchParams.set("path", key);
        const resp = await fetch(presignUrl.toString(), {
          headers: { Authorization: `Bearer ${forgeKey}` },
        });
        if (!resp.ok) {
          const msg = await resp.text().catch(() => resp.statusText);
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `Presign failed: ${msg}` });
        }
        const { url: s3Url } = (await resp.json()) as { url: string };
        if (!s3Url) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Empty presign URL" });

        return { key, s3Url, storageUrl: `/manus-storage/${key}` };
      }),

    // Upload thumbnail image (base64 data URL from canvas)
    uploadThumbnail: protectedProcedure
      .input(z.object({
        imageData: z.string(), // base64 data URL
      }))
      .mutation(async ({ ctx, input }) => {
        // Parse data URL: "data:image/png;base64,iVBOR..."
        const match = input.imageData.match(/^data:([^;]+);base64,(.+)$/);
        if (!match) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid image data" });
        const mimeType = match[1];
        const buffer = Buffer.from(match[2], "base64");
        const ext = mimeType.includes("png") ? "png" : "jpg";
        const key = `thumbnails/${ctx.user.id}/${Date.now()}.${ext}`;
        const result = await storage.storagePut(key, buffer, mimeType);
        return { key: result.key, url: result.url };
      }),

    // Creator: publish a tutorial with chapters
    publish: protectedProcedure
      .input(z.object({
        title: z.string().min(1),
        category: z.string().min(1),
        description: z.string().optional(),
        tokenPrice: z.number().int().min(1).max(20),
        demoVideoUrl: z.string(),
        demoVideoKey: z.string(),
        tutorialVideoUrl: z.string(),
        tutorialVideoKey: z.string(),
        thumbnailUrl: z.string().optional(),
        thumbnailKey: z.string().optional(),
        tutorialThumbnailUrl: z.string().optional(),
        tutorialThumbnailKey: z.string().optional(),
        chapters: z.array(z.object({
          label: z.string().min(1),
          timestampSeconds: z.number().int().min(0),
          sortOrder: z.number().int(),
        })),
      }))
      .mutation(async ({ ctx, input }) => {
        const user = await db.getUserById(ctx.user.id);
        if (!user?.isCreator) throw new TRPCError({ code: "FORBIDDEN", message: "Enable creator mode first" });

        const { chapters: chapterData, ...tutorialData } = input;
        const result = await db.createTutorial({ ...tutorialData, creatorId: ctx.user.id });
        if (!result?.id) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });

        if (chapterData.length > 0) {
          await db.createChapters(chapterData.map(c => ({ ...c, tutorialId: result.id })));
        }

        return { success: true, tutorialId: result.id };
      }),

    // Creator: update an existing tutorial
    update: protectedProcedure
      .input(z.object({
        id: z.number(),
        title: z.string().min(1),
        category: z.string().min(1),
        description: z.string().optional(),
        tokenPrice: z.number().int().min(1).max(20),
        demoVideoUrl: z.string(),
        demoVideoKey: z.string(),
        tutorialVideoUrl: z.string(),
        tutorialVideoKey: z.string(),
        thumbnailUrl: z.string().optional(),
        thumbnailKey: z.string().optional(),
        tutorialThumbnailUrl: z.string().optional(),
        tutorialThumbnailKey: z.string().optional(),
        chapters: z.array(z.object({
          label: z.string().min(1),
          timestampSeconds: z.number().int().min(0),
          sortOrder: z.number().int(),
        })),
      }))
      .mutation(async ({ ctx, input }) => {
        const user = await db.getUserById(ctx.user.id);
        if (!user?.isCreator) throw new TRPCError({ code: "FORBIDDEN", message: "Enable creator mode first" });

        // Verify ownership
        const tutorial = await db.getTutorialById(input.id);
        if (!tutorial) throw new TRPCError({ code: "NOT_FOUND" });
        if (tutorial.creatorId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN", message: "You can only edit your own tutorials" });

        const { chapters: chapterData, ...tutorialData } = input;
        // Normalize video URLs: always store key-based reference, never proxy URLs
        if (tutorialData.demoVideoKey) {
          tutorialData.demoVideoUrl = tutorialData.demoVideoKey;
        }
        if (tutorialData.tutorialVideoKey) {
          tutorialData.tutorialVideoUrl = tutorialData.tutorialVideoKey;
        }
        await db.updateTutorial(input.id, tutorialData);

        // Delete old chapters and create new ones
        await db.deleteChaptersByTutorialId(input.id);
        if (chapterData.length > 0) {
          await db.createChapters(chapterData.map(c => ({ ...c, tutorialId: input.id })));
        }

        return { success: true, tutorialId: input.id };
      }),

    // Creator: delete a tutorial
    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const user = await db.getUserById(ctx.user.id);
        if (!user?.isCreator) throw new TRPCError({ code: "FORBIDDEN", message: "Enable creator mode first" });

        // Verify ownership
        const tutorial = await db.getTutorialById(input.id);
        if (!tutorial) throw new TRPCError({ code: "NOT_FOUND" });
        if (tutorial.creatorId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN", message: "You can only delete your own tutorials" });

        // Delete S3 files first
        if (tutorial.demoVideoKey) {
          // Extract the actual S3 key from the URL if it's a proxy URL
          const demoKey = tutorial.demoVideoKey.replace(/^\/api\/video\//, "");
          await storage.storageDelete(demoKey);
        }
        if (tutorial.tutorialVideoKey) {
          const tutKey = tutorial.tutorialVideoKey.replace(/^\/api\/video\//, "");
          await storage.storageDelete(tutKey);
        }
        if (tutorial.thumbnailKey) {
          const thumbKey = tutorial.thumbnailKey.replace(/^\/manus-storage\//, "");
          await storage.storageDelete(thumbKey);
        }

        // Delete chapters first
        await db.deleteChaptersByTutorialId(input.id);
        
        // Delete tutorial
        await db.deleteTutorial(input.id);

        return { success: true };
      }),

    // Admin: list all tutorials
    adminList: adminProcedure.query(async () => {
      const tutorials = await db.getAllTutorials();
      const resolved = await Promise.all(tutorials.map(resolveVideoUrl));
      // Attach creator names
      const withNames = await Promise.all(resolved.map(async (t) => {
        const creator = await db.getUserById(t.creatorId);
        return { ...t, creatorName: creator?.name ?? "Unknown" };
      }));
      return withNames;
    }),

    // Admin: toggle publish status
    adminSetPublished: adminProcedure
      .input(z.object({ id: z.number(), isPublished: z.boolean() }))
      .mutation(async ({ input }) => {
        await db.setTutorialPublished(input.id, input.isPublished);
        return { success: true };
      }),

    // Admin: delete any tutorial
    adminDelete: adminProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input }) => {
        const tutorial = await db.getTutorialById(input.id);
        if (!tutorial) throw new TRPCError({ code: "NOT_FOUND" });

        // Delete S3 files
        if (tutorial.demoVideoKey) {
          const demoKey = tutorial.demoVideoKey.replace(/^\/api\/video\//, "");
          await storage.storageDelete(demoKey);
        }
        if (tutorial.tutorialVideoKey) {
          const tutKey = tutorial.tutorialVideoKey.replace(/^\/api\/video\//, "");
          await storage.storageDelete(tutKey);
        }
        if (tutorial.thumbnailKey) {
          const thumbKey = tutorial.thumbnailKey.replace(/^\/manus-storage\//, "");
          await storage.storageDelete(thumbKey);
        }

        // Delete chapters then tutorial
        await db.deleteChaptersByTutorialId(input.id);
        await db.deleteTutorial(input.id);

        return { success: true };
      }),
  }),

  // ─── Admin dashboard stats ───────────────────────────────────────────
  admin: router({
    stats: adminProcedure.query(async () => {
      const [totalUsers, totalUnlocks, tokensConsumed] = await Promise.all([
        db.getTotalUsers(),
        db.getTotalUnlocks(),
        db.getTotalTokensConsumed(),
      ]);
      return { totalUsers, totalUnlocks, tokensConsumed };
    }),
  }),
});

export type AppRouter = typeof appRouter;
