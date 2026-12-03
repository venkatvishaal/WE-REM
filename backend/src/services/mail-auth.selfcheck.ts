// Mail-auth tier self-check: real DKIM/ARC crypto via mailauth, keys generated per run, stub DNS (no network).
import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { dkimSign, sealMessage } from 'mailauth';
import { arcAccepted, decodeRawBase64, gmailAuthFromHeaders, tierCap, verifyRawMessage } from './mail-auth.service';

function keyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const p = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  return { pem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), txt: `v=DKIM1; k=rsa; p=${p}` };
}

const keys = {
  company: keyPair(),   // company.com   sel s1
  google: keyPair(),    // google.com    sel arc (the "real" sealer key published in DNS)
  attacker: keyPair(),  // attacker.com  sel a1, also used to forge d=google.com
  ms: keyPair(),        // outlook.com   sel arc
};
const dns: Record<string, string> = {
  's1._domainkey.company.com': keys.company.txt,
  'arc._domainkey.google.com': keys.google.txt,
  'a1._domainkey.attacker.com': keys.attacker.txt,
  'arc._domainkey.outlook.com': keys.ms.txt,
};
const resolver = async (name: string, rr: string) => {
  const v = rr === 'TXT' ? dns[name.toLowerCase()] : undefined;
  if (v) return [[v]];
  const err: any = new Error(`stub: ${rr} ${name} not found`);
  err.code = 'ENOTFOUND';
  throw err;
};

const base = [
  'From: Careers <careers@company.com>',
  'To: me@example.org',
  'Subject: Your application',
  'Date: Tue, 01 Dec 2026 10:00:00 +0000',
  'Message-ID: <abc@company.com>',
  '',
  'Unfortunately we will not be moving forward.',
  '',
].join('\r\n');

async function signed(msg: string): Promise<string> {
  const r = await dkimSign(msg, { signatureData: [{ signingDomain: 'company.com', selector: 's1', privateKey: keys.company.pem }] });
  return r.signatures + msg;
}

async function seal(msg: string, signingDomain: string, selector: string, pem: string, authResults: string, extra: { i?: number; cv?: string } = {}): Promise<string> {
  const headers = await sealMessage(msg, { signingDomain, selector, privateKey: pem, authResults, ...extra });
  return headers.toString() + msg;
}

const pick = (d: Record<string, unknown>) => ({ spf: d.spf, spfIpSource: d.spfIpSource });
const tierOf = async (raw?: string) => (await verifyRawMessage(raw, resolver as any)).authTier;
const AAR_ODA = 'mx.example.net; dkim=pass header.d=company.com; arc.oda=1';
const AAR_NO_ODA = 'mx.example.net; dkim=pass header.d=company.com';

