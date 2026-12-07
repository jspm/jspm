import { IImportMap, getMapMatch } from '@jspm/import-map';
import { throwInternalError } from '../common/err.js';
import { isPlain, resolveUrl } from '../common/url.js';
import { Resolver } from '../trace/resolver.js';
import { JspmError } from '../common/err.js';
import { PackageProvider } from './installer.js';
import {
  PackageTarget,
  newPackageTarget,
  PackageConfig,
  parsePkg,
  ExactPackage,
  ExactModule
} from './package.js';
// @ts-ignore
import sver from 'sver';
import { Log } from '../generator.js';
import { decodeBase64 } from '../common/b64.js';
const { Semver, SemverRange } = sver;

export interface LockResolutions {
  primary: {
    [pkgName: string]: InstalledResolution;
  };
  secondary: {
    [pkgUrl: `${string}/`]: {
      [pkgName: string]: InstalledResolution;
    };
  };

  // resolutions on non-package boundaries due to scope flattening which conflate version information
  // for example you might have separate export subpaths resolving different versions of the same package
  // FlatInstalledResolution[] captures this flattened variation of install resolutions while still
  // being keyed by the root scope + package name lookup
  flattened: {
    [scopeUrl: `${string}/`]: {
      [pkgName: string]: FlatInstalledResolution[];
    };
  };
}

interface PackageToTarget {
  [pkgName: string]: PackageTarget | URL;
}

export interface VersionConstraints {
  primary: PackageToTarget;
  secondary: {
    [pkgUrl: `${string}/`]: PackageToTarget;
  };
}

export interface InstalledResolution {
  installUrl: `${string}/`;
}

export interface FlatInstalledResolution {
  export: `.${string}`;
  resolution: InstalledResolution;
}

export function resolveScopeGroup(
  scopeUrl: `${string}/`,
  linkedScopes: Record<string, string[]> | undefined
): `${string}/` {
  if (!linkedScopes) return scopeUrl;
  for (const [primary, secondaries] of Object.entries(linkedScopes)) {
    if (secondaries.includes(scopeUrl)) return primary as `${string}/`;
  }
  return scopeUrl;
}

function enumerateParentScopes(url: `${string}/`): `${string}/`[] {
  const parentScopes: `${string}/`[] = [];
  let separatorIndex = url.lastIndexOf('/');
  const protocolIndex = url.indexOf('://') + 1;
  while ((separatorIndex = url.lastIndexOf('/', separatorIndex - 1)) !== protocolIndex) {
    parentScopes.push(url.slice(0, separatorIndex + 1) as `${string}/`);
  }
  return parentScopes;
}

export function getResolution(
  resolutions: LockResolutions,
  name: string,
  pkgScope: `${string}/` | null
): InstalledResolution | null {
  if (pkgScope && !pkgScope.endsWith('/')) throwInternalError(pkgScope);
  if (!pkgScope) return resolutions.primary[name];
  const scope = resolutions.secondary[pkgScope];
  return scope?.[name] ?? null;
}

// The pins of a package in the nearest flattened scope of a package scope
export function getFlattenedPins(
  resolutions: LockResolutions,
  name: string,
  pkgScope: `${string}/`
): FlatInstalledResolution[] | null {
  for (const scopeUrl of enumerateParentScopes(pkgScope)) {
    const pins = resolutions.flattened[scopeUrl]?.[name];
    if (pins?.length) return pins;
  }
  return null;
}

// The pin of a subpath by the longest match, as in import map resolution: its
// exact pin over a prefix pin, and a longer prefix pin over a shorter
export function matchFlattenedPin(
  pins: FlatInstalledResolution[],
  subpath: `.${string}`
): FlatInstalledResolution | null {
  let match: FlatInstalledResolution | null = null;
  for (const pin of pins) {
    if (pin.export === subpath) return pin;
    if (
      pin.export.endsWith('/') &&
      subpath.startsWith(pin.export) &&
      (!match || pin.export.length > match.export.length)
    )
      match = pin;
  }
  return match;
}

