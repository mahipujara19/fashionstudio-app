import { useEffect, useState } from "react";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { connectMongo, getOrCreateRule, Product } from "../db.mongo.server";
import { DEFAULT_COUNTRY_RATES, SUPPORTED_MARKETS } from "../markets";
import {
  createProduct,
  saveRulesAndSync,
  ShopifyUserError,
  syncAllProducts,
} from "../shopify-sync.server";

const CURRENCY_SYMBOL = { GBP: "£", INR: "₹", CAD: "$" };

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  await connectMongo();
  const rule = await getOrCreateRule(shop);

  const products = await Product.find({
    shop,
    ...(rule.codFeeProductId ? { shopifyId: { $ne: rule.codFeeProductId } } : {}),
  })
    .sort({ updatedAt: -1 })
    .limit(100)
    .lean();

  return {
    rule: {
      enabled: rule.enabled,
      codPercentage: rule.codPercentage,
      codKeyword: rule.codKeyword,
      countryRates: {
        GB: rule.countryRates?.GB ?? DEFAULT_COUNTRY_RATES.GB,
        IN: rule.countryRates?.IN ?? DEFAULT_COUNTRY_RATES.IN,
        CA: rule.countryRates?.CA ?? DEFAULT_COUNTRY_RATES.CA,
      },
      codFeeVariantId: rule.codFeeVariantId ?? null,
      cartTransformRegistered: Boolean(rule.cartTransformId),
      metafieldSyncedAt: rule.metafieldSyncedAt?.toISOString() ?? null,
    },
    products: products.map((p) => ({
      id: p.shopifyId,
      title: p.title,
      status: p.status,
      price: p.price ?? "",
      vendor: p.vendor ?? "",
      source: p.source,
      updatedAt: (p.shopifyUpdatedAt ?? p.updatedAt)?.toISOString?.() ?? null,
    })),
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

function parseProduct(form) {
  const errors = {};
  const title = String(form.get("title") ?? "").trim();
  if (!title) errors.title = "Title is required";
  const price = String(form.get("price") ?? "").trim();
  if (price && (!Number.isFinite(Number(price)) || Number(price) < 0)) {
    errors.price = "Enter a valid price";
  }
  const status = form.get("status") === "DRAFT" ? "DRAFT" : "ACTIVE";
  return {
    errors,
    values: {
      title,
      price: price || undefined,
      status,
      vendor: String(form.get("vendor") ?? "").trim() || undefined,
      productType: String(form.get("productType") ?? "").trim() || undefined,
      descriptionHtml: form.get("description")
        ? `<p>${String(form.get("description")).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c])}</p>`
        : undefined,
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

    if (intent === "createProduct") {
      const { errors, values } = parseProduct(form);
      if (Object.keys(errors).length) return { ok: false, intent, errors };
      const product = await createProduct(admin, shop, values);
      return {
        ok: true,
        intent,
        message: product.published ? "Product created and published" : "Product created",
      };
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

const STATUS_TONE = { ACTIVE: "success", DRAFT: "neutral", ARCHIVED: "warning" };

export default function Index() {
  const { rule, products } = useLoaderData();
  const shopify = useAppBridge();
  const rulesFetcher = useFetcher();
  const productFetcher = useFetcher();
  const syncFetcher = useFetcher();

  const [rates, setRates] = useState(rule.countryRates);
  const [codPercentage, setCodPercentage] = useState(String(rule.codPercentage));
  const [codKeyword, setCodKeyword] = useState(rule.codKeyword);
  const [enabled, setEnabled] = useState(rule.enabled);

  const [product, setProduct] = useState({ title: "", price: "", vendor: "", status: "ACTIVE" });

  useEffect(() => {
    for (const fetcher of [rulesFetcher, productFetcher, syncFetcher]) {
      const data = fetcher.data;
      if (fetcher.state !== "idle" || !data) continue;
      if (data.ok) shopify.toast.show(data.message);
      else if (data.errors?.form) shopify.toast.show(data.errors.form, { isError: true });
    }
    if (productFetcher.state === "idle" && productFetcher.data?.ok) {
      setProduct({ title: "", price: "", vendor: "", status: "ACTIVE" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rulesFetcher.state, productFetcher.state, syncFetcher.state]);

  const rulesErrors = (!rulesFetcher.data?.ok && rulesFetcher.data?.errors) || {};
  const productErrors = (!productFetcher.data?.ok && productFetcher.data?.errors) || {};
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

  const addProduct = () =>
    productFetcher.submit({ intent: "createProduct", ...product }, { method: "POST" });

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
        <s-stack direction="block" gap="base">
          <s-grid gridTemplateColumns="2fr 1fr 1fr 1fr" gap="base" alignItems="end">
            <s-text-field
              label="Title"
              value={product.title}
              error={productErrors.title}
              onInput={(e) => setProduct((p) => ({ ...p, title: e.currentTarget.value }))}
            />
            <s-number-field
              label="Price"
              value={product.price}
              min={0}
              step={0.01}
              error={productErrors.price}
              onInput={(e) => setProduct((p) => ({ ...p, price: e.currentTarget.value }))}
            />
            <s-text-field
              label="Vendor"
              value={product.vendor}
              onInput={(e) => setProduct((p) => ({ ...p, vendor: e.currentTarget.value }))}
            />
            <s-select
              label="Status"
              value={product.status}
              onChange={(e) => setProduct((p) => ({ ...p, status: e.currentTarget.value }))}
            >
              <s-option value="ACTIVE">Active (publish)</s-option>
              <s-option value="DRAFT">Draft</s-option>
            </s-select>
          </s-grid>
          <s-stack direction="inline" gap="base">
            <s-button
              variant="primary"
              onClick={addProduct}
              {...(busy(productFetcher) ? { loading: true } : {})}
            >
              Add product
            </s-button>
            <s-button
              onClick={() => syncFetcher.submit({ intent: "syncProducts" }, { method: "POST" })}
              {...(busy(syncFetcher) ? { loading: true } : {})}
            >
              Sync from Shopify
            </s-button>
          </s-stack>

          {products.length === 0 ? (
            <s-text color="subdued">
              No products in MongoDB yet. Add one above or sync from Shopify.
            </s-text>
          ) : (
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Product</s-table-header>
                <s-table-header>Status</s-table-header>
                <s-table-header format="currency">Price</s-table-header>
                <s-table-header>Vendor</s-table-header>
                <s-table-header>Source</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {products.map((p) => (
                  <s-table-row key={p.id}>
                    <s-table-cell>{p.title}</s-table-cell>
                    <s-table-cell>
                      <s-badge tone={STATUS_TONE[p.status] ?? "neutral"}>{p.status}</s-badge>
                    </s-table-cell>
                    <s-table-cell>{p.price}</s-table-cell>
                    <s-table-cell>{p.vendor}</s-table-cell>
                    <s-table-cell>{p.source}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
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
          <s-text>COD surcharge variant: {rule.codFeeVariantId ? "ready" : "created on first save"}</s-text>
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
