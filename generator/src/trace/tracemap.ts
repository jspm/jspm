import { type InstallerOptions, InstallTarget, InstallMode } from '../install/installer.js';
import { importedFrom, isFetchProtocol, isPlain, isURL, resolveUrl } from '../common/url.js';
import { Installer } from '../install/installer.js';
import { JspmError, throwInternalError } from '../common/err.js';
import { parsePkg } from '../install/package.js';
import { expandExportsResolutions } from '../common/package.js';
// @ts-ignore
import { ImportMap, IImportMap, getMapMatch, getScopeMatches } from '@jspm/import-map';
import { isBuiltinScheme, isMappableScheme, Resolver, TraceEntry } from './resolver.js';
import { Log } from '../common/log.js';
import { isVirtualUrl } from '../common/fetch.js';
import {
  mergeConstraints,
  mergeLocks,
  extractLockConstraintsAndMap,
  resolveScopeGroup,
  InstalledResolution
} from '../install/lock.js';

// TODO: options as trace-specific / stored as top-level per top-level load
interface ScopeMapping {
  // the scope key of the input map
  scope: string;
  key: string;
  type: 'subscope' | 'scope' | 'linked scope';
}

export interface TraceMapOptions extends InstallerOptions {
  /**
   * Whether or not to trace the dependency tree as systemJS modules.
   */
  system?: boolean;

  /**
   * Whether or not to try and trace dynamic imports.
   */
  static?: boolean;

  /**
   * Whether the import map is a full generic import map for the app, or an
   * exact trace for the provided entry points. (currently unused)
   */
  fullMap?: boolean;

  /**
   * List of module specifiers to ignore during tracing, or a function which
   * receives the specifier and parent URL and returns `true` to ignore.
   */
  ignore?: string[] | ((specifier: string, parentUrl: string) => boolean);

  /**
   * Whether or not to enable CommonJS tracing for local dependencies.
   */
  commonJS?: boolean;

  /**
   * Custom resolver function for intercepting resolution operations.
   */
  customResolver?: (
    specifier: string,
    parentUrl: string,
    context: {
      parentPkgUrl: string;
      env?: string[];
      installMode: any;
      toplevel: boolean;
      [key: string]: any;
    }
  ) => string | undefined | Promise<string | undefined>;

  /**
   * Whether the top-level "imports" of the input maps are pinned as roots and
   * the input maps are layered under the output. When false the input maps
   * provide locks and constraints only.
   */
  inputPins?: boolean;

  inputMapFallbacks?: boolean | 'semver-compatible';

  /**
   * Decides a traced import that cannot be resolved: `true` to leave it out,
   * or a URL to trace as its resolution.
   */
  onUnresolved?: (
    specifier: string,
    parentUrl: string,
    error: JspmError
  ) => string | boolean | null | void | Promise<string | boolean | null | void>;
}

// Failures for what is known not to be there
const notFoundCodes = new Set(['MODULE_NOT_FOUND', 'PACKAGE_BUILD_FAILED']);

// Failures that are a property of the module graph, rather than of the network
const unresolvedCodes = new Set([...notFoundCodes, 'MODULE_PARSE_ERROR', 'UNSUPPORTED_SCHEME']);

interface VisitOpts {
  static?: boolean;
  toplevel: boolean;
  installMode: InstallMode;
  /**
   * The visited module has no known importer: it is enumerated by subpaths: true,
   * or reached only through such modules, so it may be imported as a module, as
   * an asset, or with import attributes. It and its imports may then fail to
   * resolve without failing the trace, logged as "tracemap/warn".
   */
  unknownImporter?: boolean;
  /**
   * The visited module is an import of a traced module, rather than a root
   * of the operation, so its failure to resolve is offered to onUnresolved.
   */
  traced?: boolean;
  visitor?: (
    specifier: string,
    parentUrl: string,
    resolvedUrl: string,
    toplevel: boolean,
    entry: TraceEntry | null,
    unknownImporter: boolean
  ) => Promise<boolean | void>;
}

function isUrlKey(key: string): boolean {
  return (!isPlain(key) || key === '..') && !isMappableScheme(key);
}

function hasUrlKey(map: ImportMap): boolean {
  for (const key in map.imports) if (isUrlKey(key)) return true;
  for (const scope in map.scopes)
    for (const key in map.scopes[scope]) if (isUrlKey(key)) return true;
  return false;
}

// The tracemap fully drives the installer
/**
 * The roots of the generated map: top-level imports, and scoped link entries
 * keyed by the parent URL they were linked from.
 */
export interface Roots {
  imports: string[];
  scopes: Record<string, string[]>;
}

export default class TraceMap {
  installer: Installer | undefined;
  opts: TraceMapOptions;
  inputMap: ImportMap; // custom imports
  // The scopes of the input map entries that are not custom mappings, by key,
  // with "" for the top level
  private inputLocks = new Map<string, string[]>();
  // The map of the last operation, to take those entries from in place of the
  // input maps
  private committed: [map: ImportMap, flattenScopes: boolean] | null = null;
  // The custom mappings that imports resolved through, as scope and key
  private usedMappings = new Set<string>();
  // The custom resolver results held as mappings, as scope URL and key with ""
  // for the top level, which are for the importers they were resolved for
  private resolverMappings = new Set<string>();
  mapUrl: URL;
  baseUrl: URL;
  rootUrl: URL | null;
  inputPins: boolean;
  /** Roots named by operations in this session, seeded from the input maps with inputPins */
  roots: Roots = { imports: [], scopes: {} };
  /** Pins enumerated by subpaths: true, which have no known importer */
  unknownPins = new Set<string>();
  /** Whether the input map may map a URL, so that URL imports must consult it */
  private urlMapped = false;
  /**
   * The onUnresolved decisions, by import, or by URL for a URL import. An import
   * is decided once, as what it fails on is a property of URLs that do not change.
   */
  unresolved = new Map<string, Promise<string | true>>();
  log: Log | undefined;
  resolver: Resolver;
  customResolver?: (
    specifier: string,
    parentUrl: string,
    context: {
      parentPkgUrl: string;
      env?: string[];
      installMode: any;
      toplevel: boolean;
      [key: string]: any;
    }
  ) => string | undefined | Promise<string | undefined>;

  // Stores resolved edges from visit() for reuse in extractMap()
  visitedEdges: Map<string, { resolved: string; entry: TraceEntry | null }> = new Map();

  /**
   * Lock to ensure no races against input map processing.
   * @type {Promise<void>}
   */
  processInputMap: Promise<void> = Promise.resolve();

  constructor(opts: TraceMapOptions, log: Log | undefined, resolver: Resolver) {
    this.inputPins = opts.inputPins !== false;
    this.log = log;
    this.resolver = resolver;
    this.mapUrl = opts.mapUrl;
    this.baseUrl = opts.baseUrl;
    this.rootUrl = opts.rootUrl || null;
    this.opts = opts;
    this.customResolver = opts.customResolver;
    this.inputMap = new ImportMap({
      mapUrl: this.mapUrl,
      rootUrl: this.rootUrl
    });
    this.installer = new Installer(
      this.mapUrl.pathname.endsWith('/')
        ? (this.mapUrl.href as `${string}/`)
        : `${this.mapUrl.href}/`,
      this.opts,
      log,
      this.resolver
    );
  }

