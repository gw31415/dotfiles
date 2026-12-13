---
name: motionscript
description: Create, preview, and render programmatic videos in TypeScript/JSX using the MotionScript (`mos`) single-binary CLI. Use when writing, editing, debugging, or rendering animations, product demos, launch videos, or motion graphics with `mos`.
---
<!-- 実行場所: oci か mac (どちらにも mise で入っている。claude.ai からは `reach` スキルで oci に入る)。この行だけが手で足したもので、ほかは `mos skill` の出力 (mos 0.1.2) そのまま。本文は mos の版に依存するので手で編集せず、mos を上げたら `mos skill -o oci/plugins/oci/skills/motionscript/SKILL.md` で再生成してこの行を戻す。 -->

# MotionScript (`mos`)

MotionScript (`mos`) is a single-binary, zero-dependency CLI for rendering programmatic videos from `.tsx`, `.ts`, `.jsx`, and `.js` files on the GPU (Metal / Direct3D 11 / Vulkan + CPU fallback) with native system encoders and audio mixing.

## Core Rules (Read First)

1. **No Node.js, npm, React, DOM, or CSS files.** Only the built-in `"motionscript"` module and relative file imports (`./helper`, `../data.json`) are supported. Never import `react` or npm packages.
2. **`render(frame, props)` must be pure and deterministic.** Frames are rendered in parallel across isolated JS workers. Never mutate shared state across frames.
3. **Hoist assets, sounds, and gradients to module top-level.** Call `loadImage`, `loadSVG`, `parseSVG`, `loadSound`, `loadFont`, `synthSound`, `linearGradient`, `radialGradient`, `conicGradient`, and `stripes` outside `render()` so they are decoded/built once and cached across workers.
4. **Understand DIPs vs pixels.** `width` and `height` are output pixels. `scale` divides them into logical layout units (DIPs): `frame.width = width / scale`, `frame.height = height / scale`. All style dimensions (`fontSize`, `padding`, `width`, `x`, `y`, `radius`) are in DIPs.
   - 16:9 1080p: `width: 1920, height: 1080, scale: 2` → `960 × 540` DIPs
   - 4:5 Social/Mobile: `width: 1080, height: 1350, scale: 2` → `540 × 675` DIPs
   - 9:16 Vertical/Reels: `width: 1080, height: 1920, scale: 2` → `540 × 960` DIPs
   - 1:1 Square: `width: 1080, height: 1080, scale: 2` → `540 × 540` DIPs
5. **Use `frame.exact` (not `frame.index`) for interpolation** so motion is smooth and motion blur works accurately.

## CLI Workflow (Agent Loop)

```sh
# 1. Optional: scaffold starter video.tsx, tsconfig.json, and .motionscript/*.d.ts
mos init my-video

# 2. Validate syntax, imports, resolution, fps, duration, and exports
mos inspect video.tsx --json

# 3. Check available installed fonts on this machine
mos fonts
mos fonts mono

# 4. Fast visual QA: render key frames as PNG and inspect them!
mos still video.tsx --frame 15 -o preview-15.png
mos still video.tsx --frame 120 -o preview-120.png

# 5. Render final MP4 (or .mov / .webm)
mos render video.tsx -o out.mp4

# 6. Interactive native preview window with hot reload (for the user)
mos preview video.tsx
```

Useful `mos render` flags:
- `-o, --output <path>` — output file (`.mp4`, `.mov`, `.m4v`, `.webm`)
- `--width`, `--height`, `--fps`, `--frames`, `--duration` (`6s`, `1500ms`), `--scale`
- `--from <n>`, `--to <n>` — frame range (`[from, to)`)
- `--codec h264|hevc|prores|prores4444|vp9`, `--bitrate 8M`, `--audio-bitrate 192k`
- `--motion-blur <samples>` (e.g. `8`), `--shutter <degrees>` (default `180`)
- `--props '{"title":"Launch"}'` or `--props @data.json`
- `--export <name>` — select a named composition export instead of `default`
- `--renderer auto|gpu|cpu`, `--workers <n>`, `--json`, `--quiet`

## Minimal Composition Template

