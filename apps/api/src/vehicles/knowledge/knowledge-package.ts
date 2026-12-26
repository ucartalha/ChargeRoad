import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { knowledgePackageSchema } from '@chargeroad/shared';
import type { KnowledgePackage, KnowledgeRecord } from '@chargeroad/shared';

export function parseKnowledgePackage(bytes: Buffer) {
  if (bytes.length > 16*1024*1024) throw new Error('Knowledge package exceeds 16 MiB');
  const data = knowledgePackageSchema.parse(JSON.parse(bytes.toString('utf8')));
  if (data.source.key === 'open-ev-data') throw new Error('Supplemental packages cannot impersonate the legacy source');
  for (const record of data.records) validateProfiles(record);
  return { data, checksum: createHash('sha256').update(bytes).digest('hex') };
}
export function validateProfiles(r:KnowledgeRecord) {
  for (const e of [...r.consumption.map(c=>c.reference), ...r.charging.map(c=>c.curve)]) {
    if (e.vehicleVariantId!==r.externalId) throw new Error('Reference vehicle differs from source record');
  }
  for (const entry of r.profiles) {
    const p = entry.profile;
    if (p.vehicleVariantId!==r.externalId || (!p.consumptionReferences.length&&p.energyModel?.mode!=='physics'&&!p.chargingModel))
      throw new Error('Published profile needs the same vehicle and consumption evidence');
    if(p.energyModel?.mode==='physics'&&[p.physics.curbMassKg,p.physics.dragAreaSquareMeters,p.physics.rollingResistanceCoefficient,p.physics.drivetrainEfficiency].some(v=>v===null))
      throw new Error('A physical profile requires complete road-load parameters');
    if(p.energyModel?.quality==='engineering_estimate'&&(entry.policy==='verified_only'||entry.evidence.quality!=='engineering_estimate'))
      throw new Error('Estimated energy calibration cannot be published as verified');
    if(p.chargingModel?.quality==='engineering_estimate'&&(entry.policy==='verified_only'||entry.evidence.quality!=='engineering_estimate'))
      throw new Error('Estimated charging calibration cannot be published as verified');
    if(p.chargingModel&&[p.chargingModel.source,...(p.chargingModel.connectionModel?[p.chargingModel.connectionModel.source]:[]),
      ...(p.chargingModel.temperatureEvolution?[p.chargingModel.temperatureEvolution.source]:[]),
      ...p.dcChargingPaths.map(p=>p.source),...p.dcChargingPaths.flatMap(p=>p.inletVoltageBySoc?[p.inletVoltageBySoc.source]:[])].some(s=>!s.license))
      throw new Error('Charging calibration and path sources require recorded usage terms');
    const used = [entry.evidence];
    const capacity = r.facts.find(f=>f.field==='usableBatteryKwh' && f.value===p.capacity.referenceUsableBatteryKwh &&
      isDeepStrictEqual(f.evidence.source,p.capacity.source));
    if (!capacity) throw new Error('Profile lacks usable-capacity evidence');
    used.push(capacity.evidence);
    for (const ref of p.consumptionReferences) {
      const e = r.consumption.find(e=>isDeepStrictEqual(e.reference,ref));
      if (!e || !(ref.energyBoundary==='battery_dc'||ref.energyBoundary==='ac_grid'&&ref.batteryDcConversion?.source.license))
        throw new Error('Profile lacks battery-DC consumption evidence or licensed AC-to-DC conversion');
      used.push(e.evidence);
    }
    for (const curve of p.dcChargingCurves) {
      const e = r.charging.find(e=>isDeepStrictEqual(e.curve,curve));
      if (!e) throw new Error('Profile lacks charging evidence');
      used.push(e.evidence);
    }
    if (used.some(e=>['quarantined','source_reported'].includes(e.quality))) throw new Error('Unreviewed evidence cannot be published');
    if (used.some(e=>!e.source.license || e.derivation?.inputReferences.some(input=>!input.license)))
      throw new Error('Published evidence and derivation inputs require recorded usage terms');
    if (used.some(e=>e.quality==='engineering_estimate') && entry.evidence.quality!=='engineering_estimate')
      throw new Error('A profile using estimates must itself be labeled an engineering estimate');
    if (entry.policy==='verified_only' && used.some(e=>e.quality!=='verified')) throw new Error('Verified-only policy rejects estimates');
  }
}
export function recordSummary(record:KnowledgeRecord) {
  return { externalId:record.externalId, missing:record.missing,
    facts:record.facts.length, consumption:record.consumption.length, observations:record.observations.length,charging:record.charging.length,
    publishedPolicies:record.profiles.map(p=>p.policy),
    quarantined:[...record.facts.map(f=>({id:f.id,evidence:f.evidence})),
      ...record.consumption.map(c=>({id:c.reference.id,evidence:c.evidence})),
      ...record.charging.map(c=>({id:c.curve.id,evidence:c.evidence}))]
      .filter(e=>e.evidence.quality==='quarantined').map(e=>({id:e.id,reason:e.evidence.verificationNote})) };
}
export type ParsedKnowledgePackage = { data:KnowledgePackage; checksum:string };

