import Product from "../models/Product.js";
import ProductReview from "../models/ProductReview.js";
import AppError from "../utils/AppError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import {
  deleteCloudinaryImage,
  uploadProductReviewImage,
} from "../services/cloudinaryService.js";

const publicReview = (review) => ({
  _id: review._id,
  rating: review.rating,
  description: review.description,
  images: (review.images || []).map((image) => ({ url: image.url })),
  createdAt: review.createdAt,
  updatedAt: review.updatedAt,
  user: {
    name: review.user?.name || "Customer",
  },
});

async function updateProductRating(productId) {
  const [summary] = await ProductReview.aggregate([
    { $match: { product: productId } },
    {
      $group: {
        _id: null,
        average: { $avg: "$rating" },
        count: { $sum: 1 },
      },
    },
  ]);
  await Product.findByIdAndUpdate(productId, {
    rating: summary ? Math.round(summary.average * 10) / 10 : null,
    reviewCount: summary?.count || 0,
  });
  return {
    averageRating: summary ? Math.round(summary.average * 10) / 10 : null,
    reviewCount: summary?.count || 0,
  };
}

async function cleanUpImages(images) {
  for (const image of images) {
    try {
      await deleteCloudinaryImage(image.publicId);
    } catch (error) {
      console.error(
        JSON.stringify({
          level: "error",
          message: "Failed to clean up an unused product review image",
          publicId: image.publicId,
          error: error.message,
        }),
      );
    }
  }
}

export const listProductReviews = asyncHandler(async (req, res) => {
  const product = await Product.findOne({
    _id: req.params.id,
    active: true,
  })
    .select("rating reviewCount")
    .lean();
  if (!product)
    throw new AppError("Product not found", 404, "PRODUCT_NOT_FOUND");

  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(20, Math.max(1, Number.parseInt(req.query.limit, 10) || 10));
  const [reviews, total] = await Promise.all([
    ProductReview.find({ product: product._id })
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate("user", "name")
      .lean(),
    ProductReview.countDocuments({ product: product._id }),
  ]);
  res.json({
    success: true,
    summary: {
      averageRating: product.rating,
      reviewCount: product.reviewCount || total,
    },
    reviews: reviews.map(publicReview),
    hasMore: page * limit < total,
  });
});

export const getMyProductReview = asyncHandler(async (req, res) => {
  const product = await Product.findOne({
    _id: req.params.id,
    active: true,
  })
    .select("_id")
    .lean();
  if (!product)
    throw new AppError("Product not found", 404, "PRODUCT_NOT_FOUND");
  const review = await ProductReview.findOne({
    product: product._id,
    user: req.user._id,
  })
    .populate("user", "name")
    .lean();
  res.json({ success: true, review: review ? publicReview(review) : null });
});

export const saveProductReview = asyncHandler(async (req, res) => {
  const product = await Product.findOne({
    _id: req.params.id,
    active: true,
  })
    .select("_id")
    .lean();
  if (!product)
    throw new AppError("Product not found", 404, "PRODUCT_NOT_FOUND");

  const rating = Number(req.body.rating);
  const description =
    typeof req.body.description === "string" ? req.body.description.trim() : "";
  if (!Number.isInteger(rating) || rating < 1 || rating > 5)
    throw new AppError("Choose a rating from 1 to 5 stars.", 400, "INVALID_REVIEW");
  if (!description || description.length > 3000)
    throw new AppError(
      "Write a review of 1 to 3000 characters.",
      400,
      "INVALID_REVIEW",
    );

  const oldReview = await ProductReview.findOne({
    product: product._id,
    user: req.user._id,
  });
  const uploadedImages = [];
  try {
    for (const file of req.files || [])
      uploadedImages.push(await uploadProductReviewImage(file.buffer));
  } catch (error) {
    await cleanUpImages(uploadedImages);
    throw error;
  }

  const oldImages = oldReview?.images.map((image) => ({
    url: image.url,
    publicId: image.publicId,
  })) || [];
  const nextImages = uploadedImages.length
    ? uploadedImages
    : oldImages;
  let review;
  try {
    if (oldReview) {
      oldReview.rating = rating;
      oldReview.description = description;
      oldReview.images = nextImages;
      review = await oldReview.save();
    } else {
      review = await ProductReview.create({
        product: product._id,
        user: req.user._id,
        rating,
        description,
        images: nextImages,
      });
    }
  } catch (error) {
    await cleanUpImages(uploadedImages);
    throw error;
  }

  const summary = await updateProductRating(product._id);
  if (uploadedImages.length && oldImages.length)
    await cleanUpImages(oldImages);

  const hydratedReview = await ProductReview.findById(review._id)
    .populate("user", "name")
    .lean();
  res.json({
    success: true,
    review: publicReview(hydratedReview),
    summary,
  });
});
