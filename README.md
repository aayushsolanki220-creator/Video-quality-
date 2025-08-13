
# Video Enhance (Mobile PWA)

A free, on-device, mobile-friendly video enhancer that runs in your phone's browser. No uploads, no watermarks.

## Features
- Upscale up to 2× (bicubic), optional AI upscaler (TF.js ESRGAN if available)
- Denoise + Unsharp-mask sharpen
- 15–60 FPS processing
- Export WebM (VP9) or MP4 (H.264 where supported)
- Installable PWA, works offline after first load

## How to Use
1. Host these files (GitHub Pages / Netlify / Vercel).  
2. Open on your phone → Add to Home Screen (Install).  
3. Choose a video → adjust settings → **Generate 3s Preview**.  
4. If happy, tap **Export Full Video**.

> Note: AI upscaler is optional and may not load on all devices/CDNs. The app will fall back to a high-quality shader-free pipeline (bicubic + denoise + sharpen).

## Developer Notes
- Optional AI via community ESRGAN TF.js wrapper from a CDN. If unavailable, the app still works.
- Encoding uses `MediaRecorder` from a `canvas.captureStream()`; MP4 availability depends on device.
- Processing is CPU/JS; for heavy videos, keep device plugged in.
