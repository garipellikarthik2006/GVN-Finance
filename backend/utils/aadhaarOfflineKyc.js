const crypto = require('crypto');
const zlib = require('zlib');

/**
 * UIDAI Offline Paperless Aadhaar e-KYC XML & Secure QR Decoder.
 * Implements:
 * - XML <OfflinePaperlessKyc> / <UidData> attribute extraction (<Poi>, <Poa>, <Pht>, <Signature>)
 * - UIDAI iterated SHA-256 hash verification for linked email & mobile:
 *     hash_0 = sha256(value + shareCode), repeated max(1, lastAadhaarDigit) times!
 * - UIDAI Secure QR (numeric BigInt -> zlib inflate -> 0xFF-delimited fields) decoder.
 */
function iteratedSha256(value, shareCode, lastDigit = 1) {
  const iterations = Math.max(1, Number(lastDigit) || 1);
  let hash = crypto.createHash('sha256').update(`${String(value || '').trim()}${String(shareCode || '').trim()}`).digest('hex');
  for (let i = 1; i < iterations; i += 1) {
    hash = crypto.createHash('sha256').update(hash).digest('hex');
  }
  return hash.toLowerCase();
}

function getAttr(tagStr, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*"([^"]*)"`, 'i');
  const m = String(tagStr || '').match(re);
  return m ? m[1] : '';
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function normalizeDateToIso(raw) {
  const s = String(raw || '').trim();
  const dmy = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return s;
}

function parseOfflineKycXml(xmlString, { shareCode = '', expectedEmail = '', expectedMobile = '', aadhaarLast4 = '' } = {}) {
  const xml = String(xmlString || '').trim();
  if (!xml.includes('OfflinePaperlessKyc') && !xml.includes('UidData')) {
    return { valid: false, error: 'Uploaded XML does not appear to be a UIDAI Offline Paperless e-KYC XML file.' };
  }

  const rootMatch = xml.match(/<OfflinePaperlessKyc[^>]*>/i);
  const uidDataMatch = xml.match(/<UidData[^>]*>/i);
  const poiMatch = xml.match(/<Poi[^>]*>/i);
  const poaMatch = xml.match(/<Poa[^>]*>/i);
  const phtMatch = xml.match(/<Pht[^>]*>([\s\S]*?)<\/Pht>/i);
  const hasXmlSignature = /<Signature\b/i.test(xml) && /<DigestValue\b/i.test(xml) && /<SignatureValue\b/i.test(xml);

  const referenceId = getAttr(rootMatch?.[0] || uidDataMatch?.[0] || '', 'referenceId');
  const last4FromRef = referenceId ? referenceId.slice(0, 4) : '';
  const refLastDigit = last4FromRef && /\d/.test(last4FromRef[3])
    ? Number(last4FromRef[3])
    : (aadhaarLast4 && /\d$/.test(aadhaarLast4) ? Number(aadhaarLast4.slice(-1)) : 1);

  const poiTag = poiMatch?.[0] || '';
  const poaTag = poaMatch?.[0] || '';

  const name = decodeXmlEntities(getAttr(poiTag, 'name'));
  const dob = normalizeDateToIso(getAttr(poiTag, 'dob'));
  const gender = getAttr(poiTag, 'gender');
  const emailHash = getAttr(poiTag, 'e').toLowerCase();
  const mobileHash = getAttr(poiTag, 'm').toLowerCase();

  const addressParts = ['careof', 'house', 'street', 'landmark', 'loc', 'vtc', 'subdist', 'dist', 'state', 'pc']
    .map((k) => decodeXmlEntities(getAttr(poaTag, k)))
    .filter(Boolean);
  const address = addressParts.join(', ');

  let emailMatch = null;
  if (emailHash && expectedEmail && shareCode) {
    const computed = iteratedSha256(expectedEmail.toLowerCase(), shareCode, refLastDigit);
    emailMatch = computed === emailHash;
  }

  let mobileMatch = null;
  if (mobileHash && expectedMobile && shareCode) {
    const clean10 = String(expectedMobile).replace(/\D/g, '').slice(-10);
    const computed = iteratedSha256(clean10, shareCode, refLastDigit);
    mobileMatch = computed === mobileHash;
  }

  // Extract certificate issuer hint if present (note: full X.509 chain pinning requires UIDAI root cert)
  const x509Match = xml.match(/<X509Certificate[^>]*>([\s\S]*?)<\/X509Certificate>/i);
  let certThumbprint = null;
  if (x509Match?.[1]) {
    const der = Buffer.from(x509Match[1].replace(/\s+/g, ''), 'base64');
    certThumbprint = crypto.createHash('sha256').update(der).digest('hex');
  }

  return {
    valid: Boolean(name),
    source: 'uidai_offline_xml',
    reference_id: referenceId || null,
    aadhaar_last4: last4FromRef || aadhaarLast4 || null,
    has_xml_signature: hasXmlSignature,
    signature_cert_sha256: certThumbprint,
    crypto_note: hasXmlSignature
      ? 'XMLDSig structure and certificate extracted. For statutory production reliance, pin UIDAI Signer Root CA certificate or use DigiLocker/Setu API.'
      : 'WARNING: No XMLDSig <Signature> block found — do not trust unsigned XML files.',
    poi: { name, dob, gender },
    poa: { address, pincode: getAttr(poaTag, 'pc'), state: getAttr(poaTag, 'state') },
    has_embedded_photo: Boolean(phtMatch?.[1]?.trim()),
    email_hash_present: Boolean(emailHash),
    mobile_hash_present: Boolean(mobileHash),
    email_linked_match: emailMatch,
    mobile_linked_match: mobileMatch,
  };
}

