import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Star } from "lucide-react";
import { api } from "../services/api";
import { useAuth } from "../features/auth/AuthContext";

const reviewImageTypes = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);
const maxReviewImageSize = 5 * 1024 * 1024;
const pageSize = 10;

function ReviewStars({ rating, label }) {
  return (
    <span className="product-review-stars" aria-label={label}>
      {Array.from({ length: 5 }, (_, index) => (
        <Star
          key={index}
          size={16}
          fill={index < rating ? "currentColor" : "none"}
          aria-hidden="true"
        />
      ))}
    </span>
  );
}

function formatReviewDate(value) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? new Intl.DateTimeFormat("en-IN", {
        day: "numeric",
        month: "short",
        year: "numeric",
      }).format(timestamp)
    : "";
}

export default function ProductReviews({ productId, onSummaryChange }) {
  const { user } = useAuth();
  const location = useLocation();
  const imageInput = useRef(null);
  const [summary, setSummary] = useState({
    averageRating: null,
    reviewCount: 0,
  });
  const [reviews, setReviews] = useState([]);
  const [myReview, setMyReview] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [loadMoreError, setLoadMoreError] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [rating, setRating] = useState(0);
  const [description, setDescription] = useState("");
  const [images, setImages] = useState([]);
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const userId = user?.id || user?._id || "";

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setLoadError("");
    setLoadMoreError("");

    const reviewsRequest = api.get(`/products/${productId}/reviews`, {
      params: { page: 1, limit: pageSize },
      signal: controller.signal,
      cache: false,
    });
    const ownReviewRequest = userId
      ? api.get(`/products/${productId}/reviews/mine`, {
          signal: controller.signal,
          cache: false,
        })
      : Promise.resolve(null);

    Promise.all([reviewsRequest, ownReviewRequest])
      .then(([reviewsResponse, ownReviewResponse]) => {
        if (!active) return;
        const data = reviewsResponse.data;
        const nextSummary = data.summary || {
          averageRating: null,
          reviewCount: 0,
        };
        setSummary(nextSummary);
        onSummaryChange(nextSummary);
        setReviews(data.reviews || []);
        setHasMore(Boolean(data.hasMore));
        setPage(1);
        setMyReview(ownReviewResponse?.data.review || null);
      })
      .catch((error) => {
        if (!active || controller.signal.aborted) return;
        setLoadError(
          error.response?.data?.message || "Could not load product reviews.",
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [productId, userId, reload, onSummaryChange]);

  function openForm() {
    setRating(myReview?.rating || 0);
    setDescription(myReview?.description || "");
    setImages([]);
    setFormError("");
    setNotice("");
    setFormOpen(true);
    if (imageInput.current) imageInput.current.value = "";
  }

  function updateImages(event) {
    const selectedImages = Array.from(event.target.files || []);
    const invalidType = selectedImages.some(
      (image) => !reviewImageTypes.has(image.type),
    );
    const oversizedImage = selectedImages.some(
      (image) => image.size > maxReviewImageSize,
    );
    if (selectedImages.length > 3) {
      setFormError("Choose up to 3 review images.");
    } else if (invalidType) {
      setFormError("Review images must be JPEG, PNG, WebP, or GIF.");
    } else if (oversizedImage) {
      setFormError("Each review image must be 5 MB or smaller.");
    } else {
      setFormError("");
      setImages(selectedImages);
    }
    if (selectedImages.length > 3 || invalidType || oversizedImage) {
      event.target.value = "";
      setImages([]);
    }
  }

  async function submitReview(event) {
    event.preventDefault();
    if (!rating) {
      setFormError("Choose a star rating.");
      return;
    }
    const trimmedDescription = description.trim();
    if (!trimmedDescription || trimmedDescription.length > 3000) {
      setFormError("Write a review of 1 to 3000 characters.");
      return;
    }

    const formData = new FormData();
    formData.append("rating", String(rating));
    formData.append("description", trimmedDescription);
    images.forEach((image) => formData.append("images", image));
    setSaving(true);
    setFormError("");
    setNotice("");
    try {
      const { data } = await api.put(
        `/products/${productId}/reviews`,
        formData,
      );
      setMyReview(data.review);
      setSummary(data.summary);
      onSummaryChange(data.summary);
      setReviews((current) => {
        const existingIndex = current.findIndex(
          (review) => review._id === data.review._id,
        );
        if (existingIndex < 0) return [data.review, ...current];
        const next = [...current];
        next[existingIndex] = data.review;
        return next;
      });
      setHasMore((current) => current || data.summary.reviewCount > pageSize);
      setImages([]);
      setFormOpen(false);
      setNotice("Thank you. Your review has been published.");
    } catch (error) {
      setFormError(
        error.response?.data?.message || "Could not save your review.",
      );
    } finally {
      setSaving(false);
    }
  }

  async function loadMoreReviews() {
    if (loadingMore) return;
    setLoadingMore(true);
    setLoadMoreError("");
    try {
      const nextPage = page + 1;
      const { data } = await api.get(`/products/${productId}/reviews`, {
        params: { page: nextPage, limit: pageSize },
        cache: false,
      });
      setReviews((current) => {
        const existingIds = new Set(current.map((review) => review._id));
        return [
          ...current,
          ...(data.reviews || []).filter(
            (review) => !existingIds.has(review._id),
          ),
        ];
      });
      setHasMore(Boolean(data.hasMore));
      setPage(nextPage);
    } catch (error) {
      setLoadMoreError(
        error.response?.data?.message || "Could not load more reviews.",
      );
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <section
      className="product-reviews"
      aria-labelledby="product-reviews-title"
    >
      <div className="product-reviews-heading">
        <div>
          <span className="eyebrow">CUSTOMER FEEDBACK</span>
          <h2 id="product-reviews-title">Ratings &amp; reviews</h2>
        </div>
        <div className="product-reviews-summary">
          {summary.reviewCount > 0 ? (
            <>
              <ReviewStars
                rating={Math.round(Number(summary.averageRating) || 0)}
                label={`${summary.averageRating} out of 5 stars`}
              />
              <strong>{Number(summary.averageRating).toFixed(1)} / 5</strong>
              <span>
                {summary.reviewCount}{" "}
                {summary.reviewCount === 1 ? "review" : "reviews"}
              </span>
            </>
          ) : (
            <span>No reviews yet</span>
          )}
        </div>
      </div>

      {notice && (
        <p className="product-review-notice" role="status">
          {notice}
        </p>
      )}

      {user ? (
        <div className="product-review-action">
          <button
            type="button"
            className="btn btn-outline"
            onClick={openForm}
            disabled={loading || Boolean(loadError)}
          >
            {loading
              ? "Loading…"
              : myReview
                ? "Edit your review"
                : "Write a review"}
          </button>
        </div>
      ) : (
        <p className="product-review-signin">
          <Link to="/login" state={{ from: location.pathname }}>
            Sign in
          </Link>{" "}
          to rate and review this product.
        </p>
      )}

      {formOpen && user && (
        <form className="product-review-form" onSubmit={submitReview}>
          <h3>{myReview ? "Update your review" : "Share your feedback"}</h3>
          <fieldset>
            <legend>Your rating</legend>
            <div
              className="product-review-rating-input"
              role="radiogroup"
              aria-label="Your star rating"
            >
              {[1, 2, 3, 4, 5].map((value) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={rating === value}
                  aria-label={`${value} ${value === 1 ? "star" : "stars"}`}
                  className={value <= rating ? "is-selected" : ""}
                  tabIndex={rating === value || (!rating && value === 1) ? 0 : -1}
                  onClick={() => setRating(value)}
                >
                  <Star
                    size={26}
                    fill={value <= rating ? "currentColor" : "none"}
                    aria-hidden="true"
                  />
                </button>
              ))}
            </div>
          </fieldset>
          <label>
            Your review
            <textarea
              rows="4"
              maxLength={3000}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="What did you think of this product?"
              required
            />
          </label>
          <label>
            Photos (optional, up to 3)
            <input
              ref={imageInput}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif"
              multiple
              onChange={updateImages}
            />
          </label>
          {myReview?.images?.length > 0 && (
            <p className="product-review-image-help">
              Your current photos will stay unless you choose new photos. New
              photos replace the current set.
            </p>
          )}
          {images.length > 0 && (
            <p className="product-review-image-help" role="status">
              {images.length} {images.length === 1 ? "photo" : "photos"} selected
            </p>
          )}
          {formError && (
            <p className="product-review-error" role="alert">
              {formError}
            </p>
          )}
          <div className="product-review-form-actions">
            <button className="btn btn-dark" disabled={saving}>
              {saving ? "Publishing…" : myReview ? "Update review" : "Publish review"}
            </button>
            <button
              type="button"
              className="cart-action-link"
              onClick={() => setFormOpen(false)}
              disabled={saving}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <p className="product-review-empty" role="status">
          Loading reviews…
        </p>
      ) : loadError ? (
        <div className="product-review-load-error" role="alert">
          <span>{loadError}</span>
          <button
            type="button"
            className="cart-action-link"
            onClick={() => setReload((value) => value + 1)}
          >
            Try again
          </button>
        </div>
      ) : reviews.length ? (
        <div className="product-review-list">
          {reviews.map((review) => (
            <article className="product-review-card" key={review._id}>
              <div className="product-review-card-heading">
                <strong>{review.user?.name || "Customer"}</strong>
                <time dateTime={review.createdAt}>
                  {formatReviewDate(review.createdAt)}
                </time>
              </div>
              <ReviewStars
                rating={review.rating}
                label={`${review.rating} out of 5 stars`}
              />
              <p>{review.description}</p>
              {review.images?.length > 0 && (
                <div className="product-review-images">
                  {review.images.map((image, index) => (
                    <a
                      href={image.url}
                      target="_blank"
                      rel="noreferrer"
                      key={`${review._id}-${index}`}
                      aria-label={`Open customer review photo ${index + 1}`}
                    >
                      <img
                        src={image.url}
                        alt={`Customer photo ${index + 1} for ${review.user?.name || "this"} review`}
                        loading="lazy"
                      />
                    </a>
                  ))}
                </div>
              )}
            </article>
          ))}
        </div>
      ) : (
        <p className="product-review-empty">
          Be the first to share your experience with this product.
        </p>
      )}

      {hasMore && !loading && !loadError && (
        <>
          {loadMoreError && (
            <p className="product-review-load-error" role="alert">
              {loadMoreError}
            </p>
          )}
          <button
            type="button"
            className="btn btn-outline product-review-load-more"
            disabled={loadingMore}
            onClick={loadMoreReviews}
          >
            {loadingMore ? "Loading…" : "Load more reviews"}
          </button>
        </>
      )}
    </section>
  );
}
