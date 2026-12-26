/** Tariff operator coverage from a saved EPDK station response (charging-cost/1.0.0, 2026-12-26). Offline and read-only:
 *  it never calls EPDK, never writes the tariff table and never contacts an operator.
 *  Usage: pnpm --filter @chargeroad/api tariffs:operators -- --epdk=/path/to/sarjIstasyonlari.json [--top=15] [--json]
 *  The file is the body of a national (unfiltered) EPDK `sarjIstasyonlari` response, as saved by `stations:sync-epdk`
 *  or the source audits. Output: operators ordered by socket count, their EPDK licence numbers and brand names, and
 *  whether the tariff table already maps them. Copy a licence number into `match.epdkLicenseNumbers` only after checking
 *  that the brand and legal name are the operator whose price you entered. */
import {readFileSync} from 'node:fs';
import {indexTariffTable,loadTariffTable} from '../src/tariffs/charging-cost';

const arg=(name:string)=>process.argv.find(v=>v.startsWith('--'+name+'='))?.slice(name.length+3);
type Row={sarjAgiIsletmecisiLisansNo?:string;sarjAgiIsletmecisiUnvan?:string;marka?:string;hizmetSekli?:string;soketler?:{soketTipi?:string}[]};
function main(){
  const file=arg('epdk');if(!file)throw new Error('Missing --epdk=<saved EPDK response JSON>');
  const top=Number(arg('top')??'15'),root=JSON.parse(readFileSync(file,'utf8')) as {data?:Row[]};
  if(!Array.isArray(root.data))throw new Error('Not an EPDK sarjIstasyonlari response (no data array)');
  const index=indexTariffTable(loadTariffTable());
  const groups=new Map<string,{license:string;brands:Set<string>;legalNames:Set<string>;stations:number;publicStations:number;ac:number;dc:number}>();
  for(const row of root.data){
    const license=(row.sarjAgiIsletmecisiLisansNo??'').trim();if(!license)continue;
    const g=groups.get(license)??{license,brands:new Set(),legalNames:new Set(),stations:0,publicStations:0,ac:0,dc:0};
    if(row.marka)g.brands.add(row.marka);if(row.sarjAgiIsletmecisiUnvan)g.legalNames.add(row.sarjAgiIsletmecisiUnvan);
    g.stations++;if(row.hizmetSekli==='HALKA_ACIK')g.publicStations++;
    for(const s of row.soketler??[]){if(s.soketTipi==='AC')g.ac++;else if(s.soketTipi==='DC')g.dc++;}
    groups.set(license,g);
  }
  const totalSockets=[...groups.values()].reduce((n,g)=>n+g.ac+g.dc,0);
  const rows=[...groups.values()].sort((a,b)=>b.ac+b.dc-(a.ac+a.dc)||a.license.localeCompare(b.license)).map(g=>{
    const operator=index.byEpdkLicense.get(g.license);
    return {license:g.license,brands:[...g.brands].sort(),legalNames:[...g.legalNames].sort(),stations:g.stations,publicStations:g.publicStations,
      acSockets:g.ac,dcSockets:g.dc,socketShare:totalSockets?(g.ac+g.dc)/totalSockets:0,
      tariff:operator?{operatorId:operator.id,priceStatus:operator.price.status}:null};
  });
  const covered=rows.filter(r=>r.tariff?.priceStatus==='published').reduce((n,r)=>n+r.acSockets+r.dcSockets,0);
  const report={tariffTableVersion:index.table.version,operators:rows.length,totalSockets,
    socketsWithPublishedPrice:covered,socketShareWithPublishedPrice:totalSockets?covered/totalSockets:0,top:rows.slice(0,top)};
  if(process.argv.includes('--json')){console.log(JSON.stringify(report,null,1));return;}
  console.log(`Tarife tablosu ${report.tariffTableVersion}: ${rows.length} lisans, ${totalSockets} soket; fiyatı bilinen soket payı %${(report.socketShareWithPublishedPrice*100).toFixed(1)}`);
  for(const r of report.top)console.log([r.license,r.brands.join('/')||'-',`${r.acSockets} AC + ${r.dcSockets} DC`,
    r.tariff?`${r.tariff.operatorId} (${r.tariff.priceStatus})`:'tabloda yok'].join(' | '));
}
main();
