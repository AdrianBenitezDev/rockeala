const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const isEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const allowProd = process.env.ROCKEALA_MIGRATE_ALLOW_PROD === "true";
const shouldFixLegacyStock = process.env.ROCKEALA_FIX_STOCK_LEGACY === "true";
const targetTenantId = String(process.env.ROCKEALA_TENANT_ID || "").trim().toLowerCase();
const projectId = process.env.GOOGLE_CLOUD_PROJECT || "rockeala";

if (!isEmulator && !allowProd) {
  console.error("Bloqueado: para auditar fuera del emulador define ROCKEALA_MIGRATE_ALLOW_PROD=true.");
  process.exit(1);
}

initializeApp({ projectId });
const db = getFirestore();

function optionalString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeStockType(value) {
  const normalizedValue = optionalString(value).toLowerCase();
  return ["unidad", "gramos", "mililitros"].includes(normalizedValue)
    ? normalizedValue
    : "unidad";
}

function isMeasuredStockType(stockType) {
  return stockType === "gramos" || stockType === "mililitros";
}

function normalizePositiveNumber(value, fallback = 0) {
  const parsedValue = Number(value);
  return Number.isFinite(parsedValue) && parsedValue > 0 ? parsedValue : fallback;
}

function normalizeInventoryQuantity(value) {
  return Math.max(0, Math.floor(Number(value) || 0));
}

function getStockUnitEquivalent(stockData = {}) {
  const stockType = normalizeStockType(stockData.stockType);

  if (!isMeasuredStockType(stockType)) {
    return 1;
  }

  return normalizePositiveNumber(stockData.unitEquivalent, 1);
}

function getStockRemainingInCurrentUnit(stockData = {}) {
  const stockType = normalizeStockType(stockData.stockType);
  const quantity = normalizeInventoryQuantity(stockData.quantity);

  if (quantity <= 0) {
    return 0;
  }

  if (!isMeasuredStockType(stockType)) {
    return 1;
  }

  const unitEquivalent = getStockUnitEquivalent(stockData);
  const remainingValue = Number(stockData.remainingInCurrentUnit);

  if (Number.isFinite(remainingValue) && remainingValue > 0) {
    return Math.min(unitEquivalent, remainingValue);
  }

  return unitEquivalent;
}

function buildStockInventoryFields(stockData = {}) {
  const normalizedQuantity = normalizeInventoryQuantity(stockData.quantity);
  const normalizedType = normalizeStockType(stockData.stockType);
  const normalizedUnitEquivalent = isMeasuredStockType(normalizedType)
    ? normalizePositiveNumber(stockData.unitEquivalent, 1)
    : 1;

  if (normalizedQuantity <= 0) {
    return {
      quantity: 0,
      stockType: normalizedType,
      unitEquivalent: normalizedUnitEquivalent,
      remainingInCurrentUnit: 0
    };
  }

  if (!isMeasuredStockType(normalizedType)) {
    return {
      quantity: normalizedQuantity,
      stockType: normalizedType,
      unitEquivalent: 1,
      remainingInCurrentUnit: 1
    };
  }

  return {
    quantity: normalizedQuantity,
    stockType: normalizedType,
    unitEquivalent: normalizedUnitEquivalent,
    remainingInCurrentUnit: Math.min(
      normalizedUnitEquivalent,
      normalizePositiveNumber(getStockRemainingInCurrentUnit(stockData), normalizedUnitEquivalent)
    )
  };
}

function stockItemNeedsInventoryMigration(stockData = {}) {
  const hasStockType = Object.prototype.hasOwnProperty.call(stockData, "stockType");
  const normalizedType = normalizeStockType(stockData.stockType);
  const hasUnitEquivalent = Object.prototype.hasOwnProperty.call(stockData, "unitEquivalent");
  const hasRemaining = Object.prototype.hasOwnProperty.call(stockData, "remainingInCurrentUnit");
  const quantity = normalizeInventoryQuantity(stockData.quantity);

  if (!hasStockType) {
    return true;
  }

  if (isMeasuredStockType(normalizedType) && !hasUnitEquivalent) {
    return true;
  }

  if (quantity > 0 && !hasRemaining) {
    return true;
  }

  return false;
}

function normalizeServiceAssociationAmount(value, stockType = "unidad") {
  if (normalizeStockType(stockType) === "unidad") {
    return Math.max(0, Math.floor(Number(value) || 0));
  }

  const parsedValue = Number(value);
  return Number.isFinite(parsedValue) && parsedValue > 0
    ? Math.round(parsedValue * 100) / 100
    : 0;
}

function normalizeServiceAssociatedStockEntry(entry = {}) {
  const stockId = optionalString(entry.stockId);

  if (!stockId) {
    return null;
  }

  const stockTypeSnapshot = normalizeStockType(entry.stockTypeSnapshot);
  const amountPerService = normalizeServiceAssociationAmount(entry.amountPerService, stockTypeSnapshot);

  if (amountPerService <= 0) {
    return null;
  }

  return {
    stockId,
    stockNameSnapshot: optionalString(entry.stockNameSnapshot) || "Insumo",
    stockTypeSnapshot,
    unitEquivalentSnapshot: isMeasuredStockType(stockTypeSnapshot)
      ? normalizePositiveNumber(entry.unitEquivalentSnapshot, 1)
      : 1,
    amountPerService
  };
}

