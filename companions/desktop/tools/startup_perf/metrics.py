"""Aggregate counts into ordered phases. Timed builds have no instrumentation."""
import json,sys
from collections import Counter
from fixture import BENCH
from run import report,stats

def data(name):return [json.loads(line) for line in (BENCH/(name+'.jsonl')).read_text(encoding='utf8').splitlines()]

def native_summary(r):
    events=r.get('native',[])
    segments=sorted([(r['firstSearch'],'interactive'),(r['populated'],'list'),(r.get('idle',r['finished']),'idle'),(60000,'minute')])
    events_count=Counter()
    requests=[]
    totals={label:Counter() for until,label in segments}
    first={}
    for e in events:
        name=e['event']
        if name=='rootIO':
            for stamp,counts in e['bins'].items():
                t=float(stamp)
                for key in counts:first[key]=min(t,first.get(key,t))
                for until,label in segments:
                    if t<=until:totals[label].update(counts)
        elif 'statements' in e:
            events_count[name]+=1
            requests.append(dict(op=name,ms=round((e['end']-e['start']),3),at=e['start'],
                sqlStatements=e['statements'],rows=e['rows'],sqlLifetimeMs=round(e['sqlUs']/1000,3),
                fullSteps=e['fullSteps'],vmSteps=e['vmSteps'],spans={k:[n,us/1000] for k,(n,us) in e['spans'].items()}))
    return dict(ops=events_count,firstIO=first,rootIO=totals,requests=requests,
        payloads=[(e['op'],e['start'],e['bytes'],round(e['end']-e['start'],3)) for e in events
                  if e['event']=='serializeSample' and e['bytes']>1000],
        network=len(r['network']),stalls=r['stalls'],longTasks=r['tasks'],marks=r.get('uiMarks',[])[:24])

def summary(name):
    records=data(name)
    result=report(records)
    for n in ('syncEnd','finished','attach'):
        vals=[r[n] for r in records if n in r]
        if vals:result[n]=stats(vals)
    out=dict(times=result,failedSync=sum(any(e['failed'] for e in r['phases']) for r in records),
        httpErrors=sum(e.get('status',0)>=400 for r in records for e in r['network']),
        trials=len(records),sha256=records[0]['exeSha256'],launchErrors=sum(bool(r['errors']) for r in records))
    if 'native' in records[0]:out['diagnostics']=native_summary(records[0])
    return out
if __name__=='__main__':
    for name in sys.argv[1:]:
        out=summary(name)
        (BENCH/(name+'-summary.json')).write_text(json.dumps(out,indent=2))
        print(name,out['times']['firstSearch'],out['times']['nextSearch'],'sync failures',out['failedSync'])
        if 'diagnostics' in out:
            d=out['diagnostics']
            print(d['ops'],d['rootIO'],d['payloads'][:4])
            for r in d['requests']:
                if r['op'] not in ('poll','other','warm'):print(r)
