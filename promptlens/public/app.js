// PromptLens client. Decodes media in the browser, ships only sampled stills to
// the server, and renders the structured analysis it streams back.

const MAX_IMAGE_EDGE = 1536; // long edge sent for a still
const MAX_FRAME_EDGE = 1024; // long edge sent per video frame
const IMAGE_QUALITY = 0.92;
const FRAME_QUALITY = 0.85;

const el = (id) => document.getElementById(id);
const ui = {
  dropzone: el("dropzone"),
  fileInput: el("fileInput"),
  preview: el("preview"),
  previewName: el("previewName"),
  previewMeta: el("previewMeta"),
  previewBody: el("previewBody"),
  clearBtn: el("clearBtn"),
  frameField: el("frameField"),
  frameCount: el("frameCount"),
  target: el("target"),
  notes: el("notes"),
  analyzeBtn: el("analyzeBtn"),
  status: el("status"),
  statusText: el("statusText"),
  statusSub: el("statusSub"),
  error: el("error"),
  results: el("results"),
  modelBadge: el("modelBadge"),
  configBanner: el("configBanner"),
};

/** @type {{kind:'image'|'video', file:File, frames:{dataUrl:string,timestamp?:number}[], meta:Object}|null} */
let source = null;
let busy = false;

/* ------------------------------------------------------------------ intake */

ui.dropzone.addEventListener("click", () => ui.fileInput.click());
ui.dropzone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    ui.fileInput.click();
  }
});
ui.fileInput.addEventListener("change", () => {
  if (ui.fileInput.files?.[0]) void ingest(ui.fileInput.files[0]);
});

for (const type of ["dragenter", "dragover"]) {
  ui.dropzone.addEventListener(type, (e) => {
    e.preventDefault();
    ui.dropzone.classList.add("dragging");
  });
}
for (const type of ["dragleave", "drop"]) {
  ui.dropzone.addEventListener(type, (e) => {
    e.preventDefault();
    ui.dropzone.classList.remove("dragging");
  });
}
ui.dropzone.addEventListener("drop", (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (file) void ingest(file);
});

ui.clearBtn.addEventListener("click", reset);
ui.frameCount.addEventListener("change", () => {
  if (source?.kind === "video") void ingest(source.file);
});
ui.analyzeBtn.addEventListener("click", () => void run());

function reset() {
  source = null;
  ui.fileInput.value = "";
  ui.preview.hidden = true;
  ui.previewBody.replaceChildren();
  ui.dropzone.hidden = false;
  ui.frameField.hidden = true;
  ui.analyzeBtn.disabled = true;
  ui.results.hidden = true;
  ui.results.replaceChildren();
  hideError();
}

async function ingest(file) {
  if (busy) return;
  hideError();
  ui.results.hidden = true;
  ui.results.replaceChildren();

  const isVideo = file.type.startsWith("video/") || /\.(mp4|webm|mov|m4v|ogv)$/i.test(file.name);
  const isImage = file.type.startsWith("image/") || /\.(jpe?g|png|webp|gif|avif|bmp)$/i.test(file.name);

  if (!isVideo && !isImage) {
    showError("That file type isn't supported. Use a JPEG, PNG, WebP, MP4, WebM, or MOV.");
    return;
  }

  showStatus(isVideo ? "Decoding video…" : "Reading image…", "");
  ui.analyzeBtn.disabled = true;

  try {
    source = isVideo ? await ingestVideo(file) : await ingestImage(file);
    renderPreview();
    ui.analyzeBtn.disabled = false;
  } catch (err) {
    source = null;
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    hideStatus();
  }
}

/* ------------------------------------------------------------ media decode */

function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("The browser could not decode that image."));
    };
    img.src = url;
  });
}

function drawScaled(sourceEl, sourceW, sourceH, maxEdge, quality) {
  const scale = Math.min(1, maxEdge / Math.max(sourceW, sourceH));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(sourceW * scale));
  canvas.height = Math.max(1, Math.round(sourceH * scale));
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(sourceEl, 0, 0, canvas.width, canvas.height);
  return { dataUrl: canvas.toDataURL("image/jpeg", quality), width: canvas.width, height: canvas.height };
}

