import { authenticate } from "../shopify.server";
import {
  claimWebhook,
  completeWebhook,
  releaseWebhook,
  ShippingCodRule,
} from "../db.mongo.server";

/**
 * products/delete → clears the COD fee product reference if the merchant
 * deletes it, so the app can recreate it on next load.
 *
 * HMAC verified by authenticate.webhook; idempotency via WebhookEvent.
 */
export const action = async ({ request }) => {
  const { shop, topic, payload, webhookId } = await authenticate.webhook(request);

  if (topic !== "PRODUCTS_DELETE") {
    return new Response(null, { status: 200 });
  }
  if (!webhookId) {
    return new Response("Missing X-Shopify-Webhook-Id", { status: 400 });
  }

  const claimed = await claimWebhook({ webhookId, shop, topic });
  if (!claimed) return new Response(null, { status: 200 });

  try {
    const shopifyId = `gid://shopify/Product/${payload.id}`;
    await ShippingCodRule.updateOne(
      { shop, codFeeProductId: shopifyId },
      { $unset: { codFeeProductId: 1, codFeeVariantId: 1 } },
    );
    await completeWebhook(webhookId);
    return new Response(null, { status: 200 });
  } catch (error) {
    console.error(`[webhooks] ${topic} ${webhookId} failed`, error);
    await releaseWebhook(webhookId).catch(() => {});
    return new Response(null, { status: 500 });
  }
};
