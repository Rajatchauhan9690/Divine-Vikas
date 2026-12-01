import Product from "../models/Product.js";
import AppError from "../utils/AppError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import {
  deleteCloudinaryImage,
  uploadProductImage,
} from "../services/cloudinaryService.js";
import { getShiprocketCouriers } from "../services/shiprocketService.js";
import { calculateShippingPackage } from "../utils/shippingPackage.js";

function parseReturnWindowDays(value) {
  if (value === undefined || value === null || String(value).trim() === "")
    return null;
  const days = Number(value);
  return Number.isInteger(days) && days >= 1 && days <= 90 ? days : undefined;
}

function parseReturnable(value) {
  if (value === undefined) return undefined;
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return null;
}

function parseShippingWeight(value) {
  if (value === undefined || value === null || String(value).trim() === "")
    return null;
  const weight = Number(value);
  return Number.isFinite(weight) && weight >= 0.001 && weight <= 100
    ? weight
    : undefined;
}

function parseShippingDimension(value) {
  if (value === undefined || value === null || String(value).trim() === "")
    return null;
  const dimension = Number(value);
  return Number.isFinite(dimension) && dimension >= 0.1 && dimension <= 1000
    ? dimension
    : undefined;
}

function parseMrp(value) {
  if (value === undefined || value === null || String(value).trim() === "")
    return null;
  const mrp = Number(value);
  return Number.isFinite(mrp) && mrp >= 1 ? mrp : undefined;
}

function parseShippingDimensions(length, breadth, height) {
  const dimensions = [
    parseShippingDimension(length),
    parseShippingDimension(breadth),
    parseShippingDimension(height),
  ];
  if (dimensions.every((dimension) => dimension === null)) return null;
  if (dimensions.some((dimension) => dimension === null || dimension === undefined))
    return undefined;
  return {
    shippingLengthCm: dimensions[0],
    shippingBreadthCm: dimensions[1],
    shippingHeightCm: dimensions[2],
  };
}

function shippingDimensionsInputInvalid(input, parsedDimensions) {
  return (
    Object.values(input).some((value) => value !== undefined) &&
    parsedDimensions === undefined
  );
}

