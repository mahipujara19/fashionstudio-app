/** The store's three active Markets and their base shipping rates (client-safe). */
export const SUPPORTED_MARKETS = {
  GB: { name: "United Kingdom", currency: "GBP", rateName: "Standard" },
  IN: { name: "India", currency: "INR", rateName: "मानक (Standard)" },
  CA: { name: "Canada", currency: "CAD", rateName: "International Shipping" },
};

export const DEFAULT_COUNTRY_RATES = { GB: 20, IN: 100, CA: 30 };
