'use strict'

const t = require('node:test')
const Fastify = require('fastify')
const { request } = require('undici')
const From = require('..')
const http = require('node:http')

async function proxyVary (t, { replyVary, upstreamVary, rewriteHeaders }) {
  const target = http.createServer((req, res) => {
    if (upstreamVary !== undefined) {
      res.setHeader('vary', upstreamVary)
    }
    res.end('hello world')
  })
  await new Promise(resolve => target.listen({ port: 0 }, resolve))
  t.after(() => target.close())

  const instance = Fastify()
  instance.register(From)
  instance.addHook('onRequest', async (_request, reply) => {
    if (replyVary !== undefined) {
      reply.header('vary', replyVary)
    }
  })
  instance.get('/', (_request, reply) => {
    reply.from(`http://localhost:${target.address().port}`, rewriteHeaders ? { rewriteHeaders } : {})
  })
  await instance.listen({ port: 0 })
  t.after(() => instance.close())

  const result = await request(`http://localhost:${instance.server.address().port}`)
  t.assert.strictEqual(await result.body.text(), 'hello world')
  return result.headers.vary
}

t.test('keeps the Vary of the reply and adds the Vary of the upstream', async (t) => {
  t.assert.strictEqual(await proxyVary(t, { replyVary: 'Origin', upstreamVary: 'accept-encoding' }), 'Origin, accept-encoding')
})

t.test('does not repeat a field name that both Vary headers list', async (t) => {
  t.assert.strictEqual(await proxyVary(t, { replyVary: 'Origin, Accept-Encoding', upstreamVary: 'accept-encoding, accept-language' }), 'Origin, Accept-Encoding, accept-language')
})

t.test('sends Vary: * when either Vary is *', async (t) => {
  t.assert.strictEqual(await proxyVary(t, { replyVary: 'Origin', upstreamVary: '*' }), '*')
  t.assert.strictEqual(await proxyVary(t, { replyVary: '*', upstreamVary: 'accept-encoding' }), '*')
})

t.test('sends the Vary of the upstream when the reply has none', async (t) => {
  t.assert.strictEqual(await proxyVary(t, { upstreamVary: 'accept-encoding' }), 'accept-encoding')
})

t.test('keeps the Vary of the reply when the upstream sends none', async (t) => {
  t.assert.strictEqual(await proxyVary(t, { replyVary: 'Origin' }), 'Origin')
})

t.test('adds every Vary line that the upstream sends', async (t) => {
  t.assert.strictEqual(await proxyVary(t, { replyVary: 'Origin', upstreamVary: ['accept-encoding', 'accept-language'] }), 'Origin, accept-encoding, accept-language')
})

t.test('adds a Vary that rewriteHeaders returns', async (t) => {
  const rewriteHeaders = (headers) => ({ ...headers, Vary: 'Accept-Language' })
  t.assert.strictEqual(await proxyVary(t, { replyVary: 'Origin', rewriteHeaders }), 'Origin, Accept-Language')
})
