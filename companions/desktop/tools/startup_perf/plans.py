"""Compare query plans against the exact synthetic data on disposable, in-memory copies."""
from contextlib import closing
from fixture import resolve,BENCH,sqlite3,time,json,sys
import statistics
LOOKUP="""SELECT d.media,c.value,c.revision,c.resource FROM desktop_account_media d
JOIN companion_change c ON c.kind='tracking' AND c.value!='null' AND json_extract(c.value,'$.media.id')=d.entity
WHERE c.origin=? AND c.account=? ORDER BY c.revision DESC"""
PROVIDERS="SELECT json_object('provider',provider,'id',external_id) FROM provider_ref WHERE media_id=? AND domain='GAME'"
def run(tag):
    home,cfg=resolve(tag)
    db=sqlite3.connect(':memory:')
    with closing(sqlite3.connect((home/'baseline.db').as_uri()+'?mode=ro',uri=True)) as source:source.backup(db)
    out={}
    profiles=[db.execute('select origin,account from companion_cursor').fetchone()]
    ids=list(db.execute('select media_id from installation'))
    pairs=[('overlay',LOOKUP,profiles,'CREATE INDEX desktop_account_entity ON desktop_account_media(entity)'),
           ('provider',PROVIDERS,ids,'CREATE INDEX provider_by_media ON provider_ref(media_id,domain)')]
    for name,sql,args,index in pairs:
        out[name]={}
        for case in ['before','indexed']:
            if case=='indexed':db.execute(index)
            plan=[r[3] for r in db.execute('explain query plan '+sql,args[0])]
            times=[]
            for i in range(6):
                start=time.perf_counter_ns()
                rows=sum(len(list(db.execute(sql,params))) for params in args)
                times.append((time.perf_counter_ns()-start)*1e-6)
            out[name][case]={'statements':len(args),'rows':rows,'plan':plan,'medianMs':round(statistics.median(times[1:]),3)}
            assert rows==cfg['n']
    db.close()
    (BENCH/('query-plans-'+tag+'.json')).write_text(json.dumps(out,indent=2))
    print(json.dumps(out))
if __name__=='__main__':run(sys.argv[1])