export const listProducts = asyncHandler(async (req, res) => {
  const { search = "", category = "" } = req.query;
  const filter = { active: true };
  if (category) filter.category = category;
  if (search.trim()) {
    const searchRegex = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = ["name", "shortDescription", "description"].map((field) => ({
      [field]: {
        $regex: searchRegex,
        $options: "i",
      },
    }));
  }
  const products = await Product.find(filter)
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
  res.json({ success: true, products });
});
export const getProduct = asyncHandler(async (req, res) => {
  const product = await Product.findOne({
    _id: req.params.id,
    active: true,
  }).lean();
  if (!product)
    throw new AppError("Product not found", 404, "PRODUCT_NOT_FOUND");
  if (
    product.returnable === false ||
    !Number.isInteger(product.returnWindowDays) ||
    product.returnWindowDays < 1
  ) {
    product.returnable = false;
    product.returnWindowDays = null;
  }
  res.json({ success: true, product });
});
export const checkProductDelivery = asyncHandler(async (req, res) => {
  const postalCode =
    typeof req.query.postalCode === "string" ? req.query.postalCode.trim() : "";
  if (!/^[1-9]\d{5}$/.test(postalCode))
    throw new AppError(
      "Enter a valid 6-digit Indian PIN code",
      400,
      "INVALID_POSTAL_CODE",
    );

  const product = await Product.findOne({
    _id: req.params.id,
    active: true,
  })
    .select("price shippingWeightKg")
    .lean();
  if (!product)
    throw new AppError("Product not found", 404, "PRODUCT_NOT_FOUND");
  if (!Number.isFinite(product.shippingWeightKg) || product.shippingWeightKg <= 0)
    throw new AppError(
      "Delivery can't be checked yet because this product's shipping weight is missing. Please contact the store.",
      400,
      "SHIPPING_WEIGHT_REQUIRED",
    );

  const packageData = calculateShippingPackage([
    { shippingWeightKg: product.shippingWeightKg, quantity: 1 },
  ]);
  const couriers = await getShiprocketCouriers({
    deliveryPostalCode: postalCode,
    ...packageData,
    declaredValue: product.price,
  });
  const fastestCourier = couriers
    .map((courier) => ({
      courier,
      days: Number.parseFloat(courier.estimated_delivery_days),
      rate: Number(courier.rate),
      id: Number(courier.courier_company_id),
    }))
    .filter(
      ({ days, rate, id }) =>
        Number.isFinite(days) &&
        days > 0 &&
        Number.isFinite(rate) &&
        rate >= 0 &&
        Number.isInteger(id) &&
        id > 0,
    )
    .sort((left, right) => left.days - right.days || left.rate - right.rate)[0]
    ?.courier;

  res.json({
    success: true,
    postalCode,
    available: Boolean(fastestCourier),
    estimatedDate:
      typeof fastestCourier?.etd === "string" ? fastestCourier.etd : "",
    estimatedDays:
      fastestCourier?.estimated_delivery_days === undefined ||
      fastestCourier?.estimated_delivery_days === null
        ? ""
        : String(fastestCourier.estimated_delivery_days),
  });
});
export const createProduct = asyncHandler(async (req, res) => {
  const {
    name,
    price,
    mrp: rawMrp,
    category,
    shortDescription,
    description,
    additionalDescription,
    stock,
    shippingWeightKg: rawShippingWeightKg,
    shippingLengthCm: rawShippingLengthCm,
    shippingBreadthCm: rawShippingBreadthCm,
    shippingHeightCm: rawShippingHeightCm,
    returnable: rawReturnable,
    returnWindowDays: rawReturnWindowDays,
  } = req.body;
  const parsedPrice = Number(price);
  const mrp = parseMrp(rawMrp);
  const parsedStock = Number(stock);
  const shippingWeightKg = parseShippingWeight(rawShippingWeightKg);
  const shippingDimensions = parseShippingDimensions(
    rawShippingLengthCm,
    rawShippingBreadthCm,
    rawShippingHeightCm,
  );
  const parsedReturnable = parseReturnable(rawReturnable);
  const returnable = parsedReturnable ?? true;
  const returnWindowDays = parseReturnWindowDays(rawReturnWindowDays);
  const categories = ["Devoted to god", "Mood uplifters", "Other"];
  const invalid =
    typeof name !== "string" ||
    name.trim().length < 2 ||
    name.trim().length > 120 ||
    !Number.isFinite(parsedPrice) ||
    parsedPrice < 1 ||
    mrp === undefined ||
    (mrp !== null && mrp <= parsedPrice) ||
    !categories.includes(category) ||
    typeof shortDescription !== "string" ||
    !shortDescription.trim() ||
    shortDescription.trim().length > 180 ||
    typeof description !== "string" ||
    !description.trim() ||
    description.trim().length > 3000 ||
    (additionalDescription !== undefined &&
      (typeof additionalDescription !== "string" ||
        additionalDescription.length > 3000)) ||
    stock === undefined ||
    stock === null ||
    String(stock).trim() === "" ||
    !Number.isInteger(parsedStock) ||
    parsedStock < 0 ||
    (rawReturnable !== undefined && parsedReturnable === null) ||
    (rawShippingWeightKg !== undefined && shippingWeightKg === undefined) ||
    shippingDimensionsInputInvalid(
      {
        rawShippingLengthCm,
        rawShippingBreadthCm,
        rawShippingHeightCm,
      },
      shippingDimensions,
    ) ||
    (returnable &&
      (!Number.isInteger(returnWindowDays) ||
        returnWindowDays < 1 ||
        returnWindowDays > 90)) ||
    (!returnable && returnWindowDays === undefined) ||
    !req.file;
  if (invalid) {
    throw new AppError(
      "Provide a valid name, price, category, stock, image, short description, and description",
      400,
      "INVALID_PRODUCT",
    );
  }
  const uploadedImage = await uploadProductImage(req.file.buffer);
  let product;
  try {
    product = await Product.create({
      name: name.trim(),
      price: parsedPrice,
      mrp,
      category,
      shortDescription: shortDescription.trim(),
      description: description.trim(),
      additionalDescription:
        typeof additionalDescription === "string"
          ? additionalDescription.trim()
          : "",
      image: uploadedImage.url,
      stock: parsedStock,
      shippingWeightKg,
      ...(shippingDimensions || {
        shippingLengthCm: null,
        shippingBreadthCm: null,
        shippingHeightCm: null,
      }),
      returnable,
      returnWindowDays: returnable ? returnWindowDays : null,
    });
  } catch (error) {
    try {
      await deleteCloudinaryImage(uploadedImage.publicId);
    } catch (cleanupError) {
      console.error(
        JSON.stringify({
          level: "error",
          message: "Failed to clean up an unreferenced Cloudinary image",
          publicId: uploadedImage.publicId,
          error: cleanupError.message,
        }),
      );
    }
    throw error;
  }
  res.status(201).json({ success: true, product });
});
export const updateProduct = asyncHandler(async (req, res) => {
  const {
    name,
    price,
    mrp: rawMrp,
    category,
    shortDescription,
    description,
    additionalDescription,
    stock,
    shippingWeightKg: rawShippingWeightKg,
    shippingLengthCm: rawShippingLengthCm,
    shippingBreadthCm: rawShippingBreadthCm,
    shippingHeightCm: rawShippingHeightCm,
    returnable: rawReturnable,
    returnWindowDays: rawReturnWindowDays,
  } = req.body;
  const parsedPrice = Number(price);
  const mrp = rawMrp === undefined ? undefined : parseMrp(rawMrp);
  const parsedStock = Number(stock);
  const shippingWeightKg =
    rawShippingWeightKg === undefined
      ? undefined
      : parseShippingWeight(rawShippingWeightKg);
  const shippingDimensions =
    rawShippingLengthCm === undefined &&
    rawShippingBreadthCm === undefined &&
    rawShippingHeightCm === undefined
      ? undefined
      : parseShippingDimensions(
          rawShippingLengthCm,
          rawShippingBreadthCm,
          rawShippingHeightCm,
        );
  const returnable = parseReturnable(rawReturnable);
  const returnWindowDays =
    rawReturnWindowDays === undefined
      ? undefined
      : parseReturnWindowDays(rawReturnWindowDays);
  const categories = ["Devoted to god", "Mood uplifters", "Other"];
  if (
    typeof name !== "string" ||
    name.trim().length < 2 ||
    name.trim().length > 120 ||
    !Number.isFinite(parsedPrice) ||
    parsedPrice < 1 ||
    (rawMrp !== undefined && mrp === undefined) ||
    (mrp !== undefined && mrp !== null && mrp <= parsedPrice) ||
    !categories.includes(category) ||
    typeof shortDescription !== "string" ||
    !shortDescription.trim() ||
    shortDescription.trim().length > 180 ||
    typeof description !== "string" ||
    !description.trim() ||
    description.trim().length > 3000 ||
    (additionalDescription !== undefined &&
      (typeof additionalDescription !== "string" ||
        additionalDescription.length > 3000)) ||
    stock === undefined ||
    stock === null ||
    String(stock).trim() === "" ||
    !Number.isInteger(parsedStock) ||
    parsedStock < 0 ||
    (rawReturnable !== undefined && returnable === null) ||
    (rawShippingWeightKg !== undefined && shippingWeightKg === undefined) ||
    shippingDimensionsInputInvalid(
      {
        rawShippingLengthCm,
        rawShippingBreadthCm,
        rawShippingHeightCm,
      },
      shippingDimensions,
    ) ||
    (rawReturnWindowDays !== undefined && returnWindowDays === undefined)
  ) {
    throw new AppError(
      "Provide a valid name, price, category, stock, short description, and description",
      400,
      "INVALID_PRODUCT",
    );
  }
  const product = await Product.findOne({
    _id: req.params.id,
    active: true,
  });
  if (!product)
    throw new AppError("Product not found", 404, "PRODUCT_NOT_FOUND");
  const nextMrp = mrp === undefined ? product.mrp : mrp;
  if (nextMrp != null && nextMrp <= parsedPrice)
    throw new AppError(
      "MRP must be greater than the selling price",
      400,
      "INVALID_PRODUCT_PRICE",
    );
  const nextReturnWindowDays =
    rawReturnWindowDays === undefined
      ? product.returnWindowDays
      : returnWindowDays;
  const nextReturnable =
    returnable ??
    (product.returnable !== false &&
      Number.isInteger(nextReturnWindowDays) &&
      nextReturnWindowDays >= 1 &&
      nextReturnWindowDays <= 90);
  if (
    nextReturnable &&
    (!Number.isInteger(nextReturnWindowDays) ||
      nextReturnWindowDays < 1 ||
      nextReturnWindowDays > 90)
  )
    throw new AppError(
      "A returnable product needs a return window between 1 and 90 days",
      400,
      "INVALID_RETURN_WINDOW",
    );

  const uploadedImage = req.file
    ? await uploadProductImage(req.file.buffer)
    : null;
  try {
    product.name = name.trim();
    product.price = parsedPrice;
    if (mrp !== undefined) product.mrp = mrp;
    product.category = category;
    product.shortDescription = shortDescription.trim();
    product.description = description.trim();
    if (additionalDescription !== undefined)
      product.additionalDescription = additionalDescription.trim();
    product.stock = parsedStock;
    if (shippingWeightKg !== undefined)
      product.shippingWeightKg = shippingWeightKg;
    if (shippingDimensions !== undefined) {
      product.shippingLengthCm = shippingDimensions?.shippingLengthCm ?? null;
      product.shippingBreadthCm = shippingDimensions?.shippingBreadthCm ?? null;
      product.shippingHeightCm = shippingDimensions?.shippingHeightCm ?? null;
    }
    product.returnable = nextReturnable;
    product.returnWindowDays = nextReturnable ? nextReturnWindowDays : null;
    if (uploadedImage) product.image = uploadedImage.url;
    await product.save();
  } catch (error) {
    if (uploadedImage) {
      try {
        await deleteCloudinaryImage(uploadedImage.publicId);
      } catch (cleanupError) {
        console.error(
          JSON.stringify({
            level: "error",
            message: "Failed to clean up an unreferenced Cloudinary image",
            publicId: uploadedImage.publicId,
            error: cleanupError.message,
          }),
        );
      }
    }
    throw error;
  }
  res.json({ success: true, product });
});
export const deleteProduct = asyncHandler(async (req, res) => {
  const product = await Product.findByIdAndUpdate(
    req.params.id,
    { active: false },
    { new: true },
  );
  if (!product)
    throw new AppError("Product not found", 404, "PRODUCT_NOT_FOUND");
  res.json({ success: true, message: "Product archived" });
});
