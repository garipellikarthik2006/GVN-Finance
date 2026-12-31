const fs = require('fs');

// Official Verhoeff algorithm tables used by UIDAI for 12-digit Aadhaar checksum validation
const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];

const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

const VERHOEFF_INV = [0, 4, 3, 2, 1, 5, 6, 7, 8, 9];

function isValidVerhoeff(value) {
  const digits = String(value || '').replace(/[\s\-]/g, '');
  if (!/^\d{12}$/.test(digits)) return false;
  if (!/^[2-9]/.test(digits)) return false;
  if (/^(\d)\1{11}$/.test(digits)) return false;

  let c = 0;
  const arr = digits.split('').reverse().map(Number);
  for (let i = 0; i < arr.length; i += 1) {
    c = VERHOEFF_D[c][VERHOEFF_P[i % 8][arr[i]]];
  }
  return c === 0;
}

function computeVerhoeffCheckDigit(first11Digits) {
  const s = String(first11Digits || '').replace(/\D/g, '');
  if (!/^\d{11}$/.test(s)) {
    throw new Error('Expected 11 digits to compute Verhoeff check digit.');
  }
  let c = 0;
  const arr = s.split('').reverse().map(Number);
  for (let i = 0; i < arr.length; i += 1) {
    c = VERHOEFF_D[c][VERHOEFF_P[(i + 1) % 8][arr[i]]];
  }
  return String(VERHOEFF_INV[c]);
}

const EDIT_SOFTWARE_MARKERS = [
  { key: 'adobe photoshop', label: 'Adobe Photoshop' },
  { key: 'photoshop', label: 'Photoshop' },
  { key: 'canva', label: 'Canva' },
  { key: 'gimp', label: 'GIMP' },
  { key: 'ilovepdf', label: 'iLovePDF' },
  { key: 'sejda', label: 'Sejda PDF Editor' },
  { key: 'photopea', label: 'Photopea' },
  { key: 'picsart', label: 'PicsArt' },
  { key: 'snapseed', label: 'Snapseed' },
  { key: 'pixlr', label: 'Pixlr' },
  { key: 'fotor', label: 'Fotor' },
  { key: 'coreldraw', label: 'CorelDRAW' },
  { key: 'inkscape', label: 'Inkscape' },
  { key: 'paint.net', label: 'Paint.NET' },
  { key: 'ms paint', label: 'MS Paint' },
  { key: 'smallpdf', label: 'Smallpdf Editor' },
  { key: 'pdfescape', label: 'PDFescape' },
  { key: 'lightroom', label: 'Lightroom' },
];

/**
 * Inspect raw binary metadata headers (PDF Info / EXIF / XMP) for image or PDF
 * editing software fingerprints that indicate a potentially altered/edited card.
 */
function detectDocumentTamperHints(filePath, mimeType = '') {
  if (!filePath || !fs.existsSync(filePath)) {
    return { suspicious: false, markers: [], reason: null };
  }
  const stat = fs.statSync(filePath);
  const maxRead = Math.min(stat.size, 256 * 1024);
  const fd = fs.openSync(filePath, 'r');
  let headBuf = Buffer.alloc(maxRead);
  try {
    fs.readSync(fd, headBuf, 0, maxRead, 0);
  } finally {
    fs.closeSync(fd);
  }

  let sample = headBuf.toString('latin1').toLowerCase();

  // For PDFs, also scan the trailing metadata cross-reference block
  if (String(mimeType).toLowerCase() === 'application/pdf' && stat.size > maxRead) {
    const tailSize = Math.min(stat.size - maxRead, 128 * 1024);
    const tailBuf = Buffer.alloc(tailSize);
    const tfd = fs.openSync(filePath, 'r');
    try {
      fs.readSync(tfd, tailBuf, 0, tailSize, stat.size - tailSize);
    } finally {
      fs.closeSync(tfd);
    }
    sample += '\n' + tailBuf.toString('latin1').toLowerCase();
  }

  const found = [];
  for (const marker of EDIT_SOFTWARE_MARKERS) {
    if (sample.includes(marker.key)) {
      if (marker.key === 'photoshop' && found.includes('Adobe Photoshop')) continue;
      found.push(marker.label);
    }
  }

  if (found.length > 0) {
    return {
      suspicious: true,
      markers: found,
      reason: `Possible edited/tampered document detected (editing tool metadata found: ${found.join(', ')}). Please upload an original unedited Aadhaar PDF or camera photo.`,
    };
  }
  return { suspicious: false, markers: [], reason: null };
}

