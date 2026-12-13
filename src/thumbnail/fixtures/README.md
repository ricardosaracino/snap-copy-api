# Video fixtures

Generated from FFmpeg's solid-color sources with FFmpeg 9.1. These files contain no third-party media and are covered by the repository's MIT license.

- `landscape.mp4`: H.264, 800×400, two seconds at 10 fps. Red for the first second, blue for the second. Checks selection at one second.
- `rotated.mov`: The same video with a 90-degree display rotation matrix. Checks portrait previews.
- `landscape.webm`: The same video encoded as VP9. Checks WebM detection and decoding.
- `short.mp4`: H.264, 160×80, 0.2 seconds, solid green. Checks first-frame fallback and no enlargement.

To regenerate from this directory with FFmpeg on PATH:

```bash
ffmpeg -y -f lavfi -i "color=c=red:s=800x400:r=10:d=1" -f lavfi -i "color=c=blue:s=800x400:r=10:d=1" -filter_complex "[0:v][1:v]concat=n=2:v=1:a=0" -c:v libx264 -threads 1 -preset ultrafast -pix_fmt yuv420p -movflags +faststart landscape.mp4
ffmpeg -y -display_rotation:v:0 90 -i landscape.mp4 -c copy rotated.mov
ffmpeg -y -i landscape.mp4 -c:v libvpx-vp9 -threads 1 -b:v 0 -crf 40 landscape.webm
ffmpeg -y -f lavfi -i "color=c=green:s=160x80:r=10:d=0.2" -c:v libx264 -threads 1 -preset ultrafast -pix_fmt yuv420p -movflags +faststart short.mp4
```