export function canonicalJson(value:unknown):string {
  if (Array.isArray(value)) return '['+value.map(canonicalJson).join(',')+']';
  if (value!==null && typeof value==='object') return '{'+Object.keys(value).sort()
    .map(key=>JSON.stringify(key)+':'+canonicalJson((value as Record<string,unknown>)[key])).join(',')+'}';
  return JSON.stringify(value);
}

/**
 * Equivalent to sha256(canonicalJson(value)) without materialising the canonical string.
 * Tokens are emitted whole (never split inside a JSON string), so the UTF-8 byte stream is identical.
 * Mirrors canonicalJson's join/concatenation semantics: an unencodable array item becomes '',
 * an unencodable object property value becomes the literal text 'undefined'.
 */
export function canonicalJsonSha256(value:unknown):string {
  const hash=createHash('sha256');let buffer='';
  const out=(text:string)=>{buffer+=text;if(buffer.length>=65536){hash.update(buffer);buffer='';}};
  const write=(item:unknown):void=>{
    if (Array.isArray(item)) {
      out('[');
      for (let i=0;i<item.length;i++) {
        if (i) out(',');
        if (!(i in item)) continue;
        const child=item[i];
        if (child!==null&&typeof child==='object') write(child); else out(canonicalScalar(child)??'');
      }
      out(']');return;
    }
    if (item!==null&&typeof item==='object') {
      const keys=Object.keys(item).sort();out('{');
      for (let i=0;i<keys.length;i++) {
        if (i) out(',');
        out(canonicalKeyPrefix(keys[i]));
        const child=(item as Record<string,unknown>)[keys[i]];
        if (child!==null&&typeof child==='object') write(child); else out(String(canonicalScalar(child)));
      }
      out('}');return;
    }
    const text=canonicalScalar(item);
    if (text===undefined) throw new TypeError('Value has no canonical JSON representation');
    out(text);
  };
  write(value);hash.update(buffer);return hash.digest('hex');
}
/** JSON.stringify for a non-object value. Finite numbers: String() and JSON.stringify both use Number::toString, so the
 *  text is identical (-0 -> "0", 1e21 -> "1e+21"); non-finite -> "null". Strings and every other type keep JSON.stringify. */
function canonicalScalar(item:unknown):string|undefined {
  switch (typeof item) {
    case 'number': return Number.isFinite(item)?String(item):'null';
    case 'boolean': return item?'true':'false';
    default: return JSON.stringify(item) as string|undefined;
  }
}
/** '"key":' per property name (JSON.stringify(key)+':'), memoised; bounded so arbitrary input cannot grow it without limit. */
const KEY_PREFIXES=new Map<string,string>();
function canonicalKeyPrefix(key:string){
  let prefix=KEY_PREFIXES.get(key);
  if (prefix===undefined) {prefix=JSON.stringify(key)+':';if (KEY_PREFIXES.size<16384) KEY_PREFIXES.set(key,prefix);}
  return prefix;
}