```tsx
import {
  Audio,
  Box,
  Column,
  Row,
  Sequence,
  Stack,
  Text,
  defineVideo,
  ease,
  interpolate,
  linearGradient,
  spring,
  synthSound,
} from "motionscript"

const kick = synthSound(0.24, (t) => {
  const freq = 45 + 115 * Math.exp(-26 * t)
  const env = Math.exp(-11 * t) * Math.min(t / 0.002, 1)
  return 0.4 * env * Math.sin(2 * Math.PI * freq * t)
})

const accent = linearGradient({ from: "#38bdf8", to: "#a855f7", angle: 135, oklab: true })

export default defineVideo({
  width: 1920,
  height: 1080,
  fps: 60,
  duration: "6s", // number of frames OR string ("6s", "1500ms", "180f")
  scale: 2, // layout space is 960 x 540 DIPs
  background: "#0b0f19",
  defaultProps: {
    title: "MotionScript",
  },
  render(frame, props) {
    return (
      <Stack width="100%" height="100%">
        <Sequence from={0} duration={180}>
          {(seq) => {
            const enter = spring(seq, { duration: 0.5, bounce: 0.2 })
            const fadeOut = interpolate(seq.exact, [155, 179], [1, 0], { easing: ease.inOut })
            return (
              <Column
                width="100%"
                height="100%"
                align="center"
                justify="center"
                gap={16}
                opacity={fadeOut}
              >
                <Audio src={kick} volume={0.75} />
                <Box padding={[6, 14]} radius={999} background={accent} opacity={Math.min(enter * 2, 1)}>
                  <Text fontSize={13} fontWeight="bold" color="#020617" letterSpacing={1.2}>
                    INTRO
                  </Text>
                </Box>
                <Text
                  fontSize={84}
                  fontWeight="black"
                  color="#f8fafc"
                  letterSpacing={-3}
                  y={32 * (1 - enter)}
                  opacity={Math.min(enter * 1.8, 1)}
                >
                  {props.title}
                </Text>
              </Column>
            )
          }}
        </Sequence>
      </Stack>
    )
  },
})
```

## Frame & Animation API

### `Frame` Properties & Methods

- `frame.index` — integer frame index (`0 .. count-1`)
- `frame.exact` — fractional frame index (use for smooth interpolation)
- `frame.time` — milliseconds; `frame.seconds` — seconds
- `frame.progress` — clamped `0..1` across the composition or sequence
- `frame.count` — total frame count; `frame.fps` — frames per second
- `frame.width`, `frame.height` — layout size in DIPs (`pixelWidth / scale`)
- `frame.pixelWidth`, `frame.pixelHeight`, `frame.scale`, `frame.shows`
- `frame.shift(from, duration?)` — returns a shifted `Frame` (great for staggered reveals: `spring(seq.shift(12), "snappy")`)
- `frame.loop(duration)` — returns a looping `Frame` of `duration` frames
- `frame.frames(seconds)` — converts seconds to integer frame count
- Convenience methods on `frame`: `frame.interpolate(...)`, `frame.interpolateColor(...)`, `frame.spring(...)`, `frame.springIn(...)`

### Animation Helpers

- `interpolate(value, inputRange, outputRange, opts?)`
  - `opts`: `{ easing?, extrapolate?, extrapolateLeft?, extrapolateRight? }`
  - `extrapolate` defaults to `"clamp"` (`"clamp" | "extend" | "identity"`).
  - `easing`: `ease.linear`, `ease.in`, `ease.out`, `ease.inOut`, `ease.cubicBezier(x1, y1, x2, y2)`, `ease.bounce(easing?)`, a custom `(t) => number`, or string `"linear" | "in" | "out" | "inOut" | "bounce"`.
- `interpolateColor(value, inputRange, ["#hex1", "#hex2"], opts?)` → color string
- `spring(frameOrIndex, opts?)` → `0..1` (may slightly overshoot if bouncy)
  - Presets: `"smooth"`, `"snappy"` (default), `"bouncy"`
  - Perceptual options: `{ duration?: number (seconds), bounce?: number (0..1), delay?: number (frames) }`
  - Physical options: `{ mass?, stiffness?, damping?, velocity?, precision?, delay?, fps? }`
  - Tip: Because bouncy springs can overshoot `1` or start near `0`, clamp opacity with `Math.min(s * 2, 1)` or `clamp(s, 0, 1)`.
- `springIn(frameOrIndex, frames, opts?)` — scales spring settle time to fit `frames`
- `clamp(v, min, max)`, `lerp(a, b, t)`, `remap(v, inMin, inMax, outMin, outMax)`

## Scenes (`<Sequence>`) & Audio (`<Audio>`)

- `<Sequence from={startFrame} duration={frameCount}>{(seq) => ...}</Sequence>`
  - Only mounts when `seq.shows` is true. Renders inside an absolute full-frame `Layer`, so overlapping sequences naturally layer/crossfade.
  - Omit `duration` to run until the end of the composition.
  - Can also take regular JSX children instead of a render function.
- `<Audio src={soundOrPath} from? duration? volume? start? loop? />`
  - `src`: relative audio file path (`.wav`, `.mp3`, `.ogg`, `.flac`, `.aac`) or a `SoundAsset` from `loadSound` / `synthSound` / `createSound`.
  - Automatically starts at the enclosing `<Sequence>` start unless `from` (local frame offset) is given.
  - `start` skips `start` seconds into the audio file. `volume` defaults to `1` (`0` = silent).
