/**
 * Isolated short-lived worker process for memory-heavy WASM tasks
 * (TensorFlow / face-api biometric matching & Tesseract OCR / PDF rendering).
 *
 * Exits immediately after completing one job so 100% of WebAssembly linear memory
 * is returned to the OS kernel (critical for 512 MB RAM containers like Render Free).
 */
process.env.GVN_HEAVY_WORKER = '1';

const faceMatchService = require('./faceMatchService');
const verificationService = require('./verificationService');

async function executeTask(task, payload) {
  switch (task) {
    case 'verifySelfiePresence':
      return faceMatchService.verifySelfiePresence(payload.filePath, payload.mimeType);
    case 'compareSelfieWithIdDocument':
      return faceMatchService.compareSelfieWithIdDocument(payload);
    case 'extractRegistrationAadhaarText': {
      const { filePath, mimeType, ocrEnabled } = payload;
      if (mimeType === 'application/pdf') {
        return verificationService.extractTextFromPdf(filePath, ocrEnabled);
      }
      if (ocrEnabled) {
        return verificationService.runTesseractDualPass(filePath);
      }
      return { text: '', confidence: null };
    }
    case 'analyzeUploadedDocument':
      return verificationService.analyzeUploadedDocument(payload);
    default:
      throw new Error(`Unknown heavy worker task: ${task}`);
  }
}

process.on('message', async (msg) => {
  const { task, payload } = msg || {};
  try {
    const result = await executeTask(task, payload || {});
    if (process.send) {
      process.send({ ok: true, result }, () => process.exit(0));
    } else {
      process.exit(0);
    }
  } catch (err) {
    const errPayload = {
      message: err?.message || String(err),
      stack: err?.stack || null,
    };
    if (process.send) {
      process.send({ ok: false, error: errPayload }, () => process.exit(1));
    } else {
      process.exit(1);
    }
  }
});
