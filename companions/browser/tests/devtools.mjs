export async function connectTarget(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, {once: true});
    socket.addEventListener('error', reject, {once: true});
  });
  let sequence = 0;
  const requests = new Map();
  const listeners = new Map();
  socket.addEventListener('close', () => {
    for (const request of requests.values()) request.reject(new Error('DevTools target disconnected'));
    requests.clear();
  });
  socket.addEventListener('message', event => {
    const reply = JSON.parse(event.data);
    if (reply.method) listeners.get(reply.method)?.(reply.params);
    const request = requests.get(reply.id);
    if (!request) return;
    requests.delete(reply.id);
    if (reply.error) request.reject(new Error(reply.error.message));
    else request.resolve(reply.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      requests.delete(id);
      reject(new Error('DevTools command timed out: ' + method));
    }, 12000);
    requests.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    socket.send(JSON.stringify({id, method, params}));
  });
  return {
    send,
    on(method,listener) { listeners.set(method,listener); },
    async evaluate(expression) {
      const result = await send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true, userGesture: true});
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      return result.result.value;
    },
    close: () => socket.close(),
  };
}
