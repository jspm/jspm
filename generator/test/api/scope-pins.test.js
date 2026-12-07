import { Generator } from '@jspm/generator';
import { ImportMap } from '@jspm/import-map';
import assert from 'assert';

// A package scope can pin a subpath of a package at another version than its
// lock, which is kept as a custom mapping of the scope. An install of the
// scope treats that mapping as it does the lock: a freeze keeps it, an update
// replaces it, and any other install replaces it where it is out of range.

const cdn = 'https://ga.jspm.io/';
const importer = `${cdn}npm:scope-pins-importer@1.0.0/`;
const other = `${cdn}npm:scope-pins-other@1.0.0/`;
const addDays = version => `${cdn}npm:date-fns@${version}/esm/addDays/index.js`;

async function generate(range, target, run) {
  const generator = new Generator({
    mapUrl: 'about:blank',
    defaultProvider: 'jspm.io',
    env: ['production', 'browser', 'module'],
    resolutions: { 'scope-pins-importer': '1.0.0' },
    inputMap: {
      imports: { 'scope-pins-importer': `${importer}index.js` },
      scopes: {
        [importer]: {
          'date-fns': `${cdn}npm:date-fns@2.29.0/esm/index.js`,
          'date-fns/addDays': target
        }
      }
    }
  });
  generator.setVirtualSourceData(importer, {
    'package.json': JSON.stringify({
      name: 'scope-pins-importer',
      version: '1.0.0',
      exports: './index.js',
      dependencies: { 'date-fns': range }
    }),
    'index.js': `import 'date-fns';\nimport 'date-fns/addDays';`
  });
  generator.setVirtualSourceData(other, {
    'package.json': JSON.stringify({ name: 'scope-pins-other', version: '1.0.0' }),
    'addDays.js': 'export {};'
  });
  await run(generator);
  const resolver = new ImportMap({ map: generator.getMap(), mapUrl: 'about:blank' });
  return ['date-fns', 'date-fns/addDays'].map(specifier =>
    resolver.resolve(specifier, `${importer}index.js`)
  );
}

const main = version => `${cdn}npm:date-fns@${version}/esm/index.js`;
const link = generator => generator.link('scope-pins-importer');
const install = generator => generator.install();
const update = generator => generator.update();

// A link keeps the mapping, in or out of range
assert.deepStrictEqual(await generate('^2.0.0', addDays('2.28.0'), link), [
  main('2.29.0'),
  addDays('2.28.0')
]);
assert.deepStrictEqual(await generate('^2.29.0', addDays('2.28.0'), link), [
  main('2.29.0'),
  addDays('2.28.0')
]);

// An install keeps it in range, and replaces it out of range
assert.deepStrictEqual(await generate('^2.0.0', addDays('2.28.0'), install), [
  main('2.29.0'),
  addDays('2.28.0')
]);
assert.deepStrictEqual(await generate('^2.29.0', addDays('2.28.0'), install), [
  main('2.29.0'),
  addDays('2.29.0')
]);

// An update takes it along with the lock
assert.deepStrictEqual(await generate('^2.0.0', addDays('2.28.0'), update), [
  main('2.30.0'),
  addDays('2.30.0')
]);

// A mapping into another package is not a pin of the lock, and is kept
for (const run of [install, update])
  assert.strictEqual(
    (await generate('^2.29.0', `${other}addDays.js`, run))[1],
    `${other}addDays.js`
  );