/**
 * A scope locks one version per package, where the pins of a flattened scope
 * can be for more than one. The lock is taken from the pin of the package
 * itself, then of its whole subpath space, then of its most specific subpath,
 * then from the first in pin order. The pins that lock cannot hold are
 * retained, to stand with it for their own subpaths, along with those of the
 * locked version under a retained prefix pin, which would otherwise take them
 * over.
 */
export function splitFlattenedPins(pins: FlatInstalledResolution[]): {
  lock: FlatInstalledResolution;
  retained: FlatInstalledResolution[];
} {
  const rank = (pin: FlatInstalledResolution) =>
    pin.export === '.' ? 0 : pin.export === './' ? 1 : 2;
  const [lock] = [...pins].sort((a, b) => rank(a) - rank(b) || b.export.length - a.export.length);
  const { installUrl } = lock.resolution;
  const retained = pins.filter(pin => pin.resolution.installUrl !== installUrl);
  for (const pin of pins) {
    if (
      pin.resolution.installUrl === installUrl &&
      retained.some(
        prefix =>
          prefix.resolution.installUrl !== installUrl &&
          prefix.export.endsWith('/') &&
          pin.export.startsWith(prefix.export)
      )
    )
      retained.push(pin);
  }
  return { lock, retained };
}

export function setConstraint(
  constraints: VersionConstraints,
  name: string,
  target: PackageTarget,
  pkgScope: string | null = null
) {
  if (pkgScope === null) constraints.primary[name] = target;
  else
    (constraints.secondary[pkgScope as `${string}/`] =
      constraints.secondary[pkgScope as `${string}/`] || Object.create(null))[name] = target;
}

export function setResolution(
  resolutions: LockResolutions,
  name: string,
  installUrl: `${string}/`,
  pkgScope: `${string}/` | null = null
) {
  if (pkgScope && !pkgScope.endsWith('/')) throwInternalError(pkgScope);
  if (pkgScope === null) {
    const existing = resolutions.primary[name];
    if (existing && existing.installUrl === installUrl) return false;
    resolutions.primary[name] = { installUrl };
    return true;
  } else {
    resolutions.secondary[pkgScope] = resolutions.secondary[pkgScope] || {};
    const existing = resolutions.secondary[pkgScope][name];
    if (existing && existing.installUrl === installUrl) return false;
    resolutions.secondary[pkgScope][name] = { installUrl };
    return true;
  }
}

export function mergeLocks(resolutions: LockResolutions, newResolutions: LockResolutions) {
  for (const pkg of Object.keys(newResolutions.primary)) {
    resolutions.primary[pkg] = newResolutions.primary[pkg];
  }
  for (const pkgUrl of Object.keys(newResolutions.secondary) as `${string}/`[]) {
    if (resolutions.secondary[pkgUrl])
      Object.assign(
        (resolutions.secondary[pkgUrl] = Object.create(null)),
        newResolutions.secondary[pkgUrl]
      );
    else resolutions.secondary[pkgUrl] = newResolutions.secondary[pkgUrl];
  }
  for (const scopeUrl of Object.keys(newResolutions.flattened) as `${string}/`[]) {
    if (resolutions.flattened[scopeUrl])
      Object.assign(resolutions.flattened[scopeUrl], newResolutions.flattened[scopeUrl]);
    else resolutions.flattened[scopeUrl] = newResolutions.flattened[scopeUrl];
  }
}

export function mergeConstraints(
  constraints: VersionConstraints,
  newConstraints: VersionConstraints
) {
  for (const pkg of Object.keys(newConstraints.primary)) {
    constraints.primary[pkg] = newConstraints.primary[pkg];
  }
  for (const pkgUrl of Object.keys(newConstraints.secondary) as `${string}/`[]) {
    if (constraints.secondary[pkgUrl])
      Object.assign(
        (constraints.secondary[pkgUrl] = Object.create(null)),
        newConstraints.secondary[pkgUrl]
      );
    else constraints.secondary[pkgUrl] = newConstraints.secondary[pkgUrl];
  }
}

