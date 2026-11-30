import { Generator } from '@jspm/generator';
import { ImportMap } from '@jspm/import-map';
import assert from 'assert';

const cdn = 'https://ga.jspm.io/';
const debug = `${cdn}npm:debug@4.4.0/`;
const readableStream = `${cdn}npm:readable-stream@3.6.2/`;
const core = `${cdn}npm:@jspm/core@2.1.0/nodelibs/browser/process-production.js`;
const shim = './local/shim/empty.js';

const opts = {
  mapUrl: import.meta.url,
  defaultProvider: 'jspm.io',
  env: ['production', 'browser']
};
const resolve = (generator, specifier, parentUrl) =>
  new ImportMap({ map: generator.getMap(), mapUrl: import.meta.url }).resolve(specifier, parentUrl);

for (const inputPins of [true, false]) {
  for (const flattenScopes of [true, false]) {
    // A custom mapping of a CDN-wide scope applies to the packages of the CDN,
    // ahead of the builtin the specifier would otherwise resolve to
    {
      const generator = new Generator({
        ...opts,
        inputPins,
        flattenScopes,
        inputMap: { scopes: { [cdn]: { process: shim } } }
      });
      await generator.install('debug@4.4.0');
      const map = generator.getMap();
      assert.strictEqual(map.scopes[flattenScopes ? cdn : debug].process, shim);
      assert.ok(!JSON.stringify(map).includes('@jspm/core'));
    }

    // The mapping of the more specific scope wins, as in the browser
    {
      const generator = new Generator({
        ...opts,
        inputPins,
        flattenScopes,
        inputMap: { scopes: { [cdn]: { process: shim }, [debug]: { process: core } } }
      });
      await generator.install('debug@4.4.0');
      assert.strictEqual(resolve(generator, 'process', `${debug}src/browser.js`), core);
    }
  }
}

// An input map merged in later takes part in that precedence
{
  const generator = new Generator({ ...opts, inputMap: { scopes: { [cdn]: { process: shim } } } });
  await generator.addMappings({ scopes: { [debug]: { process: core } } });
  await generator.install('debug@4.4.0');
  assert.strictEqual(resolve(generator, 'process', `${debug}src/browser.js`), core);
}

// A mapping for one package that flattens into the CDN-wide scope stays with
// that package through a round trip
{
  const install = async inputMap => {
    const generator = new Generator({ ...opts, inputMap });
    await generator.install(['debug@4.4.0', 'readable-stream@3.6.2']);
    return generator.getMap();
  };
  const map = await install({ scopes: { [debug]: { process: shim } } });
  assert.strictEqual(map.scopes[cdn].process, shim);
  assert.ok(map.scopes[readableStream].process.startsWith(`${cdn}npm:@jspm/core@`));
  assert.deepStrictEqual(await install(map), map);
}
