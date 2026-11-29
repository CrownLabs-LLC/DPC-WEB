// Offline checks for the app-link files that let the DPC app open
// https://www.downtownpourcollective.com/app (the "Open the App" link in Pour
// reminder emails). iOS reads /.well-known/apple-app-site-association and
// Android reads /.well-known/assetlinks.json; both must name only the
// production app and only the /app path.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let checks = 0;
function check(name, run) { run(); checks++; console.log('PASS: ' + name); }

const aasa = JSON.parse(readFileSync(new URL('../.well-known/apple-app-site-association', import.meta.url), 'utf8'));
const assetlinks = JSON.parse(readFileSync(new URL('../.well-known/assetlinks.json', import.meta.url), 'utf8'));
const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));

check('iOS file names only the production app and only /app', () => {
  assert.deepEqual(Object.keys(aasa), ['applinks']);
  assert.equal(aasa.applinks.details.length, 1);
  const [detail] = aasa.applinks.details;
  assert.deepEqual(detail.appIDs, ['6HNCCV3HRY.com.brandilu.DPC']);
  assert.deepEqual(detail.components.map(c => c['/']), ['/app', '/app/*']);
  for (const component of detail.components) {
    assert.equal(component.exclude, undefined);
    assert.equal(component['?'], undefined);
    assert.equal(component['#'], undefined);
  }
});

check('Android file names only the production package and Play app-signing certificate', () => {
  assert.equal(assetlinks.length, 1);
  const [statement] = assetlinks;
  assert.deepEqual(statement.relation, ['delegate_permission/common.handle_all_urls']);
  assert.equal(statement.target.namespace, 'android_app');
  assert.equal(statement.target.package_name, 'com.brandilu.dpc');
  assert.deepEqual(statement.target.sha256_cert_fingerprints, [
    'F8:97:8E:DA:80:44:5C:20:8F:40:05:65:52:C9:F1:B0:BD:83:84:93:87:56:DC:DA:C9:7B:75:88:72:1B:D1:2E',
  ]);
  for (const fingerprint of statement.target.sha256_cert_fingerprints) {
    assert.match(fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  }
});

check('both files are served as JSON, are not redirected, and are not ignored by the deploy', () => {
  for (const source of ['/.well-known/apple-app-site-association', '/.well-known/assetlinks.json']) {
    const rule = vercel.headers.find(h => h.source === source);
    assert.ok(rule, `missing headers rule for ${source}`);
    const type = rule.headers.find(h => h.key.toLowerCase() === 'content-type');
    assert.equal(type?.value, 'application/json');
    for (const redirect of vercel.redirects ?? []) {
      assert.ok(!source.startsWith(redirect.source), `${source} must not redirect`);
    }
  }
  const ignored = readFileSync(new URL('../.vercelignore', import.meta.url), 'utf8')
    .split('\n').map(line => line.trim()).filter(Boolean);
  assert.ok(!ignored.some(line => line.startsWith('.well-known')), '.well-known must deploy');
});

console.log(`\n${checks} app-link checks passed`);
