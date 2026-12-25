import express from 'express';
import { loadConfig } from './config.js';
import { registerMessengerWebhook } from './messenger-webhook.js';
import { verifyAppProxyRequest, isAllowedShop } from './proxy-auth.js';
import { createRateLimiter } from './rate-limit.js';
import { fetchAndValidateRemoteImage, validateDataUrlImage } from './images.js';
import { runTryOn } from './fashn.js';
import { buildTryOnUsageLog, logTryOnUsage } from './usage-log.js';
import {
  cacheKey,
  cachePublicPath,
  downloadResultImage,
  ensureCacheDir,
  isValidCacheKey,
  normalizeImageUrl,
  readCached,
  writeCached,
} from './cache.js';

const config = loadConfig();
const app = express();
const limiter = createRateLimiter({ limit: config.maxRequestsPerMinute });

ensureCacheDir();

app.disable('x-powered-by');

// KOKO Messenger webhook relay (registered before the JSON parser to keep the raw body).
registerMessengerWebhook(app);
app.use(express.json({
  limit: config.maxBodyBytes,
  type: ['application/json', 'application/*+json'],
}));

function clientKey(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown')
    .split(',')[0]
    .trim();
}

function jsonError(res, status, code) {
  return res.status(status).json({ error: code });
}

function authorizeProxy(req, res) {
  if (!config.shopifyApiSecret) {
    jsonError(res, 503, 'proxy_not_configured');
    return null;
  }
  const auth = verifyAppProxyRequest(req, config.shopifyApiSecret);
  if (!auth.ok) {
    console.log(JSON.stringify({
      event: 'proxy_auth_failed',
      reason: auth.reason,
      hasSignature: Object.prototype.hasOwnProperty.call(req.query || {}, 'signature'),
      queryKeys: Object.keys(req.query || {}).sort(),
      originalUrlHasQuery: String(req.originalUrl || '').includes('?'),
    }));
    res.status(401).json({ error: 'invalid_proxy_signature', reason: auth.reason });
    return null;
  }
  if (!isAllowedShop(auth.shop, config.allowedShops)) {
    jsonError(res, 403, 'shop_not_allowed');
    return null;
  }
  return auth;
}

