export function sampleWarning(samples:{day:string}[],now=Date.now()) {
  const last=samples.at(-1);
  if(!last) return "";
  const today=Date.parse(new Date(now).toISOString().slice(0,10));
  return today-Date.parse(last.day)>86400000
    ? "Forecast paused. The last sample was "+last.day+" UTC. Check the integrity worker."
    : "";
}

export function forecast(samples:{day:string;bytes:number}[],used:number,capacity:number) {
  if (!(capacity>0)) return "Enter an archive capacity to estimate time remaining.";
  if (used>=capacity) return "Capacity reached.";
  if (samples.length<2) return "At least two daily samples are needed.";
  const first=samples[0], last=samples[samples.length-1];
  const days=(Date.parse(last.day)-Date.parse(first.day))/86400000;
  const growth=(last.bytes-first.bytes)/days;
  if (!(days>0 && growth>0)) return "No net growth over this period.";
  const remaining=Math.ceil((capacity-used)/growth);
  return "About "+remaining.toLocaleString()+(remaining===1 ? " day" : " days")+" remaining at this rate.";
}
