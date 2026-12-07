import { Generator } from '@jspm/generator';
import { ImportMap } from '@jspm/import-map';
import assert from 'assert';

// The input map resolves an import by its most specific entry for it, as a
// browser does, where a named install resolves its name again.

const opts = {
  mapUrl: import.meta.url,
  defaultProvider: 'jspm.io',
  env: ['production', 'browser', 'module']
};

const local = new URL('./local/dep/main.js', import.meta.url).href;
const readableStream = 'https://ga.jspm.io/npm:readable-stream@3.6.2/readable-browser.js';
const inherits = 'https://ga.jspm.io/npm:inherits@2.0.3/inherits_browser.js';
const npmInherits = 'https://ga.jspm.io/npm:inherits@';

const resolver = generator => new ImportMap({ map: generator.getMap(), mapUrl: import.meta.url });

// A top-level mapping resolves the import of a package with no entry of its
// own for it, whether the package is in the input map or newly installed
{
  const generator = new Generator({
    ...opts,
    inputMap: { imports: { 'readable-stream': readableStream, inherits: local } }
  });
  await generator.link('readable-stream');
  assert.strictEqual(resolver(generator).resolve('inherits', readableStream), local);
}
{
  const generator = new Generator({ ...opts, inputMap: { imports: { inherits: local } } });
  await generator.install('readable-stream@3.6.2');
  assert.strictEqual(resolver(generator).resolve('inherits', readableStream), local);
}

// The entry of a scope is ahead of the top-level mapping
{
  const generator = new Generator({
    ...opts,
    inputMap: {
      imports: { 'readable-stream': readableStream, inherits: local },
      scopes: { 'https://ga.jspm.io/': { inherits } }
    }
  });
  await generator.link('readable-stream');
  const map = resolver(generator);
  assert.strictEqual(map.resolve('inherits'), local);
  assert.strictEqual(map.resolve('inherits', readableStream), inherits);
}

// A freeze install keeps the mapping of its name, where an install resolves
// the name again
{
  const inputMap = { imports: { inherits: local } };
  const frozen = new Generator({ ...opts, inputMap });
  await frozen.install('inherits', 'freeze');
  assert.strictEqual(resolver(frozen).resolve('inherits'), local);

  const installed = new Generator({ ...opts, inputMap });
  await installed.install('inherits');
  assert.ok(installed.getMap().imports.inherits.startsWith(npmInherits));
}

// An uninstall removes the mapping of its name
{
  const generator = new Generator({ ...opts, inputMap: { imports: { inherits: local } } });
  await generator.uninstall('inherits');
  assert.deepStrictEqual(generator.getMap(), {});
}

// An operation resolves over the map of the last one, as feeding it back in
// does: the scope entry is gone with the package that imported it
{
  const generator = new Generator({
    ...opts,
    inputMap: {
      imports: { 'readable-stream': readableStream, inherits: local },
      scopes: { 'https://ga.jspm.io/': { inherits } }
    }
  });
  await generator.uninstall('readable-stream');
  await generator.install('readable-stream@3.6.2');
  assert.strictEqual(resolver(generator).resolve('inherits', readableStream), local);
}
