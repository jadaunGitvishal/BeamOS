'use strict';

// Ref 43 (Field Visit Inspections): multer instance for technician-uploaded
// inspection photos. Separate from middleware/upload.js because the size ceiling (a
// single phone photo, not bulk signage content) and the type filter (images only) differ.
//
// The upload stays in memory: the picture reaches the disk only encrypted
// (lib/photo-files.js), and never as a temporary file.

const multer = require('multer');
const path = require('path');
const config = require('../config');

const fileFilter = (req, file, cb) => {
  if (file.mimetype && file.mimetype.startsWith('image/')) {
    cb(null, true);
  } else {
    cb(new Error('Only image files are allowed for field-visit photos'), false);
  }
};

const fieldVisitUpload = multer({
  storage: multer.memoryStorage(),
  fileFilter,
  limits: { fileSize: config.fieldVisitPhotoMaxBytes, files: 1 },
  defParamCharset: 'utf8',
});

// ".jpg", or "" for a name without a usable extension. The rest of the name isn't kept.
function extensionOf(file) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  return /^\.[a-z0-9]{1,9}$/.test(ext) ? ext : '';
}

module.exports = { fieldVisitUpload, extensionOf };
