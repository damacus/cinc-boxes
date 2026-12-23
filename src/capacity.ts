export function forecast(samples:{day:string;bytes:number}[],used:number,capacity:number) {
  if (!(capacity>0)) return "Enter an archive capacity to estimate time remaining.";
  if (used>=capacity) return "Capacity reached.";
  if (samples.length<2) return "At least two daily samples are needed.";
  const first=samples[0], last=samples[samples.length-1];
  const days=(Date.parse(last.day)-Date.parse(first.day))/86400000;
  const growth=(last.bytes-first.bytes)/days;
  if (!(days>0 && growth>0)) return "No net growth over this period.";
  return "About "+Math.ceil((capacity-used)/growth).toLocaleString()+" days remaining at this rate.";
}
