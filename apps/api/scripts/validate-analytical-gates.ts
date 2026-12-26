/** Offline accuracy gate: analytical charging/energy cases (same thresholds as validate-charging / validate-energy, no DB)
 *  plus a digest of every result, to compare a branch with main: identical digest = identical engine output. */
import {ChargingCurveEngine} from '../src/charging/charging-engine';
import {analyticalChargingCases} from '../src/charging/validation/charging-cases';
import {EnergyConsumptionEngine} from '../src/energy/energy-engine';
import {analyticalEnergyCases} from '../src/energy/validation/energy-cases';
import {createHash} from 'node:crypto';
async function main(){
  const c=new ChargingCurveEngine(),cs:unknown[]=[];let maxErr=0;
  for(const item of analyticalChargingCases()){const r=await c.evaluate(item.input),e=r.chargingSeconds===null?Infinity:Math.abs(r.chargingSeconds-item.expectedSeconds);
    if(r.status!=='estimated'||e>.001)throw new Error('charging mismatch '+item.id);maxErr=Math.max(maxErr,e);cs.push(r);}
  const e=new EnergyConsumptionEngine(),es:unknown[]=[];
  for(const item of analyticalEnergyCases()){
    const r=await e.evaluate(item.input,AbortSignal.timeout(30000));
    if(r.status!==item.expectedStatus||Math.abs(r.netBatteryEnergyKwh-item.expectedNetKwh)>1e-8)throw new Error('energy mismatch '+item.id);es.push(r);}
  const h=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0,16);
  console.log(JSON.stringify({chargingCases:cs.length,chargingMaxErrorSeconds:maxErr,chargingDigest:h(cs),energyCases:es.length,energyDigest:h(es)}));
}
main().catch(e=>{console.error(e);process.exit(1);});
