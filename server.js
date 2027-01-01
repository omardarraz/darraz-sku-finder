const express = require('express');
const fs = require('fs');
const path = require('path');
const net = require('net');
const os = require('os');
const { execSync } = require('child_process');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;

const STORE_URL = 'https://shop.realmadrid.com';
const CACHE_FILE = path.join(__dirname, 'catalog_cache.json');
const OVERRIDES_FILE = path.join(__dirname, 'ean_overrides.json');

app.use(express.static(path.join(__dirname, 'public')));
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', \"default-src 'self' https: data: blob:; script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com; img-src 'self' https: data: blob:; connect-src 'self' https:;\");
  next();
});

const rateBuckets = new Map();
function rateLimit(maxPerMin, prefix) {
  return (req, res, next) => {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
    const key = `${prefix}:${ip}`;
    const now = Date.now();
    const win = rateBuckets.get(key) || { count: 0, resetAt: now + 60000 };
    if (now > win.resetAt) {
      win.count = 0;
      win.resetAt = now + 60000;
    }
    win.count++;
    rateBuckets.set(key, win);
    if (win.count > maxPerMin) {
      return res.status(429).json({ error: 'Demasiadas peticiones. Espera un minuto.' });
    }
    next();
  };
}

const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim();
function requireAdminToken(req, res, next) {
  if (!ADMIN_TOKEN) {
    return res.status(503).json({ error: 'ADMIN_TOKEN no configurado en el servidor.' });
  }
  const provided = String(req.headers['x-admin-token'] || req.body?.token || '').trim();
  if (!provided || provided !== ADMIN_TOKEN) {
    return res.status(401).json({ error: 'No autorizado.' });
  }
  next();
}

app.use(express.json({ limit: '2mb' }));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HTTP_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,es-ES;q=0.8,es;q=0.7',
};

function loadOverrides() {
  const map = {};
  try {
    const csvFile = path.join(__dirname, 'ean_backup.csv');
    if (fs.existsSync(csvFile)) {
      const lines = fs.readFileSync(csvFile, 'utf-8').split(/\r?\n/);
      for (let i = 1; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        const parts = line.split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
        const sku = (parts[0] || '').toUpperCase();
        const ean = parts[1] || '';
        if (sku && ean) map[sku] = ean;
      }
    }
  } catch {}
  try {
    if (fs.existsSync(OVERRIDES_FILE)) {
      const jsonMap = JSON.parse(fs.readFileSync(OVERRIDES_FILE, 'utf-8'));
      Object.assign(map, jsonMap);
    }
  } catch {}
  return map;
}

function saveOverrides(map) {
  fs.writeFileSync(OVERRIDES_FILE, JSON.stringify(map, null, 2), 'utf-8');
}

function isValidGtin(code) {
  const clean = String(code || '').replace(/\D/g, '');
  if (![8, 12, 13, 14].includes(clean.length)) return false;
  let sum = 0;
  const rev = clean.split('').reverse().map(Number);
  for (let i = 1; i < rev.length; i++) {
    sum += rev[i] * (i % 2 === 1 ? 3 : 1);
  }
  const check = (10 - (sum % 10)) % 10;
  return check === rev[0];
}

function normalizeEan(raw) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).trim();
  if (!cleaned) return null;
  const digits = cleaned.replace(/\D/g, '');
  if ([8, 12, 13, 14].includes(digits.length) && isValidGtin(digits)) {
    return digits;
  }
  return cleaned;
}

function extractBarcode(variant) {
  const candidates = [
    variant.barcode,
    variant.ean,
    variant.upc,
    variant.gtin,
    variant.gtin13,
    variant.gtin12,
    variant.gtin14,
  ];
  for (const val of candidates) {
    const norm = normalizeEan(val);
    if (norm) return norm;
  }
  return null;
}

function stripEanSource(items) {
  for (const it of items || []) {
    if (it && 'eanSource' in it) delete it.eanSource;
  }
}

function applyOverrides(items) {
  const overrides = loadOverrides();
  let matched = 0;
  for (const item of items) {
    const keySku = (item.sku || '').trim().toUpperCase();
    const keyId = String(item.id || '').trim();
    if (overrides[keySku]) {
      item.ean = overrides[keySku];
      matched++;
    } else if (overrides[keyId]) {
      item.ean = overrides[keyId];
      matched++;
    }
  }
  return matched;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function extractTitleFromHtml(html) {
  const ldRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const n of node) {
        const res = walk(n);
        if (res) return res;
      }
      return null;
    }
    if (node['@type'] === 'Product' && typeof node.name === 'string' && node.name.trim()) {
      return node.name.trim();
    }
    for (const v of Object.values(node)) {
      const res = walk(v);
      if (res) return res;
    }
    return null;
  };
  while ((match = ldRegex.exec(html)) !== null) {
    try {
      const found = walk(JSON.parse(match[1].trim()));
      if (found) return decodeHtmlEntities(found);
    } catch {}
  }

  const og = html.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i);
  if (og && og[1]) {
    return decodeHtmlEntities(og[1].replace(/\s*[-–|]\s*Real Madrid.*$/i, '').trim());
  }
  const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleTag && titleTag[1]) {
    return decodeHtmlEntities(titleTag[1].replace(/\s*[-–|]\s*Real Madrid.*$/i, '').trim());
  }
  return null;
}


function tryRestoreLatestBackupToCache() {
  try {
    const backupDir = path.join(__dirname, 'backups');
    if (!fs.existsSync(backupDir)) return false;
    const files = fs.readdirSync(backupDir)
      .filter((n) => n.startsWith('catalog_cache_') && n.endsWith('.json'))
      .sort();
    if (!files.length) return false;
    const latest = files[files.length - 1];
    fs.copyFileSync(path.join(backupDir, latest), CACHE_FILE);
    return true;
  } catch {
    return false;
  }
}


