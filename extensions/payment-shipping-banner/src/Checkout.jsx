import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useRef } from "preact/hooks";

const RULES_KEY = "shipping_cod_rules";
const COD_PAYMENT_TYPE = "paymentOnDelivery";
const ATTR_SELECTED = "_cod_selected";

export default async () => {
  render(<Extension />, document.body);
};

// @ts-ignore
const round2 = (value) => Math.round((value + Number.EPSILON) * 100) / 100;

function readRules() {
  const entry = shopify.appMetafields.value.find(
    ({ target, metafield }) =>
      target.type === "shop" &&
      metafield.namespace === "$app" &&
      metafield.key === RULES_KEY,
  );
  if (!entry) return null;
  try {
    return typeof entry.metafield.value === "string"
      ? JSON.parse(entry.metafield.value)
      : entry.metafield.value;
  } catch {
    return null;
  }
}

/** The delivery option the buyer currently has selected (first delivery group). */
function readActiveDeliveryOption() {
  for (const group of shopify.deliveryGroups.value ?? []) {
    const handle = group.selectedDeliveryOption?.handle;
    const option = group.deliveryOptions.find((o) => o.handle === handle);
    if (option) return option;
  }
  return null;
}

function Extension() {
  const rules = readRules();
  const country =
    shopify.localization.country.value?.isoCode ??
    shopify.shippingAddress?.value?.countryCode;
  const isCod = shopify.selectedPaymentOptions.value.some(
    (option) => option.type === COD_PAYMENT_TYPE,
  );
  const lines = shopify.lines.value;
  const attributes = shopify.attributes.value;
  const instructions = shopify.instructions.value;
  const currency = shopify.cost.subtotalAmount.value?.currencyCode;

  const feeVariantId = rules?.codFeeVariantId;
  const feeLine = feeVariantId
    ? lines.find((line) => line.merchandise.id === feeVariantId)
    : undefined;

  const percentage = Number(rules?.codPercentage ?? 3);
  // @ts-ignore
  const countryRate = rules?.countryRates?.[country];
  // @ts-ignore
  const countryCurrency = rules?.countryCurrencies?.[country] ?? currency;
  const supportedCountry = countryRate !== undefined && countryRate !== null;
  const rulesActive = Boolean(rules && rules.enabled !== false && supportedCountry);
  const codActive = rulesActive && isCod;

  const linesTotal = lines
    .filter((line) => line !== feeLine)
    .reduce((sum, line) => sum + Number(line.cost.totalAmount.amount), 0);
  const surchargeApplied =
    rulesActive && attributes.some((a) => a.key === ATTR_SELECTED && a.value === "true");

  // Back-out the surcharge from linesTotal when the cart transform has already
  // applied it, so we display the original merchandise subtotal.
  const prevLinesTotal = useRef(linesTotal);
  const prevApplied = useRef(surchargeApplied);
  const justBecameApplied = surchargeApplied && !prevApplied.current;
  const totalUnchanged = Math.abs(linesTotal - prevLinesTotal.current) < 0.01;
  const inTransition = justBecameApplied && totalUnchanged;
  useEffect(() => {
    prevLinesTotal.current = linesTotal;
    prevApplied.current = surchargeApplied;
  }, [linesTotal, surchargeApplied]);

  const merchandiseSubtotal = round2(
    surchargeApplied && !inTransition ? linesTotal / (1 + percentage / 100) : linesTotal,
  );
  const surcharge = codActive ? round2((merchandiseSubtotal * percentage) / 100) : 0;

  useCodCartSync({ codActive, attributes, instructions });

  // Remove legacy fee lines if any
  useEffect(() => {
    if (feeLine && instructions.lines?.canRemoveCartLine) {
      shopify.applyCartLinesChange({ type: "removeCartLine", id: feeLine.id, quantity: feeLine.quantity });
    }
  }, [feeLine, instructions]);

  if (!rulesActive) return null;

  // @ts-ignore
  const format = (amount, code = currency) =>
    shopify.i18n.formatCurrency(amount, { currency: code });

  const activeOption = readActiveDeliveryOption();
  const baseAmount = Number(countryRate);
  const baseCurrency = countryCurrency;
  const baseLabel = activeOption?.title ?? shopify.i18n.translate("baseShipping");
  const sameCurrency = baseCurrency === currency;

  return (
    <s-banner
      // @ts-ignore
      heading={shopify.i18n.translate("heading", { country })}
      tone={codActive ? "warning" : "info"}
    >
      <s-stack gap="small-200">
        <s-grid gridTemplateColumns="1fr auto" gap="small-200">
          <s-text>
            {shopify.i18n.translate("countryBase", { option: baseLabel })}
          </s-text>
          <s-text>{format(baseAmount, baseCurrency)}</s-text>

          {codActive && (
            <>
              <s-text>
                {shopify.i18n.translate("codSurcharge", {
                  keyword: rules.codKeyword || "Cash on Delivery",
                  percentage: String(percentage),
                  subtotal: format(merchandiseSubtotal),
                })}
              </s-text>
              <s-text>{format(surcharge)}</s-text>
            </>
          )}
        </s-grid>

        {codActive && <s-divider />}

        {codActive && sameCurrency && (
          <s-grid gridTemplateColumns="1fr auto" gap="small-200">
            <s-text type="strong">{shopify.i18n.translate("total")}</s-text>
            <s-text type="strong">{format(round2(baseAmount + surcharge))}</s-text>
          </s-grid>
        )}

        {!codActive && (
          <s-text color="subdued">
            {shopify.i18n.translate("codHint", {
              keyword: rules.codKeyword || "Cash on Delivery",
              percentage: String(percentage),
            })}
          </s-text>
        )}
      </s-stack>
    </s-banner>
  );
}

/**
 * Keeps _cod_selected attribute in step with the payment choice.
 * The Cart Transform reads it and adds the surcharge to the product price.
 */
// @ts-ignore
function useCodCartSync({ codActive, attributes, instructions }) {
  const timerRef = useRef(null);

  useEffect(() => {
    if (timerRef.current) clearTimeout(timerRef.current);

    timerRef.current = setTimeout(() => {
      if (instructions.attributes?.canUpdateAttributes) {
        shopify.applyAttributeChange({
          type: "updateAttribute",
          key: ATTR_SELECTED,
          value: codActive ? "true" : "",
        });
      }
    }, 100);

    return () => { if (timerRef.current) clearTimeout(timerRef.current); };
  }, [codActive, instructions]);
}