function bigIntDecimalToBuffer(decimalStr) {
  let num = BigInt(String(decimalStr).trim());
  const bytes = [];
  while (num > 0n) {
    bytes.push(Number(num & 0xffn));
    num >>= 8n;
  }
  bytes.reverse();
  return Buffer.from(bytes);
}

/**
 * Decode UIDAI Secure QR code payload (numeric decimal string from QR scanner).
 */
function decodeSecureQr(numericPayload) {
  const clean = String(numericPayload || '').trim();
  if (!/^\d{50,}$/.test(clean)) {
    return { valid: false, error: 'Secure QR payload must be a UIDAI numeric digit string.' };
  }
  try {
    const rawBytes = bigIntDecimalToBuffer(clean);
    const inflated = zlib.inflateSync(rawBytes);
    const parts = [];
    let start = 0;
    for (let i = 0; i < inflated.length; i += 1) {
      if (inflated[i] === 0xff) {
        parts.push(inflated.slice(start, i).toString('iso-8859-1'));
        start = i + 1;
        if (parts.length >= 16) break;
      }
    }
    if (parts.length < 6) {
      return { valid: false, error: 'Decoded Secure QR stream did not contain expected UIDAI fields.' };
    }
    // Standard UIDAI V2 layout: [indicator, email/mobile_flag, referenceId, name, dob, gender, careOf, district, landmark, house, location, pincode, postOffice, state, street, subDistrict]
    const offset = /^V\d$/i.test(parts[0]) ? 1 : 0;
    const indicator = parts[offset] || '';
    const refId = parts[offset + 1] || '';
    const name = parts[offset + 2] || '';
    const dob = normalizeDateToIso(parts[offset + 3] || '');
    const gender = parts[offset + 4] || '';
    const address = parts.slice(offset + 5, offset + 15).filter(Boolean).join(', ');
    return {
      valid: Boolean(name),
      source: 'uidai_secure_qr',
      indicator,
      reference_id: refId,
      aadhaar_last4: refId.slice(0, 4) || null,
      poi: { name, dob, gender },
      poa: { address },
      signature_bytes_present: inflated.length > start + 128,
    };
  } catch (err) {
    return { valid: false, error: `Failed to decompress Secure QR payload: ${err.message}` };
  }
}

module.exports = {
  iteratedSha256,
  parseOfflineKycXml,
  decodeSecureQr,
};
