'use strict'

const http2 = require('node:http2')
const fp = require('fastify-plugin')
const { LruMap } = require('toad-cache')
const querystring = require('fast-querystring')
const fastContentTypeParse = require('fast-content-type-parse')
const Stream = require('node:stream')
const buildRequest = require('./lib/request')
const {
  filterPseudoHeaders,
  copyHeaders,
  stripHttp1ConnectionHeaders,
  buildURL
} = require('./lib/utils')

const {
  TimeoutError,
  ServiceUnavailableError,
  GatewayTimeoutError,
  ConnectionResetError,
  ConnectTimeoutError,
  UndiciSocketError,
  InternalServerError,
  BadGatewayError,
  InvalidRequestTargetError
} = require('./lib/errors')

const { NGHTTP2_CANCEL } = http2.constants

const fastifyReplyFrom = fp(function from (fastify, opts, next) {
  const contentTypesToEncode = new Set([
    'application/json',
    ...(opts.contentTypesToEncode || [])
  ])

  const retryMethods = new Set(opts.retryMethods || [
    'GET', 'HEAD', 'OPTIONS', 'TRACE'])

  const cache = opts.disableCache ? undefined : new LruMap(opts.cacheURLs || 100)
  const base = opts.base
  const requestBuilt = buildRequest({
    http: opts.http,
    http2: opts.http2,
    base,
    sessionTimeout: opts.sessionTimeout,
    undici: opts.undici,
    globalAgent: opts.globalAgent,
    destroyAgent: opts.destroyAgent
  })

  const isHttp2 = !!opts.http2
  if (requestBuilt instanceof Error) {
    next(requestBuilt)
    return
  }
  const { request, close, retryOnError } = requestBuilt
  const disableRequestLogging = opts.disableRequestLogging || false
  const defaultRetriesCount = opts.retriesCount || 0
  const defaultMaxRetriesOn503 = opts.maxRetriesOn503 ?? 10
  const defaultRetryDelay = opts.retryDelay || undefined

  const context = {
    cache,
    base,
    isHttp2,
    request,
    retryOnError,
    disableRequestLogging,
    contentTypesToEncode,
    retryMethods,
    defaultRetriesCount,
    defaultMaxRetriesOn503,
    defaultRetryDelay
  }

  fastify.decorateReply('from', function (source, opts) {
    opts = opts || {}
    const getUpstream = opts.getUpstream || upstreamNoOp
    const onError = opts.onError || onErrorDefault
    const requestUrl = this.request.raw.url

    // Fragments are not valid in HTTP request targets. Reject them before
    // resolving the upstream or interpreting the path and query differently.
    if (requestUrl.includes('#')) {
      onError(this, { error: new InvalidRequestTargetError() })
      return this
    }

    if (!source) {
      const queryIndex = requestUrl.indexOf('?')
      source = queryIndex >= 0 ? requestUrl.substring(0, queryIndex) : requestUrl
    }

    const dest = getUpstream(this.request, base)
    if (dest && typeof dest.then === 'function') {
      dest.then(
        (resolvedDest) => {
          if (this.request.raw.aborted || this.raw.destroyed) {
            return
          }
          try {
            handleDest(this, resolvedDest, source, opts, context)
          } catch (err) {
            onError(this, { error: err })
          }
        },
        (err) => {
          this.request.log.warn(err, 'getUpstream errored')
          onError(this, { error: err })
        }
      )
    } else {
      handleDest(this, dest, source, opts, context)
    }
    return this
  })

  fastify.addHook('onReady', (done) => {
    if (isFastifyMultipartRegistered(fastify)) {
      fastify.log.warn('@fastify/reply-from might not behave as expected when used with @fastify/multipart')
    }
    done()
  })

  fastify.onClose((_fastify, next) => {
    close()
    // let the event loop do a full run so that it can
    // actually destroy those sockets
    setImmediate(next)
  })
  next()
}, {
  fastify: '5.x',
  name: '@fastify/reply-from'
})

function getQueryString (search, reqUrl, opts, request) {
  if (typeof opts.queryString === 'function') {
    const qs = opts.queryString(search, reqUrl, request)
    return qs ? '?' + qs : ''
  }

  if (opts.queryString) {
    const qs = querystring.stringify(opts.queryString)
    return qs ? '?' + qs : ''
  }

  if (search.length > 0) {
    return search
  }

  const queryIndex = reqUrl.indexOf('?')

  if (queryIndex > 0) {
    return reqUrl.slice(queryIndex)
  }

  return ''
}