  // The input map as its input pins carry into the output map, without the
  // scopes whose retained pins were all dropped
  private inputPinMap(): IImportMap {
    const scopes: Record<string, Record<string, string>> = Object.create(null);
    for (const [scope, mappings] of Object.entries(this.inputMap.scopes)) {
      if (Object.keys(mappings).length) scopes[scope] = mappings;
    }
    return { imports: this.inputMap.imports, scopes, integrity: this.inputMap.integrity };
  }

  private scopeMatches(parentUrl: string): [string, string][] {
    return getScopeMatches(parentUrl, this.inputMap.scopes, this.inputMap.mapUrl);
  }

  async addInputMap(
    map: IImportMap,
    mapUrl: URL = this.mapUrl,
    rootUrl: URL | null = this.rootUrl,
    preloads?: string[]
  ): Promise<void> {
    // Note: integrity is currently ignored for inputMaps, instead integrity
    // is always trusted at generation time.
    return (this.processInputMap = this.processInputMap.then(async () => {
      const inMap = new ImportMap({ map, mapUrl, rootUrl }).rebase(this.mapUrl, this.rootUrl);
      if (this.inputPins) {
        for (const [key, target] of Object.entries(inMap.imports || {})) {
          // @empty.js stubs produced by link() for missing modules are not roots
          if (target.endsWith('/@empty.js') || target.endsWith('/@empty.dew.js')) continue;
          if (!this.roots.imports.includes(key)) this.roots.imports.push(key);
        }
      }
      const { maps, locked, locks, constraints } = await extractLockConstraintsAndMap(
        this.log,
        inMap,
        preloads ?? [],
        mapUrl,
        rootUrl,
        this.installer!.defaultRegistry,
        this.resolver,
        this.installer!.defaultProvider,
        this.opts.linkedScopes
      );
      this.inputMap.extend(maps);
      this.urlMapped ||= hasUrlKey(this.inputMap);
      this.refreshInputLocks();
      for (const [key, scopeUrl] of locked) this.addInputLock(key, scopeUrl);
      mergeLocks(this.installer!.installs, locks);
      mergeConstraints(this.installer!.constraints, constraints);
    }));
  }

  /**
   * Resolves, analyses and recursively visits the given module specifier and all of its dependencies.
   *
   * Returns synchronously when the entire subtree resolves from analysis caches; returns a
   * Promise only when an actual fetch (resolve/analyze) or async visitor is required. Sibling
   * deps with pending Promises are awaited together via `Promise.all`, so cold sub-trees
   * scale with depth × RTT rather than total module count × RTT, while warm sub-trees walk
   * with no microtask overhead. The `seen` set is mutated synchronously before any await,
   * which preserves cross-branch deduplication under the parallel fan-out.
   *
   * @param {string} specifier Module specifier to visit.
   * @param {VisitOpts} opts Visitor configuration.
   * @param {} parentUrl URL of the parent context for the specifier.
   * @param {} seen Cache for optimisation.
   */
  visit(
    specifier: string,
    opts: VisitOpts,
    parentUrl = this.baseUrl.href,
    seen = new Set<string>()
  ): string | null | undefined | Promise<string | null | undefined> {
    if (!parentUrl) throw new Error('Internal error: expected parentUrl');
    const ignore = this.opts.ignore;
    if (ignore) {
      if (typeof ignore === 'function') {
        if (ignore(specifier, parentUrl)) return;
      } else if (ignore.includes(specifier)) {
        return;
      }
    }

    const seenKey = `${specifier}##${parentUrl}`;
    if (seen.has(seenKey)) return;
    seen.add(seenKey);

    if (this.unresolved.size) {
      const decision = this.unresolved.get(this.decisionKey(specifier, parentUrl, seenKey).key);
      if (decision) return this._visitDecided(specifier, opts, parentUrl, seen, seenKey, decision);
    }

    this.log?.(
      'tracemap/visit',
      `Attempting to resolve ${specifier} to a module from ${parentUrl}, toplevel=${opts.toplevel}, mode=${opts.installMode}`
    );

    // Try sync resolve for non-plain, non-CJS specifiers via analysis cache,
    // unless a customResolver must see the resolution
    let resolved: string | undefined;
    const parentAnalysis = this.resolver.getAnalysis(parentUrl);
    const parentIsCjs =
      parentAnalysis?.format === 'commonjs' || (!parentAnalysis && this.opts.commonJS);
    if (
      !this.customResolver &&
      !parentIsCjs &&
      (!isPlain(specifier) || specifier === '..') &&
      !isMappableScheme(specifier)
    ) {
      try {
        const url = new URL(specifier, parentUrl);
        // A URL that is not found, or that has a mapping, is left to the full
        // resolution, which completes and maps it
        if (
          this.resolver.getAnalysis(url.href) &&
          (!this.urlMapped || this.inputMap.resolve(url.href, parentUrl) === url.href)
        ) {
          resolved = url.href;
        }
      } catch {}
    }

    if (resolved === undefined) {
      return this._visitFromResolve(specifier, opts, parentUrl, seen, seenKey);
    }
    return this._afterResolve(specifier, opts, parentUrl, seen, seenKey, resolved);
  }

  private async _visitFromResolve(
    specifier: string,
    opts: VisitOpts,
    parentUrl: string,
    seen: Set<string>,
    seenKey: string
  ): Promise<string | null | undefined> {
    let resolved: string;
    try {
      resolved = await this.resolve(specifier, parentUrl, opts.installMode, opts.toplevel);
    } catch (e) {
      return this._unresolved(specifier, opts, parentUrl, seen, seenKey, e);
    }
    return this._afterResolve(specifier, opts, parentUrl, seen, seenKey, resolved);
  }

  /**
   * A traced import that fails to resolve is left out when it has no known
   * importer, and is otherwise decided by onUnresolved, once. A root of the
   * operation, or any other failure, rejects.
   */
  private async _unresolved(
    specifier: string,
    opts: VisitOpts,
    parentUrl: string,
    seen: Set<string>,
    seenKey: string,
    error: unknown,
    resolved?: string
  ): Promise<string | null | undefined> {
    if (!(error instanceof JspmError) || !unresolvedCodes.has(error.code!)) throw error;
    // Below a package.json that could not be read, for the module or for its
    // importer, the failure is not known to be one of the module graph
    if (
      this.resolver.isUnreadable(parentUrl) ||
      (resolved !== undefined && this.resolver.isUnreadable(resolved))
    )
      throw new JspmError(error.message);
    if (opts.unknownImporter && notFoundCodes.has(error.code!)) {
      this.log?.(
        'tracemap/warn',
        `Skipping unresolvable ${specifier} with no known importer, imported from ${parentUrl}: ${error.message}`
      );
      return;
    }
    const { onUnresolved } = this.opts;
    if (!onUnresolved || !opts.traced) throw error;

    const { key, url, scope } = this.decisionKey(specifier, parentUrl, seenKey);
    let decision = this.unresolved.get(key);
    if (decision) {
      // the failure of the replacement itself rejects
      if ((await decision) === resolved) throw error;
      return this._visitDecided(specifier, opts, parentUrl, seen, seenKey, decision);
    }

    decision = (async () => {
      let result;
      try {
        result = await onUnresolved(specifier, parentUrl, error);
      } catch (e: any) {
        throw new JspmError(
          `onUnresolved error for "${specifier}": ${e.message}${importedFrom(parentUrl)}`
        );
      }
      if (result === true) return true;
      if (typeof result !== 'string' || !result) throw error;
      const replacement = new URL(result, this.mapUrl).href;
      if (url?.endsWith('/') && !replacement.endsWith('/'))
        throw new JspmError(
          `Unable to map ${url} to ${replacement} as an import map key ending in "/" must map to a URL ending in "/"${importedFrom(parentUrl)}.`
        );
      return replacement;
    })();
    this.unresolved.set(key, decision);
    const visited = await this._visitDecided(specifier, opts, parentUrl, seen, seenKey, decision);

    // Once its replacement has traced, a URL import is mapped to it by its URL,
    // as any URL mapping, in the scope of the mapping that it replaces
    const replacement = await decision;
    if (url && replacement !== true) {
      this.inputMap.set(url, replacement, scope);
      this.urlMapped = true;
    }
    return visited;
  }

