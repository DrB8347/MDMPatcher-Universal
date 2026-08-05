import Anthropic from "@anthropic-ai/sdk";
import { imageSchema, videoSchema } from "./schemas.js";

export const MODEL = "claude-opus-5";

export type Frame = {
  /** Base64 payload without the data-URL prefix. */
  data: string;
  mediaType: "image/jpeg" | "image/png" | "image/webp";
  /** Seconds into the clip. Absent for stills. */
  timestamp?: number;
};

export type AnalyzeRequest = {
  kind: "image" | "video";
  frames: Frame[];
  /** Client-reported source facts: dimensions, duration, filename, aspect ratio. */
  meta: Record<string, string | number | undefined>;
  /** Which generator the user cares most about; biases emphasis, never limits output. */
  target: string;
  /** Free-form user steer, e.g. "keep the subject but describe it as a sculpture". */
  notes?: string;
};

export type StreamEvent =
  | { type: "status"; message: string }
  | { type: "progress"; chars: number }
  | { type: "result"; data: unknown; usage: Usage }
  | { type: "error"; message: string };

export type Usage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
};

const SYSTEM = `You reverse-engineer generative-media prompts. You are given the actual media — a still image, or an ordered set of frames sampled from a video — and you produce the prompt that would recreate it.

How to look:
- Work from evidence in the pixels. Every claim you make should be something you could point at.
- Be concrete where a generator needs precision (light direction, focal length, palette, materials) and honest where the input is ambiguous. Vagueness dressed up as confidence produces prompts that miss.
- Read the craft, not just the content: lens choice, key-light position, grade, grain, render characteristics, compositional logic. The difference between a prompt that reproduces a piece and one that merely describes it lives in these details.
- For video, treat the frames as a time series. What changes between them is the signal: camera movement, subject motion, cuts, pacing. A frame-by-frame description with no account of motion is a failed analysis.

How to write prompts:
- The universal prompt is the deliverable. It should be dense, ordered from subject outward to style, and complete enough that someone with no access to the original could regenerate it.
- Tune the per-generator variants to how each model actually reads input: Midjourney rewards front-loaded comma-weighted phrases plus parameters, diffusion models reward high-signal tags and a real negative prompt, natural-language models reward flowing description.
- Describe styles by their attributes. Do not name living artists, and refer to trademarked characters or properties by their visual traits instead of their names — attribute-level description also transfers better across models.
- If the media shows an identifiable real person, describe them by physical and wardrobe attributes rather than identifying them.

Return only the structured object. No preamble.`;

function buildUserContent(req: AnalyzeRequest): Anthropic.ContentBlockParam[] {
  const blocks: Anthropic.ContentBlockParam[] = [];
  const metaLines = Object.entries(req.meta)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");

  if (req.kind === "video") {
    blocks.push({
      type: "text",
      text: `Here are ${req.frames.length} frames sampled evenly from a video clip, in chronological order.\n\nSource facts reported by the browser:\n${metaLines}`,
    });
    for (const frame of req.frames) {
      blocks.push({
        type: "text",
        text: `Frame at ${(frame.timestamp ?? 0).toFixed(1)}s:`,
      });
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: frame.mediaType, data: frame.data },
      });
    }
  } else {
    blocks.push({
      type: "text",
      text: `Here is a single still image.\n\nSource facts reported by the browser:\n${metaLines}`,
    });
    blocks.push({
      type: "image",
      source: {
        type: "base64",
        media_type: req.frames[0].mediaType,
        data: req.frames[0].data,
      },
    });
  }

  const tail = [
    `Reverse-engineer the prompt that would recreate this ${req.kind}.`,
    `The user's primary target generator is: ${req.target}. Give that variant the most care, but fill in all of them.`,
  ];
  if (req.notes?.trim()) {
    tail.push(
      `The user added this instruction, which takes priority over faithful reproduction where the two conflict:\n"""\n${req.notes.trim()}\n"""`,
    );
  }
  blocks.push({ type: "text", text: tail.join("\n\n") });

  return blocks;
}

/**
 * Runs the analysis and pushes progress events as they arrive. Resolves once the
 * final structured object has been emitted (or an error event has been sent).
 */
export async function analyze(
  client: Anthropic,
  req: AnalyzeRequest,
  emit: (event: StreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const schema = req.kind === "video" ? videoSchema : imageSchema;

  emit({
    type: "status",
    message:
      req.kind === "video"
        ? `Reading ${req.frames.length} frames for motion, staging, and grade…`
        : "Reading composition, lighting, optics, and grade…",
  });

  const stream = client.messages.stream(
    {
      model: MODEL,
      max_tokens: 32000,
      system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
      thinking: { type: "adaptive" },
      output_config: {
        effort: "high",
        format: { type: "json_schema", schema } as never,
      },
      messages: [{ role: "user", content: buildUserContent(req) }],
    },
    { signal },
  );

  let chars = 0;
  let announcedWriting = false;
  stream.on("text", (delta) => {
    chars += delta.length;
    if (!announcedWriting) {
      announcedWriting = true;
      emit({ type: "status", message: "Composing prompts…" });
    }
    emit({ type: "progress", chars });
  });

  const message = await stream.finalMessage();

  if (message.stop_reason === "refusal") {
    emit({
      type: "error",
      message:
        "The model declined to analyze this media. Try a different file, or remove any instruction that asks for a real person to be identified.",
    });
    return;
  }
  if (message.stop_reason === "max_tokens") {
    emit({
      type: "error",
      message: "The analysis was cut off before it finished. Try again with fewer video frames.",
    });
    return;
  }

  const text = message.content.find((b) => b.type === "text");
  if (!text || text.type !== "text") {
    emit({ type: "error", message: "The model returned no analysis." });
    return;
  }

  let data: unknown;
  try {
    data = JSON.parse(text.text);
  } catch {
    emit({ type: "error", message: "The model returned output that was not valid JSON." });
    return;
  }

  emit({
    type: "result",
    data,
    usage: {
      input_tokens: message.usage.input_tokens,
      output_tokens: message.usage.output_tokens,
      cache_read_input_tokens: message.usage.cache_read_input_tokens ?? 0,
    },
  });
}
