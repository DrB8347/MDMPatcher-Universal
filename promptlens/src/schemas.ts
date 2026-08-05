/**
 * JSON schemas for structured analysis output.
 *
 * These are passed to the Messages API via `output_config.format`, so they must
 * stay inside the supported subset: every object needs `additionalProperties:
 * false` and a complete `required` list, and numeric/string constraints
 * (minimum, maxLength, ...) are not allowed.
 */

type Schema = Record<string, unknown>;

const str = (description: string): Schema => ({ type: "string", description });
const strList = (description: string): Schema => ({
  type: "array",
  description,
  items: { type: "string" },
});

const object = (description: string, properties: Record<string, Schema>): Schema => ({
  type: "object",
  description,
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

const subject = object("Who or what the piece is actually about.", {
  primary: str("The main subject, described concretely enough to redraw it."),
  secondary: strList("Supporting subjects or objects that share the frame."),
  arrangement: str("How many subjects there are and how they are positioned relative to each other."),
  appearance: str(
    "Wardrobe, materials, surfaces, and finish. Describe a recognizable person by attributes (age range, build, hair, clothing) rather than by name.",
  ),
  expression_or_state: str("Pose, gesture, expression, or physical state of the subject."),
});

const scene = object("The world the subject sits in.", {
  setting: str("Location type and scale, e.g. 'cramped tenement kitchen' or 'open salt flat'."),
  details: strList("Set dressing and background elements a recreation would need."),
  time_of_day: str("Apparent time of day, or 'indeterminate' if there is no evidence."),
  atmosphere: str("Weather, haze, smoke, particulates, or other volumetric conditions."),
});

const composition = object("How the frame is built.", {
  shot_size: str("Extreme close-up, close-up, medium, wide, extreme wide, etc."),
  camera_angle: str("Eye level, low angle, high angle, overhead, dutch tilt, etc."),
  framing: str("How the subject is placed in frame and what compositional logic is at work."),
  focal_point: str("Where the eye lands first and what pulls it there."),
  depth: str("Foreground / midground / background layering and separation."),
  aspect_ratio: str("Best guess at aspect ratio, expressed as a ratio like '16:9' or '4:5'."),
  negative_space: str("How empty space is used, or 'minimal' if the frame is dense."),
});

const lighting = object("The lighting setup, described as a gaffer would.", {
  key_light: str("Direction, height, and apparent size of the key light."),
  quality: str("Hard, soft, diffused, specular, and what modifier that implies."),
  fill_and_rim: str("Fill level, rim/kicker/backlight presence, and their effect."),
  contrast: str("Overall contrast ratio and how deep the shadows sit."),
  practical_sources: strList("Visible or implied light sources inside the frame."),
});

const color = object("Color treatment.", {
  palette: {
    type: "array",
    description: "Four to seven dominant colors, sampled by eye.",
    items: object("A single color in the palette.", {
      hex: str("Approximate hex value, e.g. '#c0392b'."),
      role: str("What this color does in the image, e.g. 'skin tone', 'accent', 'shadow'."),
    }),
  },
  grading: str("Grade character: teal-orange, bleach bypass, cross-process, natural, etc."),
  saturation: str("Saturation level and whether it is uniform across the frame."),
  temperature: str("Overall white balance and any warm/cool split between areas."),
  contrast_notes: str("Notable color contrasts or complementary relationships."),
});

const style = object("Medium and stylistic lineage.", {
  medium: str("Photograph, 3D render, oil painting, cel animation, collage, etc."),
  genre: str(
    "Genre or visual tradition. Describe the look rather than naming a living artist or a trademarked property.",
  ),
  rendering: str("Line quality, brushwork, shader behavior, or render engine characteristics."),
  texture_and_grain: str("Film grain, noise, canvas tooth, halftone, compression artifacts."),
  era: str("Period the look evokes and the evidence for it."),
});

const optics = object("Camera and lens characteristics, real or simulated.", {
  camera_type: str("Format and body class the look implies, or 'not photographic'."),
  focal_length: str("Apparent focal length in 35mm-equivalent millimeters, with reasoning cues."),
  depth_of_field: str("Aperture feel and where the focus falls off."),
  motion_blur: str("Presence and character of motion blur, or 'none'."),
  artifacts: strList("Lens flare, chromatic aberration, vignetting, bokeh shape, distortion."),
});

const promptPack = object("Ready-to-paste prompts, tuned per generator.", {
  universal: str(
    "A dense, self-contained paragraph that would reproduce this piece on any capable model. This is the primary deliverable.",
  ),
  midjourney: object("Midjourney-flavored prompt.", {
    prompt: str("Comma-weighted phrase stack, front-loaded with the subject."),
    parameters: str("Parameter string such as '--ar 3:2 --style raw --stylize 250'."),
  }),
  diffusion: object("Flux / Stable Diffusion style prompt.", {
    prompt: str("Tag-and-phrase prompt with the highest-signal terms first."),
    negative_prompt: str("Terms to suppress, chosen from what would plausibly go wrong here."),
  }),
  natural_language: str(
    "A conversational prompt for models that prefer plain description (GPT Image, Gemini, Ideogram).",
  ),
});

const shared: Record<string, Schema> = {
  headline: str("One sentence a person could read and picture the piece."),
  confidence: {
    type: "string",
    description: "How confident you are that these prompts would reproduce the input.",
    enum: ["low", "medium", "high"],
  },
  subject,
  scene,
  composition,
  lighting,
  color,
  style,
  optics,
  text_and_graphics: object("On-image text, logos, UI, or graphic overlays.", {
    present: { type: "boolean", description: "Whether any text or graphic overlay is visible." },
    description: str("What it says and how it is set, or 'none' if absent."),
  }),
  post_processing: strList("Post effects: vignette, halation, bloom, glitch, dust, scanlines, etc."),
  keywords: strList("Twelve to twenty high-signal tags for search, remixing, or tag-based models."),
  replication_tips: strList(
    "Practical notes on what is hardest to reproduce and how to steer a model toward it.",
  ),
  uncertainties: strList("Things you could not determine from the input, stated plainly."),
};

export const imageSchema: Schema = {
  type: "object",
  properties: {
    ...shared,
    prompts: promptPack,
  },
  required: [...Object.keys(shared), "prompts"],
  additionalProperties: false,
};

const motion = object("How the shot moves.", {
  camera_movement: str("Static, pan, tilt, dolly, truck, crane, handheld, gimbal, zoom, or a combination."),
  subject_motion: str("What the subject does across the clip and at what speed."),
  pacing: str("Cut rhythm and energy: single continuous take, slow build, rapid montage, etc."),
  shot_count: str("How many distinct shots the sampled frames imply."),
  transitions: strList("Cuts, dissolves, whip pans, match cuts, or 'single unbroken take'."),
  frame_rate_feel: str("Motion cadence: 24fps filmic, 60fps video, undercranked, slow motion, stop motion."),
});

const timeline: Schema = {
  type: "array",
  description: "Beat-by-beat account, one entry per sampled frame, in order.",
  items: object("One sampled moment.", {
    timestamp: str("Timestamp of this frame, formatted as seconds with one decimal, e.g. '3.4s'."),
    description: str("What is happening and what changed since the previous beat."),
  }),
};

const videoPromptPack = object("Ready-to-paste prompts for video generators.", {
  universal: str(
    "A dense, self-contained video prompt covering subject, motion, camera, and look. The primary deliverable.",
  ),
  sora: str("Prompt phrased for Sora-style models: narrative, cinematic, motion-forward."),
  veo: str("Prompt phrased for Veo-style models: explicit camera and subject-motion directives."),
  runway_kling: str("Prompt phrased for image-to-video models, assuming a start frame is supplied."),
  start_frame: str("An image prompt that would generate a usable first frame for image-to-video workflows."),
  negative_prompt: str("Motion and quality artifacts to suppress, e.g. warping, flicker, morphing hands."),
});

export const videoSchema: Schema = {
  type: "object",
  properties: {
    ...shared,
    motion,
    timeline,
    audio_hints: object("What the soundtrack likely contains, inferred from the visuals only.", {
      diegetic: str("Ambient and source sound the scene implies."),
      music: str("Score or music character the cutting and mood suggest, or 'likely none'."),
      dialogue: str("Whether anyone appears to be speaking, and in what register."),
    }),
    prompts: videoPromptPack,
  },
  required: [
    ...Object.keys(shared),
    "motion",
    "timeline",
    "audio_hints",
    "prompts",
  ],
  additionalProperties: false,
};
