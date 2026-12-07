import { Generator } from '@jspm/generator';
import { ImportMap } from '@jspm/import-map';
import assert from 'assert';

// The split pins of a flattened scope are for path specifiers of two versions
// whose targets have the same length, which the output map does not combine
// into one prefix mapping. Runs in Node.js only, against the import map
// package of the workspace.

const cdn = 'https://ga.jspm.io/';
const importer = `${cdn}npm:flattened-pins-importer@1.0.0/`;
const versions = {
  'date-fns/esm/addDays/index.js': '2.30.0',
  'date-fns/esm/subMonths/index.js': '2.28.0'
};

for (const inputPins of [true, false]) {
  const generator = new Generator({
    mapUrl: 'about:blank',
    defaultProvider: 'jspm.io',
    env: ['production', 'browser', 'module'],
    inputPins,
    resolutions: { 'flattened-pins-importer': '1.0.0' },
    inputMap: {
      imports: { 'flattened-pins-importer': `${importer}index.js` },
      scopes: {
        [cdn]: Object.fromEntries(
          Object.entries(versions).map(([specifier, version]) => [
            specifier,
            `${cdn}npm:date-fns@${version}${specifier.slice('date-fns'.length)}`
          ])
        )
      }
    }
  });
  generator.setVirtualSourceData(importer, {
    'package.json': JSON.stringify({
      name: 'flattened-pins-importer',
      version: '1.0.0',
      exports: './index.js',
      dependencies: { 'date-fns': '^2.0.0' }
    }),
    'index.js': Object.keys(versions)
      .map(specifier => `import '${specifier}';`)
      .join('\n')
  });
  await generator.link('flattened-pins-importer');

  const resolver = new ImportMap({ map: generator.getMap(), mapUrl: 'about:blank' });
  for (const [specifier, version] of Object.entries(versions)) {
    assert.strictEqual(
      resolver.resolve(specifier, `${importer}index.js`),
      `${cdn}npm:date-fns@${version}${specifier.slice('date-fns'.length)}`,
      JSON.stringify({ inputPins })
    );
  }
}
