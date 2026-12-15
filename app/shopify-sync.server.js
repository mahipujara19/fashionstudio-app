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
  const onlineStore = data.publications.nodes.find(
    (p) => p.catalog?.title === "Online Store",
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

export async function syncAllProducts(admin, shop) {
  let cursor = null;
  let count = 0;
  do {
    const data = await gql(admin, PRODUCTS_PAGE_QUERY, { cursor });
    const page = data.products;
    for (const node of page.nodes) {
      await upsertProduct(shop, fromGraphql(node), "sync");
      count += 1;
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return count;
}

async function publishToOnlineStore(admin, productId, onlineStoreId) {
  if (!onlineStoreId) return false;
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

/**
 * The cart transform reprices this hidden, non-shippable, untaxed £0 variant
 * to the COD surcharge. Created once per shop.
 */
async function ensureCodFeeVariant(admin, rule, onlineStoreId) {
  if (rule.codFeeVariantId) return;

  const created = await gql(admin, PRODUCT_CREATE, {
    product: {
      title: "Cash on Delivery surcharge",
      status: "ACTIVE",
      productType: "Fee",
      vendor: "fashionstudio-app",
      descriptionHtml: "<p>Added automatically at checkout when Cash on Delivery is selected.</p>",
      // Keep it out of storefront search and sitemaps.
      metafields: [{ namespace: "seo", key: "hidden", type: "number_integer", value: "1" }],
    },
  });
  assertNoUserErrors("productCreate", created.productCreate.userErrors);
  const product = created.productCreate.product;
  const variantId = product.variants.nodes[0].id;

  const updated = await gql(admin, VARIANTS_UPDATE, {
    productId: product.id,
    variants: [
      {
        id: variantId,
        price: "0.00",
        taxable: false,
        inventoryPolicy: "CONTINUE",
        inventoryItem: { tracked: false, requiresShipping: false },
      },
    ],
  });
  assertNoUserErrors("productVariantsBulkUpdate", updated.productVariantsBulkUpdate.userErrors);

  // Checkout can only add a variant that is available on the Online Store.
  await publishToOnlineStore(admin, product.id, onlineStoreId);

  rule.codFeeProductId = product.id;
  rule.codFeeVariantId = variantId;
}

async function ensureCartTransform(admin, rule) {
  if (rule.cartTransformId) return;
  const data = await gql(admin, CART_TRANSFORM_CREATE, {
    functionHandle: COD_CART_TRANSFORM_HANDLE,
  });
  const { cartTransform, userErrors } = data.cartTransformCreate;
  if (userErrors.some((e) => e.code === "FUNCTION_ALREADY_REGISTERED")) return;
  assertNoUserErrors("cartTransformCreate", userErrors);
  rule.cartTransformId = cartTransform.id;
}

/**
 * Persists the rule to MongoDB, then mirrors it to the
 * $app:shipping_cod_rules shop metafield read by the checkout extension and
 * the cart transform function.
 */
export async function saveRulesAndSync(admin, shop, input) {
  const rule = await getOrCreateRule(shop);
  rule.codPercentage = input.codPercentage;
  rule.codKeyword = input.codKeyword;
  rule.enabled = input.enabled;
  rule.countryRates = input.countryRates;
  await rule.validate();

  const { shopId, onlineStoreId } = await getContext(admin);
  await ensureCodFeeVariant(admin, rule, onlineStoreId);
  await rule.save(); // persist the fee variant id even if a later step fails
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
  await rule.save();
  return rule;
}
