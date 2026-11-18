/**
 * Weight-based shipping estimates, like Shopee's: the order's chargeable weight (actual or volumetric, whichever is
 * greater when the courier uses volumetric weight) is priced with the courier's rate for the delivery zone, plus a
 * surcharge for remote areas. Goldcomm books the courier by hand, so the result is always an estimate.
 *
 * Self-contained on purpose: this file is an exact copy of src/app/core/shipping/shipping-calc.ts (createOrderCheckout charges with it),
 * so change both together.
 */

export type ShippingZone = 'metro-manila' | 'luzon' | 'visayas' | 'mindanao';
export const SHIPPING_ZONES: readonly ShippingZone[] = [
  'metro-manila',
  'luzon',
  'visayas',
  'mindanao',
];

/** `baseFee` covers up to `includedKg`; every started `stepKg` above that adds `stepFee`. */
export interface ZoneRate {
  baseFee: number;
  includedKg: number;
  stepKg: number;
  stepFee: number;
}

/** A document of the Firestore `couriers` collection (id = `lbc`, `flash`, `gogo`, …). */
export interface CourierRates {
  id: string;
  name: string;
  isActive: boolean;
  sortOrder: number;
  rates: Record<ShippingZone, ZoneRate>;
  /** Added for addresses on the remote / special areas list. */
  remoteSurcharge: number;
  /** Volumetric weight = length × width × height (cm) ÷ this; 0 = the courier charges actual weight only. */
  volumetricDivisor: number;
}

/** `shippingConfig/settings`. */
export interface ShippingSettings {
  /** Used per unit for products whose weight hasn't been entered yet. */
  defaultWeightKg: number;
  /** Added once per order for the box and padding. */
  packagingWeightKg: number;
  /** Province or city/municipality names (as in the address form) that count as remote / special areas. */
  remoteAreas: string[];
}

/** One cart line, with the product's shipping details (null = not entered yet). */
export interface ShippingLine {
  qty: number;
  weightKg: number | null;
  lengthCm: number | null;
  widthCm: number | null;
  heightCm: number | null;
}

/** What an order was quoted at checkout, kept on the order so later rate changes never alter it. */
export interface ShippingEstimate {
  courierId: string;
  courierName: string;
  zone: ShippingZone;
  remote: boolean;
  actualWeightKg: number;
  volumetricWeightKg: number;
  chargeableWeightKg: number;
  /** Units priced with `defaultWeightKg` because their product has no weight yet. */
  defaultWeightUnits: number;
  fee: number;
  rate: ZoneRate & {
    remoteSurcharge: number;
    volumetricDivisor: number;
    packagingWeightKg: number;
    defaultWeightKg: number;
  };
}

export const MAX_WEIGHT_KG = 1000;
export const MAX_DIMENSION_CM = 1000;
export const MAX_SHIPPING_FEE = 100000;

export const DEFAULT_SHIPPING_SETTINGS: ShippingSettings = {
  defaultWeightKg: 0.25,
  packagingWeightKg: 0,
  remoteAreas: [],
};

const SAMPLE_RATE: ZoneRate = { baseFee: 40, includedKg: 1, stepKg: 1, stepFee: 20 };

/**
 * Sample rates (₱40 up to 1 kg, then +₱20 per started kg), NOT the couriers' official prices. Used until the
 * `couriers` collection has documents; admins and staff replace them on the Shipping page.
 */
export const SAMPLE_COURIERS: readonly CourierRates[] = [
  ['lbc', 'LBC Express'],
  ['flash', 'Flash Express'],
  ['gogo', 'GoGo Xpress'],
].map(([id, name], i) => ({
  id,
  name,
  isActive: true,
  sortOrder: i,
  rates: {
    'metro-manila': { ...SAMPLE_RATE },
    luzon: { ...SAMPLE_RATE },
    visayas: { ...SAMPLE_RATE },
    mindanao: { ...SAMPLE_RATE },
  },
  remoteSurcharge: 0,
  volumetricDivisor: 0,
}));

