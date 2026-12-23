import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { rateLimit } from '../src/middleware/rate-limit.js';

function call(limit, ip) {
  const headers = {};
  let error;
  limit({ ip }, { setHeader: (name, value) => (headers[name] = value) }, (e) => (error = e));
  return { error, headers };
}

describe('rateLimit', () => {
  it('lets a device through up to the cap, then refuses it with a retry time', () => {
    const limit = rateLimit({ name: 'test', max: 3, windowMs: 60_000 });

    for (let i = 0; i < 3; i++) assert.equal(call(limit, '1.2.3.4').error, undefined);

    const { error, headers } = call(limit, '1.2.3.4');
    assert.equal(error?.status ?? error?.statusCode, 429);
    assert.equal(error?.code, 'rate_limited');
    assert.ok(Number(headers['Retry-After']) > 0);
  });

  it('counts each device on its own', () => {
    const limit = rateLimit({ name: 'test', max: 1, windowMs: 60_000 });
    assert.equal(call(limit, '10.0.0.1').error, undefined);
    assert.equal(call(limit, '10.0.0.2').error, undefined);
    assert.ok(call(limit, '10.0.0.1').error);
  });
});
