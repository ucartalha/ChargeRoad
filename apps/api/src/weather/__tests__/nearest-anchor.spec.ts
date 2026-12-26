import {nearestAnchor} from '../weather-sampler';
import {meters} from '../../roads/geometry';
import type {Coordinate} from '@chargeroad/shared';

// The former full scan, kept verbatim as the reference.
function reference(location:Coordinate,unique:Coordinate[]){
  let nearest=unique[0],nearestMeters=meters(location,nearest);
  for(let i=1;i<unique.length;i++){const d=meters(location,unique[i]);if(d<nearestMeters){nearest=unique[i];nearestMeters=d;}}
  return {nearest,nearestMeters};
}
function seeded(seed:number){return ()=>{seed=(seed*1103515245+12345)%2147483648;return seed/2147483648;};}

describe('nearestAnchor (exact latitude-bound pruning)',()=>{
  it('returns the same anchor object and distance as the full scan on random corridors',()=>{
    const next=seeded(20261226);
    for(let round=0;round<400;round++){
      const lat0=-60+next()*120,lon0=-170+next()*340,span=next()<.5?6:.3,count=1+Math.floor(next()*80);
      const anchors=Array.from({length:count},()=>({latitude:lat0+next()*span,longitude:lon0+(next()-.5)*span*(next()<.3?4:1)}));
      for(let q=0;q<30;q++){const location={latitude:lat0+next()*span,longitude:lon0+(next()-.5)*span};
        const a=nearestAnchor(location,anchors),b=reference(location,anchors);
        expect(a.nearest).toBe(b.nearest);expect(a.nearestMeters).toBe(b.nearestMeters);}
    }
  });
  it('keeps the first of equal distances, duplicates and exact hits',()=>{
    const p={latitude:41,longitude:29},twinA={latitude:41.1,longitude:29},twinB={latitude:41.1,longitude:29},mirror={latitude:40.9,longitude:29};
    for(const anchors of [[twinA,twinB,mirror],[mirror,twinA,twinB],[p,{...p}],[{latitude:-89.9,longitude:0},{latitude:89.9,longitude:180},p]]){
      const a=nearestAnchor(p,anchors),b=reference(p,anchors);expect(a.nearest).toBe(b.nearest);expect(a.nearestMeters).toBe(b.nearestMeters);}
  });
  it('east-west corridors (weak latitude bound) and the poles agree too',()=>{
    const anchors=Array.from({length:60},(_,i)=>({latitude:39.9+Math.sin(i)*1e-4,longitude:26+i*.25}));
    for(let i=0;i<200;i++){const location={latitude:39.9+(i%7)*1e-3,longitude:26+i*.07};
      expect(nearestAnchor(location,anchors)).toEqual(reference(location,anchors));}
    const polar=[{latitude:89.999,longitude:0},{latitude:89.999,longitude:179},{latitude:-89.999,longitude:5}];
    expect(nearestAnchor({latitude:90,longitude:0},polar)).toEqual(reference({latitude:90,longitude:0},polar));
  });
});
