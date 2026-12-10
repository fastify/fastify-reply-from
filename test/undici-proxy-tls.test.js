'use strict'

const { test } = require('node:test')
const { createServer: createHttpServer } = require('node:http')
const { createServer: createHttpsServer } = require('node:https')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { createProxy } = require('proxy')
const Fastify = require('fastify')
const replyFrom = require('..')

const cert = readFileSync(join(__dirname, 'fixtures', 'localhost.cert'), 'utf8')
const key = readFileSync(join(__dirname, 'fixtures', 'localhost.key'))

test('undici proxy applies upstream TLS options', async (t) => {
  let upstreamHits = 0
  let proxyConnects = 0
  const upstream = createHttpsServer({ cert, key }, (_req, res) => {
    upstreamHits++
    res.end('ok')
  })
  const proxy = createProxy(createHttpServer())
  proxy.on('connect', () => { proxyConnects++ })

  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => upstream.close())
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => proxy.close())

  const base = `https://127.0.0.1:${upstream.address().port}`
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`
  const cases = [
    { name: 'default TLS rejects the untrusted upstream', options: {}, status: 500, hits: 0 },
    { name: 'null TLS options retain the default', options: { tls: null }, status: 500, hits: 0 },
    { name: 'documented tls.ca trusts the upstream', options: { tls: { ca: cert } }, status: 200, hits: 1 },
    { name: 'requestTls.ca still trusts the upstream', options: { requestTls: { ca: cert } }, status: 200, hits: 1 },
    {
      name: 'documented tls.checkServerIdentity rejects the upstream',
      options: { tls: { ca: cert, checkServerIdentity: () => new Error('pin rejected') } },
      status: 500,
      hits: 0
    },
    {
      name: 'tls.ca takes precedence over a conflicting requestTls.ca',
      options: { tls: { ca: [] }, requestTls: { ca: cert } },
      status: 500,
      hits: 0
    },
    {
      name: 'non-conflicting requestTls options are retained',
      options: { tls: { ca: cert }, requestTls: { servername: 'not-localhost.example' } },
      status: 500,
      hits: 0
    }
  ]

  for (const { name, options, status, hits } of cases) {
    await t.test(name, async (t) => {
      const app = Fastify()
      app.register(replyFrom, { base, undici: { proxy: proxyUrl, ...options }, destroyAgent: true })
      app.get('/', (_req, reply) => reply.from('/'))
      t.after(() => app.close())

      const beforeHits = upstreamHits
      const beforeConnects = proxyConnects
      const response = await app.inject('/')
      t.assert.strictEqual(response.statusCode, status)
      t.assert.strictEqual(upstreamHits - beforeHits, hits)
      t.assert.ok(proxyConnects > beforeConnects)
    })
  }
})