function toPackageTargetMap(
  pcfg: PackageConfig,
  pkgUrl: URL,
  defaultRegistry = 'npm',
  includeDev = false
): PackageToTarget {
  const constraints: PackageToTarget = Object.create(null);

  if (pcfg.dependencies)
    for (const name of Object.keys(pcfg.dependencies)) {
      constraints[name] = newPackageTarget(
        pcfg.dependencies[name],
        pkgUrl,
        defaultRegistry,
        name
      ).pkgTarget;
    }

  if (pcfg.peerDependencies)
    for (const name of Object.keys(pcfg.peerDependencies)) {
      if (name in constraints) continue;
      constraints[name] = newPackageTarget(
        pcfg.peerDependencies[name],
        pkgUrl,
        defaultRegistry,
        name
      ).pkgTarget;
    }

  if (pcfg.optionalDependencies)
    for (const name of Object.keys(pcfg.optionalDependencies)) {
      if (name in constraints) continue;
      constraints[name] = newPackageTarget(
        pcfg.optionalDependencies[name],
        pkgUrl,
        defaultRegistry,
        name
      ).pkgTarget;
    }

  if (includeDev && pcfg.devDependencies)
    for (const name of Object.keys(pcfg.devDependencies)) {
      if (name in constraints) continue;
      constraints[name] = newPackageTarget(
        pcfg.devDependencies[name],
        pkgUrl,
        defaultRegistry,
        name
      ).pkgTarget;
    }

  return constraints;
}

async function packageTargetFromExact(
  pkg: ExactPackage,
  resolver: Resolver,
  permitDowngrades = false
): Promise<PackageTarget> {
  let registry: string, name: string, version: string;
  if (pkg.registry === 'node_modules') {
    // The node_modules versions are always URLs to npm-installed packages:
    const pkgUrl = decodeBase64(pkg.version);
    const pcfg = await resolver.getPackageConfig(pkgUrl);
    if (!pcfg)
      throw new JspmError(`Package ${pkgUrl} has no package config, cannot create package target.`);
    if (!pcfg.name || !pcfg.version)
      throw new JspmError(
        `Package ${pkgUrl} has no name or version, cannot create package target.`
      );

    name = pcfg.name;
    version = pcfg.version;
    registry = 'npm';
  } else {
    // The other registries all use semver ranges:
    ({ registry, name, version } = pkg);
  }

  const v = new Semver(version);
  if (v.tag)
    return {
      registry,
      name,
      range: new SemverRange(version),
      unstable: false
    };
  if (permitDowngrades) {
    if (v.major !== 0)
      return {
        registry,
        name,
        range: new SemverRange(String(v.major)),
        unstable: false
      };
    if (v.minor !== 0)
      return {
        registry,
        name,
        range: new SemverRange(v.major + '.' + v.minor),
        unstable: false
      };
    return {
      registry,
      name,
      range: new SemverRange(version),
      unstable: false
    };
  } else {
    return {
      registry,
      name,
      range: new SemverRange('^' + version),
      unstable: false
    };
  }
}

export interface PackageConstraint {
  alias: string;
  pkgScope: `${string}/` | null;
  range: any;
}

export function getConstraintFor(
  name: string,
  registry: string,
  constraints: VersionConstraints
): PackageConstraint[] {
  const installs: PackageConstraint[] = [];
  for (const [alias, target] of Object.entries(constraints.primary)) {
    if (!(target instanceof URL) && target.registry === registry && target.name === name)
      installs.push({ alias, pkgScope: null, range: target.range });
  }
  for (const [pkgScope, scope] of Object.entries(constraints.secondary)) {
    for (const alias of Object.keys(scope)) {
      const target = scope[alias];
      if (!(target instanceof URL) && target.registry === registry && target.name === name)
        installs.push({
          alias,
          pkgScope: pkgScope as `${string}/`,
          range: target.range
        });
    }
  }
  return installs;
}