function normalizeServiceAssociatedStock(entries = []) {
  if (!Array.isArray(entries)) {
    return [];
  }

  const normalizedEntries = [];
  const seenIds = new Set();

  entries.forEach((entry) => {
    const normalizedEntry = normalizeServiceAssociatedStockEntry(entry);

    if (!normalizedEntry || seenIds.has(normalizedEntry.stockId)) {
      return;
    }

    normalizedEntries.push(normalizedEntry);
    seenIds.add(normalizedEntry.stockId);
  });

  return normalizedEntries;
}

async function getTenantIds() {
  if (targetTenantId) {
    return [targetTenantId];
  }

  const snapshot = await db.collection("tenants").get();
  return snapshot.docs.map((documentSnapshot) => documentSnapshot.id);
}

async function auditTenant(tenantId) {
  const tenantRef = db.collection("tenants").doc(tenantId);
  const [stockSnapshot, servicesSnapshot] = await Promise.all([
    tenantRef.collection("stock").get(),
    tenantRef.collection("servicios").get()
  ]);

  const stockMap = new Map();
  const writer = db.bulkWriter();
  let legacyStockDetected = 0;
  let legacyStockFixed = 0;
  const brokenAssociations = [];
  const staleAssociations = [];

  stockSnapshot.forEach((documentSnapshot) => {
    const rawData = documentSnapshot.data() || {};
    const normalizedFields = buildStockInventoryFields(rawData);
    const needsMigration = stockItemNeedsInventoryMigration(rawData);
    const normalizedStock = {
      id: documentSnapshot.id,
      ...rawData,
      ...normalizedFields
    };

    stockMap.set(documentSnapshot.id, normalizedStock);

    if (needsMigration) {
      legacyStockDetected += 1;

      if (shouldFixLegacyStock) {
        legacyStockFixed += 1;
        writer.set(documentSnapshot.ref, {
          ...normalizedFields,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
      }
    }
  });

  servicesSnapshot.forEach((documentSnapshot) => {
    const serviceData = documentSnapshot.data() || {};
    const associatedStock = normalizeServiceAssociatedStock(serviceData.associatedStock || []);

    associatedStock.forEach((entry) => {
      const stockItem = stockMap.get(entry.stockId) || null;

      if (!stockItem) {
        brokenAssociations.push({
          serviceId: documentSnapshot.id,
          serviceName: optionalString(serviceData.name) || "Servicio",
          stockId: entry.stockId,
          stockNameSnapshot: entry.stockNameSnapshot
        });
        return;
      }

      const staleSnapshot = (
        normalizeStockType(stockItem.stockType) !== normalizeStockType(entry.stockTypeSnapshot)
        || getStockUnitEquivalent(stockItem) !== normalizePositiveNumber(entry.unitEquivalentSnapshot, 1)
      );

      if (staleSnapshot) {
        staleAssociations.push({
          serviceId: documentSnapshot.id,
          serviceName: optionalString(serviceData.name) || "Servicio",
          stockId: entry.stockId,
          stockNameSnapshot: entry.stockNameSnapshot,
          stockTypeSnapshot: entry.stockTypeSnapshot,
          liveStockType: stockItem.stockType,
          unitEquivalentSnapshot: entry.unitEquivalentSnapshot,
          liveUnitEquivalent: stockItem.unitEquivalent
        });
      }
    });
  });

  await writer.close();

  return {
    tenantId,
    stockCount: stockSnapshot.size,
    serviceCount: servicesSnapshot.size,
    legacyStockDetected,
    legacyStockFixed,
    brokenAssociations,
    staleAssociations
  };
}

function printTenantSummary(summary) {
  console.log(`\nTenant: ${summary.tenantId}`);
  console.log(`- stock: ${summary.stockCount}`);
  console.log(`- servicios: ${summary.serviceCount}`);
  console.log(`- stock legacy detectado: ${summary.legacyStockDetected}`);
  console.log(`- stock legacy corregido: ${summary.legacyStockFixed}`);
  console.log(`- asociaciones rotas: ${summary.brokenAssociations.length}`);
  console.log(`- snapshots desactualizados: ${summary.staleAssociations.length}`);

  summary.brokenAssociations.slice(0, 10).forEach((issue) => {
    console.log(`  * Rota -> servicio ${issue.serviceName} (${issue.serviceId}) / insumo ${issue.stockNameSnapshot} (${issue.stockId})`);
  });

  summary.staleAssociations.slice(0, 10).forEach((issue) => {
    console.log(`  * Desactualizada -> servicio ${issue.serviceName} (${issue.serviceId}) / insumo ${issue.stockNameSnapshot} (${issue.stockId})`);
  });
}

async function main() {
  const tenantIds = await getTenantIds();
  const summaries = [];

  for (const tenantId of tenantIds) {
    summaries.push(await auditTenant(tenantId));
  }

  console.log("Auditoria de integridad de stock y servicios completada.");
  console.log(`- proyecto: ${projectId}`);
  console.log(`- destino: ${isEmulator ? "emulador" : "proyecto real"}`);
  console.log(`- modo: ${shouldFixLegacyStock ? "corrigiendo stock legacy" : "solo lectura"}`);
  console.log(`- tenants auditados: ${tenantIds.join(", ") || "ninguno"}`);

  summaries.forEach(printTenantSummary);
}

main().catch((error) => {
  console.error("No se pudo completar la auditoria de integridad.");
  console.error(error);
  process.exit(1);
});
