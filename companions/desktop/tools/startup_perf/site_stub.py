"""Loopback protocol fixture, using the real Desktop sign-in and DPAPI save/restore.
No CLI accepts arbitrary server addresses. Delays apply to requests, never the UI."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit,parse_qs
from contextlib import contextmanager
from threading import Thread
from time import perf_counter_ns,sleep
import json,secrets,socket
USER="10"*12
OTHER="11"*12
SCOPE='companion.catalog companion.tracking'
class Handler(BaseHTTPRequestHandler):
    protocol_version='HTTP/1.1'
    def log_message(self,*args): pass
    def log_error(self,*args): pass
    def handle_call(self):
        server=self.server
        p=urlsplit(self.path)
        name=p.path.split('/')[-1]
        qs=parse_qs(p.query)
        body=self.rfile.read(int(self.headers.get('Content-Length',0)))
        t=perf_counter_ns()
        item=dict(event=name,start=t)
        server.events.append(item)
        if name=="account" and server.account_delay:sleep(server.account_delay)
        if name in ('sync','f95-connection') and server.sync_delay:sleep(server.sync_delay)
        status=200
        if server.offline:status,reply=503,{}
        elif name=='capabilities':
            reply=dict(available=True,linkHandoff=True,savedWork=dict(revision=1,gameEnrollment=True))
            if server.count:
                reply['savedWork'].update(desktopInventory={'revision':1},gameThumbnails={'revision':1},
                    gameInterests={'revision':1},installedGamePages={'revision':1,'profileEntries':True,'combineCopies':True})
        elif name=='device':
            reply=dict(user_code='BCDFG-HJKLM',device_code=secrets.token_urlsafe(32),interval=1,
                       expires_in=300,verification_uri=server.origin+'/link')
        elif name=='token':
            if server.revoke:status,reply=400,dict(error='invalid_grant')
            else:reply=dict(access_token=secrets.token_urlsafe(32),refresh_token=secrets.token_urlsafe(32),
                            token_type='Bearer',scope=SCOPE)
        elif name=='account':
            if server.revoke:status,reply=401,dict(error='invalid_token')
            else:reply=dict(id=server.user,username='Fixture',client_id='omnilist-desktop',scope=SCOPE)
        elif name=='f95-connection':
            reply=dict(ownerId=server.user,memberId=None,revision=1,checkedAt=None)
        elif name=='game-interests':
            reply=dict(ownerId=server.user,rows=[],next=None)
        elif name=='desktop-inventory':
            data=json.loads(body)
            reply=dict(revision=1,ownerId=server.user,count=len(data['records']),capturedAt=data['capturedAt'])
        elif name=='game-thumbnails':
            reply=dict(revision=1,ownerId=server.user,rows=[dict(mediaId=row['mediaId'],state='pending')
                    for row in json.loads(body)['rows']])
        elif name=='game-cleanup-evidence':
            from fixture import title
            reply=dict(ownerId=server.user,revision=1,rows=[dict(thread=v,state='tracked',verification='verified',
                mediaId=f'{int(v):024x}',trackingId=f'{int(v)-10000:024x}',trackingRevision=int(v)-29999,
                title=title(int(v)-30000),pageReady=True,missing=[]) for v in json.loads(body)['threads']])
        elif name=='sync':
            cursor=int(qs['after'][0])
            channel=server.revised if 'savedWorkRevision' in qs else server.changes
            changes=[c for c in channel if c['revision']>cursor]
            reply=dict(ownerId=server.user,changes=changes,cursor=max([cursor]+[c['revision'] for c in changes]),hasMore=False)
            if server.count and 'gameLinks' in qs:
                reply['gameLinks']=dict(ownerId=server.user,revision=1,
                    byMedia={f"{30000+i:024x}":['F95'] for i in range(server.count)},
                    chosenPlans=[f"{20000+i:024x}" for i in range(server.count)],vndbLookups={})
        elif name=='revoke':reply=dict(revoked=True)
        elif name=='latest.json':status,reply=204,{}
        else:
            item['unknown']=True
            status,reply=404,dict(error='unsupported fixture call')
        item['status']=status
        msg=json.dumps(reply).encode() if status!=204 else b''
        try:
            self.send_response(status)
            self.send_header('Content-Type','application/json')
            self.send_header('Content-Length',str(len(msg)))
            self.end_headers()
            self.wfile.write(msg)
        except (BrokenPipeError,ConnectionResetError,ConnectionAbortedError):pass
        item['end']=perf_counter_ns()
    do_GET=do_POST=do_PUT=do_DELETE=handle_call

class Site(ThreadingHTTPServer):
    daemon_threads=True
    def handle_error(self,request,client_address):pass

@contextmanager
def serving(port=0):
    with Site(('127.0.0.1',port),Handler) as site:
        site.origin='http://127.0.0.1:'+str(site.server_port)
        site.events=[]
        site.account_delay=site.sync_delay=0
        site.offline=site.revoke=False
        site.user=USER
        site.count=0
        site.changes=[]
        site.revised=[]
        worker=Thread(target=site.serve_forever,daemon=True)
        worker.start()
        try:yield site
        finally:
            site.shutdown()
            worker.join()
