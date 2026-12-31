const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

let Tesseract = null;
let tesseractLoaded = false;
function getTesseract() {
  if (!tesseractLoaded) {
    tesseractLoaded = true;
    try {
      Tesseract = require('tesseract.js');
    } catch {
      Tesseract = null;
    }
  }
  return Tesseract;
}

let Jimp = null;
let jimpLoaded = false;
function getJimp() {
  if (!jimpLoaded) {
    jimpLoaded = true;
    try {
      ({ Jimp } = require('jimp'));
    } catch {
      Jimp = null;
    }
  }
  return Jimp;
}

let PDFParse = null;
let pdfParseLoaded = false;
function getPdfParse() {
  if (!pdfParseLoaded) {
    pdfParseLoaded = true;
    try {
      ({ PDFParse } = require('pdf-parse'));
    } catch {
      PDFParse = null;
    }
  }
  return PDFParse;
}

const TESS_CACHE_DIR = path.resolve(__dirname, '../.tessdata-cache');
if (!fs.existsSync(TESS_CACHE_DIR)) {
  fs.mkdirSync(TESS_CACHE_DIR, { recursive: true });
}

function computeFileHash(filePath) {
  const buffer = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

const MONTH_NAME_MAP = {
  jan: '01', january: '01',
  feb: '02', february: '02',
  mar: '03', march: '03',
  apr: '04', april: '04',
  may: '05',
  jun: '06', june: '06',
  jul: '07', july: '07',
  aug: '08', august: '08',
  sep: '09', sept: '09', september: '09',
  oct: '10', october: '10',
  nov: '11', november: '11',
  dec: '12', december: '12',
};

function normalizeDateToISO(raw) {
  if (!raw) return null;
  const s = String(raw).trim()
    .replace(/[Oo]/g, '0')
    .replace(/\|/g, '/')
    .replace(/\s*[Il!]\s*/g, '/');

  // YYYY-MM-DD / YYYY/MM/DD / YYYY.MM.DD
  let m = s.match(/^(\d{4})\s*[\/\\\-\.]\s*(\d{2})\s*[\/\\\-\.]\s*(\d{2})$/);
  if (m) {
    return `${m[1]}-${m[2]}-${m[3]}`;
  }
  // DD/MM/YYYY with tolerant OCR separators
  m = s.match(/^(\d{2})\s*[\/\\\-\.]\s*(\d{2})\s*[\/\\\-\.]\s*(\d{4})$/);
  if (m) {
    return `${m[3]}-${m[2]}-${m[1]}`;
  }
  // DD MMM YYYY (e.g. 10 Jul 2006 / 10-July-2006)
  m = String(raw).trim().match(/^(\d{1,2})[\s\-\/,\.]+([A-Za-z]{3,9})[\s\-\/,\.]+(\d{4})$/);
  if (m) {
    const mon = MONTH_NAME_MAP[m[2].toLowerCase()];
    if (mon) {
      return `${m[3]}-${mon}-${String(m[1]).padStart(2, '0')}`;
    }
  }
  return null;
}

function extractStructuredFields(text, confidence = null) {
  const clean = String(text || '');
  const extracted = {
    aadhaar_match: null,
    pan_match: null,
    passport_match: null,
    ifsc_match: null,
    vehicle_reg_match: null,
    gold_purity_match: null,
    gold_weight_match: null,
    phone_matches: [],
    date_matches: [],
    expiry_date: null,
    keywords_found: [],
    ocr_confidence: confidence !== null ? Math.round(Number(confidence)) : null,
    matched_fields: [],
  };

  // Aadhaar-like 12 digit or masked XXXX XXXX 1234
  const aadhaar = clean.match(/\b(?:\d{4}|[Xx]{4})[\s-]?(?:\d{4}|[Xx]{4})[\s-]?\d{4}\b/);
  if (aadhaar) extracted.aadhaar_match = aadhaar[0].replace(/\s+/g, '');

  // PAN-like ABCDE1234F (with optional OCR spaces)
  const pan = clean.match(/\b[A-Z]{5}\s*[0-9]{4}\s*[A-Z]\b/i);
  if (pan) extracted.pan_match = pan[0].replace(/\s+/g, '').toUpperCase();

  // Passport
  const passport = clean.match(/\b[A-PR-WYa-pr-wy][1-9]\d{6}\b/);
  if (passport) extracted.passport_match = passport[0].toUpperCase();

  // IFSC Code
  const ifsc = clean.match(/\b[A-Z]{4}0[A-Z0-9]{6}\b/i);
  if (ifsc) extracted.ifsc_match = ifsc[0].toUpperCase();

  // Vehicle Reg e.g., KA-03-MN-4829 or AP09AB1234
  const veh = clean.match(/\b[A-Z]{2}[\s-]?\d{1,2}[\s-]?[A-Z]{1,3}[\s-]?\d{4}\b/i);
  if (veh) extracted.vehicle_reg_match = veh[0].toUpperCase();

  // Gold Purity & Weight
  const purity = clean.match(/\b(24\s?K|22\s?K|18\s?K|916|999|750)\b/i);
  if (purity) extracted.gold_purity_match = purity[0].toUpperCase().replace(/\s+/g, '');
  const weight = clean.match(/(\d+(?:\.\d{1,3})?)\s*(?:grams|gram|gms|gm|g)\b/i);
  if (weight) extracted.gold_weight_match = `${weight[1]} g`;

  // Phones
  const phones = clean.match(/\b(?:\+?91[\s-]?)?[6-9]\d{9}\b/g);
  if (phones) extracted.phone_matches = [...new Set(phones.map((p) => p.replace(/[\s-]/g, '').slice(-10)))];

  // Dates (DD/MM/YYYY, YYYY-MM-DD, tolerant OCR separators/spaces/O->0, and DD MMM YYYY)
  const foundDates = [];
  const numericDates = clean.match(/\b(?:[\dOo]{2}\s*[\/\\\-\.\|lI]\s*[\dOo]{2}\s*[\/\\\-\.\|lI]\s*[\dOo]{4}|[\dOo]{4}\s*[\/\\\-\.\|lI]\s*[\dOo]{2}\s*[\/\\\-\.\|lI]\s*[\dOo]{2})\b/g);
  if (numericDates) {
    for (const d of numericDates) {
      const iso = normalizeDateToISO(d);
      if (iso) foundDates.push(iso);
    }
  }
  const textDates = clean.match(/\b\d{1,2}[\s\-\/,\.]+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*[\s\-\/,\.]+\d{4}\b/gi);
  if (textDates) {
    for (const d of textDates) {
      const iso = normalizeDateToISO(d);
      if (iso) foundDates.push(iso);
    }
  }
  if (foundDates.length > 0) {
    extracted.date_matches = [...new Set(foundDates)];
  }

  // Expiry hint
  const expiryHint = clean.match(/(?:valid\s*(?:upto|till|until)|expir(?:y|es|ation)\s*(?:date)?)\s*[:\-]?\s*(\d{2}[\/\-]\d{2}[\/\-]\d{4}|\d{4}[\/\-]\d{2}[\/\-]\d{2})/i);
  if (expiryHint) {
    extracted.expiry_date = normalizeDateToISO(expiryHint[1]);
  }

  const lower = clean.toLowerCase();
  const keywords = [
    'aadhaar', 'uidai', 'income tax', 'permanent account', 'pan', 'driving',
    'licence', 'license', 'passport', 'registration', 'chassis', 'engine',
    'gold', 'hallmark', 'bis', 'jewel', 'sale deed', 'property', 'survey',
    'insurance', 'ifsc', 'bank', 'salary', 'statement', 'government of india',
  ];
  for (const kw of keywords) {
    if (lower.includes(kw)) extracted.keywords_found.push(kw);
  }

  return extracted;
}

function normalizeOcrAlnum(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function fuzzyOcrNormalizeDigits(str) {
  return normalizeOcrAlnum(str)
    .replace(/o/g, '0')
    .replace(/[il]/g, '1')
    .replace(/s/g, '5')
    .replace(/b/g, '8');
}

function compareWithBorrower(ocrText, extracted, borrower, docType) {
  const matched = [];
  const mismatched = [];
  const missing = [];
  const normalizedText = String(ocrText || '').toLowerCase();

  if (!normalizedText || normalizedText.trim().length < 8) {
    missing.push('Readable text unavailable — try uploading a clearer, well-lit image or PDF');
    return { matched, mismatched, missing };
  }

  // Name comparison
  if (borrower?.full_name) {
    const tokens = borrower.full_name.toLowerCase().split(/\s+/).filter((t) => t.length >= 3);
    const matchedTokens = tokens.filter((t) => normalizedText.includes(t));
    if (tokens.length > 0 && matchedTokens.length > 0) {
      matched.push(`Borrower name matched (${matchedTokens.join(', ')})`);
    } else if (tokens.length > 0 && ['identity_proof', 'address_proof', 'income_proof'].includes(docType)) {
      mismatched.push(`Borrower name "${borrower.full_name}" not detected in document text`);
    }
  }

  // ID number comparison (exact + OCR-tolerant last-4 check)
  if (borrower?.id_number && docType === 'identity_proof') {
    const cleanId = normalizeOcrAlnum(borrower.id_number);
    const last4 = cleanId.slice(-4);
    const normDoc = normalizeOcrAlnum(ocrText);
    const fuzzyDoc = fuzzyOcrNormalizeDigits(ocrText);
    const fuzzyLast4 = fuzzyOcrNormalizeDigits(last4);

    if (cleanId && normDoc.includes(cleanId)) {
      matched.push(`Full ID number (${borrower.id_number}) matched`);
    } else if (last4 && (normDoc.includes(last4) || fuzzyDoc.includes(fuzzyLast4))) {
      matched.push(`ID ending in ${last4.toUpperCase()} matched`);
    } else if (last4) {
      mismatched.push(`Registered ID ending in ${last4.toUpperCase()} not detected in extracted text`);
    }
  }

  // DOB comparison
  if (borrower?.dob && extracted.date_matches.length > 0) {
    const dobIso = String(borrower.dob).slice(0, 10);
    if (extracted.date_matches.includes(dobIso)) {
      matched.push(`Date of Birth (${dobIso}) matched`);
    }
  }

  // Phone comparison
  if (borrower?.mobile && extracted.phone_matches.length > 0) {
    const bLast10 = borrower.mobile.replace(/\D/g, '').slice(-10);
    if (extracted.phone_matches.includes(bLast10)) {
      matched.push(`Mobile number (${bLast10}) matched`);
    } else {
      mismatched.push(`Phone number on document (${extracted.phone_matches.join(', ')}) differs from registered mobile`);
    }
  }

  // Document-type specific checks
  if (docType === 'identity_proof') {
    if (extracted.aadhaar_match) matched.push(`Aadhaar detected: ${extracted.aadhaar_match}`);
    if (extracted.pan_match) matched.push(`PAN detected: ${extracted.pan_match}`);
    if (!extracted.aadhaar_match && !extracted.pan_match && !extracted.passport_match && extracted.keywords_found.length === 0) {
      missing.push('Standard identity identifiers (Aadhaar/PAN/Passport) not clearly recognized');
    }
  }
  if (docType === 'vehicle_rc') {
    if (extracted.vehicle_reg_match) matched.push(`Vehicle Reg detected: ${extracted.vehicle_reg_match}`);
    else missing.push('Vehicle registration number not clearly extracted');
  }
  if (docType === 'gold_document') {
    if (extracted.gold_purity_match) matched.push(`Gold purity detected: ${extracted.gold_purity_match}`);
    if (extracted.gold_weight_match) matched.push(`Gold weight detected: ${extracted.gold_weight_match}`);
  }

  return { matched, mismatched, missing };
}

/**
 * Preprocess an image with Jimp (upscale/normalize/greyscale/contrast) to boost Tesseract accuracy.
 */
async function preprocessImageBuffer(input) {
  const JimpLib = getJimp();
  if (!JimpLib) return input;
  try {
    const img = await JimpLib.read(input);
    const w = img.bitmap?.width || img.width || 0;
    if (w > 0 && w < 1000) {
      img.resize({ w: 1120 });
    } else if (w > 1300) {
      img.resize({ w: 1200 });
    }
    img.greyscale().normalize().contrast(0.35);
    return await img.getBuffer('image/png');
  } catch (err) {
    console.warn('Image preprocessing skipped:', err.message);
    return input;
  }
}

/**
 * Run dual-pass Tesseract OCR on an image path or buffer.
 */
async function runTesseractDualPass(input) {
  const Tess = getTesseract();
  if (!Tess) return { text: '', confidence: 0 };

  const prepared = await preprocessImageBuffer(input);
  const worker = await Tess.createWorker('eng', 1, {
    cachePath: TESS_CACHE_DIR,
    logger: () => {},
  });

  try {
    // Pass 1: Standard automatic page segmentation (PSM 3)
    await worker.setParameters({ tessedit_pageseg_mode: '3' });
    const pass1 = await worker.recognize(prepared);
    const text1 = (pass1?.data?.text || '').trim();
    const conf1 = Number(pass1?.data?.confidence || 0);
    let combinedText = text1;
    let bestConf = conf1;

    // Pass 2: Sparse text mode (PSM 11) — catches DOB / Name lines beside portraits & Hindi labels
    const hasDateInPass1 =
      /\b(?:[\dOo]{2}\s*[\/\\\-\.\|lI]\s*[\dOo]{2}\s*[\/\\\-\.\|lI]\s*[\dOo]{4}|[\dOo]{4}\s*[\/\\\-\.\|lI]\s*[\dOo]{2}\s*[\/\\\-\.\|lI]\s*[\dOo]{2})\b/.test(text1) ||
      /\b\d{1,2}[\s\-\/,\.]+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*[\s\-\/,\.]+\d{4}\b/i.test(text1);
    const hasAadhaarNumInPass1 = /\b(?:\d{4}|[xX]{4})[\s-]?(?:\d{4}|[xX]{4})[\s-]?\d{4}\b/.test(text1);

    if (text1.length < 30 || !hasDateInPass1 || !hasAadhaarNumInPass1 || conf1 < 60) {
      await worker.setParameters({ tessedit_pageseg_mode: '11' });
      const pass2 = await worker.recognize(prepared);
      const text2 = (pass2?.data?.text || '').trim();
      const conf2 = Number(pass2?.data?.confidence || 0);
      if (text2) {
        // Merge both passes so we keep clean blocks from PSM 3 AND isolated DOB/ID lines from PSM 11
        combinedText = text1 ? `${text1}\n${text2}` : text2;
      }
      if (conf2 > bestConf) bestConf = conf2;
    }

    return { text: combinedText.trim(), confidence: bestConf };
  } finally {
    await worker.terminate();
  }
}

/**
 * Extract text from PDFs using PDFParse, falling back to rendering pages & running Tesseract for scanned PDFs.
 */
async function extractTextFromPdf(filePath, ocrEnabled) {
  const PdfParser = getPdfParse();
  if (!PdfParser) {
    return { text: '', confidence: null };
  }
  const pdfBuffer = fs.readFileSync(filePath);
  const parser = new PdfParser({ data: pdfBuffer });
  try {
    const textRes = await parser.getText();
    const embedded = (textRes?.text || '').trim();
    if (embedded.length >= 25) {
      return { text: embedded, confidence: 100 };
    }

    // Scanned image-only PDF fallback: render page-by-page at modest scale to stay within 512 MB RAM
    if (ocrEnabled && getTesseract()) {
      const shots = await parser.getScreenshot({ first: 2, scale: 1.5, imageBuffer: true });
      const parts = [];
      let totalConf = 0;
      let count = 0;
      for (const page of shots?.pages || []) {
        if (page?.data) {
          const ocr = await runTesseractDualPass(Buffer.from(page.data));
          if (ocr.text) parts.push(ocr.text);
          totalConf += ocr.confidence;
          count += 1;
          if (ocr.text && ocr.text.length >= 120) break;
        }
      }
      return {
        text: parts.join('\n\n').trim(),
        confidence: count > 0 ? totalConf / count : 0,
      };
    }

    return { text: embedded, confidence: embedded ? 95 : 0 };
  } catch (err) {
    console.warn('PDF text extraction warning:', err.message);
    return { text: '', confidence: 0 };
  } finally {
    await parser.destroy().catch(() => {});
  }
}

/**
 * Computes borrower profile verification confidence (0-100) from OCR clarity + field matches/mismatches.
 */
function computeVerificationScore({ ocrConfidence, matchedCount, mismatchedCount, missingCount, isExpired }) {
  const ocr = ocrConfidence !== null && ocrConfidence !== undefined ? Number(ocrConfidence) : 0;
  if (ocr <= 0) return 0;

  let score;
  if (matchedCount === 0 && mismatchedCount === 0) {
    score = Math.min(55, Math.round(ocr * 0.55));
  } else {
    const base = matchedCount > 0 ? 100 : 40;
    score = base - (mismatchedCount * 35) - (missingCount * 15) - (isExpired ? 40 : 0);
  }

  if (mismatchedCount > 0 || isExpired) {
    score = Math.min(score, 45);
  }

  return Math.max(0, Math.min(100, Math.round((score * Math.max(ocr, 20)) / 100)));
}

/**
 * Run enhanced OCR + PDF text extraction + borrower comparison.
 * Note: OCR assists verification only and does not prove legal authenticity.
 */
async function analyzeUploadedDocument({ filePath, mimeType, borrower, documentType }) {
  const fileHash = computeFileHash(filePath);
  let ocrText = '';
  let confidence = null;

  const ocrEnabled = String(process.env.OCR_ENABLED || 'true').toLowerCase() !== 'false';
  const isImage = mimeType && mimeType.startsWith('image/');

  if (ocrEnabled && getTesseract() && isImage) {
    try {
      const res = await runTesseractDualPass(filePath);
      ocrText = res.text;
      confidence = res.confidence;
    } catch (err) {
      console.warn('OCR extraction warning (falling back to manual review):', err.message);
      ocrText = '';
    }
  } else if (mimeType === 'application/pdf') {
    const pdfRes = await extractTextFromPdf(filePath, ocrEnabled);
    ocrText = pdfRes.text;
    confidence = pdfRes.confidence;
  }

  const extractedData = extractStructuredFields(ocrText, confidence);
  const { matched, mismatched, missing } = compareWithBorrower(ocrText, extractedData, borrower, documentType);
  extractedData.matched_fields = matched;

  let isExpired = false;
  if (extractedData.expiry_date) {
    const today = new Date().toISOString().slice(0, 10);
    if (extractedData.expiry_date < today) {
      isExpired = true;
      mismatched.push(`Document appears expired on ${extractedData.expiry_date}`);
    }
  }

  extractedData.match_confidence = computeVerificationScore({
    ocrConfidence: extractedData.ocr_confidence,
    matchedCount: matched.length,
    mismatchedCount: mismatched.length,
    missingCount: missing.length,
    isExpired,
  });

  return {
    fileHash,
    ocrText,
    extractedData,
    matchedFields: matched,
    mismatchedFields: mismatched,
    missingFields: missing,
    expiryDate: extractedData.expiry_date,
    isExpired,
    disclaimer:
      'OCR extraction is an automated comparison aid only and cannot verify legal authenticity or prove ownership of gold, vehicles, or property.',
  };
}

module.exports = {
  computeFileHash,
  extractStructuredFields,
  computeVerificationScore,
  extractTextFromPdf,
  runTesseractDualPass,
  analyzeUploadedDocument,
};