  /**
   * An import is decided by onUnresolved once. A URL import is decided by its
   * URL, for all of its importers, as its replacement is the mapping of that
   * URL. Where a scope of the input map maps the URL for the importer, it is
   * the mapping that is decided, for the importers in that scope.
   */
  private decisionKey(
    specifier: string,
    parentUrl: string,
    seenKey: string
  ): { key: string; url?: string; scope?: string } {
    const url = this.urlImportKey(specifier, parentUrl);
    if (!url) return { key: seenKey };
    if (this.urlMapped) {
      const mapped = this.inputMap.resolve(url, parentUrl) as string;
      const scope = mapped !== url && this.urlMappingScope(url, parentUrl, mapped);
      if (scope) return { key: `${scope[1]}##${url}`, url, scope: scope[0] };
    }
    return { key: url, url };
  }

  private async _visitDecided(
    specifier: string,
    opts: VisitOpts,
    parentUrl: string,
    seen: Set<string>,
    seenKey: string,
    decision: Promise<string | true>
  ): Promise<string | null | undefined> {
    const replacement = await decision;
    if (replacement === true) {
      this.log?.('tracemap/warn', `Skipping unresolved ${specifier} imported from ${parentUrl}`);
      // an edge of an earlier operation is not replayed by the map extraction
      this.visitedEdges.delete(seenKey);
      return;
    }
    return this._afterResolve(specifier, opts, parentUrl, seen, seenKey, replacement);
  }

  private _afterResolve(
    specifier: string,
    opts: VisitOpts,
    parentUrl: string,
    seen: Set<string>,
    seenKey: string,
    resolved: string
  ): string | null | undefined | Promise<string | null | undefined> {
    if (isBuiltinScheme(resolved)) return null;

    let cachedEntry: TraceEntry | null | undefined;
    try {
      cachedEntry = this.resolver.getAnalysis(resolved);
    } catch {
      // a cached parse error is thrown again by analyze
    }
    if (cachedEntry !== undefined) {
      return this._afterAnalyze(specifier, opts, parentUrl, seen, seenKey, resolved, cachedEntry);
    }
    return this._visitFromAnalyze(specifier, opts, parentUrl, seen, seenKey, resolved);
  }

  private async _visitFromAnalyze(
    specifier: string,
    opts: VisitOpts,
    parentUrl: string,
    seen: Set<string>,
    seenKey: string,
    resolved: string
  ): Promise<string | null | undefined> {
    let entry: TraceEntry | null;
    try {
      entry = await this.resolver.analyze(resolved);
    } catch (e) {
      return this._unresolved(
        specifier,
        opts,
        parentUrl,
        seen,
        seenKey,
        e instanceof JspmError
          ? new JspmError(
              `Unable to analyze ${resolved} imported from ${parentUrl}: ${e.message}`,
              e.code
            )
          : new Error(`Unable to analyze ${resolved} imported from ${parentUrl}`, { cause: e }),
        resolved
      );
    }
    return this._afterAnalyze(specifier, opts, parentUrl, seen, seenKey, resolved, entry);
  }

  private _afterAnalyze(
    specifier: string,
    opts: VisitOpts,
    parentUrl: string,
    seen: Set<string>,
    seenKey: string,
    resolved: string,
    entry: TraceEntry | null
  ): string | null | undefined | Promise<string | null | undefined> {
    if (entry === null) {
      return this._unresolved(
        specifier,
        opts,
        parentUrl,
        seen,
        seenKey,
        new JspmError(
          `Module not found ${resolved} imported from ${parentUrl}`,
          'MODULE_NOT_FOUND'
        ),
        resolved
      );
    }
    if (entry.format === 'commonjs' && entry.usesCjs && !this.opts.commonJS) {
      throw new JspmError(
        `Unable to trace ${resolved}, as it is a CommonJS module. Either enable CommonJS tracing explicitly by setting "GeneratorOptions.commonJS" to true, or use a provider that performs ESM transpiling like jspm.io via defaultProvider: 'jspm.io'.`
      );
    }

    // Record edge for reuse in extractMap
    this.visitedEdges.set(seenKey, { resolved, entry });

    if (opts.visitor) {
      return this._visitFromVisitor(specifier, opts, parentUrl, seen, resolved, entry);
    }
    return this._fanout(specifier, opts, resolved, seen, entry);
  }

  private async _visitFromVisitor(
    specifier: string,
    opts: VisitOpts,
    parentUrl: string,
    seen: Set<string>,
    resolved: string,
    entry: TraceEntry
  ): Promise<string | null | undefined> {
    const stop = await opts.visitor!(
      specifier,
      parentUrl,
      resolved,
      opts.toplevel,
      entry,
      !!opts.unknownImporter
    );
    if (stop) return;
    return this._fanout(specifier, opts, resolved, seen, entry);
  }

  private _fanout(
    specifier: string,
    opts: VisitOpts,
    resolved: string,
    seen: Set<string>,
    entry: TraceEntry
  ): string | Promise<string> {
    let allDeps: string[] = [...(entry.deps || [])];
    if (entry.dynamicDeps?.length && !opts.static) {
      for (const dep of entry.dynamicDeps!) {
        if (!allDeps.includes(dep)) allDeps.push(dep);
      }
    }
    if (entry.cjsLazyDeps && !opts.static) {
      for (const dep of entry.cjsLazyDeps) {
        if (!allDeps.includes(dep)) allDeps.push(dep);
      }
    }

    const toplevel = opts.toplevel && !isMappableScheme(specifier) && !isPlain(specifier);
    if (!opts.traced || toplevel !== opts.toplevel) opts = { ...opts, toplevel, traced: true };

    let pending: Promise<unknown>[] | undefined;
    for (const dep of allDeps) {
      if (dep.indexOf('\x10') !== -1) {
        this.log?.('todo', 'Handle wildcard trace ' + dep + ' in ' + resolved);
        continue;
      }
      const r = this.visit(dep, opts, resolved, seen);
      if (r && typeof (r as Promise<unknown>).then === 'function') {
        (pending ??= []).push(r as Promise<unknown>);
      }
    }

    if (!pending) return resolved;
    return Promise.all(pending).then(() => resolved);
  }

  async extractMap(
    modules: string[],
    integrity: boolean,
    toplevel: boolean = true,
    parentUrl?: string
  ) {
    return this.extractRoots(
      toplevel
        ? { imports: modules, scopes: {} }
        : { imports: [], scopes: { [parentUrl || this.baseUrl.href]: modules } },
      integrity
    );
  }

