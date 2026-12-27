import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isLikelyValidDiskImageFile } from './hostProbe.js';
import { isSafeDownloadUrl, qemuInstaller, verifySha256IfProvided } from './qemuInstaller.js';

test('isSafeDownloadUrl allows HTTPS public hosts and blocks HTTP, loopback, RFC1918, and metadata URLs', () => {
  assert.equal(isSafeDownloadUrl('https://github.com/example/qemu/releases/download/v1/qemu.tar.xz'), true);
  assert.equal(isSafeDownloadUrl('https://dl.google.com/android/image.zip'), true);
  assert.equal(isSafeDownloadUrl('http://github.com/example/qemu.tar.xz'), false);
  assert.equal(isSafeDownloadUrl('https://127.0.0.1/image.img'), false);
  assert.equal(isSafeDownloadUrl('https://192.168.1.50/image.img'), false);
  assert.equal(isSafeDownloadUrl('https://169.254.169.254/latest/meta-data'), false);
  assert.equal(isSafeDownloadUrl('file:///etc/passwd'), false);
});

test('verifySha256IfProvided verifies exact SHA-256 checksums and rejects mismatches/bad format', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moon-sha-'));
  const file = path.join(tmpDir, 'sample.bin');
  const content = Buffer.from('moon-studio-cloudphone-checksum-test');
  fs.writeFileSync(file, content);
  const expected = crypto.createHash('sha256').update(content).digest('hex');

  try {
    const noCheck = await verifySha256IfProvided(file, undefined);
    assert.equal(noCheck.ok, true);
    assert.equal(noCheck.actual, expected);

    const match = await verifySha256IfProvided(file, expected);
    assert.equal(match.ok, true);

    const mismatch = await verifySha256IfProvided(file, '0'.repeat(64));
    assert.equal(mismatch.ok, false);
    assert.ok(mismatch.error?.includes('SHA-256'));

    const invalid = await verifySha256IfProvided(file, 'not-a-sha');
    assert.equal(invalid.ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isLikelyValidDiskImageFile rejects empty, tiny, or HTML error files and accepts binary >= 1MB', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moon-img-'));
  try {
    const emptyFile = path.join(tmpDir, 'empty.img');
    fs.writeFileSync(emptyFile, Buffer.alloc(0));
    assert.equal(isLikelyValidDiskImageFile(emptyFile), false);

    const htmlFile = path.join(tmpDir, 'bad.img');
    const htmlBuf = Buffer.concat([Buffer.from('<!DOCTYPE html><html>error</html>'), Buffer.alloc(2 * 1024 * 1024)]);
    fs.writeFileSync(htmlFile, htmlBuf);
    assert.equal(isLikelyValidDiskImageFile(htmlFile), false);

    const goodFile = path.join(tmpDir, 'good.img');
    const goodBuf = Buffer.alloc(2 * 1024 * 1024, 0xaa);
    fs.writeFileSync(goodFile, goodBuf);
    assert.equal(isLikelyValidDiskImageFile(goodFile), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('qemuInstaller exposes valid state shape and locks duplicate concurrent startSetup calls', async () => {
  const s1 = qemuInstaller.startSetup();
  const s2 = qemuInstaller.startSetup();
  assert.equal(s1.running, true);
  assert.equal(s2.running, true);
  assert.equal(s1.startedAt, s2.startedAt);
  // Wait briefly for container inspection to settle
  await new Promise((r) => setTimeout(r, 1200));
  const after = qemuInstaller.getState();
  assert.ok(
    [
      'Checking Environment',
      'Downloading QEMU',
      'Installing QEMU',
      'Downloading Android 15 Image',
      'Configuring Runtime',
      'Verifying QEMU',
      'Ready',
      'Installation Failed',
    ].includes(after.phase),
  );
  assert.equal(after.bytesDownloaded, null);
});
