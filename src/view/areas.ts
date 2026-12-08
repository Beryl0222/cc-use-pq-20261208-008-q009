import { demand, exact, integer, key, object } from '../protocol/events.js';
import type { Edition, Ledger } from '../state/ledger.js';
import { summarize, type Span, type Status } from './coverage.js';

interface Area {
  id: string;
  district: string;
  sector: string;
  from: number;
  to: number;
}

interface Limit {
  network: string;
  areas: Area[];
  maxUnknown: number;
}

function parseArea(value: unknown, index: number): Area {
  const row = object(value, index, 'area');
  exact(row, ['id','district','sector','from','to'], index);
  const from = integer(row.from,'from',index,0,10_000_000);
  return {id:key(row.id,'area',index),district:key(row.district,'district',index),
    sector:key(row.sector,'sector',index),from,to:integer(row.to,'to',index,from+1,10_000_000)};
}

export function readAreas(value: unknown): Limit {
  const row=object(value,0,'network');
  exact(row,['network','areas','maxUnknown'],0);
  demand(Array.isArray(row.areas) && row.areas.length>=1 && row.areas.length<=180,'areas',0,'区域数量须在 1 到 180 之间');
  const areas=row.areas.map(parseArea);
  demand(new Set(areas.map(a=>a.id)).size===areas.length,'areas',0,'观察区域编号重复');
  const groups=new Map<string,Area[]>();
  for (const area of areas) {
    const id=area.district+'/'+area.sector;
    const set=groups.get(id) ?? [];
    set.push(area);
    groups.set(id,set);
  }
  for (const set of groups.values()) {
    set.sort((a,b)=>a.from-b.from);
    for(let i=1;i<set.length;i++) {
      demand(set[i-1].to<=set[i].from,'areas',i,'同一区域和扇区的登记范围重叠');
    }
  }
  return {network:key(row.network,'network',0),areas,maxUnknown:integer(row.maxUnknown,'maxUnknown',0,0,100)};
}

function counts(spans: Span[]): Record<Status,number> {
  const result={empty:0,unknown:0,clear:0,drift:0,disputed:0};
  for (const row of spans) result[row.state]+=row.to-row.from;
  return result;
}

function window(area: Area, edition?: Edition) {
  const scope={sector:area.sector,from:area.from,to:area.to};
  const spans=edition ? summarize(edition,scope).sectors[0].spans
    : [{from:area.from,to:area.to,state:'empty' as const,support:[]}];
  return {id:area.id,district:area.district,scope,batch:edition?.begin.batch ?? null,spans,length:counts(spans)};
}

export function reviewAreas(ledger: Ledger, layout: Limit) {
  const districts=new Map(ledger.current().map(item=>[item.begin.district,item]));
  const windows=layout.areas.map(item=>window(item,districts.get(item.district)));
  const areas=windows.map(item=>{
    const length=item.scope.to-item.scope.from;
    const uncertain=item.length.empty+item.length.unknown+item.length.disputed;
    return {...item,status:uncertain*100>length*layout.maxUnknown?'needs-review':'enough'};
  });
  const total=areas.reduce((acc,cur)=>{
    for (const name of Object.keys(acc) as Status[]) acc[name]+=cur.length[name];
    return acc;
  },{empty:0,unknown:0,clear:0,drift:0,disputed:0});
  return {network:layout.network,areas,total,manual:areas.filter(row=>row.status==='needs-review').map(row=>row.id)};
}