  // Prefix roots like "pkg/dir/" map every export under them, so are traced as
  // the enumerated exports of the package under that prefix, like subpaths: true
  private prefixRoots = new Map<string, string[]>();
  async expandRoots(modules: string[], unknownImports: Set<string>): Promise<string[]> {
    const expanded: string[] = [];
    for (const module of modules) {
      if (!module.endsWith('/') || !isPlain(module)) {
        expanded.push(module);
        continue;
      }
      let subpaths = this.prefixRoots.get(module);
      if (!subpaths) {
        subpaths = [];
        const { pkgName, subpath } = parsePkg(module)!;
        // a retained prefix pin maps into its own version of the package
        const pkgUrl = this.retainedPins(pkgName).includes(module)
          ? await this.resolver.getPackageBase(this.inputTarget(module))
          : this.installer!.installs.primary[pkgName]?.installUrl;
        const pcfg = pkgUrl && (await this.resolver.getPackageConfig(pkgUrl));
        if (pcfg?.exports) {
          const resolutions = new Map<string, string>();
          expandExportsResolutions(
            pcfg.exports,
            this.resolver.env,
            await this.resolver.getFileList(pkgUrl),
            resolutions
          );
          for (const exportSubpath of resolutions.keys()) {
            if (exportSubpath !== '.' && exportSubpath.startsWith(subpath))
              subpaths.push(pkgName + exportSubpath.slice(1));
          }
        } else if (!this.inputPins) {
          throw new JspmError(
            `Unable to enumerate the exports under "${module}" as there is no installed package for ${pkgName}. Install the package to trace its subpath prefix.`
          );
        } else {
          // custom prefix mappings survive through the input map layering
          this.log?.(
            'tracemap/warn',
            `Unable to enumerate the exports under "${module}", so its prefix mapping is not traced`
          );
        }
        this.prefixRoots.set(module, subpaths);
      }
      for (const impt of subpaths) unknownImports.add(impt);
      expanded.push(...subpaths);
    }
    return expanded;
  }

  private inputTarget(key: string): string {
    return resolveUrl(this.inputMap.imports[key], this.inputMap.mapUrl, this.inputMap.rootUrl!);
  }

  // The retained pins of a top-level package: input pins of the package or its
  // subpaths that its lock could not hold, as they were for another version.
  // They are the custom mappings of its specifiers into that same package.
  private retainedPins(pkgName: string): string[] {
    const lock = this.installer!.installs.primary[pkgName];
    const pkg = lock && this.resolver.pm.parseUrlPkg(lock.installUrl)?.pkg;
    if (!pkg) return [];
    return Object.keys(this.inputMap.imports).filter(key => {
      if (!isPlain(key) || parsePkg(key)?.pkgName !== pkgName) return false;
      const target = this.resolver.pm.parseUrlPkg(this.inputTarget(key))?.pkg;
      return target?.registry === pkg.registry && target.name === pkg.name;
    });
  }

  /**
   * Drops the custom mapping of a specifier, for it to resolve again.
   */
  dropMapping(key: string) {
    delete this.inputMap.imports[key];
    this.prefixRoots.delete(key);
  }

  /**
   * Drops the custom mapping of an uninstalled specifier, or those under an
   * uninstalled prefix.
   */
  dropMappings(name: string) {
    for (const key of Object.keys(this.inputMap.imports)) {
      if (key === name || (name.endsWith('/') && key.startsWith(name))) this.dropMapping(key);
    }
  }

  /**
   * An operation that reinstalls a package takes its retained pins with it:
   * each is dropped where the resulting lock has its export, to resolve with
   * the package again, and is otherwise left in place. The pin of a builtin
   * name resolves ahead of the package, so stays.
   */
  async reconcileRetainedPins(pkgName: string) {
    const pkgUrl = this.installer!.installs.primary[pkgName]?.installUrl;
    await Promise.all(
      this.retainedPins(pkgName).map(async key => {
        if (typeof this.resolver.resolveBuiltin(key) === 'object') return;
        if (await this.hasExport(pkgUrl, parsePkg(key)!.subpath, key)) this.dropMapping(key);
      })
    );
  }

  private addInputLock(key: string, scopeUrl: string) {
    const scopes = this.inputLocks.get(key);
    if (scopes) scopes.push(scopeUrl);
    else this.inputLocks.set(key, [scopeUrl]);
  }

  // The map of the last operation resolves the next, as feeding it back in
  // does, so its entries that are not custom mappings replace those taken
  // from the input maps
  private refreshInputLocks() {
    if (!this.committed) return;
    const [committed, flattenScopes] = this.committed;
    this.committed = null;
    const map = committed.clone();
    if (flattenScopes) this.flatten(map);
    this.inputLocks.clear();
    for (const key of Object.keys(map.imports))
      if (!(key in this.inputMap.imports)) this.addInputLock(key, '');
    for (const scope of Object.keys(map.scopes)) {
      const scopeUrl = resolveUrl(scope, map.mapUrl, map.rootUrl!);
      const mappings = this.inputMap.scopes[scope];
      for (const key of Object.keys(map.scopes[scope]))
        if (!(mappings && key in mappings)) this.addInputLock(key, scopeUrl);
    }
  }

  /**
   * Takes the map of an operation as the state that the next resolves over,
   * with the custom mappings that were pruned from it.
   */
  commit(map: ImportMap, flattenScopes: boolean) {
    if (this.inputPins) {
      for (const key of Object.keys(this.inputMap.imports))
        if (!isUrlKey(key) && !(key in map.imports)) this.dropMapping(key);
      for (const scope of Object.keys(this.inputMap.scopes)) {
        const mappings = this.inputMap.scopes[scope];
        for (const key of Object.keys(mappings))
          if (!isUrlKey(key) && !(map.scopes[scope] && key in map.scopes[scope]))
            delete mappings[key];
      }
    }
    this.committed = [map, flattenScopes];
  }

  /**
   * Flattens the scopes of a map into their shared base scopes, apart from
   * the custom mappings of the input map, which stay in the scope they were
   * given in: a wider scope would give the mapping to every package under it.
   */
  flatten(map: ImportMap) {
    const scopes = new Map<string, Record<string, string>>();
    for (const scope of Object.keys(this.inputMap.scopes))
      scopes.set(
        resolveUrl(scope, this.inputMap.mapUrl, this.inputMap.rootUrl!),
        this.inputMap.scopes[scope]
      );
    const held: [scope: string, key: string, target: string][] = [];
    for (const scope of Object.keys(map.scopes)) {
      const mappings = scopes.get(resolveUrl(scope, map.mapUrl, map.rootUrl!));
      if (!mappings) continue;
      for (const key of Object.keys(map.scopes[scope])) {
        if (!(key in mappings)) continue;
        held.push([scope, key, map.scopes[scope][key]]);
        delete map.scopes[scope][key];
      }
    }
    // As does another entry for its key in a scope under it, which would
    // otherwise flatten into the place of the mapping and be lost to it
    for (const [heldScope, key, heldTarget] of [...held]) {
      const heldUrl = resolveUrl(heldScope, map.mapUrl, map.rootUrl!);
      if (!heldUrl.endsWith('/')) continue;
      for (const scope of Object.keys(map.scopes)) {
        const target = map.scopes[scope][key];
        if (target === undefined || target === heldTarget) continue;
        if (!resolveUrl(scope, map.mapUrl, map.rootUrl!).startsWith(heldUrl)) continue;
        held.push([scope, key, target]);
        delete map.scopes[scope][key];
      }
    }
    map.flatten();
    for (const [scope, key, target] of held) map.set(key, target, scope);
    return map;
  }

