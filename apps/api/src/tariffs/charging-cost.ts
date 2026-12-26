import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chargingCostEstimateSchema, chargingTariffTableSchema } from '@chargeroad/shared';
import type { ChargingCostEstimate, ChargingStation, ChargingTariffTable, OperatorTariff, RoutePlan, StopChargingCost } from '@chargeroad/shared';

/**
 * charging-cost/1.0.0 (2026-12-26): estimates what each planned charging stop costs from the operator's published
 * ad hoc price per kWh (data/charging-tariffs). It reads a finished plan and never changes it: route, stops, energy
 * and durations stay exactly as the optimizer produced them.
 *
 * Rules:
 * - Billed energy is the energy delivered at the inlet (energyDeliveredAtInletKwh), not the energy stored in the battery.
 * - A price range (operators that vary by location or time of day) gives a cost range; a single price gives min = max.
 * - An unknown operator, an unverified price or an unknown AC/DC type is reported per stop and is never counted as zero:
 *   the plan total stays null unless every stop is estimated.
 * - Occupancy fees, campaigns, memberships and time-of-day discounts are not applied.
 */
export const CHARGING_COST_VERSION = 'charging-cost/1.0.0';
export const DEFAULT_TARIFF_FILE = resolve(__dirname, '../../../../data/charging-tariffs/tr-operator-tariffs.json');

export function loadTariffTable(file = process.env.CHARGING_TARIFFS_FILE || DEFAULT_TARIFF_FILE): ChargingTariffTable {
  return chargingTariffTableSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
}

let cached: ChargingTariffTable | null | undefined;
/** Loaded once per process. A missing or invalid table disables cost estimates; it never fails planning. */
export function defaultTariffTable(): ChargingTariffTable | null {
  if (cached === undefined) {
    try { cached = loadTariffTable(); } catch { cached = null; }
  }
  return cached;
}

export type TariffIndex = { table: ChargingTariffTable; byEpdkLicense: Map<string, OperatorTariff>; byOcmOperator: Map<string, OperatorTariff> };
const indexes = new WeakMap<ChargingTariffTable, TariffIndex>();
export function indexTariffTable(table: ChargingTariffTable): TariffIndex {
  let index = indexes.get(table);
  if (!index) {
    index = { table, byEpdkLicense: new Map(), byOcmOperator: new Map() };
    for (const operator of table.operators) {
      for (const m of operator.match.epdkLicenseNumbers) index.byEpdkLicense.set(m.value, operator);
      for (const m of operator.match.ocmOperatorIds) index.byOcmOperator.set(m.value, operator);
    }
    indexes.set(table, index);
  }
  return index;
}

export function matchOperator(index: TariffIndex, operatorId: string | null): { operator: OperatorTariff; matchedBy: 'epdk_license' | 'ocm_operator' } | null {
  if (!operatorId) return null;
  const ocm = /^ocm:operator:(.+)$/.exec(operatorId);
  if (ocm) {
    const operator = index.byOcmOperator.get(ocm[1]);
    return operator ? { operator, matchedBy: 'ocm_operator' } : null;
  }
  const operator = index.byEpdkLicense.get(operatorId.trim());
  return operator ? { operator, matchedBy: 'epdk_license' } : null;
}

const kurus = (value: number) => Math.round(value * 100);
const lira = (value: number) => value / 100;

export function estimateChargingCost(plan: Pick<RoutePlan, 'chargingStops' | 'createdAt'>, stations: readonly ChargingStation[],
  table: ChargingTariffTable): ChargingCostEstimate {
  const index = indexTariffTable(table);
  const byId = new Map(stations.map((s) => [s.id, s]));
  const stops: StopChargingCost[] = plan.chargingStops.map((stop) => {
    const station = byId.get(stop.stationId);
    const connector = station?.evses.find((e) => e.id === stop.evseId)?.connectors.find((c) => c.id === stop.connectorId);
    const powerType: 'ac' | 'dc' | 'unknown' = connector?.powerType ?? 'unknown';
    const match = matchOperator(index, station?.operatorId ?? null);
    const base = {
      stopId: stop.id, stationId: stop.stationId, powerType, billedEnergyKwh: stop.energyDeliveredAtInletKwh,
      operator: match ? { id: match.operator.id, name: match.operator.name, matchedBy: match.matchedBy } : null,
    };
    if (!match) return { ...base, status: 'operator_unknown', pricePerKwh: null, cost: null, vatIncluded: null, priceSource: null };
    const price = match.operator.price;
    const priceSource = { url: price.source.url, readAt: price.source.readAt, validFrom: price.validFrom };
    if (powerType === 'unknown') return { ...base, status: 'power_type_unknown', pricePerKwh: null, cost: null, vatIncluded: price.vatIncluded, priceSource };
    const rate = price.status === 'published' ? price[powerType] : null;
    if (!rate) return { ...base, status: 'price_unverified', pricePerKwh: null, cost: null, vatIncluded: price.vatIncluded, priceSource };
    return { ...base, status: 'estimated', pricePerKwh: { min: rate.minPerKwh, max: rate.maxPerKwh },
      cost: { min: lira(kurus(stop.energyDeliveredAtInletKwh * rate.minPerKwh)), max: lira(kurus(stop.energyDeliveredAtInletKwh * rate.maxPerKwh)) },
      vatIncluded: price.vatIncluded, priceSource };
  });
  const estimated = stops.filter((s) => s.status === 'estimated');
  const sum = estimated.length ? {
    min: lira(estimated.reduce((n, s) => n + kurus(s.cost!.min), 0)),
    max: lira(estimated.reduce((n, s) => n + kurus(s.cost!.max), 0)),
  } : null;
  return chargingCostEstimateSchema.parse({
    schemaVersion: CHARGING_COST_VERSION, basis: 'published_ad_hoc_energy_price', currency: table.currency,
    tariffTableVersion: table.version, tariffCollectedAt: table.collectedAt, evaluatedAt: plan.createdAt, stops,
    total: estimated.length === stops.length ? (sum ?? { min: 0, max: 0 }) : null,
    estimatedStopsSubtotal: sum, estimatedStopCount: estimated.length,
    excluded: ['occupancy_fees', 'campaigns_and_memberships', 'time_of_day_discounts', 'energy_already_in_battery'],
  });
}
