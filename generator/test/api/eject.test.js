import { Generator } from '@jspm/generator';
import assert from 'assert';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

if (typeof document === 'undefined') {
  const cdnUrl = 'https://eject.test/';
  const dir = mkdtempSync(join(tmpdir(), 'jspm-eject-'));
  const source = new TextEncoder().encode('export default 1;');

  const ejectFiles = files => {
    const generator = new Generator({
      baseUrl: pathToFileURL(join(dir, 'project')).href + '/',
      customProviders: {
        custom: {
          pkgToUrl({ name, version }) {
            return `${cdnUrl}${name}@${version}/`;
          },
          parseUrlPkg() {},
          resolveLatestTarget() {
            return null;
          },
          async download() {
            return files;
          }
        }
      }
    });
    generator.setVirtualSourceData(cdnUrl, {});
    return generator.eject({ name: 'pkg', version: '1.0.0', provider: 'custom' }, 'out');
  };

  try {
    await ejectFiles({ 'index.js': source, 'lib/dep.js': source });
    assert.strictEqual(
      readFileSync(join(dir, 'project/out/lib/dep.js'), 'utf8'),
      'export default 1;'
    );

    for (const path of ['../sibling.js', 'lib/../../../escaped.js', join(dir, 'absolute.js')]) {
      await assert.rejects(
        ejectFiles({ 'valid.js': source, [path]: source }),
        /outside of the eject directory/
      );
    }
    assert(!existsSync(join(dir, 'project/out/valid.js')));
    assert(!existsSync(join(dir, 'project/sibling.js')));
    assert(!existsSync(join(dir, 'escaped.js')));
    assert(!existsSync(join(dir, 'absolute.js')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
