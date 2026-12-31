const fs = require('fs');
const path = require('path');

let tf = null;
let wasmBackend = null;
let faceapi = null;
let Jimp = null;
let PDFParse = null;
let faceDepsLoaded = false;
let imageDepsLoaded = false;

function loadFaceDeps() {
  if (faceDepsLoaded) return;
  faceDepsLoaded = true;
  try {
    tf = require('@tensorflow/tfjs');
    wasmBackend = require('@tensorflow/tfjs-backend-wasm');
    faceapi = require('@vladmandic/face-api/dist/face-api.node-wasm.js');
  } catch {
    tf = null;
    faceapi = null;
  }
}

function loadImageDeps() {
  if (imageDepsLoaded) return;
  imageDepsLoaded = true;
  try {
    ({ Jimp } = require('jimp'));
  } catch {
    Jimp = null;
  }
  try {
    ({ PDFParse } = require('pdf-parse'));
  } catch {
    PDFParse = null;
  }
}

const MODEL_DIR = path.resolve(__dirname, '../../node_modules/@vladmandic/face-api/model');
const WASM_DIR = path.resolve(__dirname, '../../node_modules/@tensorflow/tfjs-backend-wasm/dist') + path.sep;

let initPromise = null;

/**
 * Lazily initializes the TensorFlow WASM/CPU runtime and loads face detection,
 * 68-point facial landmark, and 128-D ResNet face recognition models from disk.
 */
