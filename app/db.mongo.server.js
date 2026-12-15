import { createHash } from "node:crypto";
import mongoose from "mongoose";
import { DEFAULT_COUNTRY_RATES, SUPPORTED_MARKETS } from "./markets";

export { DEFAULT_COUNTRY_RATES, SUPPORTED_MARKETS };

/**
 * MongoDB (fashionstudio-app database) for app data.
 * Shopify sessions stay in Prisma (see db.server.js); this holds the product
 * mirror, the shipping/COD rules and the webhook idempotency log.
 */

const DB_NAME = "fashionstudio-app";

// Reuse one connection across dev HMR reloads and requests.
const cache = (global.__fashionstudioMongo ??= { promise: null });

export async function connectMongo() {
  if (mongoose.connection.readyState === 1) return mongoose;
  if (!process.env.MONGODB_URI) {
    throw new Error("MONGODB_URI is not set");
  }
  cache.promise ??= mongoose
    .connect(process.env.MONGODB_URI, {
      dbName: DB_NAME,
      serverSelectionTimeoutMS: 10_000,
    })
    .catch((error) => {
      cache.promise = null; // allow a retry on the next request
      throw error;
    });
  await cache.promise;
  return mongoose;
}

/* ------------------------------------------------------------------ */
/* Product: mirror of Shopify products (Admin GraphQL sync + webhooks) */
/* ------------------------------------------------------------------ */

const productSchema = new mongoose.Schema(
  {
    shop: { type: String, required: true, index: true },
    shopifyId: { type: String, required: true }, // gid://shopify/Product/...
    title: { type: String, required: true },
    handle: String,
    status: { type: String, enum: ["ACTIVE", "DRAFT", "ARCHIVED", "UNLISTED"], default: "DRAFT" },
    vendor: String,
    productType: String,
    price: String, // first variant price, shop currency
    variantId: String,
    imageUrl: String,
    published: { type: Boolean, default: false },
    shopifyUpdatedAt: Date,
    source: { type: String, enum: ["app", "sync", "webhook"], default: "sync" },
  },
  { timestamps: true },
);
productSchema.index({ shop: 1, shopifyId: 1 }, { unique: true });

/* ------------------------------------------------------------------ */
/* ShippingCodRule: one document per shop                              */
/* ------------------------------------------------------------------ */

const countryRatesSchema = new mongoose.Schema(
  {
    GB: { type: Number, default: DEFAULT_COUNTRY_RATES.GB, min: 0 },
    IN: { type: Number, default: DEFAULT_COUNTRY_RATES.IN, min: 0 },
    CA: { type: Number, default: DEFAULT_COUNTRY_RATES.CA, min: 0 },
  },
  { _id: false },
);

const shippingCodRuleSchema = new mongoose.Schema(
  {
    shop: { type: String, required: true, unique: true },
    codPercentage: { type: Number, default: 3, min: 0, max: 100 },
    codKeyword: { type: String, default: "Cash on Delivery", trim: true },
    countryRates: { type: countryRatesSchema, default: () => ({}) },
    enabled: { type: Boolean, default: true },
    // Hidden "COD surcharge" variant that the cart transform reprices.
    codFeeProductId: String,
    codFeeVariantId: String,
    cartTransformId: String,
    metafieldSyncedAt: Date,
    // Fingerprint of the config last written to Shopify; a mismatch means the
    // document was edited (in the app or directly in MongoDB) and needs a sync.
    metafieldHash: String,
  },
  { timestamps: true },
);

export const DEFAULT_RULE = {
  enabled: true,
  codPercentage: 3,
  codKeyword: "Cash on Delivery",
  countryRates: DEFAULT_COUNTRY_RATES,
};

const validNumber = (value, fallback, max = Infinity) => {
  const n = Number(value);
  return value !== null && value !== "" && Number.isFinite(n) && n >= 0 && n <= max ? n : fallback;
};

/**
 * The effective config: stored values, with the default for any field that is
 * missing, null or invalid (e.g. after a hand edit in MongoDB).
 */
shippingCodRuleSchema.methods.toConfig = function toConfig() {
  const countryRates = {};
  const countryCurrencies = {};
  for (const code of Object.keys(SUPPORTED_MARKETS)) {
    countryRates[code] = validNumber(this.countryRates?.[code], DEFAULT_COUNTRY_RATES[code]);
    countryCurrencies[code] = SUPPORTED_MARKETS[code].currency;
  }
  const keyword = typeof this.codKeyword === "string" ? this.codKeyword.trim() : "";
  return {
    enabled: typeof this.enabled === "boolean" ? this.enabled : DEFAULT_RULE.enabled,
    codPercentage: validNumber(this.codPercentage, DEFAULT_RULE.codPercentage, 100),
    codKeyword: keyword || DEFAULT_RULE.codKeyword,
    countryRates,
    countryCurrencies,
    codFeeVariantId: this.codFeeVariantId ?? null,
  };
};

shippingCodRuleSchema.methods.configHash = function configHash() {
  return createHash("sha256").update(JSON.stringify(this.toConfig())).digest("hex");
};

/** The JSON written to the $app:shipping_cod_rules shop metafield. */
shippingCodRuleSchema.methods.toMetafieldValue = function toMetafieldValue() {
  return { ...this.toConfig(), updatedAt: new Date().toISOString() };
};

/* ------------------------------------------------------------------ */
/* WebhookEvent: persistent X-Shopify-Webhook-Id idempotency log       */
/* ------------------------------------------------------------------ */

const webhookEventSchema = new mongoose.Schema({
  webhookId: { type: String, required: true, unique: true },
  shop: { type: String, required: true },
  topic: { type: String, required: true },
  status: { type: String, enum: ["processing", "processed"], default: "processing" },
  // Keep the log for 30 days; Shopify retries for at most 48h.
  receivedAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 30 },
});

export const Product = mongoose.models.Product ?? mongoose.model("Product", productSchema);
export const ShippingCodRule =
  mongoose.models.ShippingCodRule ?? mongoose.model("ShippingCodRule", shippingCodRuleSchema);
export const WebhookEvent =
  mongoose.models.WebhookEvent ?? mongoose.model("WebhookEvent", webhookEventSchema);

export async function getOrCreateRule(shop) {
  await connectMongo();
  return ShippingCodRule.findOneAndUpdate(
    { shop },
    { $setOnInsert: { shop } },
    // timestamps: false so reading the rule doesn't bump updatedAt.
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, timestamps: false },
  );
}

/**
 * Claims a webhook delivery. Returns false when this X-Shopify-Webhook-Id
 * was already processed (or is being processed) — the caller should ack 200.
 */
export async function claimWebhook({ webhookId, shop, topic }) {
  await connectMongo();
  try {
    await WebhookEvent.create({ webhookId, shop, topic });
    return true;
  } catch (error) {
    if (error?.code === 11000) return false; // duplicate delivery
    throw error;
  }
}

export async function completeWebhook(webhookId) {
  await WebhookEvent.updateOne({ webhookId }, { $set: { status: "processed" } });
}

/** Releases a claim so Shopify's retry can process the delivery again. */
export async function releaseWebhook(webhookId) {
  await WebhookEvent.deleteOne({ webhookId, status: "processing" });
}
