import {
  connectMongo,
  getOrCreateRule,
  Product,
} from "./db.mongo.server";

/** Function handle of extensions/payment-shipping-rate (cart transform). */
export const COD_CART_TRANSFORM_HANDLE = "payment-shipping-rate";
export const COD_RULES_NAMESPACE = "$app";
export const COD_RULES_KEY = "shipping_cod_rules";

/* ------------------------------------------------------------------ */
/* GraphQL (Admin API 2026-10, validated with Shopify Dev MCP)         */
/* ------------------------------------------------------------------ */

const CONTEXT_QUERY = `#graphql
  query CodAppContext {
    shop { id currencyCode }
    publications(first: 25) { nodes { id catalog { title } } }
  }`;

const PRODUCTS_PAGE_QUERY = `#graphql
  query ProductsPage($cursor: String) {
    products(first: 100, after: $cursor, sortKey: UPDATED_AT, reverse: true) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id title handle status vendor productType updatedAt
        featuredMedia { preview { image { url } } }
        variants(first: 1) { nodes { id price } }
      }
    }
  }`;

const PRODUCT_CREATE = `#graphql
  mutation CreateProduct($product: ProductCreateInput!) {
    productCreate(product: $product) {
      product {
        id title handle status vendor productType updatedAt
        variants(first: 1) { nodes { id price } }
      }
      userErrors { field message }
    }
  }`;

const VARIANTS_UPDATE = `#graphql
  mutation UpdateDefaultVariant($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id price }
      userErrors { field message }
    }
  }`;

const PUBLISH = `#graphql
  mutation PublishProduct($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      userErrors { field message }
    }
  }`;

const METAFIELDS_SET = `#graphql
  mutation SetCodRules($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields { id namespace key updatedAt }
      userErrors { field message code }
    }
  }`;

const CART_TRANSFORM_CREATE = `#graphql
  mutation RegisterCodCartTransform($functionHandle: String!) {
    cartTransformCreate(functionHandle: $functionHandle, blockOnFailure: false) {
      cartTransform { id functionId }
      userErrors { field message code }
    }
  }`;

export class ShopifyUserError extends Error {
  constructor(operation, userErrors) {
    super(`${operation}: ${userErrors.map((e) => e.message).join("; ")}`);
    this.userErrors = userErrors;
  }
}

async function gql(admin, query, variables) {
  const response = await admin.graphql(query, variables ? { variables } : undefined);
  const json = await response.json();
  if (json.errors?.length) {
    throw new Error(json.errors.map((e) => e.message).join("; "));
  }
  return json.data;
}

function assertNoUserErrors(operation, userErrors) {
  if (userErrors?.length) throw new ShopifyUserError(operation, userErrors);
}

async function getContext(admin) {
  const data = await gql(admin, CONTEXT_QUERY);
  // The Online Store channel's catalog title looks like
  // "Channel Catalog 350779212055 for Online Store" (or just "Online Store").
  const onlineStore = data.publications.nodes.find((p) =>
    /(^|\bfor )Online Store$/.test(p.catalog?.title ?? ""),
  );
  return { shopId: data.shop.id, currencyCode: data.shop.currencyCode, onlineStoreId: onlineStore?.id };
}

/* ------------------------------------------------------------------ */
/* Products                                                            */
/* ------------------------------------------------------------------ */

/** Normalises an Admin GraphQL product node. */
function fromGraphql(node) {
  const variant = node.variants?.nodes?.[0];
  return {
    shopifyId: node.id,
    title: node.title,
    handle: node.handle,
    status: node.status,
    vendor: node.vendor,
    productType: node.productType,
    price: variant?.price,
    variantId: variant?.id,
    imageUrl: node.featuredMedia?.preview?.image?.url,
    shopifyUpdatedAt: node.updatedAt,
  };
}

/** Normalises a products/create|update webhook payload (REST shape). */
export function fromWebhookPayload(payload) {
  const variant = payload.variants?.[0];
  return {
    shopifyId: payload.admin_graphql_api_id,
    title: payload.title,
    handle: payload.handle,
    status: String(payload.status || "draft").toUpperCase(),
    vendor: payload.vendor,
    productType: payload.product_type,
    price: variant?.price,
    variantId: variant?.admin_graphql_api_id,
    imageUrl: payload.image?.src ?? payload.images?.[0]?.src,
    shopifyUpdatedAt: payload.updated_at,
    published: Boolean(payload.published_at),
  };
}

/**
 * Upserts a product, ignoring stale updates (webhooks can arrive out of order).
 */
export async function upsertProduct(shop, product, source) {
  await connectMongo();
  const incomingAt = product.shopifyUpdatedAt ? new Date(product.shopifyUpdatedAt) : null;
  const existing = await Product.findOne({ shop, shopifyId: product.shopifyId }).lean();
  if (existing?.shopifyUpdatedAt && incomingAt && incomingAt < existing.shopifyUpdatedAt) {
    return existing;
  }
  return Product.findOneAndUpdate(
    { shop, shopifyId: product.shopifyId },
    { $set: { ...product, shop, source } },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
  );
}

const PRODUCTS_COUNT_QUERY = `#graphql
  query ProductsCount {
    productsCount(limit: null) { count precision }
  }`;