  // A carried custom mapping is for the graph that is traced, so one that no
  // import resolved through is pruned. A root stays, as a trace can be told
  // to ignore it.
  private pruneMappings(map: ImportMap, roots: Roots) {
    const isRoot = (key: string) =>
      roots.imports.some(
        root =>
          root === key ||
          (root.endsWith('/') && key.startsWith(root)) ||
          (key.endsWith('/') && root.startsWith(key))
      );
    for (const key of Object.keys(this.inputMap.imports))
      if (!isUrlKey(key) && !this.usedMappings.has(`\n${key}`) && !isRoot(key))
        delete map.imports[key];
    for (const scope of Object.keys(this.inputMap.scopes)) {
      if (!map.scopes[scope]) continue;
      for (const key of Object.keys(this.inputMap.scopes[scope]))
        if (!isUrlKey(key) && !this.usedMappings.has(`${scope}\n${key}`))
          delete map.scopes[scope][key];
      if (!Object.keys(map.scopes[scope]).length) delete map.scopes[scope];
    }
  }

  // The custom mapping that the input map resolves an import to, when its
  // most specific entry for the import is one. scopeMatches are the scopes of
  // the custom mappings for the importer, most specific first.
  private inputMapping(
    specifier: string,
    parentUrl: string,
    scopeMatches: [string, string][],
    toplevel: boolean
  ): string | null {
    let mappings = this.inputMap.imports;
    let scopeKey = '';
    let scopeUrl = '';
    let match: string | undefined;
    for (const [scope, url] of scopeMatches) {
      const key = getMapMatch(specifier, this.inputMap.scopes[scope]);
      if (key && !this.resolverMappings.has(`${url}\n${key}`)) {
        match = key;
        mappings = this.inputMap.scopes[scope];
        scopeKey = scope;
        scopeUrl = url;
        break;
      }
    }
    match ??= getMapMatch(specifier, mappings);
    if (!match || (!scopeUrl && !toplevel && this.resolverMappings.has(`\n${match}`))) return null;

    // An entry that is not a custom mapping is ahead of the mapping when it is
    // in a more specific scope, or is a longer match of the same scope. A
    // top-level resolution takes no lock from a scope.
    this.refreshInputLocks();
    for (let end = specifier.length; end > 0; ) {
      const key = specifier.slice(0, end);
      for (const lockScope of this.inputLocks.get(key) ?? []) {
        if (
          lockScope === scopeUrl
            ? key.length > match.length
            : !toplevel &&
              lockScope.length > scopeUrl.length &&
              (lockScope === parentUrl ||
                (lockScope.endsWith('/') && parentUrl.startsWith(lockScope)))
        )
          return null;
      }
      const next = specifier.lastIndexOf('/', end - 2) + 1;
      if (next >= end) break;
      end = next;
    }
    this.usedMappings.add(`${scopeKey}\n${match}`);
    return resolveUrl(
      mappings[match] + specifier.slice(match.length),
      this.inputMap.mapUrl,
      this.inputMap.rootUrl!
    );
  }

  // Whether the package has a module for the export subpath, or any export
  // under a subpath prefix
  private async hasExport(
    pkgUrl: `${string}/`,
    subpath: '.' | `./${string}`,
    specifier: string
  ): Promise<boolean> {
    try {
      if (subpath.endsWith('/')) {
        const pcfg = await this.resolver.getPackageConfig(pkgUrl);
        if (!pcfg?.exports) return false;
        const resolutions = new Map<string, string>();
        expandExportsResolutions(
          pcfg.exports,
          this.resolver.env,
          await this.resolver.getFileList(pkgUrl),
          resolutions
        );
        return [...resolutions.keys()].some(key => key !== '.' && key.startsWith(subpath));
      }
      const resolved = await this.resolver.realPath(
        await this.resolver.resolveExport(pkgUrl, subpath, false, false, specifier)
      );
      return (await this.resolver.analyze(resolved)) !== null;
    } catch (e) {
      if (e instanceof JspmError && notFoundCodes.has(e.code!)) return false;
      throw e;
    }
  }

  async extractRoots(roots: Roots, integrity: boolean) {
    const map = new ImportMap({ mapUrl: this.mapUrl, rootUrl: this.rootUrl });

    // Input pins carry the input map's custom mappings into the output
    if (this.inputPins) map.extend(this.inputPinMap());
    this.usedMappings.clear();

    // Clear visited URLs for cache pruning - will be populated during this extraction
    this.resolver.visitedUrls.clear();

    const staticList = new Set<string>();
    const dynamicList = new Set<string>();

    const groups: [string[], boolean, string][] = [[roots.imports, true, this.mapUrl.href]];
    for (const [parentUrl, modules] of Object.entries(roots.scopes))
      groups.push([modules, false, parentUrl]);
    for (const [roots, toplevel, parentUrl] of groups) {
      if (!roots.length) continue;
      const modules = await this.expandRoots(roots, this.unknownPins);
      if (!modules.length) continue;
      this.log?.('generator/extractMap', `Extracting map for ${modules.join(', ')}`);
      await this._extractGroup(
        modules,
        map,
        integrity,
        toplevel,
        staticList,
        dynamicList,
        parentUrl
      );
    }

    if (this.inputPins) this.pruneMappings(map, roots);
    this.applyLinkedScopes(map);
    return { map, staticDeps: [...staticList], dynamicDeps: [...dynamicList] };
  }

  // Give every linked scope the same scope object identity as its master scope, so that a
  // dependency resolved into any linked origin's scope is also reflected in the master scope
  // (master wins on conflict). The installer already shares version resolution across a linked
  // group; this mirrors that into the output map so the group resolves consistently and the
  // master scope can be hoisted by a consumer. See the linkedScopes option.
  private applyLinkedScopes(map: ImportMap) {
    const linkedScopes = this.opts.linkedScopes;
    if (!linkedScopes) return;
    for (const [master, secondaries] of Object.entries(linkedScopes)) {
      let shared = map.scopes[master];
      for (const secondary of secondaries) {
        if (secondary === master) continue;
        const secondaryScope = map.scopes[secondary];
        if (!secondaryScope || secondaryScope === shared) continue;
        if (!shared) shared = map.scopes[master] = Object.create(null);
        for (const key of Object.keys(secondaryScope)) {
          if (!(key in shared)) shared[key] = secondaryScope[key];
        }
      }
      if (!shared) continue;
      for (const secondary of secondaries) map.scopes[secondary] = shared;
    }
  }