- **Zero-dependency procedural SFX** via `synthSound(durationSeconds, (t, sampleIndex) => sample, sampleRate?)`:
  - Sub-kick: `synthSound(0.25, (t) => 0.4 * Math.exp(-11 * t) * Math.min(t / 0.002, 1) * Math.sin(2 * Math.PI * (42 + 120 * Math.exp(-28 * t)) * t))`
  - Crisp click/tick: `synthSound(0.06, (t) => 0.25 * Math.exp(-65 * t) * Math.min(t / 0.001, 1) * (Math.sin(2 * Math.PI * 1400 * t) + 0.5 * Math.sin(2 * Math.PI * 2600 * t)))`
  - Soft chime: `synthSound(0.6, (t) => 0.22 * Math.exp(-6 * t) * Math.min(t / 0.005, 1) * (Math.sin(2 * Math.PI * 523.25 * t) + 0.5 * Math.sin(2 * Math.PI * 1046.5 * t)))`

## Components Reference

### Layout
- `Box` — generic container
- `Column` — vertical flex container (`gap`, `align`, `justify`)
- `Row` — horizontal flex container (`gap`, `align`, `justify`)
- `Stack` / `ZStack` — overlays children on top of each other
- `Layer` — absolute full-frame overlay layer
- `Grid` — CSS-like grid (`columns`, `rows`, `gap`, `colSpan`, `rowSpan`, `colStart`, `rowStart`)
- `Spacer` — flexible empty space inside `Row`/`Column`
- `Divider` — hairline divider
- `Fragment` (`<>...</>`) — group children without adding a node

### Content & Media
- `Text` — renders text (children should be strings/numbers; for inline mixed styling, use `<RichText>` wrapping `<Text>` children).
- `RichText` — inline styled text spans (`<RichText><Text color="#fff">Hello </Text><Text color="#38bdf8" fontWeight="bold">World</Text></RichText>`).
- `Image` — `{ src: string | ImageAsset | SVGAsset, fit?: "contain"|"cover"|"fill"|"scale-down"|"none", objectPosition?: [x, y], grayscale?: boolean }`
- `SVG` — `{ src: string | SVGAsset, fit? }` (or use `parseSVG("<svg ...>...</svg>")` for inline vector icons/logos)
- `Icon` — `{ src: string | SVGAsset }`
- `Path` — SVG path element `{ d, fill?, stroke?, strokeWidth?, strokeCap?: "butt"|"round"|"square", strokeJoin?, dash?, dashOffset?, trim?: number | [start, end], fillRule? }`. Always give `<Path>` explicit `width` and `height` matching its path coordinate space.
- `Canvas` — imperative 2D drawing `{ draw: (ctx, width, height) => void }`:
  - `ctx.fillRect(x, y, w, h, paint, radius?)`
  - `ctx.strokeRect(x, y, w, h, color, lineWidth?, radius?)`
  - `ctx.line(x0, y0, x1, y1, color, lineWidth?)`
  - `ctx.circle(cx, cy, r, fill?, stroke?, strokeWidth?)`
  - `ctx.fillPath(d, paint, opts?)`, `ctx.strokePath(d, paint, lineWidth?, opts?)`
  - `ctx.shadow(x, y, w, h, { radius?, x?, y?, blur?, spread?, color? })`
  - `ctx.text(str, x, y, { fontSize?, color?, font?, fontWeight?, italic?, maxWidth? })`
  - `ctx.image(src, x, y, w, h, fit?)`
  - `ctx.clip(x, y, w, h, radius, fn)`, `ctx.transform({ x?, y?, rotate?, scale?, scaleX?, scaleY?, skewX?, skewY? }, fn)`
- `Code` — syntax-highlighted code block `{ code, language?, lineNumbers?, highlightLines?: number[] }` (1-based line numbers).
- `Markdown` — rendered markdown `{ content }`
- `Shader` — Kage shader `{ source, uniforms?: Record<string, number | boolean | string | number[]> }`

### Native UI Widgets
- `Button`, `PrimaryButton`, `Badge` — accept `label="..."` or text child
- `Switch` — `{ checked?: boolean, label?: string }`
- `Slider` — `{ value?: number, min?: number, max?: number }`
- `ProgressBar` — `{ value?: number }` (`0..1`)
- `Spinner` — animated native spinner

## Styling & Visual Effects

All style props can be passed directly on JSX elements OR via `style={{ ... }}` / `style={[a, b]}` (direct props override `style`):

