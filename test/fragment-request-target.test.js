'use strict'

const { test } = require('node:test')
const http = require('node:http')
const http2 = require('node:http2')
const Fastify = require('fastify')
const From = require('..')

function request (port, path) {
  return new Promise((resolve, reject) => {
    // Pass the path directly: URL-based clients discard fragments before sending.
    const req = http.get({ hostname: '127.0.0.1', port, path, agent: false }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ statusCode: res.statusCode, body }))
      res.on('error', reject)
    })
    req.on('error', reject)
  })
}

for (const [transport, options] of [
  ['undici', {}],
  ['http', { http: true }],
  ['http2', { http2: true }]
]) {
  test(`${transport}: reject fragments in incoming request targets`, async (t) => {
    let upstreamRequests = 0
    const upstream = (transport === 'http2' ? http2 : http).createServer((req, res) => {
      upstreamRequests++
      res.setHeader('content-type', 'text/plain; charset=utf-8')
      res.end(req.url)
    })
    const app = Fastify()
    t.after(async () => {
      await app.close()
      await new Promise(resolve => upstream.close(resolve))
    })
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${upstream.address().port}`
    app.register(From, { base, destroyAgent: true, ...options })

    const getUpstream = t.mock.fn(() => base)
    const getUpstreamAsync = t.mock.fn(async () => base)
    const queryString = t.mock.fn(() => 'fixed=value')
    const modes = [
      { source: undefined },
      { source: '/upstream' },
      { source: '/upstream?fixed=value' },
      { source: '/upstream', options: { queryString: { fixed: 'value' } } },
      { source: '/upstream', options: { queryString } },
      { source: '/upstream', options: { getUpstream: getUpstreamAsync } }
    ]
    app.get('/data/:mode', (req, reply) => {
      const mode = modes[req.params.mode] || {}
      const result = reply.from(mode.source, { getUpstream, ...mode.options })
      t.assert.strictEqual(result, reply)
      return result
    })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const port = app.server.address().port

    for (let mode = 0; mode < modes.length; mode++) {
      for (const suffix of ['#', '#fragment', '#fragment?value=one', '?value=one#fragment']) {
        const path = `/data/${mode}${suffix}`
        const response = await request(port, path)
        t.assert.strictEqual(response.statusCode, 400, path)
        t.assert.deepStrictEqual(JSON.parse(response.body), {
          statusCode: 400,
          code: 'FST_REPLY_FROM_INVALID_REQUEST_TARGET',
          error: 'Bad Request',
          message: 'Request target must not contain a fragment'
        }, path)
      }
    }
    t.assert.strictEqual(upstreamRequests, 0)
    t.assert.strictEqual(getUpstream.mock.callCount(), 0)
    t.assert.strictEqual(getUpstreamAsync.mock.callCount(), 0)
    t.assert.strictEqual(queryString.mock.callCount(), 0)

    // Encoded hashes are ordinary data, and a valid request still works after rejection.
    const path = '/data/encoded%23value?value=one%23two'
    const response = await request(port, path)
    t.assert.strictEqual(response.statusCode, 200)
    t.assert.strictEqual(response.body, path)
    t.assert.strictEqual(upstreamRequests, 1)
  })
}

test('fragment rejection uses the custom onError handler', async (t) => {
  const app = Fastify()
  t.after(() => app.close())
  app.register(From)
  const onError = t.mock.fn((reply, { error }) => {
    t.assert.strictEqual(error.statusCode, 400)
    t.assert.strictEqual(error.code, 'FST_REPLY_FROM_INVALID_REQUEST_TARGET')
    reply.code(400).send('invalid target')
  })
  app.get('/data', (_req, reply) => reply.from('/upstream', { onError }))
  await app.listen({ port: 0, host: '127.0.0.1' })

  const response = await request(app.server.address().port, '/data#fragment')
  t.assert.strictEqual(response.statusCode, 400)
  t.assert.strictEqual(response.body, 'invalid target')
  t.assert.strictEqual(onError.mock.callCount(), 1)
})

test('fragments in developer-supplied source URLs remain supported', async (t) => {
  const upstream = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/plain; charset=utf-8')
    res.end(req.url)
  })
  const app = Fastify()
  t.after(async () => {
    await app.close()
    await new Promise(resolve => upstream.close(resolve))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  app.register(From, { base: `http://127.0.0.1:${upstream.address().port}`, destroyAgent: true })
  app.get('/data', (_req, reply) => reply.from('/upstream?value=one#fragment'))

  const response = await app.inject('/data')
  t.assert.strictEqual(response.statusCode, 200)
  t.assert.strictEqual(response.body, '/upstream?value=one')
})
