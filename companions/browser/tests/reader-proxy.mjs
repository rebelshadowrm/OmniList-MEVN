import {createHash,X509Certificate} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {createServer as createProxy} from 'node:http';
import {createServer as createReader} from 'node:https';
import {connect} from 'node:net';
import path from 'node:path';
export async function startReviewedReadingProxy(directory,pages,{missing}={}) {
  const urls=new Set(pages.keys());
  const hosts = new Set([...urls].map(url => new URL(url).hostname));
  const certificate = path.join(directory,'reader-fixture.crt');
  const keyfile = path.join(directory,'reader-fixture.key');
  const openssl = process.env.OMNILIST_TEST_OPENSSL ?? (process.platform === 'win32' ?
    path.join(process.env.ProgramFiles,'Git','usr','bin','openssl.exe') : 'openssl');
  execFileSync(openssl,['req','-x509','-nodes','-newkey','rsa:2048','-days','1','-subj','/CN=OmniList test reader',
    '-addext','subjectAltName='+[...hosts].map(host => 'DNS:'+host).join(','),'-keyout',keyfile,'-out',certificate],{windowsHide:true,stdio:'pipe'});
  const cert = await readFile(certificate);
  const spki = createHash('sha256').update(new X509Certificate(cert).publicKey.export({format:'der',type:'spki'})).digest('base64');
  const hits = [];
  const reader = createReader({cert,key:await readFile(keyfile)},async (req,res) => {
    const url = 'https://'+req.headers.host+req.url;
    if (!urls.has(url)) {
      if (!missing) return res.writeHead(404).end();
      missing.push({method:req.method,url});
      return res.writeHead(409,{'X-OmniList-Replay-Miss':'1'}).end();
    }
    hits.push(url);
    try {
      const fixture=pages?.get(url);
      const page=typeof fixture==='function'?await fixture(req.headers,req.method):fixture;
      res.writeHead(page?.status??200,{'Content-Type':'text/html',...page?.headers})
        .end(page?.body??page??'<title>Offline reader fixture</title><main>Exact saved chapter</main>');
    } catch {
      res.writeHead(502).end();
    }
  }).listen(0,'127.0.0.1');
  await once(reader,'listening');
  const connections = new Set();
  const proxy = createProxy((_req,res) => res.writeHead(403).end());
  proxy.on('connect',(req,client,head) => {
    client.on('error',()=>client.destroy());
    if (![...hosts].some(host => req.url === host+':443')) return client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    const local = connect(reader.address().port,'127.0.0.1');
    for (const socket of [client,local]) {
      connections.add(socket);
      socket.on('close',() => connections.delete(socket));
      socket.on('error',() => { client.destroy(); local.destroy(); });
    }
    local.once('connect',() => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) local.write(head);
      client.pipe(local).pipe(client);
    });
  });
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  return {hits,spki,port:proxy.address().port,close:async () => {
    for (const socket of connections) socket.destroy();
    await Promise.all([reader,proxy].map(server => new Promise(resolve => server.close(resolve))));
  }};
}
