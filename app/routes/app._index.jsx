import { useEffect, useState } from "react";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { getOrCreateRule } from "../db.mongo.server";
import { SUPPORTED_MARKETS } from "../markets";
import {
  ensureRulesSynced,
  getProductSyncStatus,
  saveRulesAndSync,
  ShopifyUserError,
  syncAllProducts,
} from "../shopify-sync.server";

const CURRENCY_SYMBOL = { GBP: "£", INR: "₹", CAD: "$" };

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;

  // Push defaults / direct MongoDB edits to Shopify if it doesn't have them yet.
  let rule;
  let autoSync = { synced: false, error: null };
  try {
    const result = await ensureRulesSynced(admin, shop);
    rule = result.rule;
    autoSync.synced = result.synced;
  } catch (error) {
    console.error("[app._index] auto-sync failed", error);
    rule = await getOrCreateRule(shop);
    autoSync.error = error instanceof ShopifyUserError ? error.message : "Couldn't sync rules to Shopify";
  }

  const productSync = await getProductSyncStatus(admin, shop);
  const config = rule.toConfig(); // stored values with defaults filled in

  return {
    rule: {
      enabled: config.enabled,
      codPercentage: config.codPercentage,
      codKeyword: config.codKeyword,
      countryRates: config.countryRates,
      cartTransformRegistered: Boolean(rule.cartTransformId),
      metafieldSyncedAt: rule.metafieldSyncedAt?.toISOString() ?? null,
    },
    autoSync,
    productSync,
  };
};

/* ------------------------------------------------------------------ */

const toNumber = (value) => (value === null || value === "" ? NaN : Number(value));

function parseRules(form) {
  const errors = {};
  const countryRates = {};
  for (const code of Object.keys(SUPPORTED_MARKETS)) {
    const rate = toNumber(form.get(`rate_${code}`));
    if (!Number.isFinite(rate) || rate < 0) errors[`rate_${code}`] = "Enter a rate of 0 or more";
    countryRates[code] = Math.round(rate * 100) / 100;
  }
  const codPercentage = toNumber(form.get("codPercentage"));
  if (!Number.isFinite(codPercentage) || codPercentage < 0 || codPercentage > 100) {
    errors.codPercentage = "Enter a percentage between 0 and 100";
  }
  const codKeyword = String(form.get("codKeyword") ?? "").trim();
  if (!codKeyword) errors.codKeyword = "Enter the payment method name";

  return {
    errors,
    values: {
      countryRates,
      codPercentage,
      codKeyword,
      enabled: form.get("enabled") === "true",
    },
  };
}

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = form.get("intent");

  try {
    if (intent === "saveRules") {
      const { errors, values } = parseRules(form);
      if (Object.keys(errors).length) return { ok: false, intent, errors };
      await saveRulesAndSync(admin, shop, values);
      return { ok: true, intent, message: "Shipping & COD rules saved and synced to checkout" };
    }

    if (intent === "syncProducts") {
      const count = await syncAllProducts(admin, shop);
      return { ok: true, intent, message: `Synced ${count} products from Shopify` };
    }

    return { ok: false, intent, errors: { form: "Unknown action" } };
  } catch (error) {
    console.error(`[app._index] ${intent} failed`, error);
    const message = error instanceof ShopifyUserError ? error.message : "Something went wrong. Try again.";
    return { ok: false, intent, errors: { form: message } };
  }
};

/* ------------------------------------------------------------------ */

