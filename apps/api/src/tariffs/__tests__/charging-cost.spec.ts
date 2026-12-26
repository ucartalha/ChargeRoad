import type { ChargingStation, ChargingTariffTable, RoutePlan } from '@chargeroad/shared';
import { chargingTariffTableSchema } from '@chargeroad/shared';
import { estimateChargingCost, loadTariffTable, matchOperator, indexTariffTable } from '../charging-cost';

const source = { sourceId: 'epdk-stations', recordId: 'x', version: null, url: null, retrievedAt: '2026-11-10T20:02:47Z', publishedAt: null, license: null };
const connector = (id: string, powerType: 'ac' | 'dc') => powerType === 'dc'
  ? { id, powerType, standard: 'ccs2', maxPowerKw: 180, maxCurrentA: null, outputVoltageRangeV: null, powerEnvelope: [], source }
  : { id, powerType, standard: 'type2', maxPowerKw: 22, phases: 3, voltageV: null, maxCurrentA: null, source };
const station = (id: string, operatorId: string | null, powerType: 'ac' | 'dc' = 'dc') => ({
  id, name: id, location: { latitude: 40, longitude: 30 }, operatorId,
  evses: [{ id: id + ':evse', availability: { reportedStatus: 'unknown', sourceObservedAt: null, receivedAt: '2026-12-26T00:00:00Z', source },
    sharedPowerPoolId: null, connectors: [connector(id + ':c', powerType)] }],
  sharedPowerPools: [], access: { publicAccess: true, membershipRequired: null, openingHours: null }, source,
}) as unknown as ChargingStation;
const stop = (stationId: string, kwh: number) => ({ id: 'stop:' + stationId, stationId, evseId: stationId + ':evse', connectorId: stationId + ':c',
  energyDeliveredAtInletKwh: kwh }) as unknown as RoutePlan['chargingStops'][number];
const plan = (...stops: RoutePlan['chargingStops']) => ({ createdAt: '2026-12-26T20:00:00Z', chargingStops: stops });

describe('charging tariff table', () => {
  const table = loadTariffTable();
  it('validates and keeps every published price tied to a dated read of the operator page', () => {
    expect(chargingTariffTableSchema.safeParse(table).success).toBe(true);
    for (const o of table.operators) {
      if (o.price.status !== 'published') { expect(o.price.ac).toBeNull(); expect(o.price.dc).toBeNull(); continue; }
      expect(o.price.source.readAt).not.toBeNull();
      expect(new URL(o.price.source.url).protocol).toBe('https:');
    }
  });
  it('refuses rates on an unverified operator and one key mapped to two operators', () => {
    const bad = structuredClone(table) as ChargingTariffTable;
    const zes = bad.operators.find((o) => o.id === 'zes')!;
    zes.price.dc = { minPerKwh: 12, maxPerKwh: 12 };
    expect(chargingTariffTableSchema.safeParse(bad).success).toBe(false);
    const dup = structuredClone(table) as ChargingTariffTable;
    dup.operators.find((o) => o.id === 'voltrun')!.match.epdkLicenseNumbers.push({ value: 'ŞH/11009-3/00007', evidence: 'test' });
    expect(chargingTariffTableSchema.safeParse(dup).success).toBe(false);
  });
  it('matches EPDK licence numbers and OCM operator ids, and nothing else', () => {
    const index = indexTariffTable(table);
    expect(matchOperator(index, 'ŞH/11009-3/00007')?.operator.id).toBe('trugo');
    expect(matchOperator(index, 'ocm:operator:3323')?.operator.id).toBe('zes');
    expect(matchOperator(index, 'ŞH/99999-9/99999')).toBeNull();
    expect(matchOperator(index, null)).toBeNull();
  });
});

describe('charging cost estimate', () => {
  const table = loadTariffTable();
  it('prices a Trugo DC stop by inlet energy and the published range', () => {
    const estimate = estimateChargingCost(plan(stop('trugo-1', 30)), [station('trugo-1', 'ŞH/11009-3/00007')], table);
    expect(estimate.stops[0]).toMatchObject({ status: 'estimated', powerType: 'dc', operator: { id: 'trugo', matchedBy: 'epdk_license' },
      pricePerKwh: { min: 12, max: 14.98 }, cost: { min: 360, max: 449.4 } });
    expect(estimate.total).toEqual({ min: 360, max: 449.4 });
    expect(estimate.tariffTableVersion).toBe(table.version);
    expect(estimate.evaluatedAt).toBe('2026-12-26T20:00:00Z');
  });
  it('never counts an unknown operator or an unverified price as zero', () => {
    const estimate = estimateChargingCost(plan(stop('trugo-1', 10), stop('zes-1', 20), stop('other-1', 5)),
      [station('trugo-1', 'ŞH/11009-3/00007'), station('zes-1', 'ocm:operator:3323'), station('other-1', 'ŞH/00000-0/00000')], table);
    expect(estimate.stops.map((s) => s.status)).toEqual(['estimated', 'price_unverified', 'operator_unknown']);
    expect(estimate.total).toBeNull();
    expect(estimate.estimatedStopCount).toBe(1);
    expect(estimate.estimatedStopsSubtotal).toEqual({ min: 120, max: 149.8 });
    expect(estimate.stops[1].cost).toBeNull();
  });
  it('uses the AC rate for an AC connector and reports an unmatched connector as unknown power type', () => {
    const ac = estimateChargingCost(plan(stop('trugo-ac', 10)), [station('trugo-ac', 'ŞH/11009-3/00007', 'ac')], table);
    expect(ac.stops[0]).toMatchObject({ powerType: 'ac', cost: { min: 99.5, max: 99.5 } });
    const missing = estimateChargingCost(plan({ ...stop('trugo-1', 10), connectorId: 'elsewhere' }), [station('trugo-1', 'ŞH/11009-3/00007')], table);
    expect(missing.stops[0].status).toBe('power_type_unknown');
    expect(missing.total).toBeNull();
  });
  it('gives a zero total for a plan without charging stops', () => {
    expect(estimateChargingCost(plan(), [], table)).toMatchObject({ total: { min: 0, max: 0 }, estimatedStopsSubtotal: null, estimatedStopCount: 0 });
  });
  it('reads the plan without changing it', () => {
    const input = plan(stop('trugo-1', 33.3333)), stations = [station('trugo-1', 'ŞH/11009-3/00007')];
    const before = JSON.stringify([input, stations]);
    estimateChargingCost(input, stations, table);
    expect(JSON.stringify([input, stations])).toBe(before);
  });
});
