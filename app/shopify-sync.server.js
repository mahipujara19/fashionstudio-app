import { getOrCreateRule } from "./db.mongo.server.js";
import { SUPPORTED_MARKETS } from "./markets.js";

/** Function handle of extensions/payment-shipping-rate (cart transform). */
export const COD_CART_TRANSFORM_HANDLE = "payment-shipping-rate";
export const COD_RULES_NAMESPACE = "$app";
export const COD_RULES_KEY = "shipping_cod_rules";

/* ------------------------------------------------------------------ */
/* GraphQL (Admin API 2026-10, validated with Shopify Dev MCP)         */
/* ------------------------------------------------------------------ */

const CONTEXT_QUERY = `#graphql
  query CodAppContext {
    shop { id }
  }`;

const SHIPPING_CONFIGURATION_QUERY = `#graphql
  query ShippingConfiguration {
    shop {
      features {
        marketDrivenShipping
      }
    }
    markets(first: 10) {
      nodes {
        id
        name
        conditions {
          regionsCondition {
            regions(first: 10) {
              nodes {
                __typename
                ... on MarketRegionCountry {
                  countryCode: code
                }
              }
            }
          }
        }
        delivery {
          shipping {
            isEnabled
            optionDefinitions(first: 5) {
              nodes {
                __typename
                id
                ... on DeliveryFlatRateOptionDefinition {
                  name
                  currency
                  rateGroups(first: 5) {
                    nodes {
                      id
                      conditions {
                        collectionsCount { count }
                      }
                      rate {
                        price {
                          amount
                          currencyCode
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }`;

const MARKET_SHIPPING_UPDATE = `#graphql
  mutation UpdateMarketShipping($id: ID!, $input: MarketUpdateInput!) {
    marketUpdate(id: $id, input: $input) {
      market {
        id
        handle
      }
      userErrors {
        field
        message
        code
      }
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
  return { shopId: data.shop.id };
}

function shippingError(message) {
  return new ShopifyUserError("shipping configuration", [{ message }]);
}

function findMarketForCountry(markets, countryCode) {
  return markets.find((market) =>
    market.conditions?.regionsCondition?.regions?.nodes?.some(
      (region) =>
        region.__typename === "MarketRegionCountry" && region.countryCode === countryCode,
    ),
  );
}

function findFlatRateOption(market, countryCode) {
  const options =
    market.delivery?.shipping?.optionDefinitions?.nodes?.filter(
      (option) => option.__typename === "DeliveryFlatRateOptionDefinition",
    ) ?? [];
  const expectedName = SUPPORTED_MARKETS[countryCode].rateName;
  const named = options.filter((option) => option.name === expectedName);
  const candidates = named.length > 0 ? named : options;

  if (candidates.length !== 1) {
    const names = candidates.map((option) => option.name).join(", ") || "none";
    throw shippingError(
      `${market.name} has ${candidates.length} matching flat-rate shipping options (${names}). ` +
        `Configure one unconditioned "${expectedName}" option before saving.`,
    );
  }

  return candidates[0];
}

function findUnconditionedRateGroup(option, marketName) {
  const groups = option.rateGroups?.nodes ?? [];
  const candidates = groups.filter((group) => {
    const count = group.conditions?.collectionsCount?.count;
    return count === undefined || count === null || count === 0;
  });

  if (candidates.length !== 1) {
    throw shippingError(
      `${marketName} shipping option "${option.name}" must have exactly one ` +
        "all-products flat-rate group.",
    );
  }

  return candidates[0];
}

export function buildShippingTargets(data) {
  if (!data.shop.features.marketDrivenShipping) {
    throw shippingError(
      "This shop uses legacy delivery profiles. Market-driven shipping must be enabled before this app can manage shipping rates.",
    );
  }

  const targets = {};
  for (const countryCode of Object.keys(SUPPORTED_MARKETS)) {
    const market = findMarketForCountry(data.markets.nodes, countryCode);
    if (!market) {
      throw shippingError(`No Shopify market includes ${countryCode}.`);
    }
    if (!market.delivery?.shipping?.isEnabled) {
      throw shippingError(`${market.name} shipping is disabled.`);
    }

    const option = findFlatRateOption(market, countryCode);
    const rateGroup = findUnconditionedRateGroup(option, market.name);
    targets[countryCode] = {
      marketId: market.id,
      optionId: option.id,
      rateGroupId: rateGroup.id,
      currency: option.currency,
    };
  }
  return targets;
}

export function buildMarketShippingUpdate(target, amount) {
  return {
    delivery: {
      shipping: {
        optionDefinitionsToUpdate: [
          {
            flatRate: {
              id: target.optionId,
              rateGroupsToUpdate: [
                {
                  id: target.rateGroupId,
                  rate: {
                    price: {
                      amount: String(amount),
                      currencyCode: target.currency,
                    },
                  },
                },
              ],
            },
          },
        ],
      },
    },
  };
}

async function ensureShippingTargets(admin, rule) {
  const data = await gql(admin, SHIPPING_CONFIGURATION_QUERY);
  const targets = buildShippingTargets(data);
  rule.marketDrivenShipping = true;
  rule.shippingTargets = targets;
  await rule.save();
  return targets;
}

async function syncShippingRatesToShopify(admin, rule) {
  const config = rule.toConfig();
  const targets =
    Object.values(rule.shippingTargets ?? {}).every(
      (target) => target?.marketId && target?.optionId && target?.rateGroupId && target?.currency,
    )
      ? rule.shippingTargets
      : await ensureShippingTargets(admin, rule);

  for (const countryCode of Object.keys(SUPPORTED_MARKETS)) {
    const target = targets[countryCode];
    const expectedCurrency = SUPPORTED_MARKETS[countryCode].currency;
    if (target.currency !== expectedCurrency) {
      throw shippingError(
        `${countryCode} shipping uses ${target.currency}, but this app expects ${expectedCurrency}.`,
      );
    }

    const data = await gql(admin, MARKET_SHIPPING_UPDATE, {
      id: target.marketId,
      input: buildMarketShippingUpdate(target, config.countryRates[countryCode]),
    });
    assertNoUserErrors("marketUpdate", data.marketUpdate.userErrors);
  }

  rule.shippingSyncedAt = new Date();
  rule.shippingHash = rule.shippingConfigHash();
  await rule.save();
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
  await syncShippingRatesToShopify(admin, rule);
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
  const needsSync =
    !rule.metafieldSyncedAt ||
    rule.metafieldHash !== rule.configHash() ||
    !rule.shippingSyncedAt ||
    rule.shippingHash !== rule.shippingConfigHash();
  if (!needsSync) return { rule, synced: false };
  await syncRuleToShopify(admin, rule);
  return { rule, synced: true };
}