- **Sizing**: `width`, `height`, `size`, `minWidth`, `maxWidth`, `minHeight`, `maxHeight`, `aspectRatio` (`number`, `"100%"`, `"fill"`, `"auto"`, `"fit"`, `"50%"`).
- **Spacing**: `padding` / `margin` (`number | [v, h] | [t, r, b, l]`), `paddingX`/`Y`/`Top`/`Right`/`Bottom`/`Left`, `marginX`/`Y`/`Top`/`Right`/`Bottom`/`Left`, `gap`, `gapX`, `gapY`.
- **Flex**: `direction`, `align` (`"start"|"center"|"end"|"stretch"|"baseline"`), `justify` (`"start"|"center"|"end"|"between"|"around"|"evenly"`), `alignSelf`, `grow`, `shrink`, `basis`, `wrap`, `reverse`.
- **Positioning**: `position: "relative" | "absolute" | "sticky"`, `top`, `right`, `bottom`, `left`, `inset`, `zIndex`.
- **Surface**:
  - `background` / `bg`: hex (`#fff`, `#0f172a`, `#0f172acc`), `rgb(...)`, `rgba(...)`, `hsl(...)`, CSS `linear-gradient(...)`, or a `Gradient` from `linearGradient({ from, to, angle?, stops?, oklab? })`, `radialGradient({ stops, center?: [0.5, 0.5], radius?, oklab? })`, `conicGradient({ stops, center?, angle?, oklab? })`, `stripes({ color, width?, gap?, angle? })`.
  - `border="1px solid rgba(255,255,255,0.14)"` (or `borderWidth`, `borderColor`, `borderStyle`, `borderGradient`).
  - `radius` / `borderRadius`: `number` or `[tl, tr, br, bl]`.
  - `shadow` / `boxShadow`: `{ x?, y?, blur?, spread?, color?, inset? }`, array of shadows, or CSS string.
- **Transforms (2D & 3D)**: `x`, `y`, `z`, `scale`, `scaleX`, `scaleY`, `rotate` (**degrees**, clockwise), `rotateX`, `rotateY`, `skewX`, `skewY`, `perspective`, `origin: [0.5, 0.5]` (normalized `0..1`), `originX`, `originY`, `backfaceHidden`, `transforms: TransformStep[]`.
- **Effects**: `opacity` (`0..1`), `overflow: "visible"|"clip"|"hidden"|"clip-x"|"clip-y"`, `clipInset: { top?, right?, bottom?, left?, radius?, percent? }`, `blur`, `backdropBlur`, `backdropBlurMask`, `glass` (`true` or `{ glassStyle?: "regular"|"clear", tint?, clarity? }`), `mask` (gradient), `hidden`, `invisible`, `cache`.
- **Typography**: `font` / `fontFamily`, `fontSize`, `fontWeight` (`"thin"|"light"|"regular"|"medium"|"semibold"|"bold"|"black"` or `100..900`), `italic`, `color`, `textAlign`, `lineHeight` (multiplier, e.g. `1.2`), `fixedLineHeight` (DIPs), `letterSpacing`, `maxLines`, `noWrap`, `singleLine`, `ellipsis`, `balance`, `underline`, `strikethrough`, `fontFeatures` (use `fontFeatures="tnum"` for animated counters/timers so digits never jitter!), `textShadow: { x, y, blur, color }`, `textStroke: { width, color }`.

## Assets & Local IO Helpers

Paths resolve relative to the entry file's directory:
- `loadImage(path)` → `ImageAsset` (`width`, `height`) — PNG, JPEG, GIF, WebP
- `loadSVG(path)` / `parseSVG(markup)` → `SVGAsset`
- `loadSound(path)` → `SoundAsset` (`duration` in seconds) — WAV, MP3, OGG, FLAC, AAC
- `loadFont(path, family?)` — register a `.ttf`/`.otf` font file
- `createSound({ sampleRate?, channels?, samples })` / `synthSound(durSec, fn, sampleRate?)` → `SoundAsset`
- `readText(path)` / `readJSON<T>(path)` — read local files (also tracked by hot reload / `--watch`)

## Motion Design & Craft Guidelines

- **Masked kinetic text reveals**: Wrap `<Text y={80 * (1 - s)}>` inside `<Box overflow="clip">` for crisp editorial slide-up typography.
- **Pacing & rhythm**: Use 60 fps for snappy kinetic UI/launch videos, 30 fps for lighter renders. Stagger related elements by 4–12 frames via `seq.shift(i * 6)`.
- **Visual hierarchy & breathing room**: Keep generous padding (`36–56` DIPs), strong contrast, and deliberate color palettes (e.g., 1 dark/light base + 1 bold accent). Avoid cluttering every frame.
- **Tabular numerals**: Always add `fontFeatures="tnum"` on animated counters, percentages, clocks, or progress readouts.
- **Verify visually before final render**: Always run `mos still video.tsx --frame <n> -o preview-<n>.png` (or in the OS temp directory) on at least one representative frame per scene and check for clipped text, overflow, overlap, or weak contrast before running `mos render` (then clean up temporary preview PNGs).
