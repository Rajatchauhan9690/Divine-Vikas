import mongoose from "mongoose";
const schema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxLength: 120 },
    slug: { type: String, unique: true, index: true },
    price: { type: Number, required: true, min: 1 },
    mrp: { type: Number, min: 1, default: null },
    category: {
      type: String,
      enum: ["Devoted to god", "Mood uplifters", "Other"],
      default: "Devoted to god",
    },
    shortDescription: { type: String, default: "", maxLength: 180 },
    description: { type: String, default: "", maxLength: 3000 },
    additionalDescription: { type: String, default: "", maxLength: 3000 },
    image: { type: String, default: "" },
    stock: { type: Number, default: 0, min: 0 },
    shippingWeightKg: { type: Number, min: 0.001, max: 100, default: null },
    shippingLengthCm: { type: Number, min: 0.1, max: 1000, default: null },
    shippingBreadthCm: { type: Number, min: 0.1, max: 1000, default: null },
    shippingHeightCm: { type: Number, min: 0.1, max: 1000, default: null },
    returnable: { type: Boolean, default: true },
    returnWindowDays: { type: Number, min: 1, max: 90, default: null },
    rating: { type: Number, default: null, min: 0, max: 5 },
    reviewCount: { type: Number, default: 0, min: 0 },
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);
schema.pre("validate", function () {
  if (this.isModified("name") || !this.slug)
    this.slug =
      this.name
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "") +
      "-" +
      Math.random().toString(36).slice(2, 7);
});
export default mongoose.model("Product", schema);
