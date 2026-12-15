import assert from 'node:assert/strict';
import { test } from 'node:test';

import { renderDeviceQr } from '../bin/device-qr.js';

const pending = { verification_url: 'https://cuecue.cn/a/device?user_code=ABCD-WXYZ', user_code: 'ABCD-WXYZ' };

test('renders both canonical device verification URL forms in a wide terminal', () => {
  for (const verification_url of [pending.verification_url, pending.verification_url + '&tenant_device_registration=1']) {
    const qr = renderDeviceQr({ ...pending, verification_url }, 80, 30);
    assert.match(qr, /^\x1b\[97;107m▀+\x1b\[0m\n/u);
    assert.ok(qr.split('\n').every(line => line.endsWith('\x1b[0m')));
  }
});

test('omits the QR when its quiet zone and matrix cannot fit the terminal', () => {
  for (const [columns, rows] of [[25, 30], [80, 8], [undefined, 30], [80, undefined]]) {
    assert.equal(renderDeviceQr(pending, columns, rows), undefined);
  }
});

test('omits the QR for a noncanonical or mismatched verification URL', () => {
  for (const verification_url of [
    'http://cuecue.cn/a/device?user_code=ABCD-WXYZ',
    'https://example.invalid/a/device?user_code=ABCD-WXYZ',
    'https://cuecue.cn/a/device?user_code=AAAA-WXYZ',
    'https://cuecue.cn/a/device?user_code=ABCD-WXYZ&device_code=synthetic',
    pending.verification_url + '&tenant_device_registration=0',
  ]) {
    assert.equal(renderDeviceQr({ ...pending, verification_url }, 80, 30), undefined);
  }
});