function auditEanIntegrity(items) {
  const eanMap = new Map();
  for (const it of items || []) {
    const ean = String(it.ean || '').trim();
    const sku = String(it.sku || '').trim().toUpperCase();
    if (!ean) continue;
    if (!eanMap.has(ean)) eanMap.set(ean, new Set());
    if (sku && sku !== 'SIN-SKU') eanMap.get(ean).add(sku);
  }
  const duplicates = [];
  for (const [ean, skuSet] of eanMap.entries()) {
    if (skuSet.size > 1) {
      duplicates.push({ ean, skus: Array.from(skuSet).sort() });
    }
  }
  let conflictItems = 0;
  let invalidEanItems = 0;
  for (const it of items || []) {
    const ean = String(it.ean || '').trim();
    const sku = String(it.sku || '').trim().toUpperCase();
    const skuSet = ean ? eanMap.get(ean) : null;
    const isDup = Boolean(skuSet && skuSet.size > 1);
    const digits = ean.replace(/\D/g, '');
    const isValidFormat = !ean || ([8, 12, 13, 14].includes(digits.length) && isValidGtin(digits));
    if (isDup) {
      it.eanConflict = true;
      it.eanConflictSkus = Array.from(skuSet).filter((s) => s !== sku).sort();
      conflictItems++;
    } else {
      delete it.eanConflict;
      delete it.eanConflictSkus;
    }
    if (!isValidFormat) {
      it.eanInvalid = true;
      invalidEanItems++;
    } else {
      delete it.eanInvalid;
    }
  }
  return { duplicateEanCount: duplicates.length, conflictItems, invalidEanItems, duplicates };
}

function buildMetrics(items) {
  stripEanSource(items);
  const totalVariants = items.length;
  const totalWithBarcode = items.filter((i) => i.ean && String(i.ean).trim() !== '').length;
  const skuMissingEan = Math.max(0, totalVariants - totalWithBarcode);
  const audit = auditEanIntegrity(items);
  return {
    totalVariants,
    totalWithBarcode,
    skuMissingEan,
    duplicateEanCount: audit.duplicateEanCount,
    conflictItems: audit.conflictItems,
  };
}

function backupCacheBeforeSync() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return;
    const backupDir = path.join(__dirname, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(CACHE_FILE, path.join(backupDir, `catalog_cache_${stamp}.json`));
    if (fs.existsSync(OVERRIDES_FILE)) {
      fs.copyFileSync(OVERRIDES_FILE, path.join(backupDir, `ean_overrides_${stamp}.json`));
    }
    const files = fs.readdirSync(backupDir)
      .filter((n) => n.startsWith('catalog_cache_') && n.endsWith('.json'))
      .sort();
    while (files.length > 10) {
      const oldest = files.shift();
      fs.unlinkSync(path.join(backupDir, oldest));
    }
  } catch {}
}

// Estado en vivo de la actualización manual (porcentaje y artículos X / Y)
const syncState = {
  running: false,
  phase: 'idle', // idle | catalog | english | done | error
  percent: 0,
  processedProducts: 0,
  totalProducts: 0,
  totalVariants: 0,
  totalWithBarcode: 0,
  skuMissingEan: 0,
  message: '',
  error: null,
};

function extractEansFromHtml(html) {
  const eansBySku = {};
  const record = (rawSku, rawCode) => {
    const sku = String(rawSku || '').trim().toUpperCase();
    if (!sku || sku === 'SIN-SKU') return;
    const norm = normalizeEan(rawCode);
    const digits = String(norm || '').replace(/\D/g, '');
    if ([8, 12, 13, 14].includes(digits.length) && isValidGtin(digits)) {
      eansBySku[sku] = digits;
    }
  };

  // 1) JSON-LD Product / hasVariant / offers
  const ldRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n);
      return;
    }
    const sku = node.sku || node.mpn;
    const gtin = node.gtin13 || node.gtin14 || node.gtin12 || node.gtin8 || node.gtin || node.ean || node.barcode;
    if (sku && gtin) record(sku, gtin);
    for (const v of Object.values(node)) walk(v);
  };
  while ((match = ldRegex.exec(html)) !== null) {
    try {
      walk(JSON.parse(match[1].trim()));
    } catch {}
  }

  // 2) Embedded Shopify variant objects in HTML scripts
  const objRegex = /\{[^{}]{0,600}"sku"\s*:\s*"([^"]+)"[^{}]{0,600}"barcode"\s*:\s*"([^"]+)"[^{}]{0,600}\}/g;
  while ((match = objRegex.exec(html)) !== null) {
    record(match[1], match[2]);
  }
  const objRegexRev = /\{[^{}]{0,600}"barcode"\s*:\s*"([^"]+)"[^{}]{0,600}"sku"\s*:\s*"([^"]+)"[^{}]{0,600}\}/g;
  while ((match = objRegexRev.exec(html)) !== null) {
    record(match[2], match[1]);
  }

  return eansBySku;
}

function collectVariantEans(variants, eansBySku, eansById) {
  if (!Array.isArray(variants)) return;
  for (const v of variants) {
    if (!v) continue;
    const bc = extractBarcode(v);
    if (!bc) continue;
    const digits = String(bc).replace(/\D/g, '');
    if (![8, 12, 13, 14].includes(digits.length) || !isValidGtin(digits)) continue;
    const sku = String(v.sku || '').trim().toUpperCase();
    if (sku && sku !== 'SIN-SKU') {
      eansBySku[sku] = digits;
    }
    if (v.id) {
      eansById[String(v.id)] = { sku, ean: digits };
    }
  }
}

