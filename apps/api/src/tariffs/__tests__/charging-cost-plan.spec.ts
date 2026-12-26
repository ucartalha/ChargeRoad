import {createHash} from 'node:crypto';
import {planningApiResponseSchema,planningMobileResponseSchema,toMobilePlanningResponse} from '@chargeroad/shared';
import {optimizerWorld} from '../../planning/__tests__/optimizer.fixtures';
import {estimateChargingCost,loadTariffTable} from '../charging-cost';

// charging-cost/1.0.0 (2026-12-26): the estimate is computed from a real optimizer plan and sits beside it in the HTTP
// response. The plan must be byte-identical with and without the estimate, and both response views must accept it.
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v,(k,x)=>k==='elapsedMilliseconds'?undefined:x)).digest('hex');
const metadata={apiVersion:'planning-http/1.0.0',policyId:'p',policyVersion:'1',access:'stateless_guest',historyStored:false,
  algorithms:{optimizer:'o',energy:'e',charging:'c'},models:{energy:null,charging:null}} as const;

describe('Charging cost beside a real optimizer plan',()=>{
  it('keeps the planning result identical and adds a schema-valid estimate to the full and mobile responses',async()=>{
    const baseline=optimizerWorld(),before=await baseline.service.plan(baseline.request,baseline.preparation,baseline.options);
    const w=optimizerWorld();w.candidates.candidates.forEach(c=>{c.station.operatorId='ŞH/11009-3/00007';});
    const outcome=await w.service.plan(w.request,w.preparation,w.options);
    expect(outcome.result.status).toBe('planned');if(outcome.result.status!=='planned'||!outcome.validationInput)return;
    const resultHash=hash(outcome.result);
    const cost=estimateChargingCost(outcome.result.plan,outcome.validationInput.stations,loadTariffTable());
    expect(hash(outcome.result)).toBe(resultHash);
    // The operator id is plan input only: the optimizer's stops, energy and durations do not depend on it.
    // (The fixture clock is live, so ids and timestamps differ between the two runs; compare the planning decisions.)
    const decisions=(r:typeof before.result)=>r.status==='planned'?{stops:r.plan.chargingStops.map(s=>[s.stationId,s.evseId,s.connectorId,s.arrivalChargePercent,s.targetChargePercent,
      s.energyDeliveredAtInletKwh,s.chargingDurationSeconds]),arrival:r.plan.estimatedArrivalChargePercent,duration:r.plan.duration}:null;
    expect(decisions(outcome.result)).toEqual(decisions(before.result));
    expect(cost.stops).toHaveLength(outcome.result.plan.chargingStops.length);
    expect(cost.stops.length).toBeGreaterThan(0);
    for(const [i,s] of cost.stops.entries()){
      const stop=outcome.result.plan.chargingStops[i];
      expect(s).toMatchObject({stopId:stop.id,status:'estimated',powerType:'dc',billedEnergyKwh:stop.energyDeliveredAtInletKwh,operator:{id:'trugo'}});
      expect(s.cost!.min).toBeCloseTo(stop.energyDeliveredAtInletKwh*12,2);expect(s.cost!.max).toBeCloseTo(stop.energyDeliveredAtInletKwh*14.98,2);
    }
    expect(cost.total).toEqual(cost.estimatedStopsSubtotal);
    const response={schemaVersion:'1.0.0',requestId:outcome.result.plan.requestId,status:'planned',plan:outcome.result.plan,metadata,chargingCost:cost};
    const full=planningApiResponseSchema.parse(response);expect(full.status==='planned'&&full.chargingCost).toEqual(cost);
    const mobile=planningMobileResponseSchema.parse(toMobilePlanningResponse(full));expect(mobile.status==='planned'&&mobile.chargingCost).toEqual(cost);
    // Old responses without the field stay valid.
    const {chargingCost:_omit,...withoutCost}=response;expect(planningApiResponseSchema.safeParse(withoutCost).success).toBe(true);
  });
});
