'use strict';

// Fake fetch for github.js and CLI tests. The handler receives a recorded
// request and returns either a Response or {status, body}. No network.

function jsonResponse(status, body) {
  // 204/205/304 responses must not carry a body: the Fetch Response
  // constructor throws when a body is present for these statuses. A `null`
  // body must stay null rather than becoming the string 'null'.
  if (status === 204 || status === 205 || status === 304 || body === undefined || body === null) {
    return new Response(null, {
      status,
      headers: body === null || body === undefined ? undefined : { 'content-type': 'application/json' },
    });
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createFakeFetch(handler) {
  const calls = [];
  const fakeFetch = async (url, init) => {
    const requestInit = init || {};
    const parsed = new URL(url);
    const method = (requestInit.method || 'GET').toUpperCase();
    const record = {
      url,
      method,
      path: parsed.pathname,
      query: Object.fromEntries(parsed.searchParams.entries()),
      headers: requestInit.headers || {},
      body: typeof requestInit.body === 'string' ? JSON.parse(requestInit.body) : undefined,
    };
    calls.push(record);
    const result = await handler(record);
    if (result instanceof Response) return result;
    if (result && typeof result.status === 'number') return jsonResponse(result.status, result.body);
    return jsonResponse(200, result === undefined ? null : result);
  };
  fakeFetch.calls = calls;
  return fakeFetch;
}

module.exports = { createFakeFetch, jsonResponse };
