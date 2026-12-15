import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useRef } from "preact/hooks";

const RULES_KEY = "shipping_cod_rules";
const COD_PAYMENT_TYPE = "paymentOnDelivery";
const ATTR_SELECTED = "_cod_selected";
const ATTR_AMOUNT = "_cod_surcharge_amount";
const ATTR_HEARTBEAT = "_cod_heartbeat";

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
  // Market country from Localization: unlike shippingAddress it needs no
  // protected-customer-data access, and it matches what the cart transform reads.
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

  // Guard against the brief state where the attribute is set but the cart
  // transform hasn't updated line prices yet — the back-out formula would
  // produce a wrong subtotal for one render frame without this check.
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

  useCodCartSync({ codActive, surcharge, feeLine, attributes, instructions });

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
 * Keeps the _cod_selected / _cod_surcharge_amount cart attributes in step with
 * the payment choice. The `payment-shipping-rate` Cart Transform reads
 * _cod_selected and adds the surcharge to the largest product line.
 */
// @ts-ignore
function useCodCartSync({ codActive, surcharge, feeLine, attributes, instructions }) {
  const generationRef = useRef(0);

  useEffect(() => {
    const gen = ++generationRef.current;

    // @ts-ignore
    const attr = (key) => attributes.find((a) => a.key === key)?.value;
    const amount = surcharge.toFixed(2);
    const tasks = [];

    if (instructions.attributes?.canUpdateAttributes) {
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
        if (!attr(ATTR_HEARTBEAT)) {
          tasks.push(() =>
            shopify.applyAttributeChange({ type: "updateAttribute", key: ATTR_HEARTBEAT, value: "1" }),
          );
        }
      } else {
        // Only remove attributes that actually exist on the backend.
        // Use updateAttribute to "" instead of removeAttribute to avoid
        // "no attribute with specified key found" errors on stale state.
        if (attr(ATTR_SELECTED) !== undefined) {
          tasks.push(() =>
            shopify.applyAttributeChange({ type: "updateAttribute", key: ATTR_SELECTED, value: "" }),
          );
        }
        if (attr(ATTR_AMOUNT) !== undefined) {
          tasks.push(() =>
            shopify.applyAttributeChange({ type: "updateAttribute", key: ATTR_AMOUNT, value: "" }),
          );
        }
        if (attr(ATTR_HEARTBEAT) !== undefined) {
          tasks.push(() =>
            shopify.applyAttributeChange({ type: "updateAttribute", key: ATTR_HEARTBEAT, value: "" }),
          );
        }
      }
    }

    // Legacy: the surcharge used to be a separate product line. Remove any.
    if (feeLine && instructions.lines.canRemoveCartLine) {
      tasks.push(() =>
        shopify.applyCartLinesChange({ type: "removeCartLine", id: feeLine.id, quantity: feeLine.quantity }),
      );
    }

    if (tasks.length === 0) return;
    (async () => {
      for (const task of tasks) {
        if (gen !== generationRef.current) return;
        try {
          const result = await task();
          if (result?.type === "error") console.error("[cod-banner]", result.message);
        } catch (error) {
          console.error("[cod-banner]", error);
        }
      }
    })();
  }, [codActive, surcharge, feeLine, attributes, instructions]);
}
