# PromptLens

A web app that takes an image or a video and reverse-engineers the prompt that would recreate it.

Drop in a still and you get a dense universal prompt plus tuned variants for Midjourney, Flux/Stable Diffusion, and natural-language models — along with the analysis behind them: composition, lighting setup, color palette with swatches, lens and optics, medium and era, post-processing. Drop in a video and you additionally get camera movement, subject motion, pacing and cuts, a beat-by-beat shot breakdown aligned to the sampled frames, implied audio, and prompts shaped for Sora, Veo, and image-to-video models.

## Running it

```bash
npm install
export ANTHROPIC_API_KEY=sk-ant-...     # or copy .env.example and source it
npm run dev                             # http://localhost:3000
```

For a compiled build: `npm run build && npm start`.

Node 20 or newer.

## Verifying the live path

`npm run smoke` runs one real analysis through the same code path the server uses and checks the result, so you can confirm the API side works without clicking through the UI:

```bash
npm run smoke -- ./photo.jpg          # a still
npm run smoke -- --frames ./frames/   # a directory of stills, analyzed as a clip
```

It does three things in order, and exits non-zero if any of them fail:

1. **Pre-flight** — walks both schemas for anything outside the subset structured outputs accepts (`minItems`, `pattern`, a missing `additionalProperties: false`, a property left out of `required`). This runs before the API call, so a schema mistake costs nothing instead of a 400 mid-analysis.
2. **The call** — streams a real analysis and prints the headline, the universal prompt, confidence, token usage, and elapsed time. The full object is written to `promptlens-smoke-<timestamp>.json`.
3. **Contract check** — walks the schema's `required` lists against the response and reports the exact path of anything missing, blank, or empty (`$.optics.focal_length is missing`, `$.color.palette[0].hex came back blank`). A field the model quietly skipped is the failure worth catching; a 200 alone doesn't tell you.

The `--frames` mode exists because frame extraction is a browser job — point it at stills you've already pulled from a clip to exercise the video schema and message assembly from the command line. Timestamps are synthetic in that mode; the app derives real ones.

## How it works

```
browser                          server                      Claude API
───────                          ──────                      ──────────
decode media
  image → downscale to 1536px
  video → seek to N timestamps,
          capture each to canvas,
          downscale to 1024px
        │
        └── POST /api/analyze ──▶ validate frames
                                  build multimodal message
                                  stream with a JSON schema ──▶ claude-opus-5
        ◀── SSE progress ────────  forward status + progress
        ◀── SSE result ──────────  parse structured output
render prompts + breakdown
```

**Frames are extracted in the browser.** A video never leaves the machine — only the sampled stills are uploaded. That also means no `ffmpeg` dependency on the server, and the filmstrip you see in the preview is exactly what the model is given.

**Sampling.** Frames are taken at evenly spaced bin midpoints (`duration × (i + 0.5) / n`), which avoids the black first frame and the empty tail that naive even spacing tends to catch. Six frames suits a short single-take clip; twelve to sixteen is better for anything long or fast-cut.

**Structured output.** The analysis comes back through `output_config.format` against a JSON schema (`src/schemas.ts`), so the UI can render fields directly instead of parsing prose. Two schemas exist — the video one adds motion, timeline, and audio sections.

**Streaming.** The request runs on `claude-opus-5` with adaptive thinking at high effort, which can take a while on a dense frame set. The server streams over SSE so the UI shows live progress rather than a spinner of unknown length, with a keep-alive comment every 15s so intermediate proxies don't drop the connection.

**Prompt caching.** The system prompt carries a `cache_control` breakpoint, so repeat analyses in the same session read it from cache rather than reprocessing it.

## Layout

| Path | What's in it |
| --- | --- |
| `src/server.ts` | Express app, request validation, SSE transport |
| `src/analyze.ts` | System prompt, multimodal message assembly, the streaming API call |
| `src/schemas.ts` | JSON schemas for the image and video analyses |
| `src/smoke.ts` | Live verification: schema pre-flight, one real call, contract check |
| `public/app.js` | Frame extraction, SSE client, result rendering |
| `public/styles.css` | Styles |

## Limits and behavior worth knowing

- **Codecs are the browser's.** Chromium and Firefox can't decode HEVC/H.265 or ProRes; those files fail with a message saying so. H.264 MP4 and WebM work everywhere.
- **Request ceiling.** Up to 24 frames and 24MB of image data per request, under the API's 32MB cap. The frame-count selector stays well inside this.
- **Styles are described, not named.** The system prompt asks for attribute-level description rather than naming living artists or trademarked properties — which also transfers better across generators. If the model declines a request outright, the UI says so instead of failing silently.
- **A prompt is an inference, not a recovery.** Even a good reverse-engineered prompt reproduces the *look*, not the original. The analysis includes an explicit confidence rating and a list of things the model couldn't determine from the pixels; both are worth reading before trusting the output.
