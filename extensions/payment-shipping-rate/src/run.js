// @ts-check

/**
 * COD surcharge Cart Transform (Shopify Plus — lineUpdate price adjustments).
 *
 * Shopify Functions cannot change the price of a shipping rate (Delivery
 * Customization can only rename/sort/hide), and no Function input exposes the
 * selected payment method. So the surcharge is applied like this:
 *
 *  1. The checkout UI extension detects a `paymentOnDelivery` payment option,
 *     writes `_cod_selected = "true"` to cart attributes and adds one unit of
 *     the app's "Cash on Delivery surcharge" variant (config.codFeeVariantId).
 *  2. This function reprices that line to `codPercentage` % of the merchandise
 *     subtotal, in the buyer's presentment currency.
 *  3. If COD is not selected (or the rules are disabled), any stray fee line is
 *     repriced to 0 so the buyer is never charged by mistake.
 *
 * The country base shipping rate itself (GB £20 / IN ₹100 / CA $30) is charged
 * by Shopify's own shipping rates for each Market, not by this function.
 */

/**
 * @typedef {import("../generated/api").CartTransformRunInput} CartTransformRunInput
 * @typedef {import("../generated/api").CartTransformRunResult} CartTransformRunResult
 * @typedef {import("../generated/api").Operation} Operation
 */

/**
 * @typedef {{
 *   enabled?: boolean,
 *   codPercentage?: number,
 *   codKeyword?: string,
 *   countryRates?: Record<string, number>,
 *   codFeeVariantId?: string,
 * }} CodRules
 */

/** @type {CartTransformRunResult} */
const NO_CHANGES = { operations: [] };

/** @param {number} value */
const round2 = (value) => Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * @param {CartTransformRunInput} input
 * @returns {CartTransformRunResult}
 */
export function cartTransformRun(input) {
  /** @type {CodRules | null | undefined} */
  const rules = input.shop.codRules?.jsonValue;
  const feeVariantId = rules?.codFeeVariantId;
  if (!rules || !feeVariantId) return NO_CHANGES;

  const isFeeLine = (/** @type {typeof input.cart.lines[number]} */ line) =>
    line.merchandise.__typename === "ProductVariant" &&
    line.merchandise.id === feeVariantId;

  const feeLines = input.cart.lines.filter(isFeeLine);
  if (feeLines.length === 0) return NO_CHANGES;

  const country = input.localization.country.isoCode;
  const codActive =
    rules.enabled !== false &&
    input.cart.codSelected?.value === "true" &&
    Boolean(rules.countryRates && country in rules.countryRates);

  const merchandiseSubtotal = input.cart.lines
    .filter((line) => !isFeeLine(line))
    .reduce((sum, line) => sum + Number(line.cost.subtotalAmount.amount), 0);

  const percentage = Number(rules.codPercentage ?? 3);
  const surcharge = codActive ? round2((merchandiseSubtotal * percentage) / 100) : 0;
  const title = `${rules.codKeyword || "Cash on Delivery"} surcharge (${percentage}%)`;

  /** @type {Operation[]} */
  const operations = feeLines.map((line, index) => ({
    lineUpdate: {
      cartLineId: line.id,
      title,
      price: {
        adjustment: {
          fixedPricePerUnit: {
            // Charge the whole surcharge once, on the first fee line's first unit.
            amount: index === 0 ? round2(surcharge / line.quantity) : 0,
          },
        },
      },
    },
  }));

  return { operations };
}