function headersNoOp (headers, _originalReq) {
  return headers
}

function requestHeadersNoOp (_originalReq, headers) {
  return headers
}

function upstreamNoOp (_req, base) {
  return base
}

function onErrorDefault (reply, { error }) {
  reply.send(error)
}

function isFastifyMultipartRegistered (fastify) {
  return fastify.hasPlugin('@fastify/multipart')
}

// Longest delay taken from a Retry-After header, the default maxTimeout of
// undici's RetryHandler. It is also below what setTimeout accepts.
const MAX_RETRY_AFTER_DELAY = 30 * 1000
// IMF-fixdate and RFC 850 end with GMT, asctime with the year
const HTTP_DATE = /^[a-z]{3,9}\b.*\d\d:\d\d:\d\d( GMT| \d{4})$/i

// Retry-After is either a number of seconds or an HTTP-date (RFC 9110, 10.2.3).
// Returns the delay in milliseconds, or null if the value can't be used.
function parseRetryAfter (value) {
  if (!value) {
    return null
  }
  const text = String(value).trim()
  let delay = NaN
  if (/^\d+$/.test(text)) {
    delay = Number(text) * 1000
  } else if (HTTP_DATE.test(text)) {
    // asctime has no time zone, and it is in GMT
    delay = Date.parse(text.endsWith('GMT') ? text : `${text} GMT`) - Date.now()
  }
  // 0 would be read as "do not retry"
  return Number.isNaN(delay) ? null : Math.min(Math.max(1, delay), MAX_RETRY_AFTER_DELAY)
}

function createRequestRetry (requestImpl, reply, retryHandler) {
  function requestRetry (req, cb) {
    let retries = 0

    function run () {
      requestImpl(req, function (err, res) {
        const retryDelay = retryHandler(req, res, err, retries)
        if (!reply.sent && retryDelay) {
          return retry(retryDelay)
        }
        cb(err, res)
      })
    }

    function retry (after) {
      retries += 1
      setTimeout(run, after)
    }

    run()
  }

  return requestRetry
}