  private async _extractGroup(
    modules: string[],
    map: ImportMap,
    integrity: boolean,
    toplevel: boolean,
    staticList: Set<string>,
    dynamicList: Set<string>,
    parentUrl: string
  ): Promise<void> {
    // Input pins: full async traversal (legacy path)
    if (this.inputPins) {
      await this._extractMapAsync(
        modules,
        map,
        integrity,
        toplevel,
        staticList,
        dynamicList,
        parentUrl
      );
      return;
    }

    // Fast path: synchronous graph walk replaying edges from visit()
    const seen = new Set<string>();
    const baseUrl = parentUrl;

    const walk = (
      specifier: string,
      parentUrl: string,
      isToplevel: boolean,
      isDynamic: boolean
    ) => {
      const key = `${specifier}##${parentUrl}`;
      if (seen.has(key)) return;
      seen.add(key);

      const edge = this.visitedEdges.get(key);
      if (!edge) return;
      const { resolved, entry } = edge;

      if (isBuiltinScheme(resolved)) return;

      if (!isDynamic) staticList.add(resolved);
      else dynamicList.add(resolved);

      // Track visited URLs for cache pruning
      this.resolver.visitedUrls.add(resolved);
      const pkgUrl = this.resolver.packageBaseCache[resolved];
      if (typeof pkgUrl === 'string') this.resolver.visitedUrls.add(pkgUrl);

      if (entry) {
        if (integrity) map.setIntegrity(resolved, entry.integrity);

        // Build map entries
        this.mapUrlImport(map, specifier, parentUrl, resolved);
        if (isToplevel) {
          if (isPlain(specifier) || isMappableScheme(specifier)) {
            const existing = map.imports[specifier];
            if (
              !existing ||
              (existing !== resolved && this.resolver.getAnalysis(parentUrl)?.wasCjs)
            ) {
              map.set(specifier, resolved);
            }
          }
        } else {
          if (isPlain(specifier) || isMappableScheme(specifier)) {
            const cached = this.resolver.packageBaseCache[parentUrl];
            const scopeUrl =
              typeof cached === 'string' ? cached : this.resolver.getPackageBaseCached(parentUrl);
            if (scopeUrl) {
              this.mapScopeImport(map, specifier, parentUrl, resolved, scopeUrl);
            }
          }
        }

        const nextToplevel =
          isToplevel && (isMappableScheme(specifier) || isPlain(specifier)) ? false : isToplevel;

        // Walk static deps
        for (const dep of entry.deps || []) {
          if (dep.indexOf('\x10') !== -1) continue;
          walk(dep, resolved, nextToplevel, isDynamic);
        }

        // Walk dynamic deps
        for (const dep of entry.dynamicDeps || []) {
          if (dep.indexOf('\x10') !== -1) continue;
          walk(dep, resolved, false, true);
        }
      }
    };

    for (const module of modules) {
      const key = `${module}##${baseUrl}`;
      if (!this.visitedEdges.has(key)) {
        // Edge was never visited — fall back to async path which will trace it
        this.log?.(
          'tracemap/extractMap',
          `Missing edge for ${module} from ${baseUrl}, falling back to async path`
        );
        await this._extractMapAsync(
          modules,
          map,
          integrity,
          toplevel,
          staticList,
          dynamicList,
          parentUrl
        );
        return;
      }
      walk(module, baseUrl, toplevel, false);
    }
  }

  // The import map key of a URL import is its URL. As a URL key ending in "/"
  // is a prefix mapping, a CommonJS require of a folder is keyed without its
  // trailing slash.
  private urlImportKey(specifier: string, parentUrl: string): string | undefined {
    if (!isUrlKey(specifier)) return;
    const url = new URL(specifier, parentUrl).href;
    const parentIsCjs = this.resolver.getAnalysis(parentUrl)?.format === 'commonjs';
    return parentIsCjs && url.endsWith('/') ? url.slice(0, -1) : url;
  }

  // The scope entry of a traced import. An import that a custom mapping of the
  // input map resolves is that mapping, in the scope or at the top level as it
  // was given, where an entry of the importing scope would take its place on
  // the next pass.
  private mapScopeImport(
    map: ImportMap,
    specifier: string,
    parentUrl: string,
    resolved: string,
    scopeUrl: string
  ) {
    const { mapUrl, rootUrl } = this.inputMap;
    let mappings = this.inputMap.imports;
    let scope: [string, string] | undefined;
    let key: string | undefined;
    for (const match of this.scopeMatches(parentUrl)) {
      if ((key = getMapMatch(specifier, this.inputMap.scopes[match[0]]))) {
        mappings = this.inputMap.scopes[match[0]];
        scope = match;
        break;
      }
    }
    // A top-level mapping is in the map with input pins alone, where it is
    // otherwise only given to the scopes that import through it
    if (this.inputPins) key ??= getMapMatch(specifier, mappings);
    if (
      key &&
      resolveUrl(mappings[key] + specifier.slice(key.length), mapUrl, rootUrl!) === resolved
    ) {
      const target = resolveUrl(mappings[key], mapUrl, rootUrl!);
      const entry = (scope ? map.scopes[scope[0]] : map.imports)?.[key];
      if (entry === undefined) map.set(key, target, scope?.[1]);
      if (entry === undefined || resolveUrl(entry, map.mapUrl, map.rootUrl!) === target) return;
    }
    const existing = map.scopes[scopeUrl]?.[specifier];
    if (!existing) {
      map.set(specifier, resolved, scopeUrl);
    } else if (
      existing !== resolved &&
      resolveUrl(existing, map.mapUrl, map.rootUrl!) !== resolved &&
      map.scopes[parentUrl]?.[specifier] !== resolved
    ) {
      map.set(specifier, resolved, parentUrl);
    }
  }

  // Without input pins the input map is not carried into the generated map, so
  // a URL import that resolves to another URL is mapped by its URL
  private mapUrlImport(map: ImportMap, specifier: string, parentUrl: string, resolved: string) {
    if (this.inputPins) return;
    const key = this.urlImportKey(specifier, parentUrl);
    if (!key || new URL(specifier, parentUrl).href === resolved) return;
    map.set(key, resolved, this.urlMappingScope(key, parentUrl, resolved)?.[1]);
  }

  // The scope of the input map, as its key and URL, that maps the URL for the
  // parent, when the mapping does not hold for every importer. A scoped
  // mapping is a statement about the importers in that scope only.
  private urlMappingScope(
    url: string,
    parentUrl: string,
    mapped: string
  ): [string, string] | undefined {
    if (this.inputMap.resolve(url, 'about:blank') === mapped) return;
    return getScopeMatches(parentUrl, this.inputMap.scopes, this.inputMap.mapUrl)[0];
  }

  private async _extractMapAsync(
    modules: string[],
    map: ImportMap,
    integrity: boolean,
    toplevel: boolean,
    staticList: Set<string>,
    dynamicList: Set<string>,
    parentUrl?: string
  ) {
    const dynamics: [string, string, boolean][] = [];
    let list = staticList;
    const visitor = async (
      specifier: string,
      parentUrl: string,
      resolved: string,
      toplevel: boolean,
      entry: any,
      unknownImporter: boolean
    ) => {
      if (!list.has(resolved)) list.add(resolved);

      this.resolver.visitedUrls.add(resolved);
      const pkgUrlOrPromise = this.resolver.getPackageBase(resolved);
      const pkgUrl = typeof pkgUrlOrPromise === 'string' ? pkgUrlOrPromise : await pkgUrlOrPromise;
      if (pkgUrl) this.resolver.visitedUrls.add(pkgUrl);

      if (entry) {
        if (integrity) map.setIntegrity(resolved, entry.integrity);
        for (const dep of entry.dynamicDeps) {
          dynamics.push([dep, resolved, unknownImporter]);
        }
      }
      this.mapUrlImport(map, specifier, parentUrl, resolved);
      if (toplevel) {
        if (isPlain(specifier) || isMappableScheme(specifier)) {
          const existing = map.imports[specifier];
          if (
            !existing ||
            (existing !== resolved && this.resolver.getAnalysis(parentUrl)?.wasCjs)
          ) {
            map.set(specifier, resolved);
          }
        }
      } else {
        if (isPlain(specifier) || isMappableScheme(specifier)) {
          const scopeOrPromise = this.resolver.getPackageBase(parentUrl);
          const scopeUrl =
            typeof scopeOrPromise === 'string' ? scopeOrPromise : await scopeOrPromise;
          this.mapScopeImport(map, specifier, parentUrl, resolved, scopeUrl);
        }
      }
    };

    const seen = new Set<string>();
    await Promise.all(
      modules.map(async module => {
        await this.visit(
          module,
          {
            static: true,
            visitor,
            installMode: 'freeze',
            toplevel,
            unknownImporter: this.unknownPins.has(module)
          },
          parentUrl || this.baseUrl.href,
          seen
        );
      })
    );

    list = dynamicList;
    await Promise.all(
      dynamics.map(async ([specifier, parent, unknownImporter]) => {
        await this.visit(
          specifier,
          {
            visitor,
            installMode: 'freeze',
            toplevel: false,
            unknownImporter,
            traced: true
          },
          parent,
          seen
        );
      })
    );

    return {
      map,
      staticDeps: [...staticList],
      dynamicDeps: [...dynamicList]
    };
  }

