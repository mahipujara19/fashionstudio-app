// @ts-check

/**
 * COD surcharge Cart Transform (Shopify Plus — lineUpdate price adjustments).
 *
 *  1. The checkout UI extension detects COD and writes `_cod_selected = "true"`
 *     to cart attributes.
 *  2. This function adds `codPercentage`% of the merchandise subtotal to the
 *     largest product line and labels it "incl. N% COD surcharge".
 */

/**
 * @typedef {import("../generated/api").CartTransformRunInput} CartTransformRunInput
 * @typedef {import("../generated/api").CartTransformRunResult} CartTransformRunResult
 * @typedef {import("../generated/api").Operation} Operation
 * @typedef {CartTransformRunInput["cart"]["lines"][number]} Line
 */

/**
 * @typedef {{
 *   enabled?: boolean,
 *   codPercentage?: number,
 *   codKeyword?: string,
 *   countryRates?: Record<string, number>,
 *   codFeeVariantId?: string | null,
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
  if (!rules) return NO_CHANGES;

  const feeVariantId = rules.codFeeVariantId;
  /** @param {Line} line */
  const isLegacyFee = (line) =>
    Boolean(feeVariantId) &&
    line.merchandise.__typename === "ProductVariant" &&
    line.merchandise.id === feeVariantId;

  /** @type {Operation[]} */
  const operations = input.cart.lines.filter(isLegacyFee).map((line) => ({
    lineUpdate: {
      cartLineId: line.id,
      price: { adjustment: { fixedPricePerUnit: { amount: 0 } } },
    },
  }));

  const country = input.localization.country.isoCode;
  const codActive =
    rules.enabled !== false &&
    input.cart.codSelected?.value === "true" &&
    Boolean(rules.countryRates && country in rules.countryRates);

  const productLines = input.cart.lines.filter(
    (line) => !isLegacyFee(line) && line.merchandise.__typename === "ProductVariant",
  );

  if (codActive && productLines.length > 0) {
    const subtotal = productLines.reduce(
      (sum, line) => sum + Number(line.cost.subtotalAmount.amount),
      0,
    );
    const percentage = Number(rules.codPercentage ?? 3);
    const surcharge = round2((subtotal * percentage) / 100);

    if (surcharge > 0) {
      const target = productLines.reduce((best, line) => {
        const a = Number(line.cost.subtotalAmount.amount);
        const b = Number(best.cost.subtotalAmount.amount);
        return a > b || (a === b && line.quantity < best.quantity) ? line : best;
      });
      const unitPrice = Number(target.cost.amountPerQuantity.amount);
      const productTitle =
        target.merchandise.__typename === "ProductVariant"
          ? target.merchandise.product.title
          : "";

      operations.push({
        lineUpdate: {
          cartLineId: target.id,
          title: `${productTitle} (incl. ${percentage}% ${rules.codKeyword || "Cash on Delivery"} surcharge)`,
          price: {
            adjustment: {
              fixedPricePerUnit: { amount: round2(unitPrice + surcharge / target.quantity) },
            },
          },
        },
      });
    }
  }

  return operations.length > 0 ? { operations } : NO_CHANGES;
}