/**
 * Whether a pin is of a builtin name to a package other than its polyfill. The
 * name resolves to the polyfill ahead of any lock of it, so the pin can only
 * be held as a custom mapping.
 */
function isBuiltinPin(key: string, pkg: ExactPackage, resolver: Resolver): boolean {
  const builtin = resolver.resolveBuiltin(key);
  return (
    typeof builtin === 'object' &&
    (builtin.target.registry !== pkg.registry || builtin.target.name !== pkg.name)
  );
}

/**
 * Whether an entry is a package "imports" resolution of the package itself,
 * which resolves again from the package, so is not a custom mapping of it.
 */
async function isPackageImport(
  key: string,
  targetUrl: string,
  pkgUrl: `${string}/`,
  resolver: Resolver
): Promise<boolean> {
  if (key[0] !== '#') return false;
  const imports = (await resolver.getPackageConfig(pkgUrl))?.imports;
  const match = imports && getMapMatch(key, imports);
  if (!match) return false;
  const subpath = key.slice(match.length);
  return [false, true].some(
    cjsEnv =>
      resolver.resolvePackageTarget(imports[match], pkgUrl, cjsEnv, subpath, true) === targetUrl
  );
}

// A map pin of a package on a provider, applied to the locks in key order
interface PinLock {
  key: string;
  targetUrl: string;
  // the map scope of the pin: null for a top-level pin, and the master scope
  // for a pin of any scope of a linked group
  scopeUrl: string | null;
  // a pin of a linked scope other than its master
  linked: boolean;
  pkgName: string;
  subpath: '.' | `./${string}`;
  pkg: ExactPackage;
  pkgUrl: `${string}/`;
  versionScope: `${string}/` | null;
  flattened: boolean;
}