/** Compares the Shopify product count with the MongoDB mirror. */
export async function getProductSyncStatus(admin, shop) {
  await connectMongo();
  const [data, mongo] = await Promise.all([
    gql(admin, PRODUCTS_COUNT_QUERY),
    Product.countDocuments({ shop }),
  ]);
  const shopify = data.productsCount.count;
  return { shopify, mongo, inSync: shopify === mongo };
}

export async function syncAllProducts(admin, shop) {
  let cursor = null;
  const seen = [];
  do {
    const data = await gql(admin, PRODUCTS_PAGE_QUERY, { cursor });
    const page = data.products;
    for (const node of page.nodes) {
      await upsertProduct(shop, fromGraphql(node), "sync");
      seen.push(node.id);
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  // Drop products that no longer exist in Shopify.
  await Product.deleteMany({ shop, shopifyId: { $nin: seen } });
  return seen.length;
}

async function publishToOnlineStore(admin, productId, onlineStoreId) {
  if (!onlineStoreId) {
    throw new ShopifyUserError("publishablePublish", [
      { message: "Online Store sales channel not found, so the product can't be published" },
    ]);
  }
  const data = await gql(admin, PUBLISH, {
    id: productId,
    input: [{ publicationId: onlineStoreId }],
  });
  assertNoUserErrors("publishablePublish", data.publishablePublish.userErrors);
  return true;
}

/**
 * Creates a product in Shopify, sets its price, and publishes it to the
 * Online Store when it is ACTIVE. Mirrors the result to MongoDB.
 */
export async function createProduct(admin, shop, { title, descriptionHtml, vendor, productType, price, status }) {
  const created = await gql(admin, PRODUCT_CREATE, {
    product: { title, descriptionHtml, vendor, productType, status },
  });
  assertNoUserErrors("productCreate", created.productCreate.userErrors);
  const product = created.productCreate.product;
  const variantId = product.variants.nodes[0]?.id;

  if (variantId && price !== undefined && price !== "") {
    const updated = await gql(admin, VARIANTS_UPDATE, {
      productId: product.id,
      variants: [{ id: variantId, price: String(price) }],
    });
    assertNoUserErrors("productVariantsBulkUpdate", updated.productVariantsBulkUpdate.userErrors);
    product.variants.nodes[0].price = updated.productVariantsBulkUpdate.productVariants[0].price;
  }

  let published = false;
  if (product.status === "ACTIVE") {
    const { onlineStoreId } = await getContext(admin);
    published = await publishToOnlineStore(admin, product.id, onlineStoreId);
  }

  return upsertProduct(shop, { ...fromGraphql(product), published }, "app");
}

/* ------------------------------------------------------------------ */
/* Shipping / COD rules                                                */
/* ------------------------------------------------------------------ */

const CART_TRANSFORM_QUERY = `#graphql
  query CartTransformByFunction($handle: String!) {
    cartTransforms(first: 10) {
      nodes { id functionId }
    }
    app { handle }
  }`;

async function ensureCartTransform(admin, rule) {
  if (rule.cartTransformId) return;
  const data = await gql(admin, CART_TRANSFORM_CREATE, {
    functionHandle: COD_CART_TRANSFORM_HANDLE,
  });
  const { cartTransform, userErrors } = data.cartTransformCreate;
  if (userErrors.some((e) => e.code === "FUNCTION_ALREADY_REGISTERED")) {
    const existing = await gql(admin, CART_TRANSFORM_QUERY, {
      handle: COD_CART_TRANSFORM_HANDLE,
    });
    const match = existing.cartTransforms.nodes[0];
    if (match) rule.cartTransformId = match.id;
    return;
  }
  assertNoUserErrors("cartTransformCreate", userErrors);
  rule.cartTransformId = cartTransform.id;
}

/**
 * Pushes a rule to Shopify: makes sure the cart transform is registered, then
 * writes the $app:shipping_cod_rules shop metafield read by the checkout
 * extension and the cart transform function.
 */
async function syncRuleToShopify(admin, rule) {
  const { shopId } = await getContext(admin);
  await ensureCartTransform(admin, rule);

  const data = await gql(admin, METAFIELDS_SET, {
    metafields: [
      {
        ownerId: shopId,
        namespace: COD_RULES_NAMESPACE,
        key: COD_RULES_KEY,
        type: "json",
        value: JSON.stringify(rule.toMetafieldValue()),
      },
    ],
  });
  assertNoUserErrors("metafieldsSet", data.metafieldsSet.userErrors);

  rule.metafieldSyncedAt = new Date();
  rule.metafieldHash = rule.configHash();
  await rule.save();
  return rule;
}

/** Saves the merchant's edits to MongoDB, then syncs them to Shopify. */
export async function saveRulesAndSync(admin, shop, input) {
  const rule = await getOrCreateRule(shop);
  rule.codPercentage = input.codPercentage;
  rule.codKeyword = input.codKeyword;
  rule.enabled = input.enabled;
  rule.countryRates = input.countryRates;
  await rule.validate();
  return syncRuleToShopify(admin, rule);
}

/**
 * Called when the app opens. Syncs automatically when Shopify doesn't have the
 * current MongoDB values yet: a new shop (defaults) or a document edited
 * directly in MongoDB.
 */
export async function ensureRulesSynced(admin, shop) {
  const rule = await getOrCreateRule(shop);
  const needsSync = !rule.metafieldSyncedAt || rule.metafieldHash !== rule.configHash();
  if (!needsSync) return { rule, synced: false };
  await syncRuleToShopify(admin, rule);
  return { rule, synced: true };
}
