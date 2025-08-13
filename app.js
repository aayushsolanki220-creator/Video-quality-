
/* Mobile Video Enhance PWA
 * - On-device processing via WebGL + optional TF.js ESRGAN (if available)
 * - Frame-by-frame pipeline with graceful fallbacks
 */

let video = document.getElementById('srcVideo');
let fileInput = document.getElementById('fileInput');
let previewCanvas = document.getElementById('previewCanvas');
let ctx = previewCanvas.getContext('2d');
let previewBtn = document.getElementById('previewBtn');
let exportBtn = document.getElementById('exportBtn');
let statusEl = document.getElementById('status');
let progressEl = document.getElementById('progress');

let scaleSel = document.getElementById('scale');
let sharpInp = document.getElementById('sharpen');
let denoiseInp = document.getElementById('denoise');
let fpsInp = document.getElementById('fps');
let encodeSel = document.getElementById('encode');
let aiToggle = document.getElementById('aiToggle');

let esrganModel = null;

// PWA install prompt
let deferredPrompt;
const installBtn = document.getElementById('installBtn');
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  installBtn.hidden = false;
});
installBtn?.addEventListener('click', async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  installBtn.hidden = true;
});

// Register SW
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(console.warn);
}

// Try load AI model (non-blocking)
(async function tryLoadAI() {
  if (!aiToggle) return;
  try {
    if (window.ESRGAN && tf?.setBackend) {
      await tf.setBackend('webgl');
      await tf.ready();
      // Small x2 model from the community package
      esrganModel = await ESRGAN.load({ scale: 2 });
      console.log('ESRGAN loaded');
    }
  } catch (e) {
    console.warn('AI upscaler not available:', e);
    esrganModel = null;
  }
})();

fileInput.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const url = URL.createObjectURL(file);
  video.src = url;
  await video.play().catch(()=>{});
  previewBtn.disabled = false;
  exportBtn.disabled = false;
  status('Video loaded');
});

previewBtn.addEventListener('click', async () => {
  await generatePreview(3.0);
});

exportBtn.addEventListener('click', async () => {
  await exportFull();
});

function status(msg) { statusEl.textContent = msg; }

async function generatePreview(durationSec=3) {
  if (!video.duration) return;
  const start = Math.min(video.currentTime || 0, Math.max(0, video.duration - durationSec));
  const end = Math.min(start + durationSec, video.duration);
  await processSegment(start, end, true);
}

async function exportFull() {
  await processSegment(0, video.duration, false);
}

