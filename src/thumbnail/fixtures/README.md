# Video fixtures

Generated from FFmpeg's solid-color sources with FFmpeg 9.1. These files contain no third-party media and are covered by the repository's MIT license.

## Run the video tests

From the repository root, run `npm run test:e2e -- src/thumbnail/video-thumbnail.e2e-spec.ts`.
The [video tests](../video-thumbnail.e2e-spec.ts) check `FFMPEG_PATH` in the shell or use
`ffmpeg` on PATH. If the version check fails, Vitest skips the decoding tests. The tests for
uploads without FFmpeg still run. See the [setup guide](../../../README.md#optional-ffmpeg-setup).

For release checks, set `FFMPEG_PATH` in the test shell if FFmpeg is outside `PATH`.
Run `npm run check` from the repository root and confirm the video tests ran without skips.

The three two-second clips use 800×400 frames at 10 fps. The first second is red and the
second is blue, so a blue preview confirms selection at one second. The 0.2-second green
clip exercises the fallback to the first frame without enlargement.

| File             | Video                   | Small WebP | Large WebP | Frame |
|------------------|-------------------------|------------|------------|-------|
| `landscape.mp4`  | H.264                   | 256×128    | 768×384    | Blue  |
| `rotated.mov`    | H.264 with 90° rotation | 128×256    | 384×768    | Blue  |
| `landscape.webm` | VP9                     | 256×128    | 768×384    | Blue  |
| `short.mp4`      | H.264 at 160×80         | 160×80     | 160×80     | Green |

## Regenerate the fixtures

Run these commands in this directory with FFmpeg on PATH. They overwrite all four files.

```bash
ffmpeg -y -f lavfi -i "color=c=red:s=800x400:r=10:d=1" -f lavfi -i "color=c=blue:s=800x400:r=10:d=1" -filter_complex "[0:v][1:v]concat=n=2:v=1:a=0" -c:v libx264 -threads 1 -preset ultrafast -pix_fmt yuv420p -movflags +faststart landscape.mp4
ffmpeg -y -display_rotation:v:0 90 -i landscape.mp4 -c copy rotated.mov
ffmpeg -y -i landscape.mp4 -c:v libvpx-vp9 -threads 1 -b:v 0 -crf 40 landscape.webm
ffmpeg -y -f lavfi -i "color=c=green:s=160x80:r=10:d=0.2" -c:v libx264 -threads 1 -preset ultrafast -pix_fmt yuv420p -movflags +faststart short.mp4
```