async function fetchProductDetailsForHandle(handle, needEn = true, needEan = true) {
  let titleEn = null;
  const eansBySku = {};
  const eansById = {};

  const hasAnyEan = () => Object.keys(eansBySku).length > 0 || Object.keys(eansById).length > 0;
  const done = () => (!needEn || Boolean(titleEn)) && (!needEan || hasAnyEan());

  // 1) /en/products/{handle}.js
  try {
    const rEnJs = await fetch(`${STORE_URL}/en/products/${handle}.js`, { headers: HTTP_HEADERS });
    if (rEnJs.ok) {
      const pj = await rEnJs.json();
      if (pj && typeof pj.title === 'string' && pj.title.trim()) titleEn = pj.title.trim();
      if (needEan && pj?.variants) collectVariantEans(pj.variants, eansBySku, eansById);
    }
  } catch {}

  // 2) /products/{handle}.js
  if (!done()) {
    try {
      const rJs = await fetch(`${STORE_URL}/products/${handle}.js`, { headers: HTTP_HEADERS });
      if (rJs.ok) {
        const pj = await rJs.json();
        if (!titleEn && pj && typeof pj.title === 'string' && pj.title.trim()) titleEn = pj.title.trim();
        if (needEan && pj?.variants) collectVariantEans(pj.variants, eansBySku, eansById);
      }
    } catch {}
  }

  // 3) /products/{handle}.json
  if (!done()) {
    try {
      const rJson = await fetch(`${STORE_URL}/products/${handle}.json`, { headers: HTTP_HEADERS });
      if (rJson.ok) {
        const pj = await rJson.json();
        if (!titleEn && pj?.product?.title) titleEn = String(pj.product.title).trim();
        if (needEan && pj?.product?.variants) collectVariantEans(pj.product.variants, eansBySku, eansById);
      }
    } catch {}
  }

  // 4) HTML en inglés
  if (!done()) {
    try {
      const rHtml = await fetch(`${STORE_URL}/en/products/${handle}`, { headers: HTTP_HEADERS });
      if (rHtml.ok) {
        const html = await rHtml.text();
        if (!titleEn) titleEn = extractTitleFromHtml(html);
        if (needEan) Object.assign(eansBySku, extractEansFromHtml(html));
      }
    } catch {}
  }

  // 5) HTML por defecto
  if (!done()) {
    try {
      const rHtml2 = await fetch(`${STORE_URL}/products/${handle}`, { headers: HTTP_HEADERS });
      if (rHtml2.ok) {
        const html = await rHtml2.text();
        if (!titleEn) titleEn = extractTitleFromHtml(html);
        if (needEan) Object.assign(eansBySku, extractEansFromHtml(html));
      }
    } catch {}
  }

  return { titleEn, eansBySku, eansById };
}

