/** Offline long-route benchmark world (perf only). Synthetic geography and vehicle: not a real car, road or station claim.
 *  Shape follows production on purpose: ~1 km DEM-like segments with rolling terrain, a tapering 800 V curve with many knots,
 *  multi-EVSE stations with different power/current limits, ~25 candidates on a 600+ km corridor and per-leg road calls. */
import type {RoadRoute,Coordinate,StationCandidateSet,WeatherQuery,WeatherForecast,ChargingStation} from '@chargeroad/shared';
import type {ProviderResponse} from '../../providers/provider-response';
import {chargingFixture} from '../../charging/__tests__/fixtures';
import {energyFixture} from '../../energy/__tests__/fixtures';
import {fixture,stationSet,source,forecast} from '../__tests__/fixtures';
import {EvPlanningService} from '../ev-planning.service';
import {ChargeStopOptimizer} from '../charge-stop-optimizer';
import {EnergyConsumptionEngine} from '../../energy/energy-engine';
import {ChargingCurveEngine} from '../../charging/charging-engine';
import {DEFAULT_OPTIMIZER_OPTIONS} from '../optimizer-policy';
import type {VehicleEnergyProfile} from '@chargeroad/shared';
import {validatedRoadResults} from '../../roads/road-service';
import {trustedWeatherForecasts} from '../../weather/trusted-weather';

export interface LongRouteOptions {kilometers:number;stations:number;evsesPerStation:number;startSoc:number;now?:number;}
export const LONG_ROUTE_DEFAULTS:LongRouteOptions={kilometers:620,stations:26,evsesPerStation:2,startSoc:80};
const KM_PER_DEGREE=111.195;