export async function extractLockConstraintsAndMap(
  log: Log | undefined,
  map: IImportMap,
  preloadUrls: string[],
  mapUrl: URL,
  rootUrl: URL | null,
  defaultRegistry: string,
  resolver: Resolver,
  provider: PackageProvider,
  linkedScopes?: Record<string, string[]>
): Promise<{
  locks: LockResolutions;
  constraints: VersionConstraints;
  maps: IImportMap;
  locked: [key: string, scopeUrl: string][];
}> {
  const locks: LockResolutions = {
    primary: Object.create(null),
    secondary: Object.create(null),
    flattened: Object.create(null)
  };
  const maps: IImportMap = {
    imports: Object.create(null),
    scopes: Object.create(null)
  };
  // The entries that are not custom mappings, by key and scope, with "" for
  // the top level, as the map resolves by its most specific entry for an import
  const locked: [key: string, scopeUrl: string][] = [];

  // Primary version constraints taken from the map configuration base (if found)
  const primaryBase = await resolver.getPackageBase(mapUrl.href);
  const primaryPcfg = await resolver.getPackageConfig(primaryBase);
  const constraints: VersionConstraints = {
    primary: primaryPcfg
      ? toPackageTargetMap(primaryPcfg, new URL(primaryBase), defaultRegistry, true)
      : Object.create(null),
    secondary: Object.create(null)
  };

  const pkgUrls = new Set<string>();
  const promises: Promise<PinLock | undefined>[] = [];

  for (let key of Object.keys(map.imports || {})) {
    promises.push(
      (async () => {
        if (isPlain(key)) {
          // Get the package name and subpath in package specifier space.
          const parsedKey = parsePkg(key)!;

          // Get the target package details in URL space:
          const targetUrl = resolveUrl(map.imports![key], mapUrl, rootUrl);
          const { parsedTarget, pkgUrl } = await resolveTargetPkg(targetUrl, resolver);

          // Skip @empty.js stub entries produced by link() for missing modules —
          // these resolve to @jspm/core but cannot be traced as real dependencies.
          if (
            parsedTarget?.pkg.name === '@jspm/core' &&
            (targetUrl.endsWith('/@empty.js') || targetUrl.endsWith('/@empty.dew.js'))
          )
            return;

          pkgUrls.add(pkgUrl);

          // If the plain specifier resolves to a package on some provider's CDN,
          // and there's a corresponding import/export map entry in that package,
          // then the resolution is standard and we can lock it:
          // Treat top-level package versions as a constraint.
          if (parsedTarget && !isBuiltinPin(key, parsedTarget.pkg, resolver)) {
            // Package "imports" and own-name resolutions don't constrain versions.
            locked.push([key, '']);
            if (key[0] === '#') return;
            return {
              key,
              targetUrl,
              scopeUrl: null,
              linked: false,
              ...parsedKey,
              pkg: parsedTarget.pkg,
              pkgUrl,
              versionScope: null,
              flattened: false
            };
          }

          // own name package resolution
          if (primaryPcfg && primaryPcfg.name === parsedKey.pkgName) return;
          if (pkgUrl === primaryBase && (await isPackageImport(key, targetUrl, pkgUrl, resolver)))
            return;
        }

        // Fallback - this resolution is non-standard, so we need to record it as
        // a custom import override:
        maps.imports![isPlain(key) ? key : resolveUrl(key, mapUrl, rootUrl)] = resolveUrl(
          map.imports![key],
          mapUrl,
          rootUrl
        );
      })()
    );
  }

  for (const scopeUrl of Object.keys(map.scopes || {})) {
    const resolvedScopeUrl = resolveUrl(scopeUrl, mapUrl, rootUrl) ?? scopeUrl;
    const scope = map.scopes![scopeUrl];
    for (const key of Object.keys(scope)) {
      promises.push(
        (async () => {
          const scopePkgUrl = await resolver.getPackageBase(resolvedScopeUrl);
          const versionScope = resolveScopeGroup(scopePkgUrl, linkedScopes);
          const flattened = new URL(scopePkgUrl).pathname === '/';
          pkgUrls.add(scopePkgUrl);

          // We are careful here NOT to read the package.json for scopes yet,
          // as this can be a very large fetch set for small map operations. Only
          // a "#" entry into the package of its own scope reads it, to tell a
          // package "imports" resolution from a custom mapping.
          if (isPlain(key)) {
            // Get the package name and subpath in package specifier space.
            const parsedKey = parsePkg(key)!;

            // Get the target package details in URL space:
            const targetUrl = resolveUrl(scope[key], mapUrl, rootUrl);
            let { parsedTarget, pkgUrl } = await resolveTargetPkg(targetUrl, resolver);

            // Skip @empty.js stub entries produced by link() for missing modules.
            if (
              parsedTarget?.pkg.name === '@jspm/core' &&
              (targetUrl.endsWith('/@empty.js') || targetUrl.endsWith('/@empty.dew.js'))
            )
              return;

            pkgUrls.add(pkgUrl);

            if (parsedTarget && !isBuiltinPin(key, parsedTarget.pkg, resolver)) {
              // Imports resolutions that resolve as expected can be skipped (no resolution data)
              locked.push([key, resolvedScopeUrl]);
              if (key[0] === '#') return;
              return {
                key,
                targetUrl,
                scopeUrl: scopePkgUrl === versionScope ? resolvedScopeUrl : versionScope,
                linked: scopePkgUrl !== versionScope,
                ...parsedKey,
                pkg: parsedTarget.pkg,
                pkgUrl,
                versionScope,
                flattened
              };
            }
            if (
              pkgUrl === scopePkgUrl &&
              (await isPackageImport(key, targetUrl, pkgUrl, resolver))
            ) {
              locked.push([key, resolvedScopeUrl]);
              return;
            }
          }

          // Fallback -> Custom import with normalization
          (maps.scopes![resolvedScopeUrl] = maps.scopes![resolvedScopeUrl] || Object.create(null))[
            isPlain(key) ? key : resolveUrl(key, mapUrl, rootUrl)
          ] = resolveUrl(scope[key], mapUrl, rootUrl);
        })()
      );
    }
  }

  // for every package we resolved, add their package constraints into the list of constraints
  // this step requires fetching package configuration for all packages, therefore takes a little time, but caches
  log?.('generator/processInputMap', `Extracting constraints`);
  // A scope locks one version per package, which the pin of the package itself
  // takes over its subpath pins, then the first subpath pin in key order, with
  // the master of a linked group ahead of its other scopes. A pin of another
  // version cannot be held by that lock, so it is kept as a custom mapping
  // rather than re-resolved against the locked version.
  const pins = (await Promise.all(promises))
    .filter((pin): pin is PinLock => pin !== undefined)
    .sort(
      (a, b) =>
        Number(a.subpath !== '.') - Number(b.subpath !== '.') || Number(a.linked) - Number(b.linked)
    );
  // The scopes of a linked group can pin the same key, which the first decides
  const decided = new Set<string>();
  for (const pin of pins) {
    const { pkgName, subpath, pkg, pkgUrl, versionScope, flattened } = pin;
    // If there is no constraint, we just make one as the semver major on the current version
    if (versionScope === null) {
      if (!constraints.primary[pkgName])
        constraints.primary[pkgName] = await packageTargetFromExact(pkg, resolver);
    } else if (!constraints.secondary[pkgUrl]?.[pkgName]) {
      (constraints.secondary[pkgUrl] ||= {})[pkgName] = await packageTargetFromExact(pkg, resolver);
    }
    if (flattened) {
      const flattenedLocks = (locks.flattened[versionScope!] ||= {});
      (flattenedLocks[pkgName] ||= []).push({
        export: subpath,
        resolution: { installUrl: pkgUrl }
      });
    } else {
      const slot = `${pin.scopeUrl}\n${pin.key}`;
      if (decided.has(slot)) continue;
      decided.add(slot);
      const lock = getResolution(locks, pkgName, versionScope);
      if (!lock) {
        setResolution(locks, pkgName, pkgUrl, versionScope);
      } else if (lock.installUrl !== pkgUrl) {
        if (pin.scopeUrl === null) maps.imports![pin.key] = pin.targetUrl;
        else (maps.scopes![pin.scopeUrl] ||= Object.create(null))[pin.key] = pin.targetUrl;
      }
    }
  }
  return {
    maps,
    locked,
    constraints,
    locks: await enforceProviderConstraints(locks, provider, resolver, primaryBase)
  };
}

