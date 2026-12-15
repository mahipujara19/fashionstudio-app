import { authenticate } from "../shopify.server";
import {
  claimWebhook,
  completeWebhook,
  Product,
  releaseWebhook,
  ShippingCodRule,
} from "../db.mongo.server";
import { fromWebhookPayload, upsertProduct } from "../shopify-sync.server";

const HANDLED_TOPICS = new Set(["PRODUCTS_CREATE", "PRODUCTS_UPDATE", "PRODUCTS_DELETE"]);

/**
 * products/create + products/update + products/delete → MongoDB Product mirror.
 *
 * - HMAC: authenticate.webhook verifies X-Shopify-Hmac-Sha256 against the app
 *   secret and throws 401 on mismatch before any of this runs.
 * - Idempotency: X-Shopify-Webhook-Id is claimed in the WebhookEvent
 *   collection (unique index). Redeliveries are acknowledged without
 *   re-processing; failures release the claim so Shopify's retry can succeed.
 */
export const action = async ({ request }) => {
  const { shop, topic, payload, webhookId } = await authenticate.webhook(request);

  if (!HANDLED_TOPICS.has(topic)) {
    return new Response(null, { status: 200 });
  }
  if (!webhookId) {
    return new Response("Missing X-Shopify-Webhook-Id", { status: 400 });
  }

  const claimed = await claimWebhook({ webhookId, shop, topic });
  if (!claimed) {
    console.info(`[webhooks] duplicate ${topic} ${webhookId} for ${shop}, skipped`);
    return new Response(null, { status: 200 });
  }

  try {
    if (topic === "PRODUCTS_DELETE") {
      const shopifyId = `gid://shopify/Product/${payload.id}`;
      await Product.deleteOne({ shop, shopifyId });
      // If the COD surcharge product was deleted, forget it so the next app
      // load recreates it (see ensureRulesSynced).
      await ShippingCodRule.updateOne(
        { shop, codFeeProductId: shopifyId },
        { $unset: { codFeeProductId: 1, codFeeVariantId: 1 } },
      );
    } else {
      await upsertProduct(shop, fromWebhookPayload(payload), "webhook");
    }
    await completeWebhook(webhookId);
    return new Response(null, { status: 200 });
  } catch (error) {
    console.error(`[webhooks] ${topic} ${webhookId} failed`, error);
    await releaseWebhook(webhookId).catch(() => {});
    return new Response(null, { status: 500 }); // Shopify will retry
  }
};
