/**
 * Loads the whole catalog for the shop assistant.
 *
 * The catalog is small (~120 products), so the assistant gets every active
 * product in its prompt instead of searching: a short excerpt for each, and
 * the full description only for the products the customer asks about.
 * Out-of-stock products are listed (so the assistant can say they are out of
 * stock) but never suggested. Only public fields are read; buyingPrice, stock
 * counts and review authors never leave the server.
 */

import { Product } from "../product/product.model";
import { ProductStatus } from "../product/product.interface";
// Imported so the "Category" and "Brand" models are registered for populate().
import "../category/category.model";
import "../brand/brand.model";
import { ICatalogProduct } from "./shopAssistant.interface";

/** Safety ceiling, far above the current catalog size. */
export const MAX_CATALOG_PRODUCTS = 1000;
/** Description characters per product that go into every prompt. */
const DESCRIPTION_CHARS = 300;
/** Description characters per product when the customer asks about it. */
const FULL_DESCRIPTION_CHARS = 4000;
/** How long a loaded catalog is reused before reading the database again. */
const CACHE_TTL_MS = 5 * 60 * 1000;

let cache: { products: ICatalogProduct[]; loadedAt: number } | null = null;
let inFlight: Promise<ICatalogProduct[]> | null = null;

const ENTITIES: Record<string, string> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
};

/** Product descriptions are rich text (HTML); the prompt needs plain text. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, (e) => ENTITIES[e.toLowerCase()] ?? " ")
    .replace(/\s+/g, " ")
    .trim();
}

const nameOf = (value: unknown): string | undefined => {
  if (value && typeof value === "object" && "title" in value) {
    const title = (value as { title?: unknown }).title;
    return typeof title === "string" ? title : undefined;
  }
  return undefined;
};

async function loadCatalog(): Promise<ICatalogProduct[]> {
  const rows = await Product.find({
    status: ProductStatus.ACTIVE,
    isDeleted: false,
  })
    .select(
      "title slug brand category size price discountPrice ratings reviews.rating description images availableStock",
    )
    .populate("brand", "title")
    .populate("category", "title")
    .sort({ isBestSelling: -1, isFeatured: -1, title: 1 })
    .limit(MAX_CATALOG_PRODUCTS)
    .lean();

  return rows
    .filter((p) => p.slug)
    .map((p): ICatalogProduct => {
      const text = htmlToText(p.description ?? "");
      return {
        _id: String(p._id),
        slug: p.slug as string,
        title: p.title,
        brand: nameOf(p.brand),
        categories: (Array.isArray(p.category) ? p.category : [])
          .map(nameOf)
          .filter((c): c is string => Boolean(c)),
        size: p.size || undefined,
        price: p.price,
        discountPrice: p.discountPrice || undefined,
        ratings: p.ratings || undefined,
        reviewCount: Array.isArray(p.reviews) ? p.reviews.length : 0,
        description: text.slice(0, DESCRIPTION_CHARS),
        fullDescription: text.slice(0, FULL_DESCRIPTION_CHARS),
        images: p.images ?? [],
        availableStock: p.availableStock ?? 0,
      };
    });
}

export const isInStock = (p: ICatalogProduct) => p.availableStock > 0;

export async function getCatalog(): Promise<ICatalogProduct[]> {
  if (cache && Date.now() - cache.loadedAt < CACHE_TTL_MS) {
    return cache.products;
  }
  if (!inFlight) {
    inFlight = loadCatalog()
      .then((products) => {
        cache = { products, loadedAt: Date.now() };
        return products;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

/** True when a discount price is set and actually lower than the price. */
export const hasOffer = (p: { price: number; discountPrice?: number }) =>
  typeof p.discountPrice === "number" &&
  p.discountPrice > 0 &&
  p.discountPrice < p.price;

/** One compact line per product for the prompt. */
export function renderCatalogForPrompt(products: ICatalogProduct[]): string {
  return products
    .map((p) => {
      const price = hasOffer(p)
        ? `৳${p.discountPrice} (regular ৳${p.price})`
        : `৳${p.price}`;
      const parts = [
        `slug: ${p.slug}`,
        `name: ${p.title}`,
        isInStock(p) ? null : "OUT OF STOCK",
        p.brand ? `brand: ${p.brand}` : null,
        p.categories.length ? `category: ${p.categories.join(", ")}` : null,
        p.size ? `size: ${p.size}` : null,
        `price: ${price}`,
        p.ratings ? `rating: ${p.ratings}/5` : null,
        p.description ? `about: ${p.description}` : null,
      ].filter(Boolean);
      return `- ${parts.join(" | ")}`;
    })
    .join("\n");
}

/** Everything the shop knows about the given products, for product questions. */
export function renderProductDetails(products: ICatalogProduct[]): string {
  return products
    .map((p) => {
      const price = hasOffer(p)
        ? `৳${p.discountPrice} (offer; regular price ৳${p.price})`
        : `৳${p.price}`;
      const rating =
        p.reviewCount > 0
          ? `${p.ratings ?? "-"}/5 from ${p.reviewCount} review${p.reviewCount === 1 ? "" : "s"}`
          : "no reviews yet";
      return [
        `### ${p.title}`,
        `slug: ${p.slug}`,
        p.brand ? `brand: ${p.brand}` : null,
        p.categories.length ? `category: ${p.categories.join(", ")}` : null,
        p.size ? `size: ${p.size}` : null,
        `price: ${price}`,
        `availability: ${isInStock(p) ? "in stock" : "out of stock"}`,
        `rating: ${rating}`,
        `full description: ${p.fullDescription || "(no description)"}`,
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");
}
