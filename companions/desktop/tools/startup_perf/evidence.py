"""Export only synthetic timings, phase counts and environment-independent fixture sizes.

Run after run.py and regression.py. The input fixture pointers, SQL text, signing
material, session files, library rows and UI strings never enter the report.
"""
from collections import Counter
import argparse,csv,json,math,re
from pathlib import Path
from metrics import data,summary,stats
from fixture import BENCH

NORMAL=('warm','launch','warmRich','dense','thousand','minute','slow','offline','steady')
PROBES=('fullIO','denseIO','baseIO','steadyIO')
ISOLATION=('noDisk41','noSync41','noHydrate41','thinWire41','neither41')
TIME_FIELDS=('webviewNavigation','attach','fcp','populated','firstSearchInput','firstSearch','detailInput',
             'detail','launchInput','launch','syncEnd','idle','finished')
COUNTERS=('stat','fileId','directory','list','walk','launcher','open','stamp','watch','detector','archive','hashBytes','saveProbe')

def peak(records):
    times=[duration for start,duration in records if start<60000]
    return dict(count=len(times),longestMs=round(max(times,default=0),2))

def export(dest,labels):
    dest.mkdir(exist_ok=False,parents=True)
    def write(name,value):
        (dest/name).write_text(json.dumps(value,indent=2,ensure_ascii=True,allow_nan=False)+'\n',encoding='utf8')
    def table(name,rows):
        if not rows:return
        with (dest/name).open('x',encoding='utf8',newline='') as f:
            writer=csv.DictWriter(f,fieldnames=list(rows[0]))
            writer.writeheader()
            writer.writerows(rows)
    trials=[];searches=[];diagnostic=[];frames=[];io=[];rollup={};network=[];hist={}
    for label in labels:
        assert re.fullmatch('[a-zA-Z0-9-]+',label)
        raw=data(label)
        if not raw:raise ValueError(label)
        r=raw[0]
        base=summary(label)
        for j,line in enumerate(raw):
            assert not line['errors'] and line['exeSha256']==base['sha256'] and line['index']==j,label
            assert line['firstSearch']>=line['populated'] and line['detail']>=line['firstSearch']
            trials.append(dict(series=label,trial=j+1,installations=line['n'],fixture=line['tag'],binary=line['build'],
                **{k:line.get(k) for k in TIME_FIELDS},assetCount=line['n']*(100 if label.startswith('dense') else 1),
                localSearches=len(line['searches']),**{'localSearch'+k.title()+'Ms':v for k,v in stats([q['ms'] for q in line['searches']]).items() if k!='n'},
                totalHttpCalls=len(line['network']),httpBeforeSearch=sum(x['start']<=line['firstSearch'] for x in line['network']),
                idleReached='idle' in line,offlineDetected=any(x['failed'] for x in line['phases'])))
            for i,evt in enumerate(line['searches']):
                searches.append(dict(series=label,trial=j+1,search=i+1,startMs=evt['at'],elapsedMs=round(evt['ms'],4)))
            for kind in ('tasks','stalls'):
                for start,duration in line[kind]:
                    if start<60000:frames.append(dict(series=label,trial=j+1,kind=kind,startMs=start,ms=duration))
            for item in line['network']:
                assert re.fullmatch(r'[a-zA-Z0-9_-]+',item['event'])
                network.append(dict(series=label,trial=j+1,endpoint=item['event'],startMs=item['start'],endMs=item.get('end'),status=item.get('status')))
        detail=base.pop('diagnostics',None)
        base.update(build=r['build'],fixture=r['tag'],steady=r.get('steady',False),diagnostic=bool(detail),
            withinMinute={k:peak([point for x in raw for point in x[k]]) for k in ('tasks','stalls')},
            minuteSample=all(x['finished']>60000 for x in raw))
        if detail:
            assert len(raw)==1
            # Associate request lifetimes, JSON samples and bridge receipts.
            checkpoints={'beforeList':r['populated'],'beforeSearch':r['firstSearch'],'beforeDetail':r['detail'],
                         'beforeIdle':r.get('idle'),'firstMinute':60000 if r['finished']>=60000 else None}
            main=next(p['at'] for p in r['native'] if p['event']=='main')
            ident=next(p['at'] for p in r['native'] if p['event']=='identityLoaded')
            base['trace']=dict(main=main,identityLoaded=ident,requests=detail['ops'],firstIO=detail['firstIO'],
                switches=r.get('switches',[]),bridgeMarks=r['uiMarks'],
                http=Counter(item['event'] for item in r['network']))
            hist[label]=[item for item in r['native'] if item['event'] not in ('rootIO',)]
            serial=[item for item in r['native'] if item['event']=='serializeSample']
            for req in detail['requests']:
                hit=next((e for e in serial if e['op']==req['op'] and e['start']>=req['at'] and e['end']<=req['at']+req['ms']+.002),None)
                diagnostic.append(dict(series=label,command=req['op'],startMs=req['at'],wallMs=req['ms'],sqlCount=req['sqlStatements'],
                    rows=req['rows'],sqlLifetimeMs=req['sqlLifetimeMs'],fullScanSteps=req['fullSteps'],vmSteps=req['vmSteps'],
                    sampleBytes=hit['bytes'] if hit else None,sampleJsonMs=round(hit['end']-hit['start'],3) if hit else None))
            for phase,until in checkpoints.items():
                if until is None:continue
                cnt=Counter()
                for e in r['native']:
                    if e['event']=='rootIO':
                        for at,bins in e['bins'].items():
                            if float(at)<=until:cnt.update(bins)
                assert not set(cnt).difference(COUNTERS),(label,set(cnt).difference(COUNTERS))
                io.append(dict(series=label,until=phase,ms=until,**{k:cnt[k] for k in COUNTERS},
                    httpRequests=sum(x['start']<=until for x in r['network'])))
        rollup[label]=base
    fixtures={}
    for tag in ['nine800','rich800','nine1000','edge42']:
        obj=json.loads((BENCH/(tag+'.json')).read_text())
        fixtures[tag]={k:obj[k] for k in ('n','initialImportMs','profile')}
        fixtures[tag]['rich']=obj.get('rich',False)
    write('fixture-counts.json',fixtures)
    write('timings.json',rollup)
    write('native-phases.json',hist)
    write('query-plans.json',json.loads((BENCH/'query-plans-nine800.json').read_text()))
    for src in ('driveEdge42','finalEdge42','interrupted42'):
        f=BENCH/(src+'.json')
        if f.is_file():
            result=json.loads(f.read_text(encoding='utf8'))
            assert result.get('passed') and not result.get('warnings')
            write(src+'.json',result)
    for filename,rows in [('processes',trials),('local-searches',searches),('native-requests',diagnostic),
                          ('root-and-network',io),('http',network),('ui-stalls',frames)]:
        table(filename+'.csv',rows)
    print('Process records',len(trials),'subsequent searches',len(searches),'traced commands',len(diagnostic))
    for k,d in rollup.items():print(k,d['times']['firstSearch'],d['times']['nextSearch'])
if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('output',type=Path)
    p.add_argument('labels',nargs='*')
    a=p.parse_args()
    export(a.output,a.labels or [s+version for s in NORMAL+PROBES for version in ('41','42')]+list(ISOLATION))
