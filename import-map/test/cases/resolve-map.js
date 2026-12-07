import { strictEqual } from 'assert';
import { ImportMap } from '@jspm/import-map';

const baseUrl = 'https://site.com/';
const map = new ImportMap({
  mapUrl: baseUrl,
  map: {
    imports: {
      test: '/test-map.js',
      'https://another.com/url.js': '/url-map.js'
    },
    scopes: {
      'https://another.com/': {
        '/url.js': '/scoped-map.js',
      }
    }
  }
});

strictEqual(map.resolve('test', baseUrl), 'https://site.com/test-map.js');
strictEqual(map.resolve('/url.js', 'https://another.com/'), 'https://site.com/url-map.js');
strictEqual(map.resolve('https://site.com/url.js', 'https://another.com/x'), 'https://site.com/scoped-map.js');
strictEqual(map.resolve('https://another.com/url.js', baseUrl), 'https://site.com/url-map.js');

// A URL key in the top-level imports is matched whether or not a scope matches the parent
{
  const map = new ImportMap({ mapUrl: 'https://site.com/map.json' });
  map.set('https://site.com/x', 'https://site.com/x.js');
  strictEqual(map.resolve('https://site.com/x', 'https://site.com/app.js'), 'https://site.com/x.js');
}
{
  const map = new ImportMap({
    mapUrl: 'https://site.com/map.json',
    map: { scopes: { './': { foo: './foo.js' } } }
  });
  map.set('https://site.com/x', 'https://site.com/x.js');
  strictEqual(map.resolve('https://site.com/x', 'https://site.com/app.js'), 'https://site.com/x.js');
  strictEqual(map.resolve('foo', 'https://site.com/app.js'), 'https://site.com/foo.js');
}
{
  const map = new ImportMap({
    mapUrl: 'https://site.com/map.json',
    map: { scopes: { './': { '/x': './scoped.js' } } }
  });
  map.set('https://site.com/x', 'https://site.com/x.js');
  strictEqual(map.resolve('https://site.com/x', 'https://site.com/app.js'), 'https://site.com/scoped.js');
}
// As is a URL key in a wider scope, after a narrower scope that does not map it
{
  const map = new ImportMap({
    mapUrl: 'https://site.com/map.json',
    map: { scopes: { './a/': { foo: './foo.js' } } }
  });
  map.set('https://site.com/x', 'https://site.com/scoped.js', './');
  strictEqual(map.resolve('https://site.com/x', 'https://site.com/a/app.js'), 'https://site.com/scoped.js');
}