async function runManualSyncWithProgress() {
  if (syncState.running) return;
  backupCacheBeforeSync();

  syncState.running = true;
  syncState.phase = 'catalog';
  syncState.percent = 0;
  syncState.processedProducts = 0;
  syncState.totalProducts = 0;
  syncState.totalVariants = 0;
  syncState.error = null;
  syncState.message = 'Descargando catálogo...';

  try {
    const previousById = new Map();
    if (fs.existsSync(CACHE_FILE)) {
      try {
        const oldCache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
        for (const oldItem of oldCache.items || []) {
          previousById.set(String(oldItem.id), {
            sku: oldItem.sku ? String(oldItem.sku).trim().toUpperCase() : '',
            ean: oldItem.ean || null,
            titleEn: (oldItem.titleEn && !String(oldItem.titleEn).toLowerCase().includes('endpoint')) ? oldItem.titleEn : null,
            titleEs: oldItem.titleEs || oldItem.title || null,
          });
        }
      } catch {}
    }

    const items = [];
    const categoriesSet = new Set();
    const handlesList = [];
    const handlesSet = new Set();
    let page = 1;
    const limit = 250;

    while (true) {
      const endpoint = `${STORE_URL}/products.json?limit=${limit}&page=${page}`;
      const response = await fetch(endpoint, { headers: HTTP_HEADERS });
      if (!response.ok) throw new Error(`Error HTTP ${response.status}`);
      const data = await response.json();
      const products = data.products || [];
      if (products.length === 0) break;

      for (const product of products) {
        const category =
          product.product_type && product.product_type.trim() !== ''
            ? product.product_type.trim()
            : 'Sin categoría';
        categoriesSet.add(category);
        if (product.handle && !handlesSet.has(product.handle)) {
          handlesSet.add(product.handle);
          handlesList.push(product.handle);
        }

        const mainImage =
          product.images && product.images.length > 0
            ? product.images[0].src
            : 'https://via.placeholder.com/300x300?text=Sin+Imagen';

        const productUrl = `${STORE_URL}/products/${product.handle}`;

        const productImages = Array.isArray(product.images)
          ? Array.from(new Set(product.images.map((img) => img && img.src).filter(Boolean)))
          : [];

        for (const variant of product.variants || []) {
          const barcode = extractBarcode(variant);
          const prevRaw = previousById.get(String(variant.id));
          const currentSkuNorm = variant.sku ? variant.sku.trim().toUpperCase() : '';
          const prev = (prevRaw && (!prevRaw.sku || !currentSkuNorm || prevRaw.sku === currentSkuNorm)) ? prevRaw : null;
          items.push({
            id: String(variant.id),
            productId: String(product.id),
            handle: product.handle,
            title: product.title,
            titleEn: (prev && prev.titleEn) || product.title,
            titleEs: (prev && prev.titleEs) || product.title,
            category,
            vendor: product.vendor || '',
            image: mainImage,
          images: (typeof productImages !== 'undefined' && productImages.length > 0) ? productImages : [mainImage],
            variantTitle: variant.title || 'Default',
            sku: variant.sku ? variant.sku.trim() : 'SIN-SKU',
            ean: barcode || (prev ? prev.ean : null),
            price: parseFloat(variant.price || 0).toFixed(2),
            compareAtPrice: variant.compare_at_price
              ? parseFloat(variant.compare_at_price).toFixed(2)
              : null,
            available: Boolean(variant.available),
            url: `${productUrl}?variant=${variant.id}`,
          });
        }
      }

      syncState.totalProducts = handlesList.length;
      syncState.totalVariants = items.length;
      syncState.message = `Descargados ${handlesList.length} artículos (${items.length} variantes)...`;

      if (products.length < limit) break;
      page++;
      await sleep(160);
      if (page > 60) break;
    }

    // Aplicar overrides conocidos primero para saber qué artículos nuevos siguen sin EAN
    applyOverrides(items);

    // Fase 2: Obtener nombres en inglés y EANs faltantes para cada artículo (handle)
    syncState.phase = 'english';
    const total = handlesList.length;
    syncState.totalProducts = total;
    syncState.processedProducts = 0;

    const byHandleEn = new Map();
    const discoveredEansBySku = new Map();
    const discoveredEansById = new Map();
    const concurrency = 6;

    for (let i = 0; i < total; i += concurrency) {
      const slice = handlesList.slice(i, i + concurrency);
      await Promise.all(
        slice.map(async (handle) => {
          const handleItems = items.filter((it) => it.handle === handle);
          const sample = handleItems[0];
          const alreadyHasEn =
            sample &&
            sample.titleEn &&
            sample.titleEn !== sample.titleEs &&
            !String(sample.titleEn).toLowerCase().includes('endpoint');
          const missingAnyEan = handleItems.some((it) => !it.ean || !String(it.ean).trim());

          if (alreadyHasEn) {
            byHandleEn.set(handle, sample.titleEn);
          }
          if (alreadyHasEn && !missingAnyEan) {
            return;
          }

          const details = await fetchProductDetailsForHandle(handle, !alreadyHasEn, missingAnyEan);
          if (details.titleEn) byHandleEn.set(handle, details.titleEn);
          for (const [kSku, kEan] of Object.entries(details.eansBySku || {})) {
            discoveredEansBySku.set(kSku, kEan);
          }
          for (const [kId, info] of Object.entries(details.eansById || {})) {
            discoveredEansById.set(kId, info);
          }
        })
      );

      syncState.processedProducts = Math.min(i + slice.length, total);
      syncState.percent = total > 0 ? Math.round((syncState.processedProducts / total) * 100) : 100;
      syncState.message = `Actualizando: ${syncState.processedProducts}/${total} artículos (${syncState.percent}%)`;
      await sleep(60);
    }

    // Integrar títulos y nuevos EANs descubiertos (verificando coincidencia estricta de SKU)
    const currentOverrides = fs.existsSync(OVERRIDES_FILE)
      ? JSON.parse(fs.readFileSync(OVERRIDES_FILE, 'utf-8'))
      : {};
    const existingEansSet = new Set(Object.values(currentOverrides).map((v) => String(v || '').trim()));
    let newlyIntegratedEans = 0;

    for (const it of items) {
      const en = byHandleEn.get(it.handle);
      if (en) it.titleEn = en;

      const skuUp = String(it.sku || '').trim().toUpperCase();
      if ((!it.ean || !String(it.ean).trim()) && skuUp && skuUp !== 'SIN-SKU') {
        let foundEan = discoveredEansBySku.get(skuUp) || null;
        if (!foundEan) {
          const byId = discoveredEansById.get(String(it.id));
          if (byId && (!byId.sku || byId.sku === skuUp)) {
            foundEan = byId.ean;
          }
        }
        if (foundEan) {
          it.ean = foundEan;
        }
      }

      // Auto-guardar nuevos EANs válidos en ean_overrides.json si no colisionan con otro SKU
      const finalEan = String(it.ean || '').trim();
      const digits = finalEan.replace(/\D/g, '');
      if (
        skuUp &&
        skuUp !== 'SIN-SKU' &&
        [8, 12, 13, 14].includes(digits.length) &&
        isValidGtin(digits) &&
        !currentOverrides[skuUp] &&
        !existingEansSet.has(digits)
      ) {
        currentOverrides[skuUp] = digits;
        existingEansSet.add(digits);
        newlyIntegratedEans++;
      }
    }

    if (newlyIntegratedEans > 0) {
      saveOverrides(currentOverrides);
    }

    applyOverrides(items);
    const metrics = buildMetrics(items);

    syncState.totalVariants = metrics.totalVariants;
    syncState.totalWithBarcode = metrics.totalWithBarcode;
    syncState.skuMissingEan = metrics.skuMissingEan;
    const payload = {
      storeUrl: STORE_URL,
      lastSync: new Date().toISOString(),
      ...metrics,
      categories: Array.from(categoriesSet).sort(),
      items,
    };

    fs.writeFileSync(CACHE_FILE, JSON.stringify(payload), 'utf-8');
    syncState.phase = 'done';
    syncState.percent = 100;
    syncState.processedProducts = total;
    syncState.message = newlyIntegratedEans > 0 ? `Completado: ${total}/${total} (+${newlyIntegratedEans} EAN nuevos)` : `Completado: ${total}/${total} artículos (100%)`;
  } catch (err) {
    syncState.phase = 'error';
    syncState.error = err.message;
    syncState.message = `Error: ${err.message}`;
  } finally {
    syncState.running = false;
  }
}

