import multer from "multer";
import AppError from "../utils/AppError.js";

const imageTypes = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 3 },
  fileFilter: (_req, file, callback) => {
    if (!imageTypes.has(file.mimetype))
      return callback(
        new AppError(
          "Review images must be JPEG, PNG, WebP, or GIF",
          400,
          "INVALID_IMAGE_TYPE",
        ),
      );
    callback(null, true);
  },
});

export function uploadProductReviewImages(req, res, next) {
  upload.array("images", 3)(req, res, (error) => {
    if (!error) return next();
    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === "LIMIT_FILE_SIZE";
      return next(
        new AppError(
          tooLarge
            ? "Each review image must be 5 MB or smaller"
            : "You can upload up to 3 review images",
          tooLarge ? 413 : 400,
          error.code,
        ),
      );
    }
    next(error);
  });
}
