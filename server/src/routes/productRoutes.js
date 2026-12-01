import { Router } from "express";
import rateLimit from "express-rate-limit";
import {
  checkProductDelivery,
  listProducts,
  getProduct,
} from "../controllers/productController.js";
import {
  getMyProductReview,
  listProductReviews,
  saveProductReview,
} from "../controllers/productReviewController.js";
import { protect } from "../middleware/auth.js";
import { uploadProductReviewImages } from "../middleware/productReviewImageUpload.js";
const r = Router();
r.get("/", listProducts);
r.get("/:id/reviews", listProductReviews);
r.get("/:id/reviews/mine", protect, getMyProductReview);
r.put("/:id/reviews", protect, uploadProductReviewImages, saveProductReview);
r.get(
  "/:id/delivery",
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: {
      success: false,
      code: "RATE_LIMITED",
      message: "Too many delivery checks. Please try again later.",
    },
  }),
  checkProductDelivery,
);
r.get("/:id", getProduct);
export default r;