async function main() {
  const dkimOk = await signed(base);
  assert.strictEqual(await tierOf(dkimOk), 'medium', 'verified DKIM signature -> medium');

  // Forwarded copy whose body was rewritten (DKIM breaks) and resealed by an allowlisted hop with oda=1 -> low
  const forwarded = base.replace('Unfortunately', 'Fwd: Unfortunately');
  const googleSealed = await seal(forwarded, 'google.com', 'arc', keys.google.pem, AAR_ODA);
  assert.strictEqual(await tierOf(googleSealed), 'medium', 'trusted ARC (allowlisted sealer, oda=1) -> medium');

  assert.strictEqual(await tierOf(await seal(forwarded, 'attacker.com', 'a1', keys.attacker.pem, AAR_ODA)), 'lowest', 'forged ARC through attacker domain -> lowest');
  assert.strictEqual(await tierOf(await seal(forwarded, 'google.com', 'arc', keys.attacker.pem, AAR_ODA)), 'lowest', 'd=google.com sealed with the wrong key -> lowest');
  assert.strictEqual(await tierOf(await seal(forwarded, 'google.com', 'arc', keys.google.pem, AAR_NO_ODA)), 'lowest', 'allowlisted sealer without oda=1 -> lowest');

  // Second hop by an allowlisted sealer that says the chain it received failed
  const cvFail = await seal(googleSealed, 'outlook.com', 'arc', keys.ms.pem, AAR_ODA, { i: 2, cv: 'fail' });
  assert.strictEqual(await tierOf(cvFail), 'lowest', 'cv=fail -> lowest');

  // Gap in 1..N: a hand-built i=3 header set over an i=1 chain
  const gapped = googleSealed.replace(/i=1;/g, 'i=3;');
  assert.strictEqual(arcAccepted(gapped, 'pass').ok, false, 'instance gap rejected by policy');
  assert.strictEqual(await tierOf(gapped), 'lowest', 'instance gap -> lowest');

  // 25 DKIM-Signature fields: mailauth verifies 20 and returns `neutral` for the rest; the newest AMS is exempt from that cap
  const many = await dkimSign(base, { signatureData: Array.from({ length: 25 }, () => ({ signingDomain: 'company.com', selector: 's1', privateKey: keys.company.pem })) });
  const manySealed = await seal(many.signatures + base, 'google.com', 'arc', keys.google.pem, AAR_ODA);
  const manyRes = await verifyRawMessage(manySealed, resolver as any);
  assert.ok((manyRes.detail.dkimCapNeutral as number) >= 1, 'signatures past the cap come back neutral');
  assert.strictEqual(manyRes.arcResult, 'pass', 'AMS still verified despite 25 DKIM signatures');
  assert.strictEqual(manyRes.authTier, 'medium', 'capped-neutral DKIM + trusted ARC -> medium (AMS is exempt from the cap)');
  assert.strictEqual(manyRes.viaArc, true, 'that medium rests on ARC, not the capped DKIM');
  assert.strictEqual(await tierOf(many.signatures + base), 'lowest', 'capped-neutral DKIM without trusted ARC -> lowest');
  assert.ok(((manyRes.detail.arc as any).chain as any[]).some((c) => c.i === 1), 'ARC chain persisted (non-enumerable on the result)');

  // A broken DKIM signature on forwarded mail: trusted ARC carries it to medium
  const brokenFwd = (await signed(base)).replace('Unfortunately', 'Fwd: Unfortunately');
  const brokenRes = await verifyRawMessage(await seal(brokenFwd, 'google.com', 'arc', keys.google.pem, AAR_ODA), resolver as any);
  assert.strictEqual(brokenRes.dkimResult, 'fail');
  assert.strictEqual(brokenRes.authTier, 'medium', 'dkim=fail + trusted ARC -> medium');
  assert.strictEqual(brokenRes.viaArc, true, 'medium rests on ARC alone');
  // dkim=fail and no trusted ARC -> lowest
  assert.strictEqual(await tierOf(brokenFwd), 'lowest', 'dkim=fail without trusted ARC -> lowest');

  // Realistic MIME (folded headers, QP, 8-bit UTF-8 and ISO-8859-1 bodies), signed byte-exact at test time
  const fixDir = path.join(__dirname, 'fixtures', 'mail');
  for (const f of fs.readdirSync(fixDir).filter((n) => n.endsWith('.eml'))) {
    const bytes = fs.readFileSync(path.join(fixDir, f));
    assert.ok(bytes.includes(Buffer.from([13, 10])), `${f} keeps CRLF line endings`);
    const sig = await dkimSign(bytes, { signatureData: [{ signingDomain: 'company.com', selector: 's1', privateKey: keys.company.pem }] });
    const signedBytes = Buffer.concat([Buffer.from(sig.signatures), bytes]);
    assert.strictEqual((await verifyRawMessage(signedBytes, resolver as any)).authTier, 'medium', `${f}: signed bytes -> medium`);
    // Flip one byte inside the body (not appended: an l= signature would ignore bytes past its length)
    const tampered = Buffer.from(signedBytes);
    const bodyStart = tampered.indexOf('\r\n\r\n') + 4;
    let at = bodyStart + Math.floor((tampered.length - bodyStart) / 2);
    while ([0x0d, 0x0a, 0x20, 0x09].includes(tampered[at])) at++; // whitespace changes can vanish under relaxed canonicalisation
    tampered[at] ^= 0x01;
    assert.strictEqual((await verifyRawMessage(tampered, resolver as any)).authTier, 'lowest', `${f}: body tamper -> lowest`);
    if (f.startsWith('latin1')) {
      // Lossy transport: ISO-8859-1 bytes forced through a UTF-8 JSON string no longer match the body hash
      assert.strictEqual((await verifyRawMessage(signedBytes.toString('utf8'), resolver as any)).authTier, 'lowest', 'latin1 via utf-8 string breaks DKIM (why rawBase64 exists)');
    }
  }

  // Strict base64: shape, then canonical round trip. Buffer.from alone would accept every one of the rejects.
  const status = (fn: () => unknown) => { try { fn(); return 200; } catch (e: any) { return e?.status ?? 500; } };
  for (const bad of ['!!!', 'aGVsbG8== garbage', 'aGVs=bG8', 'QR==', 'aGVsbG8', 'aGVs-bG8_', 'aGVsbG8=' + String.fromCharCode(0)]) {
    assert.strictEqual(status(() => decodeRawBase64(bad)), 400, `rawBase64 ${JSON.stringify(bad)} -> 400`);
  }
  assert.strictEqual(decodeRawBase64('aGVsbG8=').toString(), 'hello', 'valid base64 decodes');
  assert.strictEqual(decodeRawBase64('aGVs' + String.fromCharCode(13, 10) + 'bG8=').toString(), 'hello', 'RFC 4648 line breaks are allowed');
  assert.strictEqual(decodeRawBase64('').length, 0, 'empty decodes to empty (handler treats it as no raw)');

  // Tier caps, including `low` (no longer emitted by the webhook, kept for stored rows / future Gmail enforcement)
  assert.strictEqual(tierCap('low'), 0.8);
  assert.strictEqual(tierCap('medium'), 0.85);
  assert.strictEqual(tierCap('lowest'), 0.75);
  assert.strictEqual(tierCap('unknown'), 0.75);

  // Header text claiming success, no signature at all
  const bareClaim = 'Authentication-Results: mx.google.com; dkim=pass header.d=company.com; arc=pass\r\nARC-Authentication-Results: i=1; mx.google.com; arc=pass; arc.oda=1\r\n' + forwarded;
  assert.strictEqual(await tierOf(bareClaim), 'lowest', 'bare dkim=pass text without a signature -> lowest');
  assert.strictEqual(await tierOf(undefined), 'lowest', 'no raw -> unverified_claim (lowest)');
  assert.strictEqual((await verifyRawMessage(undefined)).detail.unverified_claim, true);

  // Gmail delivery-time verdicts: topmost header only, authserv-id exact
  assert.strictEqual(gmailAuthFromHeaders(['mx.google.com; dkim=pass header.i=@company.com; spf=fail; dmarc=pass']).authTier, 'medium', 'gmail dkim=pass -> medium (spf ignored)');
  assert.strictEqual(gmailAuthFromHeaders(['mx.google.com; dkim=pass header.i=@x.com; dmarc=fail']).authTier, 'lowest', 'gmail dmarc=fail -> lowest');
  assert.strictEqual(gmailAuthFromHeaders(['mx.google.com.evil.com; dkim=pass']).authTier, 'unknown', 'look-alike authserv-id ignored');
  assert.strictEqual(gmailAuthFromHeaders(['relay.evil.com; dkim=fail', 'mx.google.com; dkim=pass']).authTier, 'unknown', 'lower mx.google.com header ignored');
  assert.strictEqual(gmailAuthFromHeaders([]).authTier, 'unknown', 'missing -> unknown');
  // SPF is always stored as a pair, never a bare value a reader could take for a verdict
  assert.deepStrictEqual(pick(gmailAuthFromHeaders(['mx.google.com; dkim=pass header.i=@x.com']).detail), { spf: null, spfIpSource: 'none' });
  assert.deepStrictEqual(pick(gmailAuthFromHeaders(['mx.google.com; dkim=pass; spf=softfail']).detail), { spf: 'softfail', spfIpSource: 'google-delivery' });
  assert.deepStrictEqual(pick((await verifyRawMessage(dkimOk, resolver as any)).detail), { spf: null, spfIpSource: 'none' }, 'no relay IP, no Received from-clause -> null + none');
  assert.strictEqual((await verifyRawMessage(dkimOk, resolver as any, '192.0.2.7')).detail.spfIpSource, 'relay-unverified', 'relay senderIp is marked unverified');
  const withRcvd = 'Received: from mx.relay.example (mx.relay.example [192.0.2.9]) by mx.example.org\r\n' + dkimOk;
  assert.strictEqual((await verifyRawMessage(withRcvd, resolver as any)).detail.spfIpSource, 'received-header', 'IP from a standard Received from-clause');

  // Tracked-column guard: SPF/DMARC must never drive a decision. Only mail-auth.service may name them.
  const srcRoot = path.join(__dirname, '..');
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'fixtures') walk(p); continue; }
      if (!/\.ts$/.test(e.name) || /selfcheck\.ts$/.test(e.name) || e.name === 'mail-auth.service.ts') continue;
      if (/\bspf\b|spfIpSource|\bdmarc\b/i.test(fs.readFileSync(p, 'utf-8'))) offenders.push(path.relative(srcRoot, p));
    }
  };
  walk(srcRoot);
  assert.deepStrictEqual(offenders, [], `spf/dmarc referenced outside mail-auth.service (decorative fields must not drive logic): ${offenders.join(', ')}`);

  console.log('mail-auth self-check: all passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
