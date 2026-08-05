/**
 * Live verification against the real API. Runs the same analyze() path the
 * server uses, then checks the response actually satisfies the schema contract
 * rather than just returning successfully.
 *
 *   npm run smoke -- ./photo.jpg              analyze one still
 *   npm run smoke -- --frames ./frames/       analyze a directory of frames as a clip
 *
 * Exits 0 if the analysis came back complete, 1 if fields are missing or the
 * call failed, 2 if the environment isn't configured.
 */
import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { analyze, MODEL, type Frame, type StreamEvent } from "./analyze.js";
import { imageSchema, videoSchema } from "./schemas.js";

const MEDIA_BY_EXT: Record<string, Frame["mediaType"]> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

function readFrame(file: string, timestamp?: number): Frame {
  const mediaType = MEDIA_BY_EXT[path.extname(file).toLowerCase()];
  if (!mediaType) {
    fail(`${file} is not a JPEG, PNG, or WebP. Video files must be turned into frames first.`);
  }
  const bytes = fs.readFileSync(file);
  if (bytes.length > 5_000_000) {
    console.warn(
      `! ${path.basename(file)} is ${(bytes.length / 1e6).toFixed(1)}MB. The browser downscales before upload; this script does not, so this run will cost more tokens than the app would.`,
    );
  }
  return { data: bytes.toString("base64"), mediaType, timestamp };
}

function fail(message: string): never {
  console.error(`\n✗ ${message}`);
  process.exit(1);
}

/**
 * Structured outputs accept only a subset of JSON Schema. Catching a violation
 * here costs nothing; letting it reach the API costs a 400 mid-analysis.
 */
const UNSUPPORTED = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "minItems",
  "maxItems",
  "uniqueItems",
  "patternProperties",
];

function assertSupportedSchema(schema: Record<string, any>, at = "$"): string[] {
  const problems: string[] = [];
  for (const keyword of UNSUPPORTED) {
    if (keyword in schema) problems.push(`${at} uses unsupported keyword "${keyword}"`);
  }
  if (schema.type === "object") {
    if (schema.additionalProperties !== false) {
      problems.push(`${at} must set additionalProperties: false`);
    }
    const declared = Object.keys(schema.properties ?? {});
    const required: string[] = schema.required ?? [];
    for (const key of declared) {
      if (!required.includes(key)) problems.push(`${at}.${key} is not listed in required`);
      problems.push(...assertSupportedSchema(schema.properties[key], `${at}.${key}`));
    }
  } else if (schema.type === "array" && schema.items) {
    problems.push(...assertSupportedSchema(schema.items, `${at}[]`));
  }
  return problems;
}

/**
 * Walks the schema's `required` lists against the response. Catches the two
 * failure modes worth knowing about: the API silently accepting a schema it
 * only partly honors, and the model returning a field as an empty string.
 */
function checkContract(schema: Record<string, any>, value: any, at = "$"): string[] {
  const problems: string[] = [];

  if (schema.type === "object") {
    if (typeof value !== "object" || value === null) return [`${at} should be an object`];
    for (const key of schema.required ?? []) {
      const child = schema.properties?.[key];
      if (!(key in value)) {
        problems.push(`${at}.${key} is missing`);
        continue;
      }
      problems.push(...checkContract(child, value[key], `${at}.${key}`));
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) return [`${at} should be an array`];
    if (value.length === 0) problems.push(`${at} came back empty`);
    value.forEach((item, i) => problems.push(...checkContract(schema.items, item, `${at}[${i}]`)));
  } else if (schema.type === "string") {
    if (typeof value !== "string") problems.push(`${at} should be a string`);
    else if (!value.trim()) problems.push(`${at} came back blank`);
  }

  return problems;
}

async function main() {
  const args = process.argv.slice(2);
  if (!args.length) {
    console.error("Usage: npm run smoke -- ./photo.jpg   |   npm run smoke -- --frames ./frames/");
    process.exit(2);
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("ANTHROPIC_API_KEY is not set. Export it and run again.");
    process.exit(2);
  }

  for (const [name, schema] of [
    ["image", imageSchema],
    ["video", videoSchema],
  ] as const) {
    const problems = assertSupportedSchema(schema as Record<string, any>);
    if (problems.length) {
      console.error(`The ${name} schema is outside what structured outputs accept:`);
      for (const p of problems) console.error(`   ${p}`);
      fail("Fix src/schemas.ts before calling the API.");
    }
  }
  console.log("✓ both schemas are within the structured-output subset");

  const framesMode = args[0] === "--frames";
  const target = framesMode ? args[1] : args[0];
  if (!target || !fs.existsSync(target)) fail(`${target ?? "(nothing)"} does not exist.`);

  let request: Parameters<typeof analyze>[1];
  if (framesMode) {
    const files = fs
      .readdirSync(target)
      .filter((f) => path.extname(f).toLowerCase() in MEDIA_BY_EXT)
      .sort()
      .map((f) => path.join(target, f));
    if (!files.length) fail(`No JPEG, PNG, or WebP frames found in ${target}.`);

    request = {
      kind: "video",
      // Timestamps are synthetic here — the app derives real ones from the video.
      frames: files.map((f, i) => readFrame(f, i * 0.5)),
      meta: { source: `${files.length} frames from ${target}`, note: "timestamps are approximate" },
      target: "any capable model",
    };
    console.log(`Analyzing ${files.length} frames as a clip on ${MODEL}…`);
  } else {
    request = {
      kind: "image",
      frames: [readFrame(target)],
      meta: { filename: path.basename(target), file_size: `${fs.statSync(target).size} bytes` },
      target: "any capable model",
    };
    console.log(`Analyzing ${path.basename(target)} on ${MODEL}…`);
  }

  const started = Date.now();
  let result: any = null;
  let failure: string | null = null;

  const emit = (event: StreamEvent) => {
    if (event.type === "status") process.stderr.write(`\n  ${event.message}`);
    else if (event.type === "progress") process.stderr.write(`\r  …${event.chars} chars`);
    else if (event.type === "error") failure = event.message;
    else if (event.type === "result") result = { data: event.data, usage: event.usage };
  };

  try {
    await analyze(new Anthropic(), request, emit);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  process.stderr.write("\n\n");
  if (failure) fail(failure);
  if (!result) fail("The analysis produced no result.");

  const schema = request.kind === "video" ? videoSchema : imageSchema;
  const problems = checkContract(schema as Record<string, any>, result.data);

  console.log("─".repeat(72));
  console.log(result.data.headline);
  console.log("─".repeat(72));
  console.log("\nUNIVERSAL PROMPT\n");
  console.log(result.data.prompts?.universal ?? "(missing)");
  console.log(`\nconfidence: ${result.data.confidence}`);
  console.log(
    `tokens: ${result.usage.input_tokens} in / ${result.usage.output_tokens} out` +
      (result.usage.cache_read_input_tokens ? ` (${result.usage.cache_read_input_tokens} cached)` : "") +
      ` · ${elapsed}s`,
  );

  const out = `promptlens-smoke-${Date.now()}.json`;
  fs.writeFileSync(out, JSON.stringify(result.data, null, 2));
  console.log(`full analysis written to ${out}`);

  if (problems.length) {
    console.error(`\n✗ The response did not fully satisfy the schema (${problems.length} problems):`);
    for (const p of problems.slice(0, 25)) console.error(`   ${p}`);
    if (problems.length > 25) console.error(`   …and ${problems.length - 25} more`);
    process.exit(1);
  }

  console.log("\n✓ Live call succeeded and every field in the schema came back populated.");
}

void main();
