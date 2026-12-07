const multer = require('multer');
const path = require('path');

// Add Goal Excel upload: kept in memory (exceljs reads the buffer, nothing is
// stored), .xlsx only, 5 MB limit.
const upload = multer({
    storage: multer.memoryStorage(),
    fileFilter: (req, file, cb) => {
        if (path.extname(file.originalname).toLowerCase() === '.xlsx') {
            cb(null, true);
        } else {
            cb(new multer.MulterError('LIMIT_UNEXPECTED_FILE', 'file'), false);
        }
    },
    limits: { fileSize: 5 * 1024 * 1024 }
}).single('file');

// Turn multer errors into 400 responses instead of falling through to a 500.
const goalImportUpload = (req, res, next) => {
    upload(req, res, (err) => {
        if (!err) return next();
        const message = err.code === 'LIMIT_FILE_SIZE'
            ? 'File is too large. Maximum size is 5 MB.'
            : err.code === 'LIMIT_UNEXPECTED_FILE'
                ? 'Only .xlsx files can be uploaded.'
                : err.message || 'File upload failed.';
        return res.status(400).json({ success: false, message });
    });
};

module.exports = goalImportUpload;
