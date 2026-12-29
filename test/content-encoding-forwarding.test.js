'use strict'

// The client's Content-Encoding describes the client's message. It must reach
// the upstream only when that message is streamed through unchanged: a body
// that reply-from serialized again, a body set with the `body` option, and a
// stream a preParsing hook returned in place of the raw request (such as
// request decompression in @fastify/compress) are not encoded the way the
// client said, so forwarding the header would make the upstream decode the
// body a second time.

const t = require('node:test')
const http = require('node:http')
const http2 = require('node:http2')
const zlib = require('node:zlib')
const { PassThrough } = require('node:stream')
const Fastify = require('fastify')
const From = require('..')

const payload = JSON.stringify({ hello: 'world' })
const gzipped = zlib.gzipSync(payload)

function createTarget (useHttp2) {
  const seen = []
  const handler = (req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      seen.push({ headers: req.headers, body: Buffer.concat(chunks) })
      res.end('ok')
    })
  }
  const server = useHttp2 ? http2.createServer(handler) : http.createServer(handler)
  return { server, seen }
}

const transports = [
  { name: 'core http', opts: { http: {} } },
  { name: 'undici', opts: {} },
  { name: 'http2', opts: { http2: true }, http2: true }
]

// Replace the body stream with a gunzip stream, as @fastify/compress does in
// its request-decompression preParsing hook.
function decode (request, _reply, body, done) {
  const gunzip = zlib.createGunzip()
  // Fastify compares the encoded bytes, not the decoded ones, with the
  // client's content-length when it reads the body itself.
  gunzip.receivedEncodedLength = 0
  body.on('data', chunk => { gunzip.receivedEncodedLength += chunk.length })
  body.pipe(gunzip)
  done(null, gunzip)
}

// Replace the body stream with one that keeps the encoded bytes.
function passThrough (_request, _reply, body, done) {
  const copy = new PassThrough()
  body.pipe(copy)
  done(null, copy)
}

// One upstream and one proxy per transport, with a route per case, as the
// other http2 tests do.
async function setup (t, transport) {
  const { server: target, seen } = createTarget(transport.http2)
  await new Promise(resolve => target.listen(0, resolve))
  t.after(() => target.close())

  const instance = Fastify()
  t.after(() => instance.close())
  instance.register(From, { base: `http://localhost:${target.address().port}`, ...transport.opts })

  // Forward the body as a raw stream, as @fastify/http-proxy does.
  instance.register(async function streaming (instance) {
    instance.removeAllContentTypeParsers()
    instance.addContentTypeParser('*', (_req, body, done) => { done(null, body) })

    instance.post('/raw', (_request, reply) => { reply.from('/') })
    instance.post('/decoded', { preParsing: decode }, (_request, reply) => { reply.from('/') })
    instance.post('/pass-through', { preParsing: passThrough }, (_request, reply) => {
      reply.from('/', {
        rewriteRequestHeaders: (request, headers) => ({
          ...headers,
          'content-encoding': request.headers['content-encoding']
        })
      })
    })
  })

  // Collect the body as a Buffer, which is forwarded as is.
  instance.register(async function buffered (instance) {
    instance.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => { done(null, body) })
    instance.post('/buffered', (_request, reply) => { reply.from('/') })
    instance.post('/buffered-decoded', { preParsing: decode }, (_request, reply) => { reply.from('/') })
  })

  // Let Fastify parse the body.
  instance.post('/parsed', { preParsing: decode }, (_request, reply) => { reply.from('/') })
  instance.post('/text-decoded', { preParsing: decode }, (_request, reply) => { reply.from('/') })
  instance.post('/replaced', { preParsing: decode }, (_request, reply) => {
    reply.from('/', { body: { replaced: true } })
  })

  await instance.listen({ port: 0 })
  return { instance, seen }
}

function post (instance, path, contentType = 'application/json') {
  return fetch(`http://localhost:${instance.server.address().port}${path}`, {
    method: 'POST',
    headers: { 'content-type': contentType, 'content-encoding': 'gzip' },
    body: gzipped
  })
}

const cases = [
  { name: 'the untouched raw body keeps its content-encoding', path: '/raw', encoding: 'gzip', body: gzipped },
  { name: 'a stream decoded by a preParsing hook drops content-encoding', path: '/decoded', encoding: undefined, body: Buffer.from(payload) },
  { name: 'a buffered body forwarded as is keeps its content-encoding', path: '/buffered', contentType: 'application/octet-stream', encoding: 'gzip', body: gzipped },
  { name: 'a buffered body from a decoding hook drops content-encoding', path: '/buffered-decoded', contentType: 'application/octet-stream', encoding: undefined, body: Buffer.from(payload) },
  { name: 'a parsed body serialized again drops content-encoding', path: '/parsed', encoding: undefined, body: Buffer.from(payload) },
  { name: 'a parsed plain-text body from a decoding hook drops content-encoding', path: '/text-decoded', contentType: 'text/plain', encoding: undefined, body: Buffer.from(payload) },
  { name: 'a body set with the body option drops content-encoding', path: '/replaced', encoding: undefined, body: Buffer.from('{"replaced":true}') },
  { name: 'rewriteRequestHeaders can restore content-encoding for a pass-through hook', path: '/pass-through', encoding: 'gzip', body: gzipped }
]

for (const transport of transports) {
  t.test(`content-encoding forwarding (${transport.name})`, async (t) => {
    const { instance, seen } = await setup(t, transport)

    for (const c of cases) {
      await t.test(c.name, async (t) => {
        seen.length = 0
        const res = await post(instance, c.path, c.contentType)

        t.assert.strictEqual(res.status, 200)
        t.assert.strictEqual(await res.text(), 'ok')
        t.assert.strictEqual(seen.length, 1)
        t.assert.strictEqual(seen[0].headers['content-encoding'], c.encoding)
        t.assert.deepStrictEqual(seen[0].body, c.body)
      })
    }
  })
}
