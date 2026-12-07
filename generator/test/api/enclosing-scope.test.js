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
    // ahead of the builtin the specifier would otherwise resolve to, and stays
    // in that scope through a round trip
    {
      const install = async inputMap => {
        const generator = new Generator({ ...opts, inputPins, flattenScopes, inputMap });
        await generator.install('debug@4.4.0');
        return generator.getMap();
      };
      const map = await install({ scopes: { [cdn]: { process: shim } } });
      assert.strictEqual(map.scopes[cdn].process, shim);
      assert.strictEqual(map.scopes[debug]?.process, undefined);
      assert.ok(!JSON.stringify(map).includes('@jspm/core'));
      assert.deepStrictEqual(await install(map), map);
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

// A pin of the package scope wins over a custom top-level import as well
{
  const generator = new Generator({
    ...opts,
    inputMap: { imports: { process: shim }, scopes: { [debug]: { process: core } } }
  });
  await generator.install('debug@4.4.0');
  assert.strictEqual(generator.getMap().imports.process, shim);
  assert.strictEqual(resolve(generator, 'process', `${debug}src/browser.js`), core);
}

// The pin of one package stays ahead of a CDN-wide mapping that another uses
{
  const generator = new Generator({
    ...opts,
    inputMap: { scopes: { [cdn]: { process: shim }, [debug]: { process: core } } }
  });
  await generator.install(['debug@4.4.0', 'readable-stream@3.6.2']);
  assert.strictEqual(resolve(generator, 'process', `${debug}src/browser.js`), core);
  assert.strictEqual(
    resolve(generator, 'process', `${readableStream}readable-browser.js`),
    new URL(shim, import.meta.url).href
  );
}

// A custom top-level mapping that a package imports through stays at the top
// level alone with input pins, for a later change of it to reach the package
{
  const install = async inputMap => {
    const generator = new Generator({ ...opts, flattenScopes: false, inputMap });
    await generator.install('debug@4.4.0');
    return generator.getMap();
  };
  const map = await install({ imports: { ms: shim } });
  assert.strictEqual(map.imports.ms, shim);
  assert.strictEqual(map.scopes?.[debug]?.ms, undefined);
  assert.deepStrictEqual(await install(map), map);
}

// An input map merged in later takes part in that precedence
{
  const generator = new Generator({ ...opts, inputMap: { scopes: { [cdn]: { process: shim } } } });
  await generator.addMappings({ scopes: { [debug]: { process: core } } });
  await generator.install('debug@4.4.0');
  assert.strictEqual(resolve(generator, 'process', `${debug}src/browser.js`), core);
}

// A mapping for one package stays in the scope of that package, through a
// round trip
{
  const install = async inputMap => {
    const generator = new Generator({ ...opts, inputMap });
    await generator.install(['debug@4.4.0', 'readable-stream@3.6.2']);
    return generator.getMap();
  };
  const map = await install({ scopes: { [debug]: { process: shim } } });
  assert.strictEqual(map.scopes[debug].process, shim);
  assert.notStrictEqual(map.scopes[cdn].process, shim);
  assert.ok(
    new ImportMap({ map, mapUrl: import.meta.url })
      .resolve('process', `${readableStream}readable-browser.js`)
      .startsWith(`${cdn}npm:@jspm/core@`)
  );
  assert.deepStrictEqual(await install(map), map);
}

// As does a mapping of its package "imports"
{
  const stream = '#lib/internal/streams/stream.js';
  const install = async inputMap => {
    const generator = new Generator({ ...opts, inputMap });
    await generator.install('readable-stream@3.6.2');
    return generator.getMap();
  };
  const map = await install({ scopes: { [readableStream]: { [stream]: shim } } });
  assert.strictEqual(map.scopes[readableStream][stream], shim);
  assert.strictEqual(map.scopes[cdn][stream], undefined);
  assert.deepStrictEqual(await install(map), map);
}