  /**
   * Synchronous graph walk for extractMap when all caches are warm.
   * Returns true if successful, false if a cache miss requires async fallback.
   */
  async add(name: string, target: InstallTarget, opts: InstallMode): Promise<InstalledResolution> {
    return await this.installer!.installTarget(name, target, opts, null, this.mapUrl.href);
  }

  // The custom mapping of a specifier in the scopes of its parent package: a
  // subscope of the package, then its own scope, then for a linked scope the
  // scopes of its master
  private scopeMapping(
    specifier: string,
    parentUrl: string,
    parentPkgUrl: `${string}/`
  ): ScopeMapping | null {
    const scopeMatches = this.scopeMatches(parentUrl);
    for (const [scope, url] of scopeMatches) {
      if (!url.startsWith(parentPkgUrl)) continue;
      const key = getMapMatch(specifier, this.inputMap.scopes[scope]);
      if (key) return { scope, key, type: url === parentPkgUrl ? 'scope' : 'subscope' };
    }
    if (this.opts.linkedScopes) {
      const masterScope = resolveScopeGroup(parentPkgUrl, this.opts.linkedScopes);
      if (masterScope !== parentPkgUrl) {
        for (const [scope] of this.scopeMatches(masterScope)) {
          const key = getMapMatch(specifier, this.inputMap.scopes[scope]);
          if (key) return { scope, key, type: 'linked scope' };
        }
      }
    }
    return null;
  }

  private async resolveScopeMapping(
    { scope, key, type }: ScopeMapping,
    specifier: string,
    parentUrl: string
  ): Promise<string> {
    this.usedMappings.add(`${scope}\n${key}`);
    const resolved = await this.resolver.realPath(
      resolveUrl(
        this.inputMap.scopes[scope][key] + specifier.slice(key.length),
        this.inputMap.mapUrl,
        this.inputMap.rootUrl!
      )
    );
    this.log?.('tracemap/resolve', `${specifier} ${parentUrl} -> ${resolved} (${type} resolution)`);
    return resolved;
  }

  /**
   * A retained pin of a scope is the custom mapping of a specifier into the
   * package its scope locks, at another version. An install of the scope
   * treats it as it does the lock: a freeze keeps it, an update replaces it,
   * and any other install replaces it where it is out of range. As for a
   * top-level package, a replaced pin is dropped where the resulting lock has
   * its export, to resolve with the package again, and is otherwise left in
   * place.
   */
  private async reconcileScopePin(
    { scope, key }: ScopeMapping,
    mode: InstallMode,
    parentPkgUrl: `${string}/`,
    parentUrl: string
  ): Promise<boolean> {
    const parsed = isPlain(key) && parsePkg(key);
    if (!parsed) return false;
    const { installs } = this.installer!;
    const lock =
      installs.secondary[resolveScopeGroup(parentPkgUrl, this.opts.linkedScopes)]?.[parsed.pkgName];
    const pkg = lock && this.resolver.pm.parseUrlPkg(lock.installUrl)?.pkg;
    const targetUrl = resolveUrl(
      this.inputMap.scopes[scope][key],
      this.inputMap.mapUrl,
      this.inputMap.rootUrl!
    );
    const target = this.resolver.pm.parseUrlPkg(targetUrl)?.pkg;
    if (!pkg || target?.registry !== pkg.registry || target.name !== pkg.name) return false;
    if (
      await this.installer!.holds(
        parsed.pkgName,
        mode,
        parentPkgUrl,
        await this.resolver.getPackageBase(targetUrl)
      )
    )
      return false;
    const { installUrl } = await this.installer!.install(
      parsed.pkgName,
      mode,
      parentPkgUrl,
      parsed.subpath,
      parentUrl
    );
    if (!(await this.hasExport(installUrl, parsed.subpath, key))) return false;
    // The scope stays, as the input map caches its scopes
    delete this.inputMap.scopes[scope]?.[key];
    return true;
  }

