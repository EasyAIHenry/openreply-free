import { createDMWorker } from "@/lib/queue/dm-worker";
import { recordWorkerHeartbeat } from "@/lib/ops/worker-health";
import { reconcileComments } from "@/lib/polling/comment-reconciler";
import { attachPendingNextReels } from "@/lib/automation/attach-next-reel";
import os from "node:os";

const worker = createDMWorker();
const startedAt = new Date().toISOString();
const HEARTBEAT_INTERVAL_MS = 60_000;
// Polling safety net for comments that webhooks miss. Runs in the worker because
// it must fire every few minutes and Vercel's free crons only run once a day.
// Default 60 min (was 5): every sweep wakes the Neon database, and on the free
// plan a sweep every 5 min keeps it awake all day and uses up the monthly
// compute hours. Webhooks still deliver live comments; this is the safety net.
const POLL_INTERVAL_MS = Number(
  process.env.COMMENT_POLL_INTERVAL_MS ?? 60 * 60_000
);
// With no active campaign there is nothing to sweep, so wait longer between
// looks (default 6 h) and let the database sleep.
const IDLE_POLL_INTERVAL_MS = Number(
  process.env.COMMENT_POLL_IDLE_INTERVAL_MS ?? 6 * 60 * 60_000
);

console.log("[DM Worker] Started");

async function heartbeat() {
  try {
    await recordWorkerHeartbeat({
      pid: process.pid,
      hostname: os.hostname(),
      startedAt,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Heartbeat failed:", message);
  }
}

void heartbeat();
const heartbeatTimer = setInterval(() => void heartbeat(), HEARTBEAT_INTERVAL_MS);

let pollTimer: ReturnType<typeof setTimeout>;

async function poll() {
  let nextMs = POLL_INTERVAL_MS;
  try {
    const attached = await attachPendingNextReels();
    if (attached.bound > 0 || attached.failedAccounts > 0) {
      console.log("[DM Worker] Next-reel attachment:", attached);
    }
    const activeCampaigns = await reconcileComments();
    if (activeCampaigns === 0) nextMs = IDLE_POLL_INTERVAL_MS;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Comment reconciliation failed:", message);
  }
  pollTimer = setTimeout(() => void poll(), nextMs);
}

// Kick off one sweep shortly after boot, then on a fixed interval.
pollTimer = setTimeout(() => void poll(), 10_000);

async function shutdown(signal: string) {
  console.log(`[DM Worker] ${signal} received, closing worker`);
  clearInterval(heartbeatTimer);
  clearTimeout(pollTimer);
  await worker.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