/** Kilograms to grams precision, so 0.1 + 0.2 doesn't land in the next bracket. */
function kg(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** The fee for a chargeable weight under one zone rate. */
export function feeForWeight(rate: ZoneRate, weightKg: number): number {
  const weight = kg(weightKg);
  if (weight <= rate.includedKg || rate.stepKg <= 0) return rate.baseFee;
  const steps = Math.ceil(kg((weight - rate.includedKg) / rate.stepKg));
  return rate.baseFee + steps * rate.stepFee;
}

/** Lower-case, no accents, single spaces, no "City of" / "Province of": how places are compared. */
export function normalizeArea(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(city|province) of\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when the address's province or city is on the remote / special areas list. */
export function isRemoteArea(
  address: { province: string; city: string },
  remoteAreas: readonly string[],
): boolean {
  const places = new Set(remoteAreas.map(normalizeArea).filter(Boolean));
  return [address.province, address.city].some((place) => places.has(normalizeArea(place)));
}

/** The estimate for one courier. Lines with no weight use `defaultWeightKg` per unit (counted, never hidden). */
export function estimateShipping(
  lines: readonly ShippingLine[],
  zone: ShippingZone,
  remote: boolean,
  courier: CourierRates,
  settings: ShippingSettings,
): ShippingEstimate {
  let actual = settings.packagingWeightKg;
  let volumetric = 0;
  let defaultWeightUnits = 0;
  for (const line of lines) {
    if (line.weightKg === null) defaultWeightUnits += line.qty;
    actual += (line.weightKg ?? settings.defaultWeightKg) * line.qty;
    if (courier.volumetricDivisor > 0 && line.lengthCm && line.widthCm && line.heightCm) {
      volumetric +=
        ((line.lengthCm * line.widthCm * line.heightCm) / courier.volumetricDivisor) * line.qty;
    }
  }
  const chargeable = kg(Math.max(actual, volumetric));
  const rate = courier.rates[zone];
  return {
    courierId: courier.id,
    courierName: courier.name,
    zone,
    remote,
    actualWeightKg: kg(actual),
    volumetricWeightKg: kg(volumetric),
    chargeableWeightKg: chargeable,
    defaultWeightUnits,
    fee: feeForWeight(rate, chargeable) + (remote ? courier.remoteSurcharge : 0),
    rate: {
      ...rate,
      remoteSurcharge: courier.remoteSurcharge,
      volumetricDivisor: courier.volumetricDivisor,
      packagingWeightKg: settings.packagingWeightKg,
      defaultWeightKg: settings.defaultWeightKg,
    },
  };
}

/** The couriers customers can pick, in display order; the built-in samples while none are saved. */
export function availableCouriers(saved: readonly CourierRates[]): CourierRates[] {
  const list = saved.length ? saved : SAMPLE_COURIERS;
  return list.filter((c) => c.isActive).sort((a, b) => a.sortOrder - b.sortOrder);
}

function finite(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** A `couriers/{id}` document, tolerant of missing or malformed fields. */
export function toCourierRates(id: string, data: Record<string, unknown>): CourierRates {
  const rates = (data['rates'] ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const zoneRate = (zone: ShippingZone): ZoneRate => {
    const r = rates[zone] ?? {};
    return {
      baseFee: finite(r['baseFee'], SAMPLE_RATE.baseFee),
      includedKg: finite(r['includedKg'], SAMPLE_RATE.includedKg),
      stepKg: finite(r['stepKg'], SAMPLE_RATE.stepKg),
      stepFee: finite(r['stepFee'], SAMPLE_RATE.stepFee),
    };
  };
  return {
    id,
    name: String(data['name'] ?? id),
    isActive: data['isActive'] === true,
    sortOrder: finite(data['sortOrder'], 0),
    rates: {
      'metro-manila': zoneRate('metro-manila'),
      luzon: zoneRate('luzon'),
      visayas: zoneRate('visayas'),
      mindanao: zoneRate('mindanao'),
    },
    remoteSurcharge: finite(data['remoteSurcharge'], 0),
    volumetricDivisor: finite(data['volumetricDivisor'], 0),
  };
}

/** `shippingConfig/settings`, or the defaults while it doesn't exist. */
export function toShippingSettings(data: Record<string, unknown> | undefined): ShippingSettings {
  if (!data) return { ...DEFAULT_SHIPPING_SETTINGS, remoteAreas: [] };
  return {
    defaultWeightKg: finite(data['defaultWeightKg'], DEFAULT_SHIPPING_SETTINGS.defaultWeightKg),
    packagingWeightKg: finite(data['packagingWeightKg'], 0),
    remoteAreas: Array.isArray(data['remoteAreas']) ? data['remoteAreas'].map(String) : [],
  };
}

/** A product's stored shipping weight / dimension, or null when it isn't set (or isn't a positive number). */
export function toMeasure(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}
