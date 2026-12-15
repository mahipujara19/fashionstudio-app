import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildMarketShippingUpdate,
  buildShippingTargets,
} from "./shopify-sync.server.js";

function option(countryCode, currency, rateName) {
  return {
    __typename: "DeliveryFlatRateOptionDefinition",
    id: `option-${countryCode}`,
    name: rateName,
    currency,
    rateGroups: {
      nodes: [
        {
          id: `group-${countryCode}`,
          conditions: { collectionsCount: null },
          rate: {
            price: { amount: "0", currencyCode: currency },
          },
        },
      ],
    },
  };
}

function shippingData() {
  const markets = [
    ["GB", "United Kingdom", "GBP", "Standard"],
    ["IN", "India", "INR", "मानक (Standard)"],
    ["CA", "Canada", "CAD", "International Shipping"],
  ].map(([countryCode, name, currency, rateName]) => ({
    id: `market-${countryCode}`,
    name,
    conditions: {
      regionsCondition: {
        regions: {
          nodes: [{ __typename: "MarketRegionCountry", countryCode }],
        },
      },
    },
    delivery: {
      shipping: {
        isEnabled: true,
        optionDefinitions: {
          nodes: [option(countryCode, currency, rateName)],
        },
      },
    },
  }));

  return {
    shop: { features: { marketDrivenShipping: true } },
    markets: { nodes: markets },
  };
}

describe("market shipping synchronization", () => {
  it("discovers one Shopify target for each supported market", () => {
    assert.deepEqual(buildShippingTargets(shippingData()), {
      GB: {
        marketId: "market-GB",
        optionId: "option-GB",
        rateGroupId: "group-GB",
        currency: "GBP",
      },
      IN: {
        marketId: "market-IN",
        optionId: "option-IN",
        rateGroupId: "group-IN",
        currency: "INR",
      },
      CA: {
        marketId: "market-CA",
        optionId: "option-CA",
        rateGroupId: "group-CA",
        currency: "CAD",
      },
    });
  });

  it("builds a market update with the stored Shopify IDs and currency", () => {
    const target = {
      marketId: "market-GB",
      optionId: "option-GB",
      rateGroupId: "group-GB",
      currency: "GBP",
    };

    assert.deepEqual(buildMarketShippingUpdate(target, 25), {
      delivery: {
        shipping: {
          optionDefinitionsToUpdate: [
            {
              flatRate: {
                id: "option-GB",
                rateGroupsToUpdate: [
                  {
                    id: "group-GB",
                    rate: {
                      price: {
                        amount: "25",
                        currencyCode: "GBP",
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    });
  });

  it("rejects shops that use legacy delivery profiles", () => {
    const data = shippingData();
    data.shop.features.marketDrivenShipping = false;

    assert.throws(
      () => buildShippingTargets(data),
      /market-driven shipping must be enabled/i,
    );
  });
});
