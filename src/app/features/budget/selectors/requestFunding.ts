import { fromCentavos, gtCentavos, lteCentavos, toCentavos } from '../../../shared/currency';
import type {CashFundingLine,TaskFundingContext} from '../types';

const nonNegativeCentavos = (value: number) => Math.max(0, toCentavos(value));

/** Divide a request only across funding already allocated to this work. */
export function requestFunding(context:TaskFundingContext,amount:number,preferred:string[]=[]){
 const sources=context.lines.filter(line=>gtCentavos(line.available,0)&&(!context.cap||line.id===context.cap.allocationLineId));
 const ordered=[...sources].sort((a,b)=>{
  const rank=(id:string)=>preferred.includes(id)?preferred.indexOf(id):preferred.length;
  return rank(a.id)-rank(b.id);
 });
 const availableCents=Math.min(
  nonNegativeCentavos(context.available),
  context.cap?nonNegativeCentavos(context.cap.available):Infinity,
  ordered.reduce((sum,line)=>sum+nonNegativeCentavos(line.available),0),
 );
 const available=fromCentavos(availableCents);
 let remaining=nonNegativeCentavos(amount);const lines:CashFundingLine[]=[];
 for(const source of ordered){const portion=Math.min(remaining,nonNegativeCentavos(source.available));if(portion>0)lines.push({allocationLineId:source.id,amount:fromCentavos(portion)});remaining-=portion;}
 return {available,lines,covered:Number.isFinite(amount)&&gtCentavos(amount,0)&&lteCentavos(amount,available)&&remaining===0};
}