export function longRouteWorld(o:LongRouteOptions=LONG_ROUTE_DEFAULTS){
  const f=energyFixture(),charging=chargingFixture(),now=new Date(o.now??Date.now()).toISOString(),departure=new Date(Date.parse(now)+60000).toISOString();
  const request=f.request;request.requestId='33333333-3333-4333-8333-333333333333';
  request.departureAt=departure;request.startingChargeObservedAt=now;request.startingChargePercent=o.startSoc;
  request.initialBatteryTemperatureC={origin:'user_input',value:30,observedAt:now};request.stateOfHealthPercent={origin:'user_input',value:100,observedAt:now};
  request.constraints={minimumReserveChargePercent:10,targetArrivalChargePercent:20};request.policy.maxComputationMilliseconds=120000;
  request.policy.forecastMaxAgeSeconds=3600;
  const origin:Coordinate={latitude:36.5,longitude:32.8};request.origin=origin;
  request.destination={latitude:origin.latitude+o.kilometers/KM_PER_DEGREE,longitude:32.8};
  const vehicle:VehicleEnergyProfile=f.vehicle;vehicle.energyModel!.mode='reference_corrected';vehicle.capacity.referenceUsableBatteryKwh=77;
  vehicle.physics={curbMassKg:2000,dragAreaSquareMeters:.6,rollingResistanceCoefficient:.009,drivetrainEfficiency:.9,maxRegenerationKw:150};
  const ref0=vehicle.consumptionReferences[0];
  vehicle.consumptionReferences=[[80,15.5],[100,18.5],[120,22.5]].map(([speed,rate])=>({...structuredClone(ref0),id:'ref-'+speed,valueKwhPer100Km:rate,conditions:{...ref0.conditions,meanSpeedKph:speed}}));vehicle.chargingModel=charging.vehicle.chargingModel;
  vehicle.chargingModel!.terminalToStoredEfficiency=.97;vehicle.chargingModel!.auxiliaryPackKw=1.5;
  vehicle.chargingModel!.connectionModel={batteryKw:0,ambientRangeC:{min:-40,max:50},source:source('synthetic-connection')};
  vehicle.chargingModel!.temperatureEvolution={kind:'isothermal_conditioned',version:'synthetic-isothermal/1',temperatureC:30,
    ambientRangeC:{min:-40,max:50},source:source('synthetic-regulated-test')};
  vehicle.dcChargingPaths=[{...charging.vehicle.dcChargingPaths[0],inletVoltageRangeV:{min:450,max:850},maxInletPowerKw:240,maxInletCurrentA:500,conversionEfficiency:.96}];
  vehicle.dcChargingCurves=charging.vehicle.dcChargingCurves;
  // 800 V class acceptance curve: 21 knots, plateau then taper. Voltage rises with SOC (curve-voltage path).
  const power=[150,190,225,233,235,235,233,230,225,218,210,195,180,160,140,120,95,70,45,25,10];
  vehicle.dcChargingCurves[0].curve={representation:'power_by_soc',points:power.map((p,i)=>({socPercent:i*5,powerKw:p,voltageV:600+i*9.5,batteryTemperatureC:30}))};
  vehicle.dcChargingCurves[0].powerBoundary='vehicle_inlet';
  const positions:Record<string,number>={origin:0,destination:o.kilometers};const locations:Record<string,Coordinate>={origin:request.origin,destination:request.destination};
  const spacing=o.kilometers/(o.stations+1);
  for(let i=0;i<o.stations;i++){const id='s'+String(i).padStart(2,'0'),km=Math.round((spacing*(i+1)+((i*37)%11-5))*10)/10;
    positions[id]=km;locations[id]={latitude:origin.latitude+km/KM_PER_DEGREE,longitude:32.8};}
  const elevation=(km:number)=>400+250*Math.sin(km/17)+120*Math.sin(km/5.3)+60*Math.sin(km/1.9);
  const preparation=fixture().options;preparation.road.alternatives=1;preparation.maxWeatherQueries=30000;preparation.stationCorridorMeters=2000;
  const options={...DEFAULT_OPTIMIZER_OPTIONS,maxWeatherQueries:30000,corridorMeters:[2000]};
  const routeCache=new Map<string,RoadRoute>();
  function route(from:string,to:string):RoadRoute{
    const cached=routeCache.get(from+'>'+to);if(cached)return structuredClone(cached);
    const a=positions[from],b=positions[to],distance=Math.abs(b-a)*1000,count=Math.max(1,Math.ceil(distance/1000)),span=distance/count,sign=b>=a?1:-1;
    const segments=Array.from({length:count},(_,i)=>{
      const km=(t:number)=>a+sign*(i+t)*span/1000;
      const point=(t:number)=>({latitude:origin.latitude+km(t)/KM_PER_DEGREE,longitude:32.8});
      const profile=[0,.25,.5,.75,1].map(t=>({distanceFromStartMeters:t*span,elevationMeters:Math.round(elevation(km(t))*10)/10}));
      const gain=profile.slice(1).reduce((s,p,j)=>s+Math.max(0,p.elevationMeters-profile[j].elevationMeters),0);
      const loss=profile.slice(1).reduce((s,p,j)=>s+Math.max(0,profile[j].elevationMeters-p.elevationMeters),0);
      const speed=[110,120,100,90][Math.floor(km(0)/40)%4];
      return {...structuredClone(f.route.segments[0]),id:from+'-'+to+'-'+i,startDistanceMeters:i*span,endDistanceMeters:(i+1)*span,distanceMeters:span,
        drivingDurationSeconds:span/1000/speed*3600,expectedSpeedKph:speed,speedLimitKph:120,geometry:[point(0),point(1)],
        elevationProfile:profile,elevationGainMeters:gain,elevationLossMeters:loss,elevationQuality:'verified' as const};
    });
    const r:RoadRoute={id:from+'-'+to,distanceMeters:distance,drivingDurationSeconds:segments.reduce((s,x)=>s+x.drivingDurationSeconds,0),segments,segmentationPolicy:preparation.road.segmentationPolicy,
      source:source('synthetic-road'),metadata:{providerId:'synthetic-static',traffic:'none',departureUsedAt:departure,originTimeZone:'Europe/Istanbul',warnings:[],attributions:[],maneuvers:[],
        speedLimitKnownMeters:distance,speedLimitUnknownMeters:0,durationAllocation:'maneuver_weighted',usage:'development_pilot'}};
    routeCache.set(from+'>'+to,r);return structuredClone(r);
  }
  const candidates:StationCandidateSet=stationSet();candidates.metadata.search.emptyReason='none';candidates.metadata.search.corridorMeters=2000;
  const base=route('origin','destination');
  const kinds=[{kw:50,a:125},{kw:120,a:250},{kw:180,a:400},{kw:300,a:500}];
  candidates.candidates=Object.keys(positions).filter(id=>id!=='origin'&&id!=='destination').map((id,i)=>{
    const station:ChargingStation=structuredClone(charging.station);station.id=id;station.name='Synthetic '+id;station.location=locations[id];
    const template=station.evses[0];
    station.evses=Array.from({length:o.evsesPerStation},(_,e)=>{const k=kinds[(i+e*3)%kinds.length],ev=structuredClone(template);ev.id='evse-'+e;
      const dc=ev.connectors[0] as Extract<typeof ev.connectors[number],{powerType:'dc'}>;
      dc.id='c'+e;dc.maxPowerKw=k.kw;dc.maxCurrentA=k.a;dc.outputVoltageRangeV={min:150,max:920};return ev;});
    const seg=Math.min(base.segments.length-1,Math.floor(positions[id]));
    return {station,lifecycle:'operating' as const,connectorClaims:[],warnings:[],routeMatches:[{routeId:'origin-destination',segmentId:'origin-destination-'+seg,distanceMeters:120,
      segmentProgress:Math.min(1,Math.max(0,positions[id]-seg))}]};});
  const vehicles={resolveId:async(id:string)=>id,profile:async()=>({data:vehicle,source:source('synthetic-profile')})};
  let roadCalls=0,weatherQueries=0;
  const roads={routes:async(r:{origin:Coordinate;destination:Coordinate})=>{roadCalls++;
    const key=(p:Coordinate)=>Object.keys(locations).find(k=>Math.abs(locations[k].latitude-p.latitude)<1e-8&&Math.abs(locations[k].longitude-p.longitude)<1e-8)!;
    // Production providers mark validated output (RoadService / WeatherService); the fake does the same so the
    // benchmark measures planning work, not a schema re-parse that production skips.
    const data={schemaVersion:'1.0.0' as const,routes:[route(key(r.origin),key(r.destination))]};validatedRoadResults.add(data);
    return {data,source:source('synthetic-road')};}};
  const stations={findAlongRoutes:async()=>({data:structuredClone(candidates),source:source('synthetic-stations')})};
  const weather={forecast:async(queries:WeatherQuery[]):Promise<ProviderResponse<WeatherForecast[]>>=>{weatherQueries+=queries.length;
    const data=queries.map(q=>({...forecast(q),temperatureCelsius:14+Math.round(6*Math.sin(q.location.latitude*40)*10)/10,windSpeedKph:12,windFromDegrees:200,
      forecastIssuedAt:new Date(Date.parse(now)-60000).toISOString(),fetchedAt:now}));trustedWeatherForecasts.add(data);
    return {data,source:source('synthetic-weather')};}};
  const service=new EvPlanningService(vehicles as never,roads as never,stations as never,weather as never,new EnergyConsumptionEngine(),new ChargingCurveEngine(),new ChargeStopOptimizer());
  return {request,vehicle,preparation,options,candidates,service,counters:()=>({roadCalls,weatherQueries})};
}