  async resolve(
    specifier: string,
    parentUrl: string,
    installOpts: InstallMode,
    toplevel: boolean
  ): Promise<string> {
    const parentAnalysis = this.resolver.getAnalysis(parentUrl);
    const cjsEnv = parentAnalysis?.wasCjs ?? false;

    const parentPkgUrl = await this.resolver.getPackageBase(parentUrl);
    if (!parentPkgUrl) throwInternalError();

    const parentIsCjs = parentAnalysis?.format === 'commonjs';

    if (this.customResolver) {
      try {
        const customResolved = await this.customResolver(specifier, parentUrl, {
          parentPkgUrl,
          env: this.resolver.env,
          installMode: installOpts,
          toplevel
        });
        if (customResolved) {
          // Resolve the custom mapping against the mapUrl
          // This allows for relative paths like "./local-file.js" to work
          const resolvedUrl = new URL(customResolved, this.mapUrl).href;

          // Store the custom mapping in the input map
          this.inputMap.set(specifier, resolvedUrl, toplevel ? undefined : parentPkgUrl);
          this.urlMapped ||= isUrlKey(specifier);
          this.usedMappings.add(`${toplevel ? '' : parentPkgUrl}\n${specifier}`);
          this.resolverMappings.add(`${toplevel ? '' : parentPkgUrl}\n${specifier}`);

          this.log?.(
            'tracemap/resolve',
            `${specifier} ${parentUrl} -> ${resolvedUrl} (custom resolver)`
          );
          return resolvedUrl;
        }
      } catch (error: any) {
        // Re-throw custom resolver errors
        throw new JspmError(
          `Custom resolver error for "${specifier}": ${error.message}${importedFrom(parentUrl)}`
        );
      }
    }

    // Absolute URL fast path
    if ((!isPlain(specifier) || specifier === '..') && !isMappableScheme(specifier)) {
      const resolvedUrl = new URL(specifier, parentUrl);
      const resolvedHref = resolvedUrl.href;
      if (!isFetchProtocol(resolvedUrl.protocol) && !isVirtualUrl(resolvedHref)) {
        // a URL that cannot be fetched only resolves through a mapping
        const mapped = this.inputMap.resolve(resolvedHref, parentUrl) as string;
        if (mapped === resolvedHref)
          throw new JspmError(
            `Unsupported scheme "${resolvedUrl.protocol}" resolving ${specifier}${importedFrom(parentUrl)}`,
            'UNSUPPORTED_SCHEME'
          );
        this.log?.('tracemap/resolve', `${specifier} ${parentUrl} -> ${mapped} (URL mapping)`);
        return mapped;
      }
      if (!parentIsCjs && specifier === resolvedHref) {
        const urlResolved = this.inputMap.resolve(resolvedHref, parentUrl) as string;
        if (
          urlResolved === resolvedHref ||
          urlResolved.startsWith('node:') ||
          urlResolved.startsWith('deno:')
        ) {
          this.log?.(
            'tracemap/resolve',
            `${specifier} ${parentUrl} -> ${resolvedHref} (absolute URL fast path)`
          );
          return resolvedHref;
        }
      }
    }

    if ((!isPlain(specifier) || specifier === '..') && !isMappableScheme(specifier)) {
      let resolvedUrl = new URL(specifier, parentUrl);
      const resolvedHref = resolvedUrl.href;
      const completed = await this.resolver.realPath(
        await this.resolver.finalizeResolve(resolvedHref, parentIsCjs, false, parentPkgUrl)
      );
      let finalized = completed;

      // handle URL mappings
      const urlResolved = this.inputMap.resolve(finalized, parentUrl) as string;
      let scope: string | undefined;
      // TODO: avoid this hack - perhaps solved by conditional maps
      if (
        urlResolved !== finalized &&
        !urlResolved.startsWith('node:') &&
        !urlResolved.startsWith('deno:')
      ) {
        scope = this.urlMappingScope(finalized, parentUrl, urlResolved)?.[0];
        finalized = urlResolved;
      }
      if (finalized !== resolvedHref) {
        // A CommonJS require of a folder resolves without its trailing slash. A
        // URL key ending in "/" is also a prefix mapping, so the import map can
        // only express it against a target ending in "/"
        const key =
          parentIsCjs && resolvedHref.endsWith('/') ? resolvedHref.slice(0, -1) : resolvedHref;
        if (key.endsWith('/') && !finalized.endsWith('/'))
          throw new JspmError(
            `Unable to map ${resolvedHref} to ${finalized} as an import map key ending in "/" must map to a URL ending in "/"${importedFrom(parentUrl)}.`
          );
        // A URL that the resolver completed is mapped to where it resolves, in
        // the scope of any mapping that then applied to it. A mapping of the URL
        // itself is already in the map, and setting one again would only drop
        // the resolution caches of the map.
        if (completed !== resolvedHref) {
          const mappings = scope ? this.inputMap.scopes[scope] : this.inputMap.imports;
          if (mappings?.[key] !== finalized) this.inputMap.set(key, finalized, scope);
          this.urlMapped = true;
        }
        resolvedUrl = new URL(finalized);
      }
      this.log?.(
        'tracemap/resolve',
        `${specifier} ${parentUrl} -> ${resolvedUrl} (URL resolution)`
      );
      return resolvedUrl.href;
    }

    // An install of the scope other than a freeze reconciles its retained pins
    let scopeMapping = this.scopeMapping(specifier, parentUrl, parentPkgUrl);
    while (
      scopeMapping &&
      installOpts !== 'freeze' &&
      (await this.reconcileScopePin(scopeMapping, installOpts, parentPkgUrl, parentUrl))
    )
      scopeMapping = this.scopeMapping(specifier, parentUrl, parentPkgUrl);
    if (scopeMapping) return this.resolveScopeMapping(scopeMapping, specifier, parentUrl);

    // The input map resolves an import by its most specific entry for it: a
    // custom mapping is the resolution, where any other entry is left to its
    // lock, over the mappings of the less specific scopes.
    const mapped = this.inputMapping(specifier, parentUrl, this.scopeMatches(parentUrl), toplevel);
    if (mapped) {
      const resolved = await this.resolver.realPath(mapped);
      this.log?.(
        'tracemap/resolve',
        `${specifier} ${parentUrl} -> ${resolved} (input map resolution)`
      );
      return resolved;
    }

    const parsed = parsePkg(specifier);
    if (!parsed)
      throw new JspmError(
        `Invalid package name ${specifier}${importedFrom(parentUrl)}`,
        'MODULE_NOT_FOUND'
      );
    const { pkgName, subpath } = parsed;

    // Own name import
    const pcfg = (await this.resolver.getPackageConfig(parentPkgUrl)) || {};
    if (pcfg.exports && pcfg.name === pkgName) {
      const resolved = await this.resolver.realPath(
        await this.resolver.resolveExport(
          parentPkgUrl,
          subpath,
          cjsEnv,
          parentIsCjs,
          specifier,
          parentUrl
        )
      );
      this.log?.(
        'tracemap/resolve',
        `${specifier} ${parentUrl} -> ${resolved} (package own-name resolution)`
      );
      return resolved;
    }

    // Imports
    if (pcfg.imports && pkgName[0] === '#') {
      const match = getMapMatch(specifier, pcfg.imports);
      if (!match)
        throw new JspmError(
          `No '${specifier}' import defined in ${parentPkgUrl}${importedFrom(parentUrl)}.`,
          'MODULE_NOT_FOUND'
        );
      const target = this.resolver.resolvePackageTarget(
        pcfg.imports[match],
        parentPkgUrl,
        cjsEnv,
        specifier.slice(match.length),
        true
      )!;
      if (!isURL(target)) {
        return await this.resolve(target, parentUrl, installOpts, toplevel);
      }
      const resolved = await this.resolver.realPath(target);
      this.log?.(
        'tracemap/resolve',
        `${specifier} ${parentUrl} -> ${resolved} (package imports resolution)`
      );
      return resolved;
    }

    // Builtins
    const builtin = this.resolver.resolveBuiltin(specifier);
    if (builtin) {
      if (typeof builtin === 'string') return builtin;
      const { installUrl } = await this.installer!.installBuiltin(
        builtin.target,
        specifier,
        installOpts,
        parentUrl
      );
      const resolved = await this.resolver.realPath(
        await this.resolver.resolveExport(
          installUrl,
          (builtin.subpath + subpath.slice(1)) as `.${string}`,
          cjsEnv,
          false,
          specifier,
          parentUrl
        )
      );
      this.log?.('tracemap/resolve', `${specifier} ${parentUrl} -> ${resolved} (builtin)`);
      return resolved;
    }

    // Normal package install
    const { installUrl } = await this.installer!.install(
      pkgName,
      installOpts,
      toplevel ? null : parentPkgUrl,
      subpath,
      parentUrl
    );
    // A CommonJS require of a folder resolves without its trailing slash
    const exportSubpath =
      parentIsCjs && subpath.endsWith('/') ? (subpath.slice(0, -1) as `./${string}`) : subpath;
    if (exportSubpath.endsWith('/'))
      throw new JspmError(
        `Unable to resolve ${specifier}${importedFrom(parentUrl)}, as a package subpath ending in "/" is not a module.`,
        'MODULE_NOT_FOUND'
      );
    const resolved = await this.resolver.realPath(
      await this.resolver.resolveExport(
        installUrl,
        exportSubpath,
        cjsEnv,
        parentIsCjs,
        specifier,
        parentUrl
      )
    );
    this.log?.(
      'tracemap/resolve',
      `${specifier} ${parentUrl} -> ${resolved} (installation resolution)`
    );
    return resolved;
  }
}