function handleDest (reply, dest, source, opts, context) {
  const {
    cache,
    isHttp2,
    request,
    retryOnError,
    disableRequestLogging,
    contentTypesToEncode,
    retryMethods
  } = context

  const req = reply.request.raw
  const method = opts.method || req.method
  const timeout = opts.timeout
  const onResponse = opts.onResponse
  const rewriteHeaders = opts.rewriteHeaders || headersNoOp
  const rewriteRequestHeaders = opts.rewriteRequestHeaders || requestHeadersNoOp
  const onError = opts.onError || onErrorDefault
  const retriesCount = opts.retriesCount ?? context.defaultRetriesCount
  const maxRetriesOn503 = opts.maxRetriesOn503 ?? context.defaultMaxRetriesOn503
  const retryDelay = opts.retryDelay || context.defaultRetryDelay

  // we leverage caching to avoid parsing the destination URL
  let url
  if (cache) {
    const cacheKey = JSON.stringify([dest, source])
    url = cache.get(cacheKey) || buildURL(source, dest)
    cache.set(cacheKey, url)
  } else {
    url = buildURL(source, dest)
  }

  const sourceHttp2 = req.httpVersionMajor === 2

  // Strip hop-by-hop headers (RFC 7230 Section 6.1) and every header name
  // listed in the client's Connection header, before rewriteRequestHeaders
  // runs. This removes the same set regardless of the upstream transport: the
  // http2 request path already did it via stripHttp1ConnectionHeaders, but the
  // default (undici) path only dropped Connection-listed names, so hop-by-hop
  // headers such as `te`, `proxy-connection`, `keep-alive` and `upgrade` were
  // forwarded to the upstream over the default transport. Doing it here also
  // keeps preventing clients from stripping headers the proxy itself adds.
  const headers = stripHttp1ConnectionHeaders(
    sourceHttp2 ? filterPseudoHeaders(req.headers) : req.headers
  )

  headers.host = url.host
  const qs = getQueryString(url.search, req.url, opts, reply.request)
  let body = ''

  if (opts.body !== undefined) {
    if (opts.body !== null) {
      if (typeof opts.body.pipe === 'function') {
        throw new Error('sending a new body as a stream is not supported yet')
      }

      if (opts.contentType) {
        body = opts.body
      } else {
        body = JSON.stringify(opts.body)
        opts.contentType = 'application/json'
      }

      headers['content-length'] = Buffer.byteLength(body)
      headers['content-type'] = opts.contentType
      // The new body is not the client's message, so the client's
      // Content-Encoding does not describe it.
      delete headers['content-encoding']
    } else {
      body = undefined
      headers['content-length'] = 0
      delete headers['content-type']
      delete headers['content-encoding']
    }
  } else if (reply.request.body !== undefined) {
    // Compare with undefined rather than test truthiness: a JSON body such
    // as null, 0, false or "" was parsed and must be forwarded too.
    if (reply.request.body instanceof Stream) {
      body = reply.request.body
      // The client's Content-Length describes the raw request. A preParsing
      // hook (such as request decompression) can replace the body with a
      // stream of a different length, so only the untouched raw request still
      // matches that header. For any other stream the length is unknown: drop
      // it and let the transport frame the body, otherwise the upstream is
      // told a length that the written bytes do not satisfy and the keep-alive
      // connection desyncs.
      //
      // The same goes for Content-Encoding: Fastify treats the stream a
      // preParsing hook returns as the decoded body (bodyLimit applies to it,
      // and `receivedEncodedLength` tracks the encoded bytes behind it). Request
      // decompression such as @fastify/compress replaces the body this way, so
      // forwarding the client's Content-Encoding would label decoded bytes as
      // compressed and break upstreams that decode request bodies. A hook that
      // passes the encoded bytes through unchanged can restore the header with
      // rewriteRequestHeaders.
      if (reply.request.body !== req) {
        delete headers['content-length']
        delete headers['content-encoding']
      }
    } else {
      // Per RFC 7231 §3.1.1.5 if this header is not present we MAY assume application/octet-stream
      let contentType = 'application/octet-stream'
      if (req.headers['content-type']) {
        const plainContentType = fastContentTypeParse.parse(req.headers['content-type'])
        contentType = plainContentType.type
      }

      const shouldEncodeJSON = contentTypesToEncode.has(contentType)
      // transparently support JSON encoding
      body = shouldEncodeJSON ? JSON.stringify(reply.request.body) : reply.request.body
      // update origin request headers after encoding
      headers['content-length'] = Buffer.byteLength(body)
      headers['content-type'] = contentType
      // A body serialized again is not encoded. A Buffer or string body is
      // forwarded as is, so it keeps the client's Content-Encoding.
      if (shouldEncodeJSON) {
        delete headers['content-encoding']
      }
    }
  }

  // according to https://datatracker.ietf.org/doc/html/rfc2616#section-4.3
  // fastify ignore message body when it's a GET or HEAD request
  // discussion: https://github.com/fastify/fastify/issues/953
  if (method === 'GET' || method === 'HEAD') {
    // body will be populated here only if opts.body is passed.
    // if we are doing that with a GET or HEAD request is a programmer error
    // and as such we can throw immediately.
    if (body) {
      throw new Error(`Rewriting the body when doing a ${method} is not allowed`)
    }
  }

  // The client's Content-Length describes the client's message, so it can
  // only be forwarded when that message is streamed through as is: every
  // other body had its length recomputed above. When nothing is written
  // (Fastify does not read the body of GET, HEAD, TRACE and other bodyless
  // methods), reset it. Otherwise the upstream waits for bytes that never
  // come and reads the next request on that keep-alive connection as the
  // rest of this body.
  if (!body && headers['content-length'] !== undefined) {
    headers['content-length'] = 0
  }

  !disableRequestLogging && reply.request.log.info({ source }, 'fetching from remote server')

  const requestHeaders = rewriteRequestHeaders(reply.request, headers)
  const contentLength = requestHeaders['content-length']
  let requestImpl

  const getDefaultDelay = (req, res, err, retries) => {
    if (retryMethods.has(method) && !contentLength) {
      // Magic number, so why not 42? We might want to make this configurable.
      let retryAfter = 42 * Math.random() * (retries + 1)

      const retryAfterHeader = parseRetryAfter(res?.headers['retry-after'])
      if (retryAfterHeader !== null) {
        retryAfter = retryAfterHeader
      }
      if (res && res.statusCode === 503 && req.method === 'GET') {
        if (retriesCount === 0 && retries < maxRetriesOn503) {
          return retryAfter
        }
      } else if (retriesCount > retries && err && err.code === retryOnError) {
        return retryAfter
      }
    }
    return null
  }

  if (retryDelay) {
    requestImpl = createRequestRetry(request, reply, (req, res, err, retries) => retryDelay({ err, req, res, attempt: retries, getDefaultDelay, retriesCount }))
  } else {
    requestImpl = createRequestRetry(request, reply, getDefaultDelay)
  }

  requestImpl({ method, url, qs, headers: requestHeaders, body, timeout }, (err, res) => {
    if (err) {
      reply.request.log.warn(err, 'response errored')
      if (!reply.sent) {
        if (err.code === 'ERR_HTTP2_STREAM_CANCEL' || err.code === 'ENOTFOUND') {
          onError(reply, { error: ServiceUnavailableError({ cause: err }) })
        } else if (err instanceof TimeoutError || err.code === 'UND_ERR_HEADERS_TIMEOUT') {
          onError(reply, { error: new GatewayTimeoutError({ cause: err }) })
        } else if (err.code === 'ECONNRESET') {
          onError(reply, { error: new ConnectionResetError({ cause: err }) })
        } else if (err.code === 'UND_ERR_SOCKET') {
          onError(reply, { error: new UndiciSocketError({ cause: err }) })
        } else if (err.code === 'UND_ERR_CONNECT_TIMEOUT') {
          onError(reply, { error: new ConnectTimeoutError({ cause: err }) })
        } else {
          onError(reply, { error: new InternalServerError(err.message, { cause: err }) })
        }
      }
      return
    }
    !disableRequestLogging && reply.request.log.info('response received')
    if (sourceHttp2) {
      copyHeaders(
        rewriteHeaders(stripHttp1ConnectionHeaders(res.headers), reply.request),
        reply
      )
    } else {
      // Strip hop-by-hop response headers (RFC 7230 Section 6.1) before
      // forwarding to the downstream client, the same way the http2 branch
      // already does. Otherwise the upstream's keep-alive, proxy-connection,
      // transfer-encoding and any header named in its own Connection header
      // leak to the client on the http1 path.
      copyHeaders(rewriteHeaders(stripHttp1ConnectionHeaders(res.headers), reply.request), reply)
      // An HTTP/1 connection cannot be reused until its request body has
      // been consumed. Close it if the upstream responds before that point.
      if (!req.complete) {
        reply.header('connection', 'close')
      }
    }
    try {
      reply.code(res.statusCode)
    } catch (err) {
      // Since we know `FST_ERR_BAD_STATUS_CODE` will be recieved
      onError(reply, { error: new BadGatewayError() })
      reply.request.log.warn(err, 'response has invalid status code')
    }
    if (reply.request.raw.aborted) {
      // the request could have been canceled before we got a response from the target
      // clean up the upstream stream to prevent leaks and skip sending a reply
      if (isHttp2) {
        res.stream.close(NGHTTP2_CANCEL)
      } else {
        res.stream.destroy()
      }
      // no need to send a reply for aborted requests or call the onResponse callback
      return
    }
    if (isHttp2) {
      // If the client goes away mid-response, Fastify destroys the upstream
      // stream, which resets it with NO_ERROR. On some Node.js versions
      // that reset is never sent and the upstream stream leaks, so cancel
      // it explicitly, as we do above for requests aborted earlier. This
      // also covers custom onResponse handlers that send res.stream.
      reply.raw.once('close', () => {
        if (!res.stream.closed) {
          res.stream.close(NGHTTP2_CANCEL)
        }
      })
    }
    if (onResponse) {
      onResponse(reply.request, reply, res)
    } else {
      reply.send(res.stream)
    }
  })
}

module.exports = fastifyReplyFrom
module.exports.default = fastifyReplyFrom
module.exports.fastifyReplyFrom = fastifyReplyFrom
