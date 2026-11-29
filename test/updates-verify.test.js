'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pickAsset, parseChecksum, planSelfApply } = require('../server/updates');

const zip = { name: 'uiable.zip', browser_download_url: 'https://example.test/uiable.zip', size: 10 };
const sums = { name: 'checksums.txt', browser_download_url: 'https://example.test/checksums.txt' };

test('updates: planSelfApply requires a packaged asset and a checksum; drops tarball fallback', () => {
  const ok = planSelfApply({ tag_name: 'v1.2.9', assets: [zip, sums] }, { current: '1.2.8' });
  assert.equal(ok.latest, '1.2.9');
  assert.equal(ok.url, zip.browser_download_url);
  assert.equal(ok.pkg.name, 'uiable.zip');
  assert.equal(ok.sum.name, 'checksums.txt');

  assert.throws(() => planSelfApply({ tag_name: 'v1.2.9', assets: [zip] }, { current: '1.2.8' }), /checksum/i);
  assert.throws(
    () => planSelfApply({ tag_name: 'v1.2.9', tarball_url: 'https://example.test/tarball', assets: [] }, { current: '1.2.8' }),
    /tarball fallback|No downloadable/i
  );
  assert.throws(
    () => planSelfApply({ tag_name: 'v1.2.8', assets: [zip, sums] }, { current: '1.2.8' }),
    /up to date/i
  );
  const pin = planSelfApply({ tag_name: 'v1.2.8', assets: [zip, sums] }, { current: '1.2.8', pin: '1.2.8' });
  assert.equal(pin.latest, '1.2.8');
});

test('updates: parseChecksum reads checksums.txt and bare hashes', () => {
  const txt = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  uiable.zip\n';
  assert.equal(parseChecksum(txt, 'uiable.zip'), 'a'.repeat(64));
  assert.equal(parseChecksum('BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB\n', 'uiable.zip'), 'b'.repeat(64));
  assert.equal(pickAsset({ assets: [zip, sums] }).sum.name, 'checksums.txt');
  assert.equal(pickAsset({ assets: [zip] }).sum, null);
});