async function ensureModelsLoaded() {
  loadFaceDeps();
  if (!tf || !faceapi) {
    throw new Error('Server-side face recognition engine (@vladmandic/face-api) is not available.');
  }
  if (!initPromise) {
    initPromise = (async () => {
      try {
        if (wasmBackend?.setWasmPaths) {
          wasmBackend.setWasmPaths(WASM_DIR);
        }
        await tf.setBackend('wasm');
        await tf.ready();
      } catch {
        await tf.setBackend('cpu');
        await tf.ready();
      }

      await Promise.all([
        faceapi.nets.ssdMobilenetv1.loadFromDisk(MODEL_DIR),
        faceapi.nets.faceLandmark68Net.loadFromDisk(MODEL_DIR),
        faceapi.nets.faceRecognitionNet.loadFromDisk(MODEL_DIR),
      ]);
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

let tinyLoadPromise = null;
async function ensureTinyFaceLoaded() {
  if (!faceapi) return;
  if (!tinyLoadPromise) {
    tinyLoadPromise = faceapi.nets.tinyFaceDetector.loadFromDisk(MODEL_DIR).catch((err) => {
      tinyLoadPromise = null;
      throw err;
    });
  }
  return tinyLoadPromise;
}

/**
 * Converts a Jimp image to a 3-channel int32 RGB TensorFlow tensor and runs inference.
 */
function jimpToRgbTensor(img) {
  const { width, height, data } = img.bitmap;
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
    rgb[j] = data[i];
    rgb[j + 1] = data[i + 1];
    rgb[j + 2] = data[i + 2];
  }
  return tf.tensor3d(rgb, [height, width, 3], 'int32');
}

function resizeJimpWithinBounds(img, maxDim = 960) {
  const w = img.bitmap?.width || img.width || 0;
  const h = img.bitmap?.height || img.height || 0;
  if (w > maxDim || h > maxDim) {
    if (w >= h) img.resize({ w: maxDim });
    else img.resize({ h: maxDim });
  }
  return img;
}

/**
 * Loads one or more Jimp image frames from an image file or PDF document.
 */
async function loadJimpFrames(filePath, mimeType = '') {
  loadImageDeps();
  if (!Jimp) throw new Error('Jimp image decoder is unavailable.');
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('Source image or document file not found.');
  }

  const lower = String(filePath).toLowerCase();
  const isPdf = mimeType === 'application/pdf' || lower.endsWith('.pdf');

  if (isPdf) {
    if (!PDFParse) return [];
    const pdfBuffer = fs.readFileSync(filePath);
    const parser = new PDFParse({ data: pdfBuffer });
    try {
      const shots = await parser.getScreenshot({ first: 2, scale: 1.5, imageBuffer: true });
      const frames = [];
      for (const page of shots?.pages || []) {
        if (page?.data) {
          const img = await Jimp.read(Buffer.from(page.data));
          frames.push(resizeJimpWithinBounds(img, 960));
        }
      }
      return frames;
    } finally {
      await parser.destroy().catch(() => {});
    }
  }

  const img = await Jimp.read(filePath);
  return [resizeJimpWithinBounds(img, 960)];
}

async function detectWithOptions(img, options) {
  const tensor = jimpToRgbTensor(img);
  try {
    return await faceapi
      .detectAllFaces(tensor, options)
      .withFaceLandmarks()
      .withFaceDescriptors();
  } finally {
    tensor.dispose();
  }
}

function pickPrimaryFace(detections) {
  if (!detections || detections.length === 0) return null;
  const sorted = [...detections].sort((a, b) => {
    const scoreA = a.detection.score * Math.sqrt(Math.max(1, a.detection.box.area));
    const scoreB = b.detection.score * Math.sqrt(Math.max(1, b.detection.box.area));
    return scoreB - scoreA;
  });
  return sorted[0];
}

function extractDescriptorEntries(detections) {
  return (detections || []).map((det) => {
    const b = det.detection.box;
    return {
      detected: true,
      facesCount: detections.length,
      confidence: Math.round(Number(det.detection.score) * 1000) / 1000,
      box: { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) },
      descriptor: Array.from(det.descriptor),
    };
  });
}

function pickPrimaryFromDetections(detections) {
  const best = pickPrimaryFace(detections);
  if (!best) return null;
  return extractDescriptorEntries([best])[0];
}

/**
 * Detects the primary human face in an image or PDF and computes 128-D face descriptors,
 * including lighting-normalized and portrait-crop-refined variants for dim selfies / small ID portraits.
 */
async function extractFaceVariants(filePath, mimeType = '', { isIdCard = false } = {}) {
  await ensureModelsLoaded();
  const frames = await loadJimpFrames(filePath, mimeType);
  if (!frames.length) {
    return { detected: false, facesCount: 0, confidence: 0, descriptor: null, variants: [], box: null };
  }

  const ssdOpts = new faceapi.SsdMobilenetv1Options({ minConfidence: isIdCard ? 0.25 : 0.35 });
  const tinyOpts = new faceapi.TinyFaceDetectorOptions({ inputSize: 512, scoreThreshold: isIdCard ? 0.22 : 0.35 });

  for (const frame of frames) {
    let sourceFrame = frame;
    let detections = await detectWithOptions(frame, ssdOpts);

    if (detections.length === 0 && isIdCard) {
      // Upscale small ID card images and retry with TinyFaceDetector / SSD
      const w = frame.bitmap.width;
      const candidate = frame.clone();
      if (w < 800) candidate.resize({ w: 960 });
      sourceFrame = candidate;
      detections = await detectWithOptions(candidate, ssdOpts);
      if (detections.length === 0) {
        await ensureTinyFaceLoaded();
        detections = await detectWithOptions(candidate, tinyOpts);
      }
      // Handle rotated ID card photos (90 / 270 / 180 degrees)
      if (detections.length === 0) {
        for (const angle of [90, 270, 180]) {
          const rotated = candidate.clone().rotate(angle);
          detections = await detectWithOptions(rotated, ssdOpts);
          if (detections.length === 0) {
            await ensureTinyFaceLoaded();
            detections = await detectWithOptions(rotated, tinyOpts);
          }
          if (detections.length > 0) {
            sourceFrame = rotated;
            break;
          }
        }
      }
    } else if (detections.length === 0) {
      await ensureTinyFaceLoaded();
      detections = await detectWithOptions(frame, tinyOpts);
    }

    if (detections.length > 0) {
      const primary = pickPrimaryFromDetections(detections);
      const variants = [primary];

      // Add a lighting/contrast-normalized variant (improves backlit/dim webcam selfies & low-contrast IDs)
      try {
        const normFrame = sourceFrame.clone().normalize().contrast(0.12);
        const normDets = await detectWithOptions(normFrame, ssdOpts);
        const normPrimary = pickPrimaryFromDetections(normDets);
        if (normPrimary) variants.push(normPrimary);
      } catch {
        // non-fatal
      }

      // For ID cards / PDFs, crop & upscale the detected portrait box and re-run SSD + landmark alignment
      if (isIdCard && primary.box) {
        try {
          const { x, y, width, height } = primary.box;
          const pad = Math.round(Math.max(width, height) * 0.55);
          const cx = Math.max(0, Math.round(x - pad));
          const cy = Math.max(0, Math.round(y - pad));
          const cw = Math.min(sourceFrame.bitmap.width - cx, Math.round(width + pad * 2));
          const ch = Math.min(sourceFrame.bitmap.height - cy, Math.round(height + pad * 2));
          if (cw > 40 && ch > 40) {
            const crop = sourceFrame.clone().crop({ x: cx, y: cy, w: cw, h: ch }).resize({ w: 360 }).normalize();
            const cropDets = await detectWithOptions(crop, ssdOpts);
            const cropPrimary = pickPrimaryFromDetections(cropDets);
            if (cropPrimary) variants.push(cropPrimary);
          }
        } catch {
          // non-fatal
        }
      }

      const bestVariant = [...variants].sort((a, b) => b.confidence - a.confidence)[0];
      return {
        detected: true,
        facesCount: detections.length,
        confidence: bestVariant.confidence,
        box: primary.box,
        descriptor: bestVariant.descriptor,
        variants,
      };
    }
  }

  return { detected: false, facesCount: 0, confidence: 0, descriptor: null, variants: [], box: null };
}

async function extractFaceDescriptor(filePath, mimeType = '', opts = {}) {
  const res = await extractFaceVariants(filePath, mimeType, opts);
  return {
    detected: res.detected,
    facesCount: res.facesCount,
    confidence: res.confidence,
    box: res.box,
    descriptor: res.descriptor,
  };
}

/**
 * Calibrates ResNet-34 128-D Euclidean distance into an intuitive 0-100% similarity score.
 *  - d <= 0.25 : 95% - 100%
 *  - 0.25..0.55: 75% - 95%  (Matched)
 *  - 0.55..0.65: 55% - 75%  (Needs Review / Borderline)
 *  - d > 0.65  : 0%  - 54%  (Mismatch)
 */
function distanceToSimilarityScore(distance) {
  const d = Math.max(0, Number(distance) || 0);
  if (d <= 0.25) {
    return Math.round(100 - (d / 0.25) * 5);
  }
  if (d <= 0.55) {
    const ratio = (d - 0.25) / 0.30;
    return Math.round(95 - ratio * 20);
  }
  if (d <= 0.65) {
    const ratio = (d - 0.55) / 0.10;
    return Math.round(75 - ratio * 20);
  }
  const overRatio = Math.min(1, (d - 0.65) / 0.35);
  return Math.max(0, Math.round(54 - overRatio * 54));
}

/**
 * Server-side selfie presence verification (closes client-only bypasses).
 */
async function verifySelfiePresence(filePath, mimeType = 'image/jpeg') {
  try {
    const res = await extractFaceDescriptor(filePath, mimeType, { isIdCard: false });
    if (!res.detected) {
      return {
        valid: false,
        detected: false,
        facesCount: 0,
        confidence: 0,
        reason: 'No clear human face detected by server biometric check. Please capture a centered, well-lit selfie.',
      };
    }
    return {
      valid: true,
      detected: true,
      facesCount: res.facesCount,
      confidence: res.confidence,
      box: res.box,
      reason: `Face verified on server (confidence ${(res.confidence * 100).toFixed(1)}%).`,
    };
  } catch (err) {
    return {
      valid: false,
      detected: false,
      facesCount: 0,
      confidence: 0,
      reason: `Biometric image analysis failed: ${err.message}`,
    };
  }
}

/**
 * Compares a borrower's live selfie against their Aadhaar/PAN/Passport/ID card photo.
 */
async function compareSelfieWithIdDocument({
  selfiePath,
  selfieMime = 'image/jpeg',
  documentPath,
  documentMime = 'image/jpeg',
  documentId = null,
  documentName = null,
}) {
  const threshold = Number(process.env.FACE_MATCH_THRESHOLD || 0.60);
  const strongThreshold = Math.min(0.52, threshold - 0.06);
  const checkedAt = new Date().toISOString();
  const engine = 'face-api (ResNet-34 128-D + SSD MobileNetV1)';

  if (!selfiePath || !fs.existsSync(selfiePath)) {
    return {
      status: 'Not Checked',
      matched: false,
      similarity_score: null,
      distance: null,
      threshold,
      selfie_confidence: 0,
      id_face_confidence: 0,
      document_id: documentId,
      document_name: documentName,
      engine,
      reason: 'Borrower has not uploaded a live face scan selfie yet.',
      checked_at: checkedAt,
      disclaimer: 'Automated biometric comparison assists KYC review; final identity decision rests with the lender.',
    };
  }

  if (!documentPath || !fs.existsSync(documentPath)) {
    return {
      status: 'Not Checked',
      matched: false,
      similarity_score: null,
      distance: null,
      threshold,
      selfie_confidence: 0,
      id_face_confidence: 0,
      document_id: documentId,
      document_name: documentName,
      engine,
      reason: 'No identity proof document file available to compare.',
      checked_at: checkedAt,
      disclaimer: 'Automated biometric comparison assists KYC review; final identity decision rests with the lender.',
    };
  }

  const [selfieRes, idRes] = await Promise.all([
    extractFaceVariants(selfiePath, selfieMime, { isIdCard: false }),
    extractFaceVariants(documentPath, documentMime, { isIdCard: true }),
  ]);

  if (!selfieRes.detected || !selfieRes.variants?.length) {
    return {
      status: 'Mismatch',
      matched: false,
      similarity_score: 0,
      distance: null,
      threshold,
      selfie_confidence: 0,
      id_face_confidence: idRes.confidence || 0,
      document_id: documentId,
      document_name: documentName,
      engine,
      reason: 'No detectable human face found in borrower selfie on server.',
      checked_at: checkedAt,
      disclaimer: 'Automated biometric comparison assists KYC review; final identity decision rests with the lender.',
    };
  }

  if (!idRes.detected || !idRes.variants?.length) {
    return {
      status: 'No ID Face',
      matched: false,
      similarity_score: null,
      distance: null,
      threshold,
      selfie_confidence: selfieRes.confidence,
      id_face_confidence: 0,
      document_id: documentId,
      document_name: documentName,
      engine,
      reason: `Selfie detected (${Math.round(selfieRes.confidence * 100)}% conf.), but no portrait photo could be extracted from "${documentName || 'identity document'}". Manual visual inspection required.`,
      checked_at: checkedAt,
      disclaimer: 'Automated biometric comparison assists KYC review; final identity decision rests with the lender.',
    };
  }

  // Evaluate raw + lighting-normalized / portrait-cropped variants and select the strongest alignment
  let bestDist = Infinity;
  let bestSelfieConf = selfieRes.confidence;
  let bestIdConf = idRes.confidence;
  for (const sVar of selfieRes.variants) {
    for (const idVar of idRes.variants) {
      const d = faceapi.euclideanDistance(sVar.descriptor, idVar.descriptor);
      if (d < bestDist) {
        bestDist = d;
        bestSelfieConf = sVar.confidence;
        bestIdConf = idVar.confidence;
      }
    }
  }

  const distance = Math.round(bestDist * 10000) / 10000;
  const similarityScore = distanceToSimilarityScore(distance);
  const selfiePct = Math.round(bestSelfieConf * 100);
  const idPct = Math.round(bestIdConf * 100);

  let status;
  let matched;
  let reason;

  if (similarityScore >= 75) {
    status = 'Matched';
    matched = true;
    reason = `Strong biometric match: ${similarityScore}% facial similarity (distance ${distance.toFixed(3)}) between selfie (${selfiePct}% face conf.) and ${documentName || 'ID photo'} (${idPct}% face conf.).`;
  } else if (similarityScore >= 55) {
    status = 'Needs Review';
    matched = false;
    reason = `Moderate/borderline similarity of ${similarityScore}% (distance ${distance.toFixed(3)}) between selfie (${selfiePct}% conf.) and ${documentName || 'ID photo'} (${idPct}% conf.) — lighting, glasses, or document compression can reduce score; visual check recommended.`;
  } else {
    status = 'Mismatch';
    matched = false;
    reason = `Low biometric similarity of ${similarityScore}% (distance ${distance.toFixed(3)}) between selfie (${selfiePct}% conf.) and ${documentName || 'ID photo'} (${idPct}% conf.) — faces appear different.`;
  }

  return {
    status,
    matched,
    similarity_score: similarityScore,
    distance,
    threshold,
    selfie_confidence: bestSelfieConf,
    id_face_confidence: bestIdConf,
    document_id: documentId,
    document_name: documentName,
    engine,
    reason,
    checked_at: checkedAt,
    disclaimer: 'Automated biometric comparison assists KYC review; final identity decision rests with the lender.',
  };
}

module.exports = {
  ensureModelsLoaded,
  extractFaceDescriptor,
  verifySelfiePresence,
  compareSelfieWithIdDocument,
  distanceToSimilarityScore,
};