async function handleCacheGet(req, res) {
  try {
    if (!authorizeProxy(req, res)) return;
    const key = String(req.params.key || '');
    if (!isValidCacheKey(key)) return jsonError(res, 404, 'not_found');
    const hit = readCached(key);
    if (!hit) return jsonError(res, 404, 'not_found');
    res.set({
      'Content-Type': hit.contentType,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.status(200).send(hit.buffer);
  } catch {
    return jsonError(res, 500, 'cache_read_failed');
  }
}

async function handleTryOn(req, res) {
  try {
    if (!authorizeProxy(req, res)) return;
    if (!config.fashnApiKey) return jsonError(res, 503, 'fashn_not_configured');

    const rate = limiter(clientKey(req));
    if (!rate.ok) {
      res.set('Retry-After', String(Math.ceil(rate.retryAfterMs / 1000)));
      return jsonError(res, 429, 'rate_limited');
    }

    const body = req.body || {};
    const productImage = body.productImage;
    const modelImage = body.modelImage;
    const shopperImage = body.shopperImage;
    const bottomImage = body.bottomImage;
    const lookupOnly = body.lookupOnly === true;

    if (!productImage || typeof productImage !== 'string') return jsonError(res, 400, 'product_image_required');
    if (!modelImage && !shopperImage) return jsonError(res, 400, 'model_or_shopper_required');
    if (modelImage && shopperImage) return jsonError(res, 400, 'choose_one_person_image');
    if (lookupOnly && shopperImage) return jsonError(res, 400, 'lookup_virtual_only');
    if (lookupOnly && !modelImage) return jsonError(res, 400, 'lookup_virtual_only');
    if (bottomImage != null && bottomImage !== '' && typeof bottomImage !== 'string') {
      return jsonError(res, 400, 'invalid_image_url');
    }
    const outfitBottom = bottomImage || '';

    // Virtual-model cache: keyed by garment + fixed model (+ optional bottom) URLs. Never used for Your photo.
    if (modelImage && !shopperImage) {
      let key;
      try {
        key = cacheKey(productImage, modelImage, outfitBottom);
      } catch {
        return jsonError(res, 400, 'invalid_image_url');
      }

      const hit = readCached(key);
      if (hit) {
        logTryOnUsage(buildTryOnUsageLog({
          result: 'hit',
          lookupOnly,
          productImage,
          bottomImage: outfitBottom,
          shopperImage,
          body,
        }));
        return res.status(200).json({
          imageUrl: cachePublicPath(key),
          imageDataUrl: `data:${hit.contentType};base64,${hit.buffer.toString('base64')}`,
          cached: true,
        });
      }

      if (lookupOnly) {
        logTryOnUsage(buildTryOnUsageLog({
          result: 'miss',
          lookupOnly: true,
          productImage,
          bottomImage: outfitBottom,
          shopperImage,
          body,
        }));
        return res.status(200).json({ cached: false });
      }

      logTryOnUsage(buildTryOnUsageLog({
        result: 'miss',
        lookupOnly: false,
        productImage,
        bottomImage: outfitBottom,
        shopperImage,
        body,
      }));
    }

    const garment = await fetchAndValidateRemoteImage(productImage, config.allowedCdnHosts);
    let bottomsGarment = null;
    if (outfitBottom) {
      bottomsGarment = normalizeImageUrl(outfitBottom) === normalizeImageUrl(productImage)
        ? garment
        : await fetchAndValidateRemoteImage(outfitBottom, config.allowedCdnHosts);
    }
    let person;
    if (shopperImage) {
      person = await validateDataUrlImage(shopperImage);
    } else {
      person = await fetchAndValidateRemoteImage(modelImage, config.allowedCdnHosts);
    }

    const resultTops = await runTryOn({
      apiKey: config.fashnApiKey,
      modelImage: person,
      garmentImage: garment,
      category: 'tops',
      modelName: config.fashnModel,
      mode: config.fashnMode,
      timeoutMs: config.requestTimeoutMs,
    });

    let result = resultTops;
    let outfitComplete = !bottomsGarment;
    if (bottomsGarment) {
      try {
        // Second pass uses the first FASHN result URL directly (not a Shopify CDN fetch).
        result = await runTryOn({
          apiKey: config.fashnApiKey,
          modelImage: resultTops.imageUrl,
          garmentImage: bottomsGarment,
          category: 'bottoms',
          modelName: config.fashnModel,
          mode: config.fashnMode,
          timeoutMs: config.requestTimeoutMs,
        });
        outfitComplete = true;
      } catch (error) {
        logTryOnUsage(buildTryOnUsageLog({
          event: 'tryon_bottoms_failed',
          result: 'failed',
          lookupOnly: false,
          productImage,
          bottomImage: outfitBottom,
          shopperImage,
          body,
          code: error?.message || 'bottoms_failed',
        }));
        result = resultTops;
      }
    }

    // Persist Virtual-model results locally so later visitors skip FASHN (and CDN expiry).
    // If bottoms failed after a successful top, return the top look without caching so a later Generate can retry pants.
    if (modelImage && !shopperImage) {
      const downloaded = await downloadResultImage(result.imageUrl);
      const imageDataUrl = `data:${downloaded.contentType};base64,${downloaded.buffer.toString('base64')}`;
      if (outfitComplete) {
        const key = cacheKey(productImage, modelImage, outfitBottom);
        writeCached(key, downloaded.buffer);
        logTryOnUsage(buildTryOnUsageLog({
          result: 'stored',
          lookupOnly: false,
          productImage,
          bottomImage: outfitBottom,
          shopperImage,
          body,
        }));
      } else {
        logTryOnUsage(buildTryOnUsageLog({
          result: 'skipped_incomplete_outfit',
          lookupOnly: false,
          productImage,
          bottomImage: outfitBottom,
          shopperImage,
          body,
        }));
      }
      return res.status(200).json({
        imageUrl: result.imageUrl,
        imageDataUrl,
        cached: false,
      });
    }

    return res.status(200).json({ imageUrl: result.imageUrl });
  } catch (error) {
    const code = error?.message || 'tryon_failed';
    const status = error?.status === 401 || error?.status === 403 ? 502
      : code.includes('rate') ? 429
      : code.includes('forbidden') || code.includes('invalid') || code.includes('required') || code.includes('too_large') || code.includes('undecodable') ? 400
      : code.includes('timeout') ? 504
      : 502;
    // Never include provider payloads, API keys, or shopper image data.
    logTryOnUsage(buildTryOnUsageLog({
      event: 'tryon_failed',
      result: 'failed',
      lookupOnly: body?.lookupOnly === true,
      productImage: body?.productImage,
      bottomImage: body?.bottomImage,
      shopperImage: body?.shopperImage,
      body,
      code,
    }));
    return jsonError(res, status, code);
  }
}

app.get('/health', (_req, res) => {
  res.status(200).json({ ok: true });
});

app.get('/healthz', (_req, res) => {
  res.status(200).json({
    ok: true,
    fashnConfigured: Boolean(config.fashnApiKey),
    proxySecretConfigured: Boolean(config.shopifyApiSecret),
  });
});

// Cache GET must be registered before the generic 405 / 404 catch-alls.
app.get(['/apps/koko-tryon/cache/:key', '/cache/:key'], handleCacheGet);

// Shopify app proxy forwards /apps/koko-tryon* to this path (relative or absolute).
app.post(['/apps/koko-tryon', '/apps/koko-tryon/', '/'], handleTryOn);
app.all(['/apps/koko-tryon', '/apps/koko-tryon/'], (_req, res) => jsonError(res, 405, 'method_not_allowed'));

app.get(['/apps/koko-tryon', '/apps/koko-tryon/', '/'], (_req, res) => jsonError(res, 404, 'not_found'));

app.use((_req, res) => jsonError(res, 404, 'not_found'));

if (process.env.NODE_ENV !== 'test') {
  app.listen(config.port, () => {
    // Do not log secrets or request bodies.
    console.log(`koko-tryon listening on ${config.port}`);
  });
}

export { app, handleTryOn };