function extractEmailsFromText(text) {
  const matches = String(text || '').match(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g);
  if (!matches) return [];
  return [...new Set(matches.map((m) => m.toLowerCase()))];
}

function normalizeAlphaTokens(str) {
  const stopWords = new Set(['mr', 'mrs', 'ms', 'shri', 'smt', 'kumari', 'dr', 'late', 's/o', 'd/o', 'w/o', 'c/o']);
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !stopWords.has(t));
}

function ocrDigitNormalize(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/o/g, '0')
    .replace(/[il]/g, '1')
    .replace(/s/g, '5')
    .replace(/b/g, '8')
    .replace(/[^0-9]/g, '');
}

function tokenSimilarity(a, b) {
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i += 1) dp[i][0] = i;
  for (let j = 0; j <= b.length; j += 1) dp[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return 1 - dp[a.length][b.length] / maxLen;
}

/**
 * Cross-verify extracted Aadhaar OCR/PDF content against entered registration profile.
 * Blocks registration when core identity fields (Aadhaar number, Name, DOB, or printed Email)
 * do not match, or when document tampering / non-Aadhaar input is detected.
 */
function verifyAadhaarProfileMatch({
  ocrText = '',
  extractedData = {},
  enteredProfile = {},
  filePath = null,
  mimeType = '',
  faceMatch = null,
}) {
  const checks = [];
  const failures = [];
  const warnings = [];

  const text = String(ocrText || '').trim();
  const lower = text.toLowerCase();
  const enteredId = String(enteredProfile.id_number || '').replace(/[\s\-]/g, '');
  const enteredName = String(enteredProfile.full_name || '').trim();
  const enteredDob = String(enteredProfile.dob || '').slice(0, 10);
  const enteredEmail = String(enteredProfile.email || '').trim().toLowerCase();

  // 1. Tamper metadata check
  const tamper = filePath ? detectDocumentTamperHints(filePath, mimeType) : { suspicious: false, markers: [], reason: null };
  checks.push({
    key: 'tamper_check',
    label: 'Document Integrity (Edit-Tool Check)',
    passed: !tamper.suspicious,
    detail: tamper.suspicious
      ? tamper.reason
      : 'No Photoshop/Canva/PDF-editor modification markers detected in file metadata.',
  });
  if (tamper.suspicious) failures.push(tamper.reason);

  // 2. Verhoeff mathematical checksum on entered Aadhaar number
  const verhoeffOk = isValidVerhoeff(enteredId);
  checks.push({
    key: 'verhoeff_checksum',
    label: 'Aadhaar Verhoeff Checksum',
    passed: verhoeffOk,
    detail: verhoeffOk
      ? 'Entered 12-digit Aadhaar passes the UIDAI Verhoeff checksum algorithm.'
      : 'Entered 12-digit Aadhaar number fails the UIDAI Verhoeff checksum (invalid/fake Aadhaar number).',
  });
  if (!verhoeffOk) {
    failures.push('Entered Aadhaar number failed the mathematical UIDAI Verhoeff checksum.');
  }

  // 3. Verify uploaded document is a readable Aadhaar card
  const aadhaarKeywords = ['aadhaar', 'aadhar', 'uidai', 'unique identification', 'government of india', 'mera aadhaar', 'year of birth', 'dob'];
  const kwMatches = aadhaarKeywords.filter((kw) => lower.includes(kw));
  const hasAadhaarPattern = /\b(?:\d{4}|[xX]{4})[\s-]?(?:\d{4}|[xX]{4})[\s-]?\d{4}\b/.test(text);
  const docReadable = text.length >= 20 && (kwMatches.length > 0 || hasAadhaarPattern);
  checks.push({
    key: 'aadhaar_document',
    label: 'Aadhaar Document Recognition',
    passed: docReadable,
    detail: docReadable
      ? `Readable Aadhaar document detected (${kwMatches.slice(0, 3).join(', ') || '12-digit UID pattern'}).`
      : 'Uploaded file does not contain readable Aadhaar card details. Please upload a clear original PDF or well-lit photo of your Aadhaar card.',
  });
  if (!docReadable) {
    failures.push('Uploaded file could not be verified as a readable Aadhaar card.');
  }

  // 4. Aadhaar number cross-match (exact 12 digits or masked XXXX-XXXX-last4)
  const docDigitsOnly = ocrDigitNormalize(text);
  const maskedMatch = text.match(/\b[xX*]{4}[\s\-]?[xX*]{4}[\s\-]?(\d{4})\b/);
  const last4 = enteredId.slice(-4);
  let idMatched = false;
  let idDetail = '';
  if (enteredId.length === 12 && docDigitsOnly.includes(enteredId)) {
    idMatched = true;
    idDetail = `Full Aadhaar number ending in ${last4} matched the document.`;
  } else if (maskedMatch && maskedMatch[1] === last4) {
    idMatched = true;
    idDetail = `Masked Aadhaar ending in ${last4} matched the document.`;
    warnings.push('Masked Aadhaar uploaded; last 4 digits verified.');
  } else if (!docReadable) {
    idDetail = 'Could not read Aadhaar number because document text was unreadable.';
  } else {
    idDetail = `Entered Aadhaar ending in ${last4} does NOT match the Aadhaar number extracted from the uploaded card.`;
  }
  checks.push({
    key: 'aadhaar_number_match',
    label: 'Aadhaar Number Match',
    passed: idMatched,
    detail: idDetail,
  });
  if (!idMatched && docReadable) {
    failures.push(idDetail);
  }

  // 5. Full Name cross-match (OCR-tolerant token comparison)
  const nameTokens = normalizeAlphaTokens(enteredName);
  const docTokens = normalizeAlphaTokens(text);
  const matchedNameTokens = nameTokens.filter((nt) => {
    if (lower.includes(nt)) return true;
    return docTokens.some((dt) => dt.length >= 3 && tokenSimilarity(nt, dt) >= 0.78);
  });
  const nameMatchRatio = nameTokens.length > 0 ? matchedNameTokens.length / nameTokens.length : 0;
  const nameMatched = nameTokens.length > 0 && nameMatchRatio >= 0.75;
  const nameDetail = nameMatched
    ? `Name "${enteredName}" matched the Aadhaar card (${matchedNameTokens.length}/${nameTokens.length} tokens matched).`
    : `Entered name "${enteredName}" does NOT match the name on the uploaded Aadhaar card (${matchedNameTokens.length}/${nameTokens.length} tokens matched).`;
  checks.push({
    key: 'name_match',
    label: 'Full Name Match',
    passed: nameMatched,
    detail: nameDetail,
  });
  if (!nameMatched && docReadable) {
    failures.push(nameDetail);
  }

  // 6. Date of Birth (DOB) or Year of Birth (YOB) cross-match — OCR-tolerant
  const dateMatches = Array.isArray(extractedData.date_matches) ? extractedData.date_matches : [];
  const [dobYear = '', dobMonth = '', dobDay = ''] = enteredDob.split('-');
  const ocrCharClass = (digit) => {
    if (digit === '0') return '[0Oo]';
    if (digit === '1') return '[1Il|]';
    if (digit === '5') return '[5Ss]';
    if (digit === '8') return '[8B]';
    return digit;
  };
  const digitPattern = (digits) => digits.split('').map(ocrCharClass).join('');
  const sep = '[\\s\\/\\\\\\|\\-\\.lI1,]{0,3}';

  const exactDobMatched = Boolean(enteredDob && dateMatches.includes(enteredDob));
  const fuzzySlashDobRegex = dobYear && dobMonth && dobDay
    ? new RegExp(`${digitPattern(dobDay)}${sep}${digitPattern(dobMonth)}${sep}${digitPattern(dobYear)}`)
    : null;
  const monthNames = ['', 'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const monShort = monthNames[Number(dobMonth)] || '';
  const textMonthRegex = dobYear && dobMonth && dobDay && monShort
    ? new RegExp(`\\b0?${Number(dobDay)}[\\s\\-\\/\\.,]*${monShort}[a-z]*[\\s\\-\\/\\.,]*${dobYear}\\b`, 'i')
    : null;

  const fuzzySlashMatched = Boolean(fuzzySlashDobRegex && fuzzySlashDobRegex.test(text));
  const textMonthMatched = Boolean(textMonthRegex && textMonthRegex.test(text));
  const ddmmyyyyCompact = `${dobDay}${dobMonth}${dobYear}`;
  const compactMatched = Boolean(
    dobYear && dobMonth && dobDay &&
    (docDigitsOnly.includes(ddmmyyyyCompact) || docDigitsOnly.includes(`${dobYear}${dobMonth}${dobDay}`))
  );
  const yobRegex = new RegExp(`(?:year\\s*of\\s*birth|yob|dob|date\\s*of\\s*birth|birth)\\s*[:\\-\\s\\/]*\\b${digitPattern(dobYear)}\\b`, 'i');
  const yobOnlyMatched = Boolean(dobYear && yobRegex.test(text));

  const dobMatched = exactDobMatched || fuzzySlashMatched || textMonthMatched || compactMatched || yobOnlyMatched;
  const displayEnteredDob = dobDay && dobMonth && dobYear ? `${dobDay}-${dobMonth}-${dobYear}` : enteredDob;
  const dobDetail = exactDobMatched || fuzzySlashMatched || textMonthMatched || compactMatched
    ? `Date of Birth (${displayEnteredDob}) matched the Aadhaar card.`
    : yobOnlyMatched
      ? `Birth year (${dobYear}) matched Year of Birth printed on Aadhaar card.`
      : `Entered Date of Birth (${displayEnteredDob}) was NOT found on the uploaded Aadhaar card.${dateMatches.length ? ` Dates detected on card: ${dateMatches.join(', ')}.` : ''}`;
  checks.push({
    key: 'dob_match',
    label: 'Date of Birth Match',
    passed: dobMatched,
    detail: dobDetail,
  });
  if (!dobMatched && docReadable) {
    failures.push(dobDetail);
  }

  // 7. Email check (Honest handling of UIDAI's design!)
  const extractedEmails = extractEmailsFromText(text);
  let emailCheckPassed = true;
  let emailStatus = 'not_printed_on_card';
  let emailDetail =
    'Standard Aadhaar cards do not print email addresses in plain text (UIDAI keeps email inside UIDAI servers / encrypted Secure QR). Ownership of your email will be verified via 6-digit OTP.';

  if (extractedEmails.length > 0) {
    if (extractedEmails.includes(enteredEmail)) {
      emailStatus = 'matched_document';
      emailDetail = `Email "${enteredEmail}" matched the email extracted from the uploaded document. OTP will now confirm inbox ownership.`;
    } else {
      emailCheckPassed = false;
      emailStatus = 'mismatch_document';
      emailDetail = `Email mismatch: document contains "${extractedEmails.join(', ')}", which does not match entered email "${enteredEmail}".`;
      failures.push(emailDetail);
    }
  } else {
    warnings.push('No email address is printed on the uploaded Aadhaar card — official UIDAI email linkage requires DigiLocker / authorized KUA API; verifying inbox ownership via Email OTP.');
  }

  checks.push({
    key: 'email_check',
    label: 'Email Cross-Check',
    passed: emailCheckPassed,
    status: emailStatus,
    detail: emailDetail,
  });

  // 8. Optional Biometric Selfie vs Aadhaar Portrait Check
  if (faceMatch) {
    const faceBlocked = faceMatch.status === 'Mismatch';
    checks.push({
      key: 'biometric_face_match',
      label: 'Selfie vs. Aadhaar Photo Match',
      passed: !faceBlocked,
      status: faceMatch.status,
      score: faceMatch.similarity_score,
      detail: faceMatch.reason,
    });
    if (faceBlocked) {
      failures.push(`Biometric mismatch: your live selfie does not match the photo on the uploaded Aadhaar card (${faceMatch.similarity_score ?? 0}% similarity).`);
    } else if (faceMatch.status === 'Needs Review' || faceMatch.status === 'No ID Face') {
      warnings.push(faceMatch.reason);
    }
  }

  return {
    passed: failures.length === 0,
    checks,
    failures,
    warnings,
    extracted: {
      emails_found: extractedEmails,
      date_matches: dateMatches,
      aadhaar_detected: Boolean(extractedData.aadhaar_match || docDigitsOnly.includes(enteredId) || maskedMatch),
      keywords_found: kwMatches,
      ocr_confidence: extractedData.ocr_confidence ?? null,
    },
    tamper_flags: tamper.markers,
    uidai_linkage_disclaimer:
      'Automated Verhoeff checksum, OCR profile matching, edit-tool metadata checks, and Email OTP run locally. Official UIDAI Aadhaar-to-Gmail linkage verification requires an authorized DigiLocker / UIDAI e-KYC provider.',
  };
}

module.exports = {
  isValidVerhoeff,
  computeVerhoeffCheckDigit,
  detectDocumentTamperHints,
  extractEmailsFromText,
  verifyAadhaarProfileMatch,
};
