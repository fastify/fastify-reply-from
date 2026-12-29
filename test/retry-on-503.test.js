'use strict'

const { test } = require('node:test')
const Fastify = require('fastify')
const { request } = require('undici')
const From = require('..')
const http = require('node:http')

function createTargetServer (withRetryAfterHeader, stopAfter = 1) {
  let requestCount = 0
  return http.createServer((_req, res) => {
    if (requestCount++ < stopAfter) {
      res.statusCode = 503
      res.setHeader('Content-Type', 'text/plain')
      if (withRetryAfterHeader) {
        res.setHeader('Retry-After', 0)
      }
      return res.end('This Service is Unavailable')
    }
    res.statusCode = 205
    res.setHeader('Content-Type', 'text/plain')
    return res.end(`Hello World ${requestCount}!`)
  })
}

test('Should retry on 503 HTTP error', async function (t) {
  t.plan(3)
  const target = createTargetServer()
  await new Promise(resolve => target.listen({ port: 0 }, resolve))
  t.after(() => target.close())

  const instance = Fastify()

  instance.register(From, {
    base: `http://localhost:${target.address().port}`
  })

  instance.get('/', (_request, reply) => {
    reply.from()
  })

  t.after(() => instance.close())
  await instance.listen({ port: 0 })

  const res = await request(`http://localhost:${instance.server.address().port}`)
  t.assert.strictEqual(res.headers['content-type'], 'text/plain')
  t.assert.strictEqual(res.statusCode, 205)
  t.assert.strictEqual(await res.body.text(), 'Hello World 2!')
})

test('Should retry on 503 HTTP error with Retry-After response header', async function (t) {
  t.plan(3)
  const target = createTargetServer(true)
  await new Promise(resolve => target.listen({ port: 0 }, resolve))
  t.after(() => target.close())

  const instance = Fastify()

  instance.register(From, {
    base: `http://localhost:${target.address().port}`
  })

  instance.get('/', (_request, reply) => {
    reply.from()
  })

  t.after(() => instance.close())
  await instance.listen({ port: 0 })

  const res = await request(`http://localhost:${instance.server.address().port}`)
  t.assert.strictEqual(res.headers['content-type'], 'text/plain')
  t.assert.strictEqual(res.statusCode, 205)
  t.assert.strictEqual(await res.body.text(), 'Hello World 2!')
})

// A target that answers 503 with the given Retry-After once, then 205.
// It records when each request arrived.
function createTimedTarget (retryAfter) {
  const hits = []
  const server = http.createServer((_req, res) => {
    hits.push(Date.now())
    if (hits.length === 1) {
      res.statusCode = 503
      res.setHeader('Retry-After', retryAfter)
      return res.end('This Service is Unavailable')
    }
    res.statusCode = 205
    return res.end('ok')
  })
  return { server, hits }
}

async function proxyTo (t, target, opts = {}) {
  await new Promise(resolve => target.listen({ port: 0 }, resolve))
  t.after(() => target.close())

  const instance = Fastify()
  instance.register(From, {
    base: `http://localhost:${target.address().port}`,
    ...opts
  })
  instance.get('/', (_request, reply) => {
    reply.from()
  })
  t.after(() => instance.close())
  await instance.listen({ port: 0 })
  return `http://localhost:${instance.server.address().port}`
}

test('Should wait the number of seconds in Retry-After before retrying', async function (t) {
  t.plan(2)
  const { server, hits } = createTimedTarget('1')
  const res = await request(await proxyTo(t, server))
  t.assert.strictEqual(res.statusCode, 205)
  t.assert.ok(hits[1] - hits[0] >= 900, `waited ${hits[1] - hits[0]}ms`)
})

test('Should wait until the HTTP-date in Retry-After before retrying', async function (t) {
  t.plan(3)
  const { server, hits } = createTimedTarget(new Date(Date.now() + 2000).toUTCString())
  const res = await request(await proxyTo(t, server))
  t.assert.strictEqual(res.statusCode, 205)
  // the HTTP-date has a resolution of one second
  t.assert.ok(hits[1] - hits[0] >= 900, `waited ${hits[1] - hits[0]}ms`)
  t.assert.ok(hits[1] - hits[0] < 10000, `waited ${hits[1] - hits[0]}ms`)
})

test('Should retry right away when the Retry-After HTTP-date is in the past', async function (t) {
  t.plan(2)
  const { server, hits } = createTimedTarget(new Date(Date.now() - 60000).toUTCString())
  const res = await request(await proxyTo(t, server))
  t.assert.strictEqual(res.statusCode, 205)
  t.assert.ok(hits[1] - hits[0] < 1000, `waited ${hits[1] - hits[0]}ms`)
})

test('Should use the default delay when Retry-After is not a number or a date', async function (t) {
  t.plan(2)
  const { server, hits } = createTimedTarget('soon')
  const res = await request(await proxyTo(t, server))
  t.assert.strictEqual(res.statusCode, 205)
  t.assert.ok(hits[1] - hits[0] < 1000, `waited ${hits[1] - hits[0]}ms`)
})

const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const two = (n) => String(n).padStart(2, '0')