export default function Index() {
  const { rule, autoSync, productSync } = useLoaderData();
  const shopify = useAppBridge();
  const rulesFetcher = useFetcher();
  const syncFetcher = useFetcher();

  const [rates, setRates] = useState(rule.countryRates);
  const [codPercentage, setCodPercentage] = useState(String(rule.codPercentage));
  const [codKeyword, setCodKeyword] = useState(rule.codKeyword);
  const [enabled, setEnabled] = useState(rule.enabled);

  useEffect(() => {
    if (autoSync.synced) shopify.toast.show("Shipping & COD rules synced to checkout");
  }, [autoSync.synced, shopify]);

  useEffect(() => {
    for (const fetcher of [rulesFetcher, syncFetcher]) {
      const data = fetcher.data;
      if (fetcher.state !== "idle" || !data) continue;
      if (data.ok) shopify.toast.show(data.message);
      else if (data.errors?.form) shopify.toast.show(data.errors.form, { isError: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rulesFetcher.state, syncFetcher.state]);

  const rulesErrors = (!rulesFetcher.data?.ok && rulesFetcher.data?.errors) || {};
  const busy = (f) => f.state !== "idle";

  const saveRules = () =>
    rulesFetcher.submit(
      {
        intent: "saveRules",
        rate_GB: rates.GB,
        rate_IN: rates.IN,
        rate_CA: rates.CA,
        codPercentage,
        codKeyword,
        enabled: String(enabled),
      },
      { method: "POST" },
    );

  const pct = Number(codPercentage) || 0;

  return (
    <s-page heading="Shipping & Cash on Delivery">
      <s-button
        slot="primary-action"
        variant="primary"
        onClick={saveRules}
        {...(busy(rulesFetcher) ? { loading: true } : {})}
      >
        Save rules
      </s-button>

      {autoSync.error && (
        <s-banner tone="critical" heading="Rules couldn't be synced to checkout">
          {autoSync.error}. Click Save rules to try again.
        </s-banner>
      )}

      <s-section heading="Country base shipping rates">
        <s-paragraph>
          Shown to buyers at checkout for each Market. Keep these in step with the
          shipping rates set up in Settings › Shipping and delivery, which is what
          Shopify actually charges.
        </s-paragraph>
        <s-stack direction="block" gap="base">
          {Object.entries(SUPPORTED_MARKETS).map(([code, market]) => (
            <s-number-field
              key={code}
              label={`${market.name} (${code}) — ${market.rateName}`}
              name={`rate_${code}`}
              value={String(rates[code])}
              min={0}
              step={0.01}
              prefix={CURRENCY_SYMBOL[market.currency]}
              suffix={market.currency}
              error={rulesErrors[`rate_${code}`]}
              onInput={(e) => setRates((r) => ({ ...r, [code]: e.currentTarget.value }))}
            />
          ))}
        </s-stack>
      </s-section>

      <s-section heading="Cash on Delivery surcharge">
        <s-stack direction="block" gap="base">
          <s-switch
            label="Charge a surcharge when Cash on Delivery is selected"
            checked={enabled}
            onChange={(e) => setEnabled(e.currentTarget.checked)}
          />
          <s-number-field
            label="Surcharge (% of cart value)"
            name="codPercentage"
            value={codPercentage}
            min={0}
            max={100}
            step={0.1}
            suffix="%"
            error={rulesErrors.codPercentage}
            onInput={(e) => setCodPercentage(e.currentTarget.value)}
          />
          <s-text-field
            label="Payment method name"
            name="codKeyword"
            value={codKeyword}
            details="Used as the surcharge line title at checkout."
            error={rulesErrors.codKeyword}
            onInput={(e) => setCodKeyword(e.currentTarget.value)}
          />
          <s-text color="subdued">
            Example: a £100.00 cart in the UK pays £{Number(rates.GB || 0).toFixed(2)} shipping
            + £{(pct).toFixed(2)} COD surcharge = £{(Number(rates.GB || 0) + pct).toFixed(2)}.
          </s-text>
        </s-stack>
      </s-section>

      <s-section heading="Products">
        <s-stack direction="inline" gap="base" alignItems="center">
          {productSync.inSync ? (
            <s-badge tone="success" icon="check-circle">
              In sync · {productSync.shopify} products
            </s-badge>
          ) : (
            <>
              <s-badge tone="warning">
                Out of sync · Shopify {productSync.shopify}, app {productSync.mongo}
              </s-badge>
              <s-button
                onClick={() => syncFetcher.submit({ intent: "syncProducts" }, { method: "POST" })}
                {...(busy(syncFetcher) ? { loading: true } : {})}
              >
                Sync now
              </s-button>
            </>
          )}
        </s-stack>
      </s-section>

      <s-section slot="aside" heading="Checkout sync status">
        <s-stack direction="block" gap="small">
          <s-text>
            Shop metafield $app:shipping_cod_rules:{" "}
            {rule.metafieldSyncedAt
              ? `synced ${new Date(rule.metafieldSyncedAt).toLocaleString()}`
              : "not synced yet — save the rules"}
          </s-text>
          <s-text>
            Cart transform: {rule.cartTransformRegistered ? "registered" : "registered on first save"}
          </s-text>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
