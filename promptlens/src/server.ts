import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import Anthropic from "@anthropic-ai/sdk";
import { analyze, MODEL, type AnalyzeRequest, type Frame, type StreamEvent } from "./analyze.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, "../public");

const PORT = Number(process.env.PORT ?? 3000);
const MAX_FRAMES = 24;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024; // the API caps a request at 32MB; leave headroom
const ALLOWED_MEDIA = new Set(["image/jpeg", "image/png", "image/webp"]);

const app = express();
app.use(express.json({ limit: "36mb" }));
app.use(express.static(publicDir));

const apiKey = process.env.ANTHROPIC_API_KEY;
const client = apiKey ? new Anthropic({ apiKey }) : null;

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, model: MODEL, configured: Boolean(client), maxFrames: MAX_FRAMES });
});

type ParsedBody = { request: AnalyzeRequest } | { error: string };

function parseBody(body: unknown): ParsedBody {
  if (typeof body !== "object" || body === null) return { error: "Malformed request body." };
  const b = body as Record<string, unknown>;

  const kind = b.kind === "video" ? "video" : b.kind === "image" ? "image" : null;
  if (!kind) return { error: "`kind` must be 'image' or 'video'." };

  if (!Array.isArray(b.frames) || b.frames.length === 0) {
    return { error: "No frames were supplied." };
  }
  if (b.frames.length > MAX_FRAMES) {
    return { error: `Too many frames (${b.frames.length}). The limit is ${MAX_FRAMES}.` };
  }
  if (kind === "image" && b.frames.length !== 1) {
    return { error: "An image analysis takes exactly one frame." };
  }

  const frames: Frame[] = [];
  let totalBytes = 0;
  for (const [i, raw] of (b.frames as unknown[]).entries()) {
    if (typeof raw !== "object" || raw === null) return { error: `Frame ${i} is malformed.` };
    const f = raw as Record<string, unknown>;
    if (typeof f.dataUrl !== "string") return { error: `Frame ${i} is missing image data.` };

    const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(f.dataUrl);
    if (!match) return { error: `Frame ${i} is not a base64 data URL.` };

    const [, mediaType, data] = match;
    if (!ALLOWED_MEDIA.has(mediaType)) {
      return { error: `Frame ${i} has unsupported type ${mediaType}.` };
    }

    totalBytes += Math.floor((data.length * 3) / 4);
    if (totalBytes > MAX_TOTAL_BYTES) {
      return { error: "The frames add up to more than 24MB. Use fewer or smaller frames." };
    }

    frames.push({
      data,
      mediaType: mediaType as Frame["mediaType"],
      timestamp: typeof f.timestamp === "number" && Number.isFinite(f.timestamp) ? f.timestamp : undefined,
    });
  }

  const meta =
    typeof b.meta === "object" && b.meta !== null
      ? (b.meta as Record<string, string | number | undefined>)
      : {};

  return {
    request: {
      kind,
      frames,
      meta,
      target: typeof b.target === "string" && b.target ? b.target.slice(0, 80) : "any capable model",
      notes: typeof b.notes === "string" ? b.notes.slice(0, 2000) : undefined,
    },
  };
}

app.post("/api/analyze", async (req, res) => {
  const parsed = parseBody(req.body);

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  const emit = (event: StreamEvent) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  if ("error" in parsed) {
    emit({ type: "error", message: parsed.error });
    return res.end();
  }
  if (!client) {
    emit({
      type: "error",
      message: "ANTHROPIC_API_KEY is not set on the server. Set it and restart.",
    });
    return res.end();
  }

  // Keeps proxies from closing an idle connection while the model thinks.
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(": keep-alive\n\n");
  }, 15000);

  // Abort on client disconnect. This must hang off the *response*: `req`'s
  // 'close' fires as soon as the request body has been consumed, which would
  // cancel every call the moment it started.
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    await analyze(client, parsed.request, emit, controller.signal);
  } catch (err) {
    if (!controller.signal.aborted) emit({ type: "error", message: describe(err) });
  } finally {
    clearInterval(heartbeat);
    if (!res.writableEnded) res.end();
  }
});

function describe(err: unknown): string {
  if (err instanceof Anthropic.RateLimitError) {
    return "Rate limited by the API. Wait a moment and try again.";
  }
  if (err instanceof Anthropic.AuthenticationError) {
    return "The API rejected the credentials. Check ANTHROPIC_API_KEY.";
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return "Could not reach the API. Check the server's network connection.";
  }
  if (err instanceof Anthropic.APIError) {
    return `API error ${err.status ?? ""}: ${err.message}`.trim();
  }
  return err instanceof Error ? err.message : "Unknown server error.";
}

app.listen(PORT, () => {
  console.log(`PromptLens running at http://localhost:${PORT}`);
  if (!client) {
    console.warn("ANTHROPIC_API_KEY is not set — analysis requests will fail until it is.");
  }
});
