import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePortArg } from '../shared/port-arg.ts';

test('port arguments accept decimal TCP ports and fall back for invalid values', () => {
  const fallback = 8090;
  for (const value of ['1', '8091', '65535']) {
    assert.equal(parsePortArg([`--port=${value}`], fallback), Number(value));
    assert.equal(parsePortArg(['--port', value], fallback), Number(value));
  }
  for (const value of ['', '0', '-1', '65536', '1.5', 'Infinity', '0x50', '1e3']) {
    assert.equal(parsePortArg([`--port=${value}`], fallback), fallback);
    assert.equal(parsePortArg(['--port', value], fallback), fallback);
  }
  assert.equal(parsePortArg(['--port'], fallback), fallback);
  assert.equal(parsePortArg([], fallback), fallback);
});