async function processSegment(start, end, isPreview) {
  const fps = Math.min(Math.max(parseInt(fpsInp.value || '30', 10), 15), 60);
  const scale = parseFloat(scaleSel.value || '2');
  const sharpen = parseFloat(sharpInp.value || '0.6');
  const denoise = parseFloat(denoiseInp.value || '0.2');
  const useAI = aiToggle.checked && esrganModel;

  // Seek-able pipeline
  const totalFrames = Math.ceil((end - start) * fps);
  const targetMsPerFrame = 1000 / fps;

  // Setup offscreen canvas for processing
  const srcW = video.videoWidth;
  const srcH = video.videoHeight;
  const outW = Math.round(srcW * scale);
  const outH = Math.round(srcH * scale);

  previewCanvas.width = outW;
  previewCanvas.height = outH;

  // Encoder setup
  const chunks = [];
  let stream, recorder;
  if (isPreview || encodeSel.value === 'webm') {
    stream = previewCanvas.captureStream(fps);
    recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp9' });
  } else {
    // Try h264 if available
    const mime = 'video/mp4;codecs=avc1.42E01E';
    if (MediaRecorder.isTypeSupported(mime)) {
      stream = previewCanvas.captureStream(fps);
      recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 6_000_000 });
    } else {
      stream = previewCanvas.captureStream(fps);
      recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp9' });
    }
  }
  recorder.ondataavailable = (e)=> { if (e.data.size) chunks.push(e.data); };
  const complete = new Promise(res=> recorder.onstop = res);
  recorder.start(200);

  // Progress UI
  progressEl.hidden = false;
  progressEl.max = totalFrames;
  progressEl.value = 0;

  // Process frames
  status('Processing...');
  let t = start;
  video.pause();
  video.currentTime = start;

  for (let i = 0; i < totalFrames; i++) {
    await waitForSeek(video, t);
    // Draw current frame to a temp canvas at source size
    const tmp = document.createElement('canvas');
    tmp.width = srcW;
    tmp.height = srcH;
    const tctx = tmp.getContext('2d');
    tctx.drawImage(video, 0, 0, srcW, srcH);

    let imgData = tctx.getImageData(0, 0, srcW, srcH);

    // Enhancement chain
    let enhanced = await enhanceFrame(imgData, { scale, sharpen, denoise, useAI });

    // Draw to preview canvas
    ctx.putImageData(enhanced, 0, 0);

    progressEl.value = i + 1;
    status(`Processing ${i+1}/${totalFrames}`);

    // Advance time
    t += 1 / fps;
  }

  recorder.stop();
  await complete;
  progressEl.hidden = true;
  status('Encoding finished');

  const blob = new Blob(chunks, { type: recorder.mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = isPreview ? 'preview.webm' : (recorder.mimeType.includes('mp4') ? 'enhanced.mp4' : 'enhanced.webm');
  a.textContent = 'Download video';
  a.className = 'download';
  const result = document.getElementById('resultArea');
  result.innerHTML = '';
  result.appendChild(a);
}

function waitForSeek(video, time) {
  return new Promise(res => {
    const onSeeked = () => { video.removeEventListener('seeked', onSeeked); res(); };
    video.addEventListener('seeked', onSeeked);
    video.currentTime = Math.min(time, video.duration);
  });
}

// Enhancement pipeline
async function enhanceFrame(imgData, opts) {
  const { scale, sharpen, denoise, useAI } = opts;
  const srcW = imgData.width, srcH = imgData.height;
  const outW = Math.round(srcW * scale), outH = Math.round(srcH * scale);

  // Upscale
  let upscaled;
  if (useAI) {
    try {
      upscaled = await aiUpscale(imgData, 2); // fixed 2x model
      if (scale !== 2) {
        // Canvas resample to desired scale
        upscaled = resampleBicubic(upscaled, outW, outH);
      }
    } catch (e) {
      console.warn('AI failed, falling back:', e);
      upscaled = resampleBicubic(imgData, outW, outH);
    }
  } else {
    upscaled = resampleBicubic(imgData, outW, outH);
  }

  // Denoise (simple bilateral-like)
  let denoised = denoiseBilateralApprox(upscaled, denoise);

  // Sharpen (unsharp mask)
  let sharpened = unsharpMask(denoised, sharpen);

  return sharpened;
}

// --- Basic image ops (CPU; optimized for small memory) ---

function resampleBicubic(imgData, outW, outH) {
  const src = imgData.data, sw = imgData.width, sh = imgData.height;
  const out = new ImageData(outW, outH);
  const dst = out.data;

  const a = -0.5; // bicubic Catmull-Rom-ish

  function cubic(t) {
    t = Math.abs(t);
    const t2 = t * t, t3 = t2 * t;
    if (t <= 1) return (a + 2) * t3 - (a + 3) * t2 + 1;
    if (t < 2) return a * t3 - 5 * a * t2 + 8 * a * t - 4 * a;
    return 0;
  }

  for (let y = 0; y < outH; y++) {
    const gy = (y / (outH)) * sh;
    const gyi = Math.floor(gy);
    for (let x = 0; x < outW; x++) {
      const gx = (x / (outW)) * sw;
      const gxi = Math.floor(gx);
      let r=0,g=0,b=0,aSum=0, wsum=0;
      for (let m = -1; m <= 2; m++) {
        const py = Math.min(sh-1, Math.max(0, gyi + m));
        const wy = cubic(gy - (gyi + m));
        for (let n = -1; n <= 2; n++) {
          const px = Math.min(sw-1, Math.max(0, gxi + n));
          const wx = cubic(gx - (gxi + n));
          const w = wy * wx;
          const idx = (py * sw + px) * 4;
          r += src[idx] * w;
          g += src[idx+1] * w;
          b += src[idx+2] * w;
          aSum += src[idx+3] * w;
          wsum += w;
        }
      }
      const di = (y * outW + x) * 4;
      dst[di] = Math.max(0, Math.min(255, r / wsum));
      dst[di+1] = Math.max(0, Math.min(255, g / wsum));
      dst[di+2] = Math.max(0, Math.min(255, b / wsum));
      dst[di+3] = Math.max(0, Math.min(255, aSum / wsum));
    }
  }
  return out;
}

function denoiseBilateralApprox(imgData, strength) {
  if (strength <= 0.01) return imgData;
  const w = imgData.width, h = imgData.height;
  const src = imgData.data;
  const out = new ImageData(w, h);
  const dst = out.data;

  const rad = 1; // small radius for speed
  const sigmaS = 1.5;
  const sigmaR = 16 / Math.max(0.1, strength);

  function gauss(x, s) { return Math.exp(-(x*x)/(2*s*s)); }

  for (let y=0; y<h; y++) {
    for (let x=0; x<w; x++) {
      let r=0,g=0,b=0,a=0, wsum=0;
      const i = (y*w + x)*4;
      const cr = src[i], cg = src[i+1], cb = src[i+2], ca = src[i+3];
      for (let dy=-rad; dy<=rad; dy++) {
        const py = Math.min(h-1, Math.max(0, y+dy));
        for (let dx=-rad; dx<=rad; dx++) {
          const px = Math.min(w-1, Math.max(0, x+dx));
          const j = (py*w + px)*4;
          const ds = gauss(Math.hypot(dx,dy), sigmaS);
          const dr = (src[j]-cr)**2 + (src[j+1]-cg)**2 + (src[j+2]-cb)**2;
          const drw = gauss(Math.sqrt(dr)/3, sigmaR);
          const wtot = ds * drw;
          r += src[j]*wtot; g += src[j+1]*wtot; b += src[j+2]*wtot; a += src[j+3]*wtot;
          wsum += wtot;
        }
      }
      const k = 1/Math.max(1e-6, wsum);
      dst[i]=r*k; dst[i+1]=g*k; dst[i+2]=b*k; dst[i+3]=a*k;
    }
  }
  return out;
}

function unsharpMask(imgData, amount) {
  if (amount <= 0.01) return imgData;
  const w = imgData.width, h = imgData.height;
  const src = imgData.data;
  const out = new ImageData(w, h);
  const dst = out.data;

  // Fast box blur 2 passes => approx gaussian
  const blurred = boxBlur(imgData, 1);

  for (let i=0; i<w*h*4; i+=4) {
    const r = src[i], g = src[i+1], b = src[i+2], a = src[i+3];
    const br = blurred.data[i], bg = blurred.data[i+1], bb = blurred.data[i+2];
    const nr = r + (r - br) * amount;
    const ng = g + (g - bg) * amount;
    const nb = b + (b - bb) * amount;
    dst[i] = clamp(nr); dst[i+1] = clamp(ng); dst[i+2] = clamp(nb); dst[i+3] = a;
  }
  return out;
}

function boxBlur(imgData, radius) {
  if (radius < 1) return imgData;
  const w = imgData.width, h = imgData.height;
  const src = imgData.data;
  const tmp = new Uint8ClampedArray(src);
  const out = new ImageData(w, h);
  const dst = out.data;

  // Horizontal
  for (let y=0; y<h; y++) {
    let sumR=0,sumG=0,sumB=0,sumA=0;
    for (let x=-radius; x<=radius; x++) {
      const xi = Math.min(w-1, Math.max(0, x));
      const i = (y*w + xi)*4;
      sumR+=tmp[i]; sumG+=tmp[i+1]; sumB+=tmp[i+2]; sumA+=tmp[i+3];
    }
    for (let x=0; x<w; x++) {
      const i = (y*w + x)*4;
      dst[i]=sumR/(radius*2+1);
      dst[i+1]=sumG/(radius*2+1);
      dst[i+2]=sumB/(radius*2+1);
      dst[i+3]=sumA/(radius*2+1);
      const x1 = Math.max(0, x-radius);
      const x2 = Math.min(w-1, x+radius+1);
      const i1 = (y*w + x1)*4;
      const i2 = (y*w + x2)*4;
      sumR += tmp[i2]-tmp[i1];
      sumG += tmp[i2+1]-tmp[i1+1];
      sumB += tmp[i2+2]-tmp[i1+2];
      sumA += tmp[i2+3]-tmp[i1+3];
    }
  }

  // Vertical
  const tmp2 = new Uint8ClampedArray(dst);
  for (let x=0; x<w; x++) {
    let sumR=0,sumG=0,sumB=0,sumA=0;
    for (let y=-radius; y<=radius; y++) {
      const yi = Math.min(h-1, Math.max(0, y));
      const i = (yi*w + x)*4;
      sumR+=tmp2[i]; sumG+=tmp2[i+1]; sumB+=tmp2[i+2]; sumA+=tmp2[i+3];
    }
    for (let y=0; y<h; y++) {
      const i = (y*w + x)*4;
      dst[i]=sumR/(radius*2+1);
      dst[i+1]=sumG/(radius*2+1);
      dst[i+2]=sumB/(radius*2+1);
      dst[i+3]=sumA/(radius*2+1);
      const y1 = Math.max(0, y-radius);
      const y2 = Math.min(h-1, y+radius+1);
      const i1 = (y1*w + x)*4;
      const i2 = (y2*w + x)*4;
      sumR += tmp2[i2]-tmp2[i1];
      sumG += tmp2[i2+1]-tmp2[i1+1];
      sumB += tmp2[i2+2]-tmp2[i1+2];
      sumA += tmp2[i2+3]-tmp2[i1+3];
    }
  }
  return out;
}

function clamp(v){ return v<0?0:v>255?255:v; }

// Optional AI upscale (uses TF.js model to 2x). Converts ImageData -> ImageData
async function aiUpscale(imgData, scale) {
  if (!esrganModel) throw new Error('Model not loaded');
  // Convert to Tensor
  const src = tf.tidy(() => tf.tensor3d(imgData.data, [imgData.height, imgData.width, 4], 'int32')
    .slice([0,0,0],[imgData.height, imgData.width, 3])
    .toFloat()
    .div(255)
    .expandDims(0));
  const out = await esrganModel.upscale(src);
  const out3 = tf.squeeze(out).mul(255).clipByValue(0,255).toInt();
  const [h,w,c] = out3.shape;
  const rgba = tf.tidy(()=>tf.concat([out3, tf.ones([h,w,1]).mul(255).toInt()], -1));
  const data = await rgba.data();
  tf.dispose([src, out, out3, rgba]);
  return new ImageData(new Uint8ClampedArray(data), w, h);
}