// the three HTTP-date formats of RFC 9110, 5.6.7
function httpDates (time) {
  const d = new Date(time)
  const clock = `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`
  const day = weekdays[d.getUTCDay()]
  const month = months[d.getUTCMonth()]
  return {
    'IMF-fixdate': d.toUTCString(),
    'RFC 850': `${day}, ${two(d.getUTCDate())}-${month}-${two(d.getUTCFullYear() % 100)} ${clock} GMT`,
    asctime: `${day.slice(0, 3)} ${month} ${String(d.getUTCDate()).padStart(2, ' ')} ${clock} ${d.getUTCFullYear()}`
  }
}

async function defaultDelayFor (t, retryAfter) {
  const { server } = createTimedTarget(retryAfter)
  const delays = []
  const url = await proxyTo(t, server, {
    retryDelay: ({ req, res, err, attempt, getDefaultDelay }) => {
      const delay = getDefaultDelay(req, res, err, attempt)
      delays.push(delay)
      // do not wait for the real delay in the test
      return delay === null ? null : 1
    }
  })
  const res = await request(url)
  return { statusCode: res.statusCode, delay: delays[0] }
}

test('getDefaultDelay returns the Retry-After delay in milliseconds', async function (t) {
  const cases = [
    ['2', 2000],
    ['30', 30000],
    ['0', 1],
    [' 5 ', 5000],
    // the delay is at most 30 seconds
    ['31', 30000],
    ['2592000', 30000],
    ['99999999999999999999', 30000],
    ['Fri, 31 Dec 9999 23:59:59 GMT', 30000]
  ]
  t.plan(cases.length * 2)
  for (const [retryAfter, expected] of cases) {
    const { statusCode, delay } = await defaultDelayFor(t, retryAfter)
    t.assert.strictEqual(statusCode, 205)
    t.assert.strictEqual(delay, expected, `Retry-After: ${retryAfter}`)
  }
})

test('getDefaultDelay reads every HTTP-date format', async function (t) {
  const dates = httpDates(Date.now() + 10000)
  t.plan(Object.keys(dates).length)
  for (const [format, retryAfter] of Object.entries(dates)) {
    const { delay } = await defaultDelayFor(t, retryAfter)
    // the date has a resolution of one second
    t.assert.ok(delay > 8000 && delay <= 10000, `${format} (${retryAfter}) gave ${delay}`)
  }
})

test('getDefaultDelay uses the default backoff for a Retry-After that is not seconds or a date', async function (t) {
  const values = ['soon', '5.5', '+5', '-1', '1e3', '2,3', 'Tue 5', 'May 5', '5 May', 'a 2099', 'x 3000', 'Infinity 1']
  t.plan(values.length)
  for (const retryAfter of values) {
    const { delay } = await defaultDelayFor(t, retryAfter)
    // the default is 42 * Math.random() * (retries + 1); 1 ms is what a date in the past gives
    t.assert.ok(delay > 0 && delay <= 42 && delay !== 1, `Retry-After: ${retryAfter} gave ${delay}`)
  }
})

test('Should abort if server is always returning 503', async function (t) {
  t.plan(2)
  const target = createTargetServer(true, Number.MAX_SAFE_INTEGER)
  await new Promise(resolve => target.listen({ port: 0 }, resolve))
  t.after(() => target.close())

  const instance = Fastify()

  instance.register(From, {
    base: `http://localhost:${target.address().port}`
  })

  instance.get('/', (_request, reply) => {
    reply.from()
  })

  t.after(() => instance.close())
  await instance.listen({ port: 0 })

  await request(`http://localhost:${instance.server.address().port}`)
  await request(`http://localhost:${instance.server.address().port}`)
  await request(`http://localhost:${instance.server.address().port}`)
  await request(`http://localhost:${instance.server.address().port}`)
  const result = await request(`http://localhost:${instance.server.address().port}`)
  t.assert.strictEqual(result.statusCode, 503)
  t.assert.strictEqual(await result.body.text(), 'This Service is Unavailable')
})

test('Should not retry on 503 HTTP error when maxRetriesOn503 is 0 at plugin level', async function (t) {
  t.plan(2)
  const target = createTargetServer(false, 1)
  await new Promise(resolve => target.listen({ port: 0 }, resolve))
  t.after(() => target.close())

  const instance = Fastify()

  instance.register(From, {
    base: `http://localhost:${target.address().port}`,
    maxRetriesOn503: 0
  })

  instance.get('/', (_request, reply) => {
    reply.from()
  })

  t.after(() => instance.close())
  await instance.listen({ port: 0 })

  const res = await request(`http://localhost:${instance.server.address().port}`)
  t.assert.strictEqual(res.statusCode, 503)
  t.assert.strictEqual(await res.body.text(), 'This Service is Unavailable')
})

test('Should not retry on 503 HTTP error when maxRetriesOn503 is 0 at reply.from level', async function (t) {
  t.plan(2)
  const target = createTargetServer(false, 1)
  await new Promise(resolve => target.listen({ port: 0 }, resolve))
  t.after(() => target.close())

  const instance = Fastify()

  instance.register(From, {
    base: `http://localhost:${target.address().port}`
  })

  instance.get('/', (_request, reply) => {
    reply.from('', { maxRetriesOn503: 0 })
  })

  t.after(() => instance.close())
  await instance.listen({ port: 0 })

  const res = await request(`http://localhost:${instance.server.address().port}`)
  t.assert.strictEqual(res.statusCode, 503)
  t.assert.strictEqual(await res.body.text(), 'This Service is Unavailable')
})
