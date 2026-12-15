import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useRef } from "preact/hooks";

const RULES_KEY = "shipping_cod_rules";
const COD_PAYMENT_TYPE = "paymentOnDelivery";
const ATTR_SELECTED = "_cod_selected";
const ATTR_AMOUNT = "_cod_surcharge_amount";

export default async () => {
  render(<Extension />, document.body);
};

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
  const country = shopify.shippingAddress?.value?.countryCode;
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

  // Merchandise subtotal, excluding the surcharge line itself.
  const merchandiseSubtotal = round2(
    lines
      .filter((line) => line !== feeLine)
      .reduce((sum, line) => sum + Number(line.cost.totalAmount.amount), 0),
  );

  const percentage = Number(rules?.codPercentage ?? 3);
  const countryRate = rules?.countryRates?.[country];
  const countryCurrency = rules?.countryCurrencies?.[country] ?? currency;
  const supportedCountry = countryRate !== undefined && countryRate !== null;
  const codActive = Boolean(rules?.enabled !== false && supportedCountry && isCod);
  const surcharge = codActive ? round2((merchandiseSubtotal * percentage) / 100) : 0;

  useCodCartSync({
    codActive,
    surcharge,
    feeVariantId,
    feeLine,
    attributes,
    instructions,
  });

  if (!rules || rules.enabled === false || !supportedCountry) return null;

  const format = (amount, code = currency) =>
    shopify.i18n.formatCurrency(amount, { currency: code });

  // Prefer the live delivery option price (already in checkout currency);
  // fall back to the configured Market base rate.
  const activeOption = readActiveDeliveryOption();
  // Pickup options carry no price; only shipping / local delivery options do.
  const liveShipping =
    activeOption && "costAfterDiscounts" in activeOption
      ? activeOption.costAfterDiscounts
      : undefined;
  const baseAmount = liveShipping ? Number(liveShipping.amount) : Number(countryRate);
  const baseCurrency = liveShipping ? liveShipping.currencyCode : countryCurrency;
  const baseLabel = activeOption?.title ?? shopify.i18n.translate("baseShipping");
  const sameCurrency = baseCurrency === currency;

  return (
    <s-banner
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
 * Keeps cart attributes and the surcharge line in step with the payment choice.
 * The `payment-shipping-rate` Cart Transform prices the surcharge line.
 */
function useCodCartSync({
  codActive,
  surcharge,
  feeVariantId,
  feeLine,
  attributes,
  instructions,
}) {
  const busy = useRef(false);

  useEffect(() => {
    if (busy.current) return;

    const attr = (key) => attributes.find((a) => a.key === key)?.value;
    const amount = surcharge.toFixed(2);
    const tasks = [];

    if (instructions.attributes.canUpdateAttributes) {
      if (codActive) {
        if (attr(ATTR_SELECTED) !== "true") {
          tasks.push(() =>
            shopify.applyAttributeChange({ type: "updateAttribute", key: ATTR_SELECTED, value: "true" }),
          );
        }
        if (attr(ATTR_AMOUNT) !== amount) {
          tasks.push(() =>
            shopify.applyAttributeChange({ type: "updateAttribute", key: ATTR_AMOUNT, value: amount }),
          );
        }
      } else {
        for (const key of [ATTR_SELECTED, ATTR_AMOUNT]) {
          if (attr(key) !== undefined) {
            tasks.push(() => shopify.applyAttributeChange({ type: "removeAttribute", key }));
          }
        }
      }
    }

    if (feeVariantId) {
      if (codActive && !feeLine && instructions.lines.canAddCartLine) {
        tasks.push(() =>
          shopify.applyCartLinesChange({ type: "addCartLine", merchandiseId: feeVariantId, quantity: 1 }),
        );
      } else if (!codActive && feeLine && instructions.lines.canRemoveCartLine) {
        tasks.push(() =>
          shopify.applyCartLinesChange({ type: "removeCartLine", id: feeLine.id, quantity: feeLine.quantity }),
        );
      }
    }

    if (tasks.length === 0) return;
    busy.current = true;
    (async () => {
      for (const task of tasks) {
        const result = await task();
        if (result?.type === "error") console.error("[cod-banner]", result.message);
      }
    })().finally(() => {
      busy.current = false;
    });
  }, [codActive, surcharge, feeVariantId, feeLine, attributes, instructions]);
}