async function ingestImage(file) {
  const img = await loadImageElement(file);
  const { dataUrl, width, height } = drawScaled(
    img,
    img.naturalWidth,
    img.naturalHeight,
    MAX_IMAGE_EDGE,
    IMAGE_QUALITY,
  );
  return {
    kind: "image",
    file,
    frames: [{ dataUrl }],
    meta: {
      filename: file.name,
      original_dimensions: `${img.naturalWidth}x${img.naturalHeight}`,
      analyzed_dimensions: `${width}x${height}`,
      aspect_ratio: ratio(img.naturalWidth, img.naturalHeight),
      file_size: formatBytes(file.size),
    },
  };
}

function loadVideoElement(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.preload = "auto";
    video.muted = true;
    video.playsInline = true;
    video.crossOrigin = "anonymous";
    video.addEventListener("loadeddata", () => resolve({ video, url }), { once: true });
    video.addEventListener(
      "error",
      () => {
        URL.revokeObjectURL(url);
        reject(
          new Error(
            "The browser could not decode that video. Most browsers can't read HEVC/H.265 or ProRes — re-encode to H.264 MP4 or WebM and try again.",
          ),
        );
      },
      { once: true },
    );
    video.src = url;
  });
}

function seekTo(video, time) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out seeking to ${time.toFixed(1)}s.`)), 12000);
    const done = () => {
      clearTimeout(timer);
      // One rAF gives the compositor a beat to present the decoded frame.
      requestAnimationFrame(() => resolve());
    };
    video.addEventListener("seeked", done, { once: true });
    video.currentTime = Math.max(0, time);
  });
}

async function ingestVideo(file) {
  const { video, url } = await loadVideoElement(file);
  try {
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    if (!duration) {
      throw new Error("That video reports no duration, so frames can't be sampled from it.");
    }

    const count = Math.min(Number(ui.frameCount.value) || 9, 24);
    const frames = [];
    for (let i = 0; i < count; i++) {
      // Sample at bin midpoints: avoids a black first frame and an empty tail.
      const t = (duration * (i + 0.5)) / count;
      showStatus("Extracting frames…", `frame ${i + 1} of ${count} at ${t.toFixed(1)}s`);
      await seekTo(video, t);
      const { dataUrl } = drawScaled(
        video,
        video.videoWidth,
        video.videoHeight,
        MAX_FRAME_EDGE,
        FRAME_QUALITY,
      );
      frames.push({ dataUrl, timestamp: Number(t.toFixed(2)) });
    }

    return {
      kind: "video",
      file,
      frames,
      meta: {
        filename: file.name,
        duration: `${duration.toFixed(2)}s`,
        original_dimensions: `${video.videoWidth}x${video.videoHeight}`,
        aspect_ratio: ratio(video.videoWidth, video.videoHeight),
        frames_sampled: frames.length,
        sampling: "evenly spaced across the full clip",
        file_size: formatBytes(file.size),
      },
    };
  } finally {
    URL.revokeObjectURL(url);
    video.src = "";
  }
}

/* ----------------------------------------------------------------- preview */

function renderPreview() {
  ui.dropzone.hidden = true;
  ui.preview.hidden = false;
  ui.frameField.hidden = source.kind !== "video";
  ui.previewName.textContent = source.file.name;
  ui.previewMeta.textContent = Object.entries(source.meta)
    .filter(([k]) => k !== "filename")
    .map(([k, v]) => `${k.replace(/_/g, " ")} ${v}`)
    .join("  ·  ");

  ui.previewBody.replaceChildren();
  if (source.kind === "image") {
    const img = new Image();
    img.src = source.frames[0].dataUrl;
    img.alt = "Selected image";
    ui.previewBody.append(img);
  } else {
    const strip = document.createElement("div");
    strip.className = "filmstrip";
    for (const frame of source.frames) {
      const fig = document.createElement("figure");
      const img = new Image();
      img.src = frame.dataUrl;
      img.alt = `Frame at ${frame.timestamp}s`;
      const cap = document.createElement("figcaption");
      cap.textContent = `${frame.timestamp.toFixed(1)}s`;
      fig.append(img, cap);
      strip.append(fig);
    }
    ui.previewBody.append(strip);
  }
}

/* ---------------------------------------------------------------- analysis */

async function run() {
  if (!source || busy) return;
  busy = true;
  hideError();
  ui.analyzeBtn.disabled = true;
  ui.results.hidden = true;
  ui.results.replaceChildren();
  showStatus("Sending frames…", "");

  try {
    const response = await fetch("/api/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: source.kind,
        frames: source.frames,
        meta: source.meta,
        target: ui.target.value,
        notes: ui.notes.value,
      }),
    });

    if (!response.ok || !response.body) {
      throw new Error(`The server responded with ${response.status}.`);
    }

    await consumeStream(response.body, (event) => {
      if (event.type === "status") showStatus(event.message, "");
      else if (event.type === "progress")
        showStatus(ui.statusText.textContent, `${event.chars.toLocaleString()} characters written`);
      else if (event.type === "error") throw new Error(event.message);
      else if (event.type === "result") {
        hideStatus();
        renderResults(event.data, event.usage);
      }
    });
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    busy = false;
    ui.analyzeBtn.disabled = false;
    hideStatus();
  }
}

async function consumeStream(body, onEvent) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let split;
    while ((split = buffer.indexOf("\n\n")) !== -1) {
      const chunk = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      for (const line of chunk.split("\n")) {
        if (!line.startsWith("data:")) continue; // ignore keep-alive comments
        onEvent(JSON.parse(line.slice(5).trim()));
      }
    }
  }
}

/* --------------------------------------------------------------- rendering */

function renderResults(data, usage) {
  const frag = document.createDocumentFragment();
  const isVideo = source.kind === "video";

  frag.append(headlineCard(data, usage));

  const prompts = data.prompts ?? {};
  frag.append(sectionTitle("Prompts"));
  frag.append(promptCard("Universal prompt", prompts.universal, { hero: true, hint: "start here" }));

  const grid = document.createElement("div");
  grid.className = "prompt-grid";
  if (isVideo) {
    grid.append(
      promptCard("Sora", prompts.sora),
      promptCard("Veo", prompts.veo),
      promptCard("Runway / Kling", prompts.runway_kling, { hint: "image-to-video" }),
      promptCard("Start frame", prompts.start_frame, { hint: "generate this first" }),
      promptCard("Negative prompt", prompts.negative_prompt),
    );
  } else {
    grid.append(
      promptCard("Midjourney", prompts.midjourney?.prompt, {
        sub: prompts.midjourney?.parameters ? { label: "Parameters", value: prompts.midjourney.parameters } : null,
      }),
      promptCard("Flux / Stable Diffusion", prompts.diffusion?.prompt, {
        sub: prompts.diffusion?.negative_prompt
          ? { label: "Negative prompt", value: prompts.diffusion.negative_prompt }
          : null,
      }),
      promptCard("Natural language", prompts.natural_language, { hint: "GPT Image, Gemini, Ideogram" }),
    );
  }
  frag.append(grid);

  if (isVideo && Array.isArray(data.timeline) && data.timeline.length) {
    frag.append(sectionTitle("Shot breakdown"));
    frag.append(timelineCard(data.timeline));
  }

  frag.append(sectionTitle("What the model saw"));
  const breakdown = document.createElement("div");
  breakdown.className = "grid";
  breakdown.append(
    definitionCard("Subject", data.subject, {
      primary: "Primary",
      secondary: "Also in frame",
      arrangement: "Arrangement",
      appearance: "Appearance",
      expression_or_state: "Pose / state",
    }),
    definitionCard("Scene", data.scene, {
      setting: "Setting",
      details: "Details",
      time_of_day: "Time of day",
      atmosphere: "Atmosphere",
    }),
    definitionCard("Composition", data.composition, {
      shot_size: "Shot size",
      camera_angle: "Angle",
      framing: "Framing",
      focal_point: "Focal point",
      depth: "Depth",
      aspect_ratio: "Aspect",
      negative_space: "Negative space",
    }),
    definitionCard("Lighting", data.lighting, {
      key_light: "Key",
      quality: "Quality",
      fill_and_rim: "Fill / rim",
      contrast: "Contrast",
      practical_sources: "Practicals",
    }),
    colorCard(data.color),
    definitionCard("Style", data.style, {
      medium: "Medium",
      genre: "Genre",
      rendering: "Rendering",
      texture_and_grain: "Texture",
      era: "Era",
    }),
    definitionCard("Optics", data.optics, {
      camera_type: "Camera",
      focal_length: "Focal length",
      depth_of_field: "Depth of field",
      motion_blur: "Motion blur",
      artifacts: "Artifacts",
    }),
  );
  if (isVideo) {
    breakdown.append(
      definitionCard("Motion", data.motion, {
        camera_movement: "Camera",
        subject_motion: "Subject",
        pacing: "Pacing",
        shot_count: "Shots",
        transitions: "Transitions",
        frame_rate_feel: "Cadence",
      }),
      definitionCard("Implied audio", data.audio_hints, {
        diegetic: "Ambient",
        music: "Music",
        dialogue: "Dialogue",
      }),
    );
  }
  breakdown.append(
    definitionCard("Text & post", { text: data.text_and_graphics?.description, post: data.post_processing }, {
      text: "On-image text",
      post: "Post effects",
    }),
    listCard("Replication notes", data.replication_tips),
    listCard("Unverifiable", data.uncertainties),
    tagCard("Keywords", data.keywords),
  );
  frag.append(breakdown);

  frag.append(actionsRow(data));

  ui.results.replaceChildren(frag);
  ui.results.hidden = false;
  ui.results.scrollIntoView({ behavior: "smooth", block: "start" });
}

function headlineCard(data, usage) {
  const card = document.createElement("div");
  card.className = "headline-card";

  const h2 = document.createElement("h2");
  h2.textContent = data.headline ?? "Analysis complete";
  card.append(h2);

  const chips = document.createElement("div");
  chips.className = "chips";
  if (data.confidence) {
    chips.append(chip(`${data.confidence} confidence`, `confidence-${data.confidence}`));
  }
  if (data.style?.medium) chips.append(chip(data.style.medium));
  if (data.composition?.aspect_ratio) chips.append(chip(data.composition.aspect_ratio));
  if (source.kind === "video") chips.append(chip(`${source.frames.length} frames sampled`));
  if (usage) {
    chips.append(chip(`${usage.input_tokens.toLocaleString()} in / ${usage.output_tokens.toLocaleString()} out`));
  }
  card.append(chips);
  return card;
}

function chip(text, extra) {
  const span = document.createElement("span");
  span.className = extra ? `chip ${extra}` : "chip";
  span.textContent = text;
  return span;
}

function sectionTitle(text) {
  const p = document.createElement("p");
  p.className = "section-title";
  p.textContent = text;
  return p;
}

function promptCard(title, text, options = {}) {
  const card = document.createElement("div");
  card.className = options.hero ? "prompt-card hero" : "prompt-card";

  const head = document.createElement("div");
  head.className = "prompt-head";
  const h3 = document.createElement("h3");
  h3.textContent = title;
  if (options.hint) {
    const hint = document.createElement("span");
    hint.className = "hint";
    hint.textContent = options.hint;
    h3.append(hint);
  }

  const full = options.sub ? `${text ?? ""}\n${options.sub.value}`.trim() : (text ?? "");
  head.append(h3, copyButton(full));

  const body = document.createElement("pre");
  body.className = "prompt-body";
  body.textContent = text || "—";

  card.append(head, body);

  if (options.sub) {
    const wrap = document.createElement("div");
    wrap.className = "prompt-sub";
    const label = document.createElement("p");
    label.className = "prompt-sub-label";
    label.textContent = options.sub.label;
    const code = document.createElement("code");
    code.textContent = options.sub.value;
    wrap.append(label, code);
    card.append(wrap);
  }
  return card;
}

function copyButton(text, label = "Copy") {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "copy-btn";
  btn.textContent = label;
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.append(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    btn.textContent = "Copied";
    btn.classList.add("copied");
    setTimeout(() => {
      btn.textContent = label;
      btn.classList.remove("copied");
    }, 1600);
  });
  return btn;
}

function definitionCard(title, obj, labels) {
  const card = document.createElement("div");
  card.className = "card";
  const h3 = document.createElement("h3");
  h3.textContent = title;
  const dl = document.createElement("dl");

  for (const [key, label] of Object.entries(labels)) {
    const value = obj?.[key];
    const text = Array.isArray(value) ? value.filter(Boolean).join(", ") : value;
    if (!text) continue;
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = text;
    dl.append(dt, dd);
  }

  card.append(h3, dl);
  return card;
}

function colorCard(color) {
  const card = document.createElement("div");
  card.className = "card";
  const h3 = document.createElement("h3");
  h3.textContent = "Color";
  card.append(h3);

  if (Array.isArray(color?.palette) && color.palette.length) {
    const row = document.createElement("div");
    row.className = "swatches";
    for (const entry of color.palette) {
      const hex = typeof entry?.hex === "string" && /^#[0-9a-f]{3,8}$/i.test(entry.hex.trim())
        ? entry.hex.trim()
        : "#333333";
      const sw = document.createElement("span");
      sw.className = "swatch";
      const dot = document.createElement("i");
      dot.style.background = hex;
      const label = document.createElement("span");
      label.textContent = `${hex} · ${entry?.role ?? ""}`.trim();
      sw.append(dot, label);
      row.append(sw);
    }
    card.append(row);
  }

  const dl = definitionCard("", color, {
    grading: "Grading",
    saturation: "Saturation",
    temperature: "Temperature",
    contrast_notes: "Contrast",
  }).querySelector("dl");
  card.append(dl);
  return card;
}

function listCard(title, items) {
  if (!Array.isArray(items) || !items.length) return document.createDocumentFragment();
  const card = document.createElement("div");
  card.className = "card";
  const h3 = document.createElement("h3");
  h3.textContent = title;
  const ul = document.createElement("ul");
  for (const item of items) {
    if (!item) continue;
    const li = document.createElement("li");
    li.textContent = item;
    ul.append(li);
  }
  card.append(h3, ul);
  return card;
}

function tagCard(title, items) {
  if (!Array.isArray(items) || !items.length) return document.createDocumentFragment();
  const card = document.createElement("div");
  card.className = "card";
  const h3 = document.createElement("h3");
  h3.textContent = title;
  const wrap = document.createElement("div");
  wrap.className = "tags";
  for (const item of items) {
    if (!item) continue;
    const tag = document.createElement("span");
    tag.className = "tag";
    tag.textContent = item;
    wrap.append(tag);
  }
  card.append(h3, wrap);
  return card;
}

function timelineCard(timeline) {
  const card = document.createElement("div");
  card.className = "card";
  const wrap = document.createElement("div");
  wrap.className = "timeline";

  timeline.forEach((beat, i) => {
    const row = document.createElement("div");
    row.className = "beat";

    const frame = source.frames[i];
    if (frame) {
      const img = new Image();
      img.src = frame.dataUrl;
      img.alt = `Frame at ${beat.timestamp ?? ""}`;
      row.append(img);
    } else {
      row.append(document.createElement("div"));
    }

    const text = document.createElement("div");
    const time = document.createElement("p");
    time.className = "beat-time";
    time.textContent = beat.timestamp ?? "";
    const desc = document.createElement("p");
    desc.textContent = beat.description ?? "";
    text.append(time, desc);
    row.append(text);
    wrap.append(row);
  });

  card.append(wrap);
  return card;
}

function actionsRow(data) {
  const row = document.createElement("div");
  row.className = "actions";

  row.append(copyButton(JSON.stringify(data, null, 2), "Copy full JSON"));

  const download = document.createElement("button");
  download.type = "button";
  download.className = "copy-btn";
  download.textContent = "Download JSON";
  download.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${source.file.name.replace(/\.[^.]+$/, "")}-promptlens.json`;
    a.click();
    URL.revokeObjectURL(url);
  });
  row.append(download);

  const again = document.createElement("button");
  again.type = "button";
  again.className = "copy-btn";
  again.textContent = "Run again";
  again.addEventListener("click", () => void run());
  row.append(again);

  return row;
}

/* -------------------------------------------------------------- ui helpers */

function showStatus(text, sub) {
  ui.status.hidden = false;
  ui.statusText.textContent = text;
  ui.statusSub.textContent = sub ?? "";
}

function hideStatus() {
  ui.status.hidden = true;
}

function showError(message) {
  ui.error.hidden = false;
  ui.error.textContent = message;
}

function hideError() {
  ui.error.hidden = true;
  ui.error.textContent = "";
}

function ratio(w, h) {
  if (!w || !h) return "unknown";
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const d = gcd(w, h);
  return `${w / d}:${h / d}`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/* ------------------------------------------------------------------- boot */

fetch("/api/health")
  .then((r) => r.json())
  .then((health) => {
    ui.modelBadge.textContent = health.model;
    ui.modelBadge.hidden = false;
    if (!health.configured) {
      ui.configBanner.innerHTML =
        "No API key on the server. Set <code>ANTHROPIC_API_KEY</code> and restart before analyzing.";
      ui.configBanner.hidden = false;
    }
  })
  .catch(() => {});
