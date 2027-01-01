/**
 * GVN Finance Live Webcam Face Scanner with Face-in-Oval Detection
 * Pure HTML5 <video> + <canvas> WebRTC capture.
 * Enforces real-time face-inside-oval verification (native FaceDetector when supported +
 * YCbCr skin-tone, eye/mouth contrast, foreground separation & symmetry analysis).
 */
class LVFaceScanner {
  constructor(containerId, { onCaptured = null } = {}) {
    this.container = document.getElementById(containerId);
    this.onCaptured = onCaptured;
    this.stream = null;
    this.detectTimer = null;
    this.faceDetector = typeof window !== 'undefined' && 'FaceDetector' in window
      ? new window.FaceDetector({ fastMode: true, maxDetectedFaces: 3 })
      : null;
    this.lastCheck = { valid: false, reason: 'No face detected inside the oval.' };
    this.capturedBlob = null;
    this.capturedUrl = null;
    this.livenessProof = null;
    if (this.container) this.render();
  }

  render() {
    this.container.innerHTML = `
      <div class="card" style="padding:16px;background:var(--surface-alt);border:1.5px solid var(--border-strong);">
        <div class="flex justify-between items-center mb-3" style="flex-wrap:wrap;gap:8px;">
          <div>
            <strong style="font-size:14px;">Live Face Scan Verification <span class="req">*</span></strong>
            <div class="text-muted" style="font-size:12px;">Center your face inside the oval frame. Capture is enabled only when a face is detected inside the oval.</div>
          </div>
          <span class="badge badge-neutral" id="lvFaceBadge">Not Scanned</span>
        </div>

        <div style="display:grid;grid-template-columns:220px 1fr;gap:16px;align-items:center;">
          <div style="position:relative;width:220px;height:175px;border-radius:14px;overflow:hidden;background:#0F172A;border:1px solid var(--border);">
            <video id="lvFaceVideo" autoplay playsinline muted style="width:100%;height:100%;object-fit:cover;transform:scaleX(-1);display:none;"></video>
            <img id="lvFacePreview" alt="Captured Face" style="width:100%;height:100%;object-fit:cover;display:none;" />
            <div id="lvFacePlaceholder" style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;color:#94A3B8;font-size:12px;text-align:center;padding:12px;">
              <i data-lucide="scan-face" width="34" height="34" style="color:#60A5FA;margin-bottom:8px;"></i>
              <span>Click "Start Camera" or "Upload Photo"</span>
            </div>
            <!-- Oval alignment guide & animated scan line -->
            <div id="lvFaceGuide" style="position:absolute;inset:14px 44px;border:2.5px dashed rgba(245,158,11,0.9);border-radius:50%;pointer-events:none;display:none;transition:border-color 180ms ease,box-shadow 180ms ease;"></div>
            <div id="lvFaceScanLine" style="position:absolute;left:46px;right:46px;height:2px;background:#315CFD;box-shadow:0 0 10px #315CFD;top:20%;display:none;"></div>
          </div>

          <div class="flex flex-col gap-2">
            <div class="flex gap-2" style="flex-wrap:wrap;">
              <button type="button" class="btn btn-navy btn-sm" id="lvStartCamBtn">
                <i data-lucide="camera" width="15" height="15"></i> Start Camera
              </button>
              <button type="button" class="btn btn-outline btn-sm" id="lvUploadFaceBtn">
                <i data-lucide="upload" width="15" height="15"></i> Upload Photo
              </button>
              <button type="button" class="btn btn-primary btn-sm hidden" id="lvCaptureFaceBtn" disabled>
                <i data-lucide="scan-face" width="15" height="15"></i> Capture Face Scan
              </button>
              <button type="button" class="btn btn-outline btn-sm hidden" id="lvRetakeFaceBtn">
                <i data-lucide="rotate-ccw" width="15" height="15"></i> Retake
              </button>
            </div>
            <input type="file" id="lvUploadFaceInput" accept="image/*" capture="user" class="hidden" />
            <div id="lvFaceStatusText" class="text-muted" style="font-size:12.5px;">
              A clear face photo is stored privately and shown only to the lender during loan approval.
            </div>
          </div>
        </div>
        <canvas id="lvFaceCanvas" width="480" height="380" class="hidden"></canvas>
        <canvas id="lvDetectCanvas" width="160" height="128" class="hidden"></canvas>
      </div>
    `;

    this.videoEl = document.getElementById('lvFaceVideo');
    this.previewEl = document.getElementById('lvFacePreview');
    this.placeholderEl = document.getElementById('lvFacePlaceholder');
    this.guideEl = document.getElementById('lvFaceGuide');
    this.scanLineEl = document.getElementById('lvFaceScanLine');
    this.badgeEl = document.getElementById('lvFaceBadge');
    this.statusEl = document.getElementById('lvFaceStatusText');
    this.startBtn = document.getElementById('lvStartCamBtn');
    this.uploadBtn = document.getElementById('lvUploadFaceBtn');
    this.uploadInput = document.getElementById('lvUploadFaceInput');
    this.captureBtn = document.getElementById('lvCaptureFaceBtn');
    this.retakeBtn = document.getElementById('lvRetakeFaceBtn');
    this.canvasEl = document.getElementById('lvFaceCanvas');
    this.detectCanvas = document.getElementById('lvDetectCanvas');

    this.startBtn?.addEventListener('click', () => this.startCamera());
    this.captureBtn?.addEventListener('click', () => this.captureFace());
    this.retakeBtn?.addEventListener('click', () => this.retake());
    this.uploadBtn?.addEventListener('click', () => this.uploadInput?.click());
    this.uploadInput?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) this.handleFileUpload(file);
    });

    if (window.lucide) window.lucide.createIcons();
  }

  setExistingPhoto(imageUrl) {
    if (!imageUrl || !this.previewEl) return;
    this.stopCamera();
    this.videoEl.style.display = 'none';
    this.guideEl.style.display = 'none';
    this.placeholderEl.style.display = 'none';
    this.previewEl.src = imageUrl;
    this.previewEl.style.display = 'block';
    this.startBtn.classList.add('hidden');
    this.captureBtn.classList.add('hidden');
    this.retakeBtn.classList.remove('hidden');
    this.badgeEl.className = 'badge badge-success';
    this.badgeEl.textContent = 'Face Scanned ✓';
    this.statusEl.textContent = 'Your verified face photo is saved on file. You can retake or upload a new photo anytime.';
  }

  /**
   * Analyzes the image inside the canvas to verify a human face is positioned inside the oval.
   * Rejects empty rooms, walls, covered cameras, and off-center faces.
   */
  async validateFaceInOval(canvas) {
    const w = canvas.width;
    const h = canvas.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const imgData = ctx.getImageData(0, 0, w, h).data;

    // 1. Optional native FaceDetector check (if supported by browser)
    if (this.faceDetector) {
      try {
        const faces = await this.faceDetector.detect(canvas);
        if (!faces || faces.length === 0) {
          return { valid: false, reason: 'No face detected. Keep your face inside the oval frame.' };
        }
        const cx = w * 0.5;
        const cy = h * 0.5;
        const rx = w * 0.30;
        const ry = h * 0.42;

        const aligned = faces.find((f) => {
          const box = f.boundingBox;
          const fx = box.x + box.width / 2;
          const fy = box.y + box.height / 2;
          const normDist = Math.pow((fx - cx) / rx, 2) + Math.pow((fy - cy) / ry, 2);
          return normDist <= 0.85 && box.width >= w * 0.18 && box.height >= h * 0.24;
        });

        if (!aligned) {
          return { valid: false, reason: 'Face is outside or too far from the oval. Move closer and center your face.' };
        }
        return { valid: true, reason: 'Face detected inside oval.' };
      } catch {
        // Fall through to pixel-based oval face analyzer
      }
    }

    // 2. Pure-JS Computer Vision checks (Oval containment + skin tone + facial contrast + symmetry + edge structure)
    // Oval region matches CSS `inset: 14px 44px` on 220x175 => rx ~ 0.30*w, ry ~ 0.42*h
    const cx = w * 0.5;
    const cy = h * 0.5;
    const rx = w * 0.29;
    const ry = h * 0.40;

    let ovalPixels = 0;
    let skinPixels = 0;
    let bgPixels = 0;
    let bgSkinPixels = 0;
    let lumaSum = 0;
    let lumaSqSum = 0;
    let edgeHits = 0;
    let eyeBandEdges = 0;
    let eyeBandPixels = 0;
    let leftLumaSum = 0;
    let rightLumaSum = 0;
    let halfCount = 0;

    const isSkin = (r, g, b, y, cb, cr) => {
      // YCbCr + RGB human skin-tone envelope across diverse skin complexions
      const ycbcrMatch = y > 45 && cb >= 76 && cb <= 129 && cr >= 132 && cr <= 176;
      const rgbMatch = r > 55 && g > 30 && b > 18 && r > g && r > b && Math.abs(r - g) >= 10 && (Math.max(r, g, b) - Math.min(r, g, b)) >= 12;
      return ycbcrMatch && rgbMatch;
    };

    for (let y = 2; y < h - 2; y += 2) {
      for (let x = 2; x < w - 2; x += 2) {
        const idx = (y * w + x) * 4;
        const r = imgData[idx];
        const g = imgData[idx + 1];
        const b = imgData[idx + 2];

        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
        const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;

        const normDist = Math.pow((x - cx) / rx, 2) + Math.pow((y - cy) / ry, 2);

        if (normDist <= 1.0) {
          ovalPixels += 1;
          lumaSum += luma;
          lumaSqSum += luma * luma;

          if (isSkin(r, g, b, luma, cb, cr)) {
            skinPixels += 1;
          }

          // Local gradient contrast (detects eyes, eyebrows, nose shadow, lips vs flat wall)
          const idxRight = (y * w + (x + 2)) * 4;
          const idxDown = ((y + 2) * w + x) * 4;
          const lRight = 0.299 * imgData[idxRight] + 0.587 * imgData[idxRight + 1] + 0.114 * imgData[idxRight + 2];
          const lDown = 0.299 * imgData[idxDown] + 0.587 * imgData[idxDown + 1] + 0.114 * imgData[idxDown + 2];
          const grad = Math.abs(luma - lRight) + Math.abs(luma - lDown);
          if (grad > 18) edgeHits += 1;

          // Upper-middle oval band (eyes / brows region: cy - 0.45*ry to cy + 0.05*ry)
          if (y >= cy - ry * 0.45 && y <= cy + ry * 0.08 && Math.abs(x - cx) <= rx * 0.72) {
            eyeBandPixels += 1;
            if (grad > 16) eyeBandEdges += 1;
          }

          // Left vs right symmetry check inside central oval
          if (x < cx && Math.abs(x - cx) <= rx * 0.75) {
            const mirrorX = Math.round(cx + (cx - x));
            if (mirrorX < w) {
              const mIdx = (y * w + mirrorX) * 4;
              const mLuma = 0.299 * imgData[mIdx] + 0.587 * imgData[mIdx + 1] + 0.114 * imgData[mIdx + 2];
              leftLumaSum += luma;
              rightLumaSum += mLuma;
              halfCount += 1;
            }
          }
        } else if (x < w * 0.16 || x > w * 0.84) {
          bgPixels += 1;
          if (isSkin(r, g, b, luma, cb, cr)) {
            bgSkinPixels += 1;
          }
        }
      }
    }

    if (ovalPixels === 0) {
      return { valid: false, reason: 'Unable to analyze oval frame.' };
    }

    const avgLuma = lumaSum / ovalPixels;
    if (avgLuma < 32) {
      return { valid: false, reason: 'Camera is too dark or covered. Please ensure good lighting.' };
    }
    if (avgLuma > 240) {
      return { valid: false, reason: 'Image is overexposed/blank. Position your face clearly in the oval.' };
    }

    const lumaVariance = Math.max(0, lumaSqSum / ovalPixels - avgLuma * avgLuma);
    const lumaStd = Math.sqrt(lumaVariance);
    const skinRatio = skinPixels / ovalPixels;
    const bgSkinRatio = bgPixels > 0 ? bgSkinPixels / bgPixels : 0;
    const edgeRatio = edgeHits / ovalPixels;
    const eyeEdgeRatio = eyeBandPixels > 0 ? eyeBandEdges / eyeBandPixels : 0;
    const lrDiff = halfCount > 0 ? Math.abs(leftLumaSum - rightLumaSum) / halfCount : 0;

    if (skinRatio < 0.20) {
      return { valid: false, reason: 'No face detected inside the oval. Please align your face inside the frame.' };
    }
    if (lumaStd < 14 || edgeRatio < 0.045 || eyeEdgeRatio < 0.045) {
      return { valid: false, reason: 'Empty or flat background detected. Place your face clearly inside the oval.' };
    }
    if (bgSkinRatio > 0.65 && skinRatio - bgSkinRatio < 0.08 && lumaStd < 22) {
      return { valid: false, reason: 'Uniform background detected instead of a centered face.' };
    }
    if (lrDiff > 55) {
      return { valid: false, reason: 'Face is not centered in the oval. Look straight into the camera.' };
    }

    return { valid: true, reason: 'Face detected inside oval.' };
  }

  async startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      LV.toast('Camera API unavailable here — use "Upload Photo" instead.', 'warning');
      this.statusEl.textContent = 'Camera unavailable in this browser. Click "Upload Photo" to select a clear face selfie.';
      return;
    }
    try {
      this.stopCamera();
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      this.videoEl.srcObject = this.stream;
      this.videoEl.style.display = 'block';
      this.previewEl.style.display = 'none';
      this.placeholderEl.style.display = 'none';
      this.guideEl.style.display = 'block';
      this.startBtn.classList.add('hidden');
      this.retakeBtn.classList.add('hidden');
      this.captureBtn.classList.remove('hidden');
      this.captureBtn.disabled = true;
      this.badgeEl.className = 'badge badge-warning';
      this.badgeEl.textContent = 'Position Face in Oval';
      this.statusEl.textContent = 'Move your face inside the oval frame to enable capture.';

      this.startLiveFaceMonitor();
    } catch (err) {
      LV.toast(`Camera unavailable (${err.message}). You can use "Upload Photo" instead.`, 'warning');
      this.statusEl.textContent = 'Allow camera permission in your browser, or click "Upload Photo" to select a clear face selfie.';
    }
  }

  startLiveFaceMonitor() {
    this.stopFaceMonitor();
    this.detectTimer = setInterval(async () => {
      if (!this.stream || !this.videoEl.videoWidth || this.captureBtn.classList.contains('hidden')) return;
      const dCtx = this.detectCanvas.getContext('2d', { willReadFrequently: true });
      const dw = this.detectCanvas.width;
      const dh = this.detectCanvas.height;
      dCtx.save();
      dCtx.translate(dw, 0);
      dCtx.scale(-1, 1);
      dCtx.drawImage(this.videoEl, 0, 0, dw, dh);
      dCtx.restore();

      const check = await this.validateFaceInOval(this.detectCanvas);
      this.lastCheck = check;

      if (check.valid) {
        this.guideEl.style.border = '2.5px solid #22C55E';
        this.guideEl.style.boxShadow = '0 0 18px rgba(34, 197, 94, 0.45)';
        this.badgeEl.className = 'badge badge-success';
        this.badgeEl.textContent = 'Face Aligned ✓';
        this.statusEl.textContent = 'Face detected inside oval — click "Capture Face Scan".';
        this.captureBtn.disabled = false;
      } else {
        this.guideEl.style.border = '2.5px dashed rgba(245, 158, 11, 0.9)';
        this.guideEl.style.boxShadow = 'none';
        this.badgeEl.className = 'badge badge-warning';
        this.badgeEl.textContent = 'Position Face in Oval';
        this.statusEl.textContent = check.reason;
        this.captureBtn.disabled = true;
      }
    }, 320);
  }

  stopFaceMonitor() {
    if (this.detectTimer) {
      clearInterval(this.detectTimer);
      this.detectTimer = null;
    }
  }

  async handleFileUpload(file) {
    if (!file.type.startsWith('image/')) {
      LV.toast('Please choose a valid JPG or PNG face photo.', 'error');
      return;
    }
    const imgUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Invalid image file'));
        el.src = imgUrl;
      });

      const ctx = this.canvasEl.getContext('2d', { willReadFrequently: true });
      const w = this.canvasEl.width;
      const h = this.canvasEl.height;
      ctx.clearRect(0, 0, w, h);
      const scale = Math.max(w / img.width, h / img.height);
      const dw = img.width * scale;
      const dh = img.height * scale;
      ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);

      const check = await this.validateFaceInOval(this.canvasEl);
      if (!check.valid) {
        LV.toast(check.reason, 'warning');
        this.statusEl.textContent = check.reason;
        if (this.uploadInput) this.uploadInput.value = '';
        return;
      }

      this.capturedBlob = await new Promise((resolve) => this.canvasEl.toBlob(resolve, 'image/jpeg', 0.9));
      if (this.capturedUrl) URL.revokeObjectURL(this.capturedUrl);
      this.capturedUrl = URL.createObjectURL(this.capturedBlob);

      this.stopCamera();
      this.videoEl.style.display = 'none';
      this.guideEl.style.display = 'none';
      this.placeholderEl.style.display = 'none';
      this.previewEl.src = this.capturedUrl;
      this.previewEl.style.display = 'block';

      this.startBtn.classList.add('hidden');
      this.captureBtn.classList.add('hidden');
      this.retakeBtn.classList.remove('hidden');

      if (this.onCaptured) {
        this.badgeEl.className = 'badge badge-info';
        this.badgeEl.textContent = 'Verifying Face...';
        this.statusEl.textContent = 'Running server-side biometric verification...';
        try {
          await this.onCaptured(this.capturedBlob);
        } catch (uploadErr) {
          this.capturedBlob = null;
          this.badgeEl.className = 'badge badge-danger';
          this.badgeEl.textContent = 'Verification Failed';
          this.statusEl.textContent = uploadErr?.message || 'Server rejected face scan. Please upload or capture a clearer selfie.';
          if (this.uploadInput) this.uploadInput.value = '';
          return;
        }
      }

      this.badgeEl.className = 'badge badge-success';
      this.badgeEl.textContent = 'Face Scanned ✓';
      this.statusEl.textContent = 'Face photo verified and ready for lender inspection.';
    } catch (err) {
      LV.toast(err.message || 'Could not process selected photo.', 'error');
    } finally {
      URL.revokeObjectURL(imgUrl);
    }
  }

  async captureFace() {
    if (!this.stream || !this.videoEl.videoWidth) {
      LV.toast('Camera stream is not ready yet.', 'warning');
      return;
    }

    const ctx = this.canvasEl.getContext('2d', { willReadFrequently: true });
    const w = this.canvasEl.width;
    const h = this.canvasEl.height;

    const drawCurrentFrame = () => {
      ctx.save();
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(this.videoEl, 0, 0, w, h);
      ctx.restore();
    };

    drawCurrentFrame();
    const initialCheck = await this.validateFaceInOval(this.canvasEl);
    if (!initialCheck.valid) {
      LV.toast(initialCheck.reason, 'warning');
      this.statusEl.textContent = initialCheck.reason;
      return;
    }

    const prompts = [
      'Slightly turn your head LEFT',
      'Slightly turn your head RIGHT',
      'Blink twice & smile',
      'Nod slightly forward',
    ].sort(() => Math.random() - 0.5).slice(0, 2);

    const sampleFrameLuma = () => {
      const ctxD = this.detectCanvas.getContext('2d', { willReadFrequently: true });
      ctxD.drawImage(this.videoEl, 0, 0, 80, 64);
      const data = ctxD.getImageData(0, 0, 80, 64).data;
      const out = new Uint8Array(80 * 64);
      for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
        out[p] = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
      }
      return out;
    };
    const frameDelta = (a, b) => {
      let sum = 0;
      for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i] - b[i]);
      return sum / a.length;
    };

    this.captureBtn.disabled = true;
    this.stopFaceMonitor();
    this.scanLineEl.style.display = 'block';
    const startTs = Date.now();
    const results = [];
    let maxDelta = 0;

    let pos = 18;
    const sweepTimer = setInterval(() => {
      pos = pos >= 82 ? 18 : pos + 16;
      this.scanLineEl.style.top = `${pos}%`;
    }, 120);

    for (const promptText of prompts) {
      const before = sampleFrameLuma();
      this.badgeEl.className = 'badge badge-info';
      this.badgeEl.textContent = 'Liveness Check';
      this.statusEl.textContent = `Active Liveness: ${promptText}...`;
      await new Promise((r) => setTimeout(r, 950));
      const after = sampleFrameLuma();
      const delta = frameDelta(before, after);
      if (delta > maxDelta) maxDelta = delta;
      results.push({ prompt: promptText, delta: Number(delta.toFixed(2)), passed: delta >= 2.5 });
    }

    clearInterval(sweepTimer);
    this.scanLineEl.style.display = 'none';

    this.livenessProof = {
      mode: 'webcam_challenge',
      duration_ms: Date.now() - startTs,
      motion_delta: Number(maxDelta.toFixed(2)),
      challenges: results,
    };

    // Re-capture and re-verify at exact moment of snapshot so user didn't move away mid-scan
    drawCurrentFrame();
    const finalCheck = await this.validateFaceInOval(this.canvasEl);
    if (!finalCheck.valid) {
      LV.toast(`Scan aborted: ${finalCheck.reason}`, 'warning');
      this.statusEl.textContent = finalCheck.reason;
      this.startLiveFaceMonitor();
      return;
    }

    this.capturedBlob = await new Promise((resolve) => this.canvasEl.toBlob(resolve, 'image/jpeg', 0.9));
    if (this.capturedUrl) URL.revokeObjectURL(this.capturedUrl);
    this.capturedUrl = URL.createObjectURL(this.capturedBlob);

    this.stopCamera();
    this.videoEl.style.display = 'none';
    this.guideEl.style.display = 'none';
    this.previewEl.src = this.capturedUrl;
    this.previewEl.style.display = 'block';

    this.captureBtn.classList.add('hidden');
    this.retakeBtn.classList.remove('hidden');

    if (this.onCaptured) {
      this.badgeEl.className = 'badge badge-info';
      this.badgeEl.textContent = 'Verifying Face...';
      this.statusEl.textContent = 'Running server-side biometric verification...';
      try {
        await this.onCaptured(this.capturedBlob);
      } catch (uploadErr) {
        this.capturedBlob = null;
        this.badgeEl.className = 'badge badge-danger';
        this.badgeEl.textContent = 'Verification Failed';
        this.statusEl.textContent = uploadErr?.message || 'Server rejected face scan. Click Retake and try again.';
        return;
      }
    }

    this.badgeEl.className = 'badge badge-success';
    this.badgeEl.textContent = 'Face Scanned ✓';
    this.statusEl.textContent = 'Live face scan captured and ready for lender verification.';
  }

  retake() {
    this.capturedBlob = null;
    this.startCamera();
  }

  stopCamera() {
    this.stopFaceMonitor();
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
  }

  getBlob() {
    return this.capturedBlob;
  }

  getLivenessProof() {
    return this.livenessProof;
  }
}

window.LVFaceScanner = LVFaceScanner;