/**
 * Enforces the user's provider constraints, which map subsets of URL-space to
 * the provider that should be used to resolve them. Constraints are enforced
 * by re-resolving every input map lock and constraint against the provider
 * for their parent package URL.
 */
async function enforceProviderConstraints(
  locks: LockResolutions,
  provider: PackageProvider,
  resolver: Resolver,
  basePkgUrl: `${string}/`
) {
  const res: LockResolutions = {
    primary: Object.create(null),
    secondary: Object.create(null),
    flattened: Object.create(null)
  };

  for (const [pkgName, lock] of Object.entries(locks.primary)) {
    const { installUrl } = await translateLock(lock, provider, resolver, basePkgUrl);
    setResolution(res, pkgName, installUrl, null);
  }
  for (const [pkgUrl, pkgLocks] of Object.entries(locks.secondary)) {
    for (const [pkgName, lock] of Object.entries(pkgLocks)) {
      const { installUrl } = await translateLock(lock, provider, resolver, pkgUrl as `${string}/`);
      setResolution(res, pkgName, installUrl, pkgUrl as `${string}/`);
    }
  }
  for (const [scopeUrl, pkgLocks] of Object.entries(locks.flattened) as [
    `${string}/`,
    Record<string, FlatInstalledResolution[]>
  ][]) {
    res.flattened[scopeUrl] = {};
    for (const [pkgName, locks] of Object.entries(pkgLocks)) {
      res.flattened[scopeUrl][pkgName] = [];
      for (const lock of locks) {
        const newLock = await translateLock(lock.resolution, provider, resolver, scopeUrl);
        res.flattened[scopeUrl][pkgName].push({
          export: lock.export,
          resolution: newLock
        });
      }
    }
  }

  return res;
}

