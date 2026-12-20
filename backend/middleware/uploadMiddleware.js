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

module.exports = {
  uploadDocument,
  uploadFacePhoto,
  PRIVATE_UPLOAD_DIR,
  FACE_UPLOAD_DIR,
};
