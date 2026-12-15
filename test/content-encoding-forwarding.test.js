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

// `decode`: replace the body stream with a gunzip stream in preParsing, as
// @fastify/compress does. `passThrough`: replace it with a stream that keeps
// the encoded bytes. `stream`: forward the parsed body as a raw stream, as
// @fastify/http-proxy does, instead of parsing JSON.
async function setup (t, transport, { decode = false, passThrough = false, stream = true, fromOpts = {} } = {}) {
  const { server: target, seen } = createTarget(transport.http2)
  await new Promise(resolve => target.listen(0, resolve))
  t.after(() => target.close())

  const instance = Fastify()
  t.after(() => instance.close())
  instance.register(From, { base: `http://localhost:${target.address().port}`, ...transport.opts })

  if (stream) {
    instance.addContentTypeParser('*', (_req, body, done) => { done(null, body) })
    instance.removeContentTypeParser('application/json')
    instance.addContentTypeParser('application/json', (_req, body, done) => { done(null, body) })
  }
  if (decode) {
    instance.addHook('preParsing', (request, _reply, body, done) => {
      if (request.headers['content-encoding'] !== 'gzip') return done(null, body)
      const gunzip = zlib.createGunzip()
      // Fastify compares the encoded bytes, not the decoded ones, with the
      // client's content-length when it reads the body itself.
      gunzip.receivedEncodedLength = 0
      body.on('data', chunk => { gunzip.receivedEncodedLength += chunk.length })
      body.pipe(gunzip)
      done(null, gunzip)
    })
  }
  if (passThrough) {
    instance.addHook('preParsing', (_request, _reply, body, done) => {
      const copy = new PassThrough()
      body.pipe(copy)
      done(null, copy)
    })
  }
  instance.post('/', (_request, reply) => { reply.from('/', fromOpts) })
  await instance.listen({ port: 0 })
  return { instance, seen }
}

function post (instance, body, headers) {
  return fetch(`http://localhost:${instance.server.address().port}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body
  })
}

for (const transport of transports) {
  t.test(`content-encoding forwarding (${transport.name})`, async (t) => {
    await t.test('the untouched raw body keeps its content-encoding', async (t) => {
      const { instance, seen } = await setup(t, transport)
      const res = await post(instance, gzipped, { 'content-encoding': 'gzip' })

      t.assert.strictEqual(res.status, 200)
      t.assert.strictEqual(seen.length, 1)
      t.assert.strictEqual(seen[0].headers['content-encoding'], 'gzip')
      t.assert.deepStrictEqual(seen[0].body, gzipped)
    })

    await t.test('a stream decoded by a preParsing hook drops content-encoding', async (t) => {
      const { instance, seen } = await setup(t, transport, { decode: true })
      const res = await post(instance, gzipped, { 'content-encoding': 'gzip' })

      t.assert.strictEqual(res.status, 200)
      t.assert.strictEqual(seen.length, 1)
      t.assert.strictEqual(seen[0].headers['content-encoding'], undefined)
      t.assert.strictEqual(seen[0].body.toString(), payload)
    })

    await t.test('a parsed body serialized again drops content-encoding', async (t) => {
      const { instance, seen } = await setup(t, transport, { decode: true, stream: false })
      const res = await post(instance, gzipped, { 'content-encoding': 'gzip' })

      t.assert.strictEqual(res.status, 200)
      t.assert.strictEqual(seen.length, 1)
      t.assert.strictEqual(seen[0].headers['content-encoding'], undefined)
      t.assert.strictEqual(seen[0].body.toString(), payload)
    })

    await t.test('a body set with the body option drops content-encoding', async (t) => {
      // Let Fastify read the client's body: left unread, the request stream
      // can keep the connection open and stall the test on some platforms.
      const { instance, seen } = await setup(t, transport, { decode: true, stream: false, fromOpts: { body: { replaced: true } } })
      const res = await post(instance, gzipped, { 'content-encoding': 'gzip' })

      t.assert.strictEqual(res.status, 200)
      t.assert.strictEqual(seen.length, 1)
      t.assert.strictEqual(seen[0].headers['content-encoding'], undefined)
      t.assert.strictEqual(seen[0].body.toString(), '{"replaced":true}')
    })

    await t.test('rewriteRequestHeaders can restore content-encoding for a pass-through hook', async (t) => {
      const { instance, seen } = await setup(t, transport, {
        passThrough: true,
        fromOpts: {
          rewriteRequestHeaders: (request, headers) => ({
            ...headers,
            'content-encoding': request.headers['content-encoding']
          })
        }
      })
      const res = await post(instance, gzipped, { 'content-encoding': 'gzip' })

      t.assert.strictEqual(res.status, 200)
      t.assert.strictEqual(seen.length, 1)
      t.assert.strictEqual(seen[0].headers['content-encoding'], 'gzip')
      t.assert.deepStrictEqual(seen[0].body, gzipped)
    })
  })
}