async function translateLock(
  lock: InstalledResolution,
  provider: PackageProvider,
  resolver: Resolver,
  parentUrl: `${string}/`
): Promise<InstalledResolution> {
  const mdl = await resolver.pm.parseUrlPkg(lock.installUrl);
  if (!mdl) return lock; // no provider owns it, nothing to translate

  const parentPkgUrl = await resolver.getPackageBase(parentUrl);
  const newMdl = await translateProvider(mdl, provider, resolver, parentPkgUrl);
  if (!newMdl) {
    // TODO: we should throw here once parent scoping is implemented
    // throw new JspmError(
    //   `Failed to translate ${lock.installUrl} to provider ${provider.provider}.`
    // );
    return lock;
  }

  return {
    installUrl: await resolver.pm.pkgToUrl(newMdl.pkg, provider.provider, provider.layer)
  };
}

export async function translateProvider(
  mdl: ExactModule,
  { provider, layer }: PackageProvider,
  resolver: Resolver,
  parentUrl: string
): Promise<ExactModule | null> {
  const pkg = mdl.pkg;
  if ((pkg.registry === 'deno' || pkg.registry === 'denoland') && provider === 'deno') {
    return mdl; // nothing to do if translating deno-to-deno
  } else if (pkg.registry === 'deno' || pkg.registry === 'denoland' || provider === 'deno') {
    // TODO: we should throw here once parent scoping is implemented
    // throw new JspmError(
    //   "Cannot translate packages between the 'deno' provider and other providers."
    // );
    return null;
  }

  const fromNodeModules = pkg.registry === 'node_modules';
  const toNodeModules = provider === 'nodemodules';
  if (fromNodeModules === toNodeModules) {
    return {
      ...mdl,
      source: { provider, layer }
    };
  }

  const target = await packageTargetFromExact(pkg, resolver);
  let latestPkg: ExactPackage;
  try {
    latestPkg = await resolver.pm.resolveLatestTarget(
      target,
      { provider, layer },
      parentUrl,
      resolver
    );
  } catch (err) {
    // TODO: we should throw here once parent scoping is implemented
    // throw new JspmError(
    //   `Failed to translate package ${pkg.name}@${pkg.version} to provider ${provider}.`
    // );
    return null;
  }

  return {
    pkg: latestPkg,
    source: { provider, layer },
    builtin: mdl.builtin
  };
}

interface ResolvedTargetPackage {
  parsedTarget: null | {
    pkg: ExactPackage;
    source: {
      provider: string;
      layer: string;
    };
    builtin: string | null;
  };
  pkgUrl: `${string}/`;
}

async function resolveTargetPkg(
  targetUrl: string,
  resolver: Resolver
): Promise<ResolvedTargetPackage> {
  const parsedTarget = resolver.pm.parseUrlPkg(targetUrl);
  if (parsedTarget) {
    const pkgUrl = (await resolver.pm.pkgToUrl(
      parsedTarget.pkg,
      parsedTarget.source.provider,
      parsedTarget.source.layer
    )) as `${string}/`;
    return { parsedTarget, pkgUrl };
  } else {
    return (async () => {
      const pkgUrl = await resolver.getPackageBase(targetUrl);
      return { parsedTarget, pkgUrl };
    })();
  }
}
