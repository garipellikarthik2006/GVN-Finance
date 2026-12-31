const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { AppError } = require('./errorMiddleware');

const PRIVATE_UPLOAD_DIR = path.resolve(__dirname, '../uploads/private');

if (!fs.existsSync(PRIVATE_UPLOAD_DIR)) {
  fs.mkdirSync(PRIVATE_UPLOAD_DIR, { recursive: true });
}

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

const ALLOWED_EXTENSIONS = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.webp']);

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const subDir = path.join(PRIVATE_UPLOAD_DIR, String(req.user?.id || 'general'));
    if (!fs.existsSync(subDir)) {
      fs.mkdirSync(subDir, { recursive: true });
    }
    cb(null, subDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeRandom = crypto.randomBytes(16).toString('hex');
    cb(null, `${Date.now()}-${safeRandom}${ext}`);
  },
});

function fileFilter(req, file, cb) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (!ALLOWED_MIME_TYPES.has(file.mimetype) || !ALLOWED_EXTENSIONS.has(ext)) {
    return cb(new AppError('Unsupported file type. Only PDF, JPG, JPEG, PNG, and WEBP are allowed.', 400));
  }
  return cb(null, true);
}

const uploadDocument = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10 MB
    files: 10,
  },
});

const FACE_UPLOAD_DIR = path.join(PRIVATE_UPLOAD_DIR, 'faces');
if (!fs.existsSync(FACE_UPLOAD_DIR)) {
  fs.mkdirSync(FACE_UPLOAD_DIR, { recursive: true });
}

const faceStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, FACE_UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '.jpg').toLowerCase() || '.jpg';
    const safeRandom = crypto.randomBytes(16).toString('hex');
    cb(null, `face-${Date.now()}-${safeRandom}${ext}`);
  },
});

const IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);

const uploadFacePhoto = multer({
  storage: faceStorage,
  fileFilter: (req, file, cb) => {
    if (!IMAGE_MIMES.has(file.mimetype)) {
      return cb(new AppError('Face scan must be an image (JPG, PNG, or WEBP).', 400));
    }
    return cb(null, true);
  },
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB
    files: 1,
  },
});

/**
 * Inspect actual file header magic bytes to block disguised/spoofed files
 * (e.g., an HTML/JS/executable payload renamed to .jpg or .pdf).
 */
function verifyUploadedFileSignature(filePath, declaredMime = '') {
  if (!filePath || !fs.existsSync(filePath)) {
    return { valid: false, reason: 'Uploaded file is missing on server.' };
  }
  const fd = fs.openSync(filePath, 'r');
  const header = Buffer.alloc(12);
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, header, 0, 12, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (bytesRead < 4) {
    return { valid: false, reason: 'Uploaded file is empty or corrupted.' };
  }

  const isPdf = header.slice(0, 5).toString('ascii') === '%PDF-';
  const isJpeg = header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  const isPng =
    bytesRead >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a;
  const isWebp =
    bytesRead >= 12 &&
    header.slice(0, 4).toString('ascii') === 'RIFF' &&
    header.slice(8, 12).toString('ascii') === 'WEBP';

  const mime = String(declaredMime || '').toLowerCase();
  if (mime === 'application/pdf') {
    return isPdf ? { valid: true, detected: 'application/pdf' } : { valid: false, reason: 'Invalid PDF file signature.' };
  }
  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    return isJpeg ? { valid: true, detected: 'image/jpeg' } : { valid: false, reason: 'Invalid JPEG file signature.' };
  }
  if (mime === 'image/png') {
    return isPng ? { valid: true, detected: 'image/png' } : { valid: false, reason: 'Invalid PNG file signature.' };
  }
  if (mime === 'image/webp') {
    return isWebp ? { valid: true, detected: 'image/webp' } : { valid: false, reason: 'Invalid WEBP file signature.' };
  }
  if (isPdf || isJpeg || isPng || isWebp) {
    return { valid: true, detected: isPdf ? 'application/pdf' : isJpeg ? 'image/jpeg' : isPng ? 'image/png' : 'image/webp' };
  }
  return { valid: false, reason: 'File contents do not match an allowed PDF or image format.' };
}

const REG_TEMP_UPLOAD_DIR = path.join(PRIVATE_UPLOAD_DIR, 'pending-kyc');
if (!fs.existsSync(REG_TEMP_UPLOAD_DIR)) {
  fs.mkdirSync(REG_TEMP_UPLOAD_DIR, { recursive: true });
}

const registrationStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, file.fieldname === 'face_photo' ? FACE_UPLOAD_DIR : REG_TEMP_UPLOAD_DIR);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || (file.fieldname === 'face_photo' ? '.jpg' : '.pdf')).toLowerCase() || '.jpg';
    const safeRandom = crypto.randomBytes(16).toString('hex');
    const prefix = file.fieldname === 'face_photo' ? 'face' : 'aadhaar';
    cb(null, `${prefix}-${Date.now()}-${safeRandom}${ext}`);
  },
});

const uploadRegistrationFiles = multer({
  storage: registrationStorage,
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'face_photo') {
      if (!IMAGE_MIMES.has(file.mimetype)) {
        return cb(new AppError('Live face scan must be an image (JPG, PNG, or WEBP).', 400));
      }
      return cb(null, true);
    }
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_MIME_TYPES.has(file.mimetype) || !ALLOWED_EXTENSIONS.has(ext)) {
      return cb(new AppError('Aadhaar card must be a PDF, JPG, JPEG, PNG, or WEBP file.', 400));
    }
    return cb(null, true);
  },
  limits: {
    fileSize: 10 * 1024 * 1024, // 10 MB max per file
    files: 2,
  },
});

module.exports = {
  uploadDocument,
  uploadFacePhoto,
  uploadRegistrationFiles,
  verifyUploadedFileSignature,
  PRIVATE_UPLOAD_DIR,
  FACE_UPLOAD_DIR,
  REG_TEMP_UPLOAD_DIR,
};