function importDbPayload(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) throw new Error('Archivo o contenido vacío.');

  let imported = 0;
  const overrides = loadOverrides();
  const titleEsMap = {};
  const titleEnMap = {};

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    const rows = Array.isArray(parsed) ? parsed : (parsed.items || []);
    for (const row of rows) {
      const sku = String(row.sku || row.SKU || row.ref || '').trim().toUpperCase();
      const ean = String(row.ean || row.EAN || row.barcode || '').trim();
      const titleEn = String(row.title_en || row.name_en || row.english || '').trim();
      const titleEs = String(row.title_es || row.title || row.name || '').trim();
      if (sku && ean) {
        overrides[sku] = ean;
        imported++;
      }
      if (sku && titleEn) titleEnMap[sku] = titleEn;
      if (sku && titleEs) titleEsMap[sku] = titleEs;
    }
  } else {
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(/[;,|\t]+/).map((s) => s.trim().replace(/^["']|["']$/g, ''));
      const sku = (parts[0] || '').toUpperCase();
      if (!sku || /^sku|ref$/i.test(sku)) continue;
      const ean = parts[1] || '';
      const titleEn = parts[2] || '';
      const titleEs = parts[3] || '';
      if (ean) {
        overrides[sku] = ean;
        imported++;
      }
      if (titleEn) titleEnMap[sku] = titleEn;
      if (titleEs) titleEsMap[sku] = titleEs;
    }
  }

  saveOverrides(overrides);

  let catalog = null;
  if (fs.existsSync(CACHE_FILE)) {
    catalog = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
    const items = catalog.items || [];
    applyOverrides(items);
    for (const it of items) {
      const k = String(it.sku || '').trim().toUpperCase();
      if (titleEnMap[k]) it.titleEn = titleEnMap[k];
      if (titleEsMap[k]) it.titleEs = titleEsMap[k];
      if (!it.titleEn) it.titleEn = it.title || '';
      if (!it.titleEs) it.titleEs = it.title || '';
    }
    Object.assign(catalog, buildMetrics(items));
    catalog.lastDbImport = new Date().toISOString();
    fs.writeFileSync(CACHE_FILE, JSON.stringify(catalog), 'utf-8');
  }
  return { imported, catalog };
}

app.post('/api/import-db', rateLimit(15, 'import'), requireAdminToken, (req, res) => {
  try {
    const content = req.body?.content ?? req.body?.csvText ?? '';
    return res.json(importDbPayload(content));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.get('/api/catalog', rateLimit(120, 'cat'), async (req, res) => {
  try {
    if (!fs.existsSync(CACHE_FILE)) {
      tryRestoreLatestBackupToCache();
    }
    if (fs.existsSync(CACHE_FILE)) {
      const cat = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
      applyOverrides(cat.items || []);
      stripEanSource(cat.items || []);
      for (const it of cat.items || []) {
        if (it.titleEn && String(it.titleEn).toLowerCase().includes('endpoint')) {
          it.titleEn = it.title || it.titleEs || '';
        }
      }
      Object.assign(cat, buildMetrics(cat.items || []));
      return res.json(cat);
    }
    if (!syncState.running && syncState.phase === 'idle') {
      runManualSyncWithProgress();
    }
    return res.json({ items: [], totalVariants: 0,
  totalWithBarcode: 0,
  skuMissingEan: 0, totalWithBarcode: 0, syncing: true });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});


app.post('/api/admin/verify', rateLimit(20, 'admver'), requireAdminToken, (req, res) => {
  return res.json({ ok: true });
});

app.post('/api/sync', rateLimit(10, 'sync'), requireAdminToken, (req, res) => {
  if (!syncState.running) {
    runManualSyncWithProgress();
  }
  return res.json({ started: true, status: syncState });
});

app.get('/api/sync/status', (req, res) => {
  return res.json(syncState);
});

function listSystemPrinters() {
  const printers = [];
  try {
    if (process.platform === 'win32') {
      const out = execSync(
        'powershell -NoProfile -Command "Get-Printer | Select-Object Name,PortName,Shared,PrinterStatus | ConvertTo-Json"',
        { encoding: 'utf8', timeout: 5000 }
      ).trim();
      if (out) {
        const parsed = JSON.parse(out);
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        for (const p of arr) {
          const isTcp = /\d+\.\d+\.\d+\.\d+|WSD|IP_/i.test(p.PortName || '');
          printers.push({ id: `sys:${p.Name}`, name: p.Name, type: isTcp ? 'WiFi / Red' : 'USB / Local', port: p.PortName || '', mode: 'system' });
        }
      }
    }
  } catch {}
  return printers;
}

function checkTcpPort(ip, port = 9100, timeoutMs = 220) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => { socket.destroy(); resolve(false); });
    socket.connect(port, ip);
  });
}

function getLocalSubnetPrefix() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const netInfo of nets[name] || []) {
      if (netInfo.family === 'IPv4' && !netInfo.internal) {
        const parts = netInfo.address.split('.');
        if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}`;
      }
    }
  }
  return null;
}

async function scanWifiPrinters() {
  const prefix = getLocalSubnetPrefix();
  if (!prefix) return [];
  const found = [];
  for (let start = 1; start <= 254; start += 32) {
    const checks = [];
    for (let i = start; i < Math.min(start + 32, 255); i++) {
      const ip = `${prefix}.${i}`;
      checks.push(checkTcpPort(ip, 9100, 180).then((open) => {
        if (open) found.push({ id: `raw:${ip}:9100`, name: `Impresora WiFi (${ip})`, mode: 'raw9100', ip, rawPort: 9100 });
      }));
    }
    await Promise.all(checks);
  }
  return found;
}

app.get('/api/printers', async (req, res) => {
  const systemPrinters = listSystemPrinters();
  const wifiPrinters = req.query.scanWifi === '1' ? await scanWifiPrinters() : [];
  res.json({ printers: [...wifiPrinters, ...systemPrinters] });
});

app.post('/api/print-raw', rateLimit(10, 'raw'), requireAdminToken, (req, res) => {
  if (process.env.ENABLE_RAW_PRINT !== '1') {
    return res.status(403).json({ error: 'Impresión RAW deshabilitada por seguridad.' });
  }
  const { ip, port = 9100, zpl } = req.body || {};
  if (!ip || !zpl) return res.status(400).json({ error: 'Falta IP o ZPL' });
  const socket = new net.Socket();
  socket.setTimeout(4000);
  let done = false;
  const finish = (status, body) => { if (done) return; done = true; socket.destroy(); res.status(status).json(body); };
  socket.on('connect', () => { socket.write(zpl, 'utf8', () => { socket.end(); finish(200, { ok: true }); }); });
  socket.on('timeout', () => finish(504, { error: 'Tiempo de espera agotado' }));
  socket.on('error', (err) => finish(502, { error: err.message }));
  socket.connect(Number(port) || 9100, ip);
});

app.get('/api/audit-ean', (req, res) => {
  try {
    if (!fs.existsSync(CACHE_FILE)) {
      return res.json({ duplicateEanCount: 0, conflictItems: 0, invalidEanItems: 0, duplicates: [] });
    }
    const cat = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
    applyOverrides(cat.items || []);
    const audit = auditEanIntegrity(cat.items || []);
    return res.json(audit);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});


const liveSkuExactCache = new Map();
const LIVE_SKU_EXACT_TTL_MS = 120 * 1000;

function normalizeExactCode(v) {
  return String(v || '').trim().toUpperCase().replace(/[\s-]+/g, '');
}

function isStrictGtinDigits(v) {
  const digits = String(v || '').replace(/\D/g, '');
  return [8, 12, 13, 14].includes(digits.length) && isValidGtin(digits) ? digits : null;
}

async function fetchOfficialSkuExact(queryStr, catalogItems = []) {
  const qNorm = normalizeExactCode(queryStr);
  const qDigits = String(queryStr || '').replace(/\D/g, '');
  if (!qNorm && !qDigits) return null;

  const cacheKey = `${qNorm}|${qDigits}`;
  const now = Date.now();
  const cached = liveSkuExactCache.get(cacheKey);
  if (cached && (now - cached.ts) < LIVE_SKU_EXACT_TTL_MS) {
    return cached.data;
  }

  // Candidatos exactos por SKU completo o EAN/GTIN completo (sin recortar prefijos)
  const candidateHandles = new Set();
  for (const it of catalogItems) {
    const itSku = normalizeExactCode(it.sku);
    const itEan = isStrictGtinDigits(it.ean) || String(it.ean || '').replace(/\D/g, '');
    if ((qNorm && itSku === qNorm) || (qDigits && itEan && itEan === qDigits)) {
      if (it.handle) candidateHandles.add(String(it.handle).trim());
    }
  }

  const handles = [...candidateHandles].slice(0, 4);
  for (const handle of handles) {
    try {
      let entry = liveVerifyCache.get(handle);
      if (!entry || (now - entry.ts) > LIVE_VERIFY_TTL_MS) {
        const details = await Promise.race([
          fetchProductDetailsForHandle(handle, false, true),
          new Promise((_, rej) => setTimeout(() => rej(new Error('LIVE_TIMEOUT')), 2500))
        ]);
        entry = {
          ts: now,
          eansBySku: details.eansBySku || {},
          eansById: details.eansById || {},
        };
        liveVerifyCache.set(handle, entry);
      }

      const skuEntries = Object.entries(entry.eansBySku || {});
      for (const [skuKey, eanVal] of skuEntries) {
        const sNorm = normalizeExactCode(skuKey);
        const validEan = isStrictGtinDigits(eanVal);
        if (!validEan) continue;
        if ((qNorm && sNorm === qNorm) || (qDigits && validEan === qDigits)) {
          const baseItem = catalogItems.find(it => normalizeExactCode(it.sku) === sNorm) || {};
          const result = {
            id: baseItem.id || '',
            sku: sNorm,
            ean: validEan,
            variantTitle: baseItem.variantTitle || '-',
            handle,
            title: baseItem.titleEn || baseItem.title || '',
            image: baseItem.image || '',
            images: Array.isArray(baseItem.images) ? baseItem.images : (baseItem.image ? [baseItem.image] : []),
            price: baseItem.price || '',
            compareAtPrice: baseItem.compareAtPrice || null,
            available: Boolean(baseItem.available),
            url: baseItem.url || `${STORE_URL}/products/${handle}`,
            eanConflict: Boolean(baseItem.eanConflict),
            eanConflictSkus: baseItem.eanConflictSkus || [],
            officialEan: validEan,
            verifyStatus: 'verificado',
            source: 'live',
            verifiedLive: true
          };
          liveSkuExactCache.set(cacheKey, { ts: now, data: result });
          return result;
        }
      }

      // Respaldo por ID de variante si coincide exactamente el SKU
      for (const info of Object.values(entry.eansById || {})) {
        if (!info) continue;
        const sNorm = normalizeExactCode(info.sku);
        const validEan = isStrictGtinDigits(info.ean);
        if (!validEan) continue;
        if ((qNorm && sNorm === qNorm) || (qDigits && validEan === qDigits)) {
          const baseItem = catalogItems.find(it => normalizeExactCode(it.sku) === sNorm) || {};
          const result = {
            id: baseItem.id || '',
            sku: sNorm || qNorm,
            ean: validEan,
            variantTitle: baseItem.variantTitle || '-',
            handle,
            title: baseItem.titleEn || baseItem.title || '',
            image: baseItem.image || '',
            images: Array.isArray(baseItem.images) ? baseItem.images : (baseItem.image ? [baseItem.image] : []),
            price: baseItem.price || '',
            compareAtPrice: baseItem.compareAtPrice || null,
            available: Boolean(baseItem.available),
            url: baseItem.url || `${STORE_URL}/products/${handle}`,
            eanConflict: Boolean(baseItem.eanConflict),
            eanConflictSkus: baseItem.eanConflictSkus || [],
            officialEan: validEan,
            verifyStatus: 'verificado',
            source: 'live',
            verifiedLive: true
          };
          liveSkuExactCache.set(cacheKey, { ts: now, data: result });
          return result;
        }
      }
    } catch (_) {
      // Fallback controlado a caché/overrides
    }
  }

  return null;
}

app.get('/api/convert-lookup', rateLimit(180, 'conv'), async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json({ matches: [] });
    const upper = q.toUpperCase();
    const digits = q.replace(/\D/g, '');
    const overrides = loadOverrides();
    let catalogItems = [];
    if (fs.existsSync(CACHE_FILE)) {
      const cat = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
      catalogItems = cat.items || [];
      applyOverrides(catalogItems);
      auditEanIntegrity(catalogItems);
    }
    const matches = [];
    const seenSkus = new Set();

    for (const it of catalogItems) {
      const sku = String(it.sku || '').trim().toUpperCase();
      const ean = String(it.ean || '').trim();
      if (sku === upper || (digits && ean === digits) || ean === q) {
        matches.push({
          sku: it.sku || 'SIN-SKU',
          ean: ean || '',
          variantTitle: it.variantTitle || '-',
          handle: it.handle || '',
          title: it.titleEn || it.title || '',
          image: it.image || '',
          images: Array.isArray(it.images) ? it.images : (it.image ? [it.image] : []),
          eanConflict: Boolean(it.eanConflict),
          eanConflictSkus: it.eanConflictSkus || []
        });
        seenSkus.add(sku);
      }
    }

    // Fallback directly to overrides/backup map if not in catalog_cache
    for (const [kSku, kEan] of Object.entries(overrides)) {
      const skuUp = String(kSku).trim().toUpperCase();
      const eanStr = String(kEan).trim();
      if (seenSkus.has(skuUp)) continue;
      if (skuUp === upper || (digits && eanStr === digits) || eanStr === q) {
        matches.push({
          sku: skuUp,
          ean: eanStr,
          variantTitle: '-',
          title: '',
          image: '',
          images: [],
          eanConflict: false,
          eanConflictSkus: []
        });
        seenSkus.add(skuUp);
      }
    }

    const enriched = matches.map((m) => {
      const skuUp = String(m.sku || '').trim().toUpperCase();
      const handle = String(m.handle || '').trim();
      const cached = handle ? liveVerifyCache.get(handle) : null;
      const officialEan = cached && cached.eansBySku ? (cached.eansBySku[skuUp] || null) : null;
      const localDigits = String(m.ean || '').replace(/\D/g, '');
      let verifyStatus = 'sin_cache';
      if (officialEan) {
        if (!localDigits) verifyStatus = 'sin_ean_local';
        else if (localDigits === officialEan) verifyStatus = 'verificado';
        else verifyStatus = 'descuadre';
      }
      const officialUrl = m.url || (handle ? `${STORE_URL}/products/${handle}` : STORE_URL);
      return { ...m, url: officialUrl, officialEan, verifyStatus };
    });

    res.setHeader('x-source', source);
    return res.json({ matches: enriched, source });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/ean-stats', (req, res) => {
  try {
    const overrides = loadOverrides();
    const overrideCount = Object.keys(overrides).length;
    let catalogCount = 0;
    let withEan = 0;
    let missingEan = 0;
    if (fs.existsSync(CACHE_FILE)) {
      const cat = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
      const items = cat.items || [];
      applyOverrides(items);
      const audit = auditEanIntegrity(items);
      catalogCount = items.length;
      withEan = items.filter((i) => i.ean && String(i.ean).trim() !== '').length;
      missingEan = Math.max(0, catalogCount - withEan);
      return res.json({
        overrideCount,
        catalogCount,
        withEan,
        missingEan,
        duplicateEanCount: audit.duplicateEanCount,
        conflictItems: audit.conflictItems,
        invalidEanItems: audit.invalidEanItems,
      });
    }
    return res.json({ overrideCount, catalogCount, withEan, missingEan, duplicateEanCount: 0, conflictItems: 0, invalidEanItems: 0 });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/save-ean', rateLimit(30, 'save'), requireAdminToken, (req, res) => {
  try {
    const sku = String(req.body?.sku || '').trim().toUpperCase();
    const rawEan = String(req.body?.ean || '').trim();
    const force = Boolean(req.body?.force);
    if (!sku || sku === 'SIN-SKU') return res.status(400).json({ error: 'SKU inválido' });
    const digits = rawEan.replace(/\D/g, '');
    if (![8, 12, 13, 14].includes(digits.length) || !isValidGtin(digits)) {
      return res.status(400).json({ error: 'EAN/GTIN inválido (revisa los dígitos)' });
    }

    const overrides = fs.existsSync(OVERRIDES_FILE)
      ? JSON.parse(fs.readFileSync(OVERRIDES_FILE, 'utf-8'))
      : {};

    // Verificar que el EAN no pertenezca ya a otro SKU distinto
    const existingOther = Object.entries(overrides)
      .filter(([k, v]) => k.toUpperCase() !== sku && String(v).trim() === digits)
      .map(([k]) => k);
    if (existingOther.length > 0 && !force) {
      return res.status(409).json({
        error: `Este EAN ya está asignado a otro SKU (${existingOther.join(', ')})`,
        conflictSkus: existingOther,
      });
    }

    overrides[sku] = digits;
    saveOverrides(overrides);

    if (fs.existsSync(CACHE_FILE)) {
      const cat = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
      const items = cat.items || [];
      for (const it of items) {
        if (String(it.sku || '').trim().toUpperCase() === sku) {
          it.ean = digits;
        }
      }
      Object.assign(cat, buildMetrics(items));
      fs.writeFileSync(CACHE_FILE, JSON.stringify(cat), 'utf-8');
    }

    return res.json({ ok: true, sku, ean: digits });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});


// Estado en vivo de "Revisar variantes sin EAN"
const missingEanState = {
  running: false,
  processed: 0,
  total: 0,
  found: 0,
  percent: 0,
  message: '',
  error: null,
};

async function runMissingEanScan() {
  if (missingEanState.running) return;
  if (!fs.existsSync(CACHE_FILE)) {
    missingEanState.error = 'No hay catálogo cargado aún.';
    missingEanState.message = missingEanState.error;
    return;
  }

  missingEanState.running = true;
  missingEanState.processed = 0;
  missingEanState.total = 0;
  missingEanState.found = 0;
  missingEanState.percent = 0;
  missingEanState.error = null;
  missingEanState.message = 'Buscando variantes sin EAN...';

  try {
    const cat = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
    const items = cat.items || [];
    applyOverrides(items);

    const handlesNeeded = Array.from(
      new Set(
        items
          .filter((it) => (!it.ean || !String(it.ean).trim()) && it.handle)
          .map((it) => it.handle)
      )
    );

    missingEanState.total = handlesNeeded.length;
    if (handlesNeeded.length === 0) {
      missingEanState.percent = 100;
      missingEanState.message = 'No quedan variantes sin EAN.';
      return;
    }

    const overrides = fs.existsSync(OVERRIDES_FILE)
      ? JSON.parse(fs.readFileSync(OVERRIDES_FILE, 'utf-8'))
      : {};
    const existingEansSet = new Set(Object.values(overrides).map((v) => String(v || '').trim()));
    const discoveredBySku = new Map();
    const discoveredById = new Map();

    const concurrency = 4;
    for (let i = 0; i < handlesNeeded.length; i += concurrency) {
      const slice = handlesNeeded.slice(i, i + concurrency);
      await Promise.all(
        slice.map(async (handle) => {
          const details = await fetchProductDetailsForHandle(handle, false, true);
          for (const [kSku, kEan] of Object.entries(details.eansBySku || {})) {
            discoveredBySku.set(kSku, kEan);
          }
          for (const [kId, info] of Object.entries(details.eansById || {})) {
            discoveredById.set(kId, info);
          }
        })
      );
      missingEanState.processed = Math.min(i + slice.length, handlesNeeded.length);
      missingEanState.percent = Math.round((missingEanState.processed / handlesNeeded.length) * 100);
      missingEanState.message = `Revisando ${missingEanState.processed}/${handlesNeeded.length} productos sin EAN (${missingEanState.percent}%)...`;
      await sleep(80);
    }

    let foundCount = 0;
    for (const it of items) {
      const skuUp = String(it.sku || '').trim().toUpperCase();
      if (it.ean && String(it.ean).trim()) continue;
      if (!skuUp || skuUp === 'SIN-SKU') continue;

      let candidate = discoveredBySku.get(skuUp) || null;
      if (!candidate) {
        const byId = discoveredById.get(String(it.id));
        if (byId && (!byId.sku || byId.sku === skuUp)) candidate = byId.ean;
      }

      if (candidate) {
        const digits = String(candidate).replace(/\D/g, '');
        if ([8, 12, 13, 14].includes(digits.length) && isValidGtin(digits)) {
          it.ean = digits;
          if (!overrides[skuUp] && !existingEansSet.has(digits)) {
            overrides[skuUp] = digits;
            existingEansSet.add(digits);
          }
          foundCount++;
        }
      }
    }

    if (foundCount > 0) {
      saveOverrides(overrides);
    }

    applyOverrides(items);
    Object.assign(cat, buildMetrics(items));
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cat), 'utf-8');

    missingEanState.found = foundCount;
    missingEanState.percent = 100;
    missingEanState.message =
      foundCount > 0
        ? `¡Completado! Se encontraron y guardaron ${foundCount} EAN nuevos.`
        : `Revisión completada (${handlesNeeded.length} productos). No se encontraron EAN nuevos en la tienda.`;
  } catch (err) {
    missingEanState.error = err.message;
    missingEanState.message = `Error: ${err.message}`;
  } finally {
    missingEanState.running = false;
  }
}

app.post('/api/revisar-sin-ean', rateLimit(10, 'scan'), requireAdminToken, (req, res) => {
  if (!missingEanState.running) {
    runMissingEanScan();
  }
  return res.json({ started: true, status: missingEanState });
});

app.get('/api/revisar-sin-ean/status', (req, res) => {
  return res.json(missingEanState);
});


// Caché en memoria (10 min) para verificación oculta en vivo contra la tienda oficial
const liveVerifyCache = new Map();
const LIVE_VERIFY_TTL_MS = 10 * 60 * 1000;

app.get('/api/verify-live', rateLimit(60, 'ver'), async (req, res) => {
  try {
    const handle = String(req.query.handle || '').trim();
    const sku = String(req.query.sku || '').trim().toUpperCase();
    const localEan = String(req.query.ean || '').trim();
    const force = req.query.force === '1';

    if (!handle || !sku || sku === 'SIN-SKU' || !/^[a-z0-9-]+$/i.test(handle) || !/^[A-Z0-9_-]{3,32}$/.test(sku)) {
      return res.json({ status: 'sin_dato_oficial', message: 'Falta handle o SKU' });
    }

    const now = Date.now();
    let entry = liveVerifyCache.get(handle);
    if (!entry || force || (now - entry.ts) > LIVE_VERIFY_TTL_MS) {
      const details = await fetchProductDetailsForHandle(handle, false, true);
      entry = {
        ts: now,
        eansBySku: details.eansBySku || {},
        eansById: details.eansById || {},
      };
      liveVerifyCache.set(handle, entry);
    }

    const officialEan = entry.eansBySku[sku] || null;
    if (!officialEan) {
      return res.json({
        status: 'sin_dato_oficial',
        sku,
        localEan,
        officialEan: null,
        cached: !force && (now - entry.ts) > 500,
      });
    }

    const localDigits = localEan.replace(/\D/g, '');
    if (!localDigits) {
      return res.json({
        status: 'sin_ean_local',
        sku,
        localEan: '',
        officialEan,
      });
    }

    if (localDigits === officialEan) {
      return res.json({
        status: 'verificado',
        sku,
        localEan: localDigits,
        officialEan,
      });
    }

    return res.json({
      status: 'descuadre',
      sku,
      localEan: localDigits,
      officialEan,
    });
  } catch (err) {
    return res.status(500).json({ status: 'error', error: err.message });
  }
});


app.listen(PORT, () => {
  console.log(`DARRAZ.ONLINE SKU TERMINAL v4.9.7 -> http://localhost:${PORT}`);
});
