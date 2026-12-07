import { Semver } from 'sver';
import { JspmError } from '../common/err.js';
import { Log } from '../common/log.js';
import { registryProviders } from '../providers/index.js';
import { Resolver } from '../trace/resolver.js';
import {
  FlatInstalledResolution,
  getFlattenedPins,
  splitFlattenedPins,
  getResolution,
  InstalledResolution,
  LockResolutions,
  PackageConstraint,
  resolveScopeGroup,
  VersionConstraints
} from './lock.js';
import { ExactPackage, newPackageTarget, PackageTarget } from './package.js';

export interface PackageProvider {
  provider: string;
  layer: string;
}

export type ResolutionMode = 'new' | 'new-prefer-existing' | 'existing';

/**
 * InstallOptions configure the generator's behaviour for existing mappings
 * in the import map. An existing mapping is considered "in-range" if either:
 *   1. its parent package.json has no "dependencies" range for it
 *   2. its semver version is within the parent's range
 *
 * The "latest-compatible version" of a package is the latest existing version
 * within the parent's "dependencies range", or just the latest existing
 * version if there is no such range.
 *
 * "default":
 *   New installs always resolve to the latest compatible version. Existing
 *   mappings are kept unless they are out-of-range, in which case they are
 *   bumped to the latest compatible version.
 *
 * "latest-primaries":
 *   Existing primary dependencies (i.e. mappings under "imports") are bumped
 *   to latest. Existing secondary dependencies are kept unless they are
 *   out-of-range, in which case they are bumped to the latest compatible
 *   version. New installs behave according to "default".
 *
 * "latest-all":
 *   All existing mappings are bumped to the latest compatible version. New
 *   installs behave according to "default".
 *
 * "freeze":
 *   No existing mappings are changed, and existing mappings are always used
 *   for new installs wherever possible. Completely new installs behave
 *   according to "default".
 */
export type InstallMode = 'default' | 'latest-primaries' | 'latest-all' | 'freeze';

export type InstallTarget = {
  pkgTarget: PackageTarget | URL;
};

export interface InstallerOptions {
  // import map URL
  mapUrl: URL;
  // default base for relative installs
  baseUrl: URL;
  // root URL for inport map root resolution
  rootUrl?: URL | null;
  // create a lockfile if it does not exist
  lock?: LockResolutions;

  // if a resolution is not in its expected range
  // / expected URL (usually due to manual user edits),
  // force override a new install
  reset?: boolean;

  // whether to prune the dependency installs
  prune?: boolean;

  // save flags
  save?: boolean;
  saveDev?: boolean;
  savePeer?: boolean;
  saveOptional?: boolean;

  // dependency resolutions overrides
  resolutions?: Record<string, string>;

  // scope groups: maps primary scope URL to secondary scope URLs that share its resolutions
  linkedScopes?: Record<string, string[]>;

  defaultProvider?: string;
  defaultRegistry?: string;
  providers?: Record<string, string>;
  inputMapFallbacks?: boolean | 'semver-compatible';
}

interface PinSplit {
  lock: InstalledResolution;
  // the retained pins by specifier, where there are any
  mappings: Record<string, string> | null;
}

export class Installer {
  opts: InstallerOptions;
  installs: LockResolutions;
  constraints: VersionConstraints;
  newInstalls = false;
  // @ts-ignore
  installBaseUrl: `${string}/`;
  hasLock = false;
  defaultProvider = { provider: 'jspm.io', layer: 'default' };
  defaultRegistry = 'npm';
  providers: Record<string, string>;
  resolutions: Record<string, string>;
  log: Log | undefined;
  resolver: Resolver;
  // Cached set of package URLs - maintained incrementally for performance
  private _pkgUrls: Set<string> | null = null;
  // Index of packages by registry:name for fast lookup in getBestExistingMatch
  private _pkgsByKey: Map<string, ExactPackage[]> | null = null;
  // Index of constraints by registry:name for fast lookup
  private _constraintsByKey: Map<string, PackageConstraint[]> | null = null;
  // Keeps the pins that the lock of a scope cannot hold as custom mappings of
  // the scope, by specifier
  retainPins: ((scope: `${string}/`, mappings: Record<string, string>) => void) | undefined;
  // The splits of the pins of a package in a flattened scope, by the versions
  // trusted of them. Every scope under the flattened scope shares them.
  private pinSplits = new WeakMap<FlatInstalledResolution[], Map<string, Promise<PinSplit>>>();

  constructor(
    baseUrl: `${string}/`,
    opts: InstallerOptions,
    log: Log | undefined,
    resolver: Resolver
  ) {
    this.log = log;
    this.resolver = resolver;
    this.resolver.installer = this;
    this.resolutions = opts.resolutions || {};
    this.installBaseUrl = baseUrl;
    this.opts = opts;
    this.hasLock = !!opts.lock;
    this.installs = opts.lock || {
      primary: Object.create(null),
      secondary: Object.create(null),
      flattened: Object.create(null)
    };
    this.constraints = {
      primary: Object.create(null),
      secondary: Object.create(null)
    };
    if (opts.defaultRegistry) this.defaultRegistry = opts.defaultRegistry;
    if (opts.defaultProvider) this.defaultProvider = parseProviderStr(opts.defaultProvider);
    this.providers = Object.assign({}, registryProviders);

    // TODO: this is a hack, as we currently don't have proper support for
    // providers owning particular registries. The proper way to do this would
    // be to have each provider declare what registries it supports, and
    // construct a providers mapping at init when we detect default provider:
    if (opts.defaultProvider?.includes('deno')) this.providers['npm:'] ??= 'jspm.io';

    if (opts.providers) Object.assign(this.providers, opts.providers);
  }

  visitInstalls(
    visitor: (scope: Record<string, InstalledResolution>, scopeUrl: string | null) => boolean | void
  ) {
    if (visitor(this.installs.primary, null)) return;
    for (const scopeUrl of Object.keys(this.installs.secondary)) {
      if (visitor(this.installs.secondary[scopeUrl as `${string}/`], scopeUrl)) return;
    }
  }

  getProvider(target: PackageTarget) {
    let provider = this.defaultProvider;
    for (const name of Object.keys(this.providers)) {
      if (
        (name.endsWith(':') && target.registry === name.slice(0, -1)) ||
        (target.name.startsWith(name) &&
          (target.name.length === name.length || target.name[name.length] === '/'))
      ) {
        provider = parseProviderStr(this.providers[name]);
        break;
      }
    }
    return provider;
  }

  /**
   * Locks a package against the given target.
   *
   * @param {string} pkgName Name of the package being installed.
   * @param {InstallTarget} target The installation target being installed.
   * @param {InstallMode} mode Specifies how to interact with existing installs.
   * @param {`${string}/` | null} pkgScope URL of the package scope in which this install is occurring, null if it's a top-level install.
   * @param {string} parentUrl URL of the parent for this install.
   * @returns {Promise<InstalledResolution>}
   */
  async installTarget(
    pkgName: string,
    { pkgTarget }: InstallTarget,
    mode: InstallMode,
    pkgScope: `${string}/` | null,
    parentUrl: string
  ): Promise<InstalledResolution> {
    const isTopLevel = pkgScope === null;
    const useLatest =
      (isTopLevel && mode.includes('latest')) || (!isTopLevel && mode === 'latest-all');

    // Resolutions are always authoritative, and override the existing target:
    if (this.resolutions[pkgName]) {
      const resolutionTarget = newPackageTarget(
        this.resolutions[pkgName],
        this.opts.baseUrl,
        this.defaultRegistry,
        pkgName
      );
      if (JSON.stringify(pkgTarget) !== JSON.stringify(resolutionTarget.pkgTarget))
        return this.installTarget(pkgName, resolutionTarget, mode, pkgScope, parentUrl);
    }

    // URL targets are installed as locks directly, as we have no versioning
    // information to work with:
    if (pkgTarget instanceof URL) {
      const installHref = pkgTarget.href;
      const installUrl = (installHref + (installHref.endsWith('/') ? '' : '/')) as `${string}/`;

      this.log?.('installer/installTarget', `${pkgName} ${pkgScope} -> ${installHref} (URL)`);

      this.newInstalls = this.setResolution(pkgName, installUrl, pkgScope);
      return { installUrl };
    }

    const provider = this.getProvider(pkgTarget);

    // For secondary installs, prefer the primary resolution if it satisfies
    // our range. This prevents unnecessary version splits where a stale
    // higher version from getBestExistingMatch would override the primary:
    if (pkgScope !== null && this.installs.primary[pkgName]) {
      const primaryUrl = this.installs.primary[pkgName].installUrl;
      if (await this.inRange(primaryUrl, pkgTarget)) {
        this.log?.(
          'installer/installTarget',
          `${pkgName} ${pkgScope} -> ${primaryUrl} (primary consolidation)`
        );
        this.newInstalls = this.setResolution(pkgName, primaryUrl, pkgScope);
        this.setConstraint(pkgName, pkgTarget, pkgScope);
        return { installUrl: primaryUrl };
      }
    }

    // Look for an existing lock for this package if we're in an install mode
    // that supports them:
    if (mode === 'default' || mode === 'freeze' || !useLatest) {
      const pkg = await this.getBestExistingMatch(pkgTarget);
      if (pkg) {
        this.log?.(
          'installer/installTarget',
          `${pkgName} ${pkgScope} -> ${JSON.stringify(pkg)} (existing match)`
        );
        const installUrl = await this.resolver.pm.pkgToUrl(pkg, provider.provider, provider.layer);
        this.newInstalls = this.setResolution(pkgName, installUrl, pkgScope);
        this.setConstraint(pkgName, pkgTarget, pkgScope);
        return { installUrl };
      }
    }

    const latestPkg = await this.resolver.pm.resolveLatestTarget(
      pkgTarget,
      provider,
      parentUrl,
      this.resolver
    );
    const pkgUrl = await this.resolver.pm.pkgToUrl(latestPkg, provider.provider, provider.layer);
    const installed = this.getConstraintFor(latestPkg.name, latestPkg.registry);

    // If there's an existing primary at a different version, check whether
    // the primary can be upgraded to latest. If it can, great - use latest.
    // If it can't, consolidate with the primary if our range allows it.
    // Otherwise we have to split (fall through to install latest):
    if (this.installs.primary[pkgName]) {
      const primaryUrl = this.installs.primary[pkgName].installUrl;
      if (primaryUrl !== pkgUrl) {
        // Can all existing installs be upgraded to latest?
        if (mode !== 'freeze' && this.tryUpgradeAllTo(latestPkg, pkgUrl, installed)) {
          // Yes - fall through to install latest
        } else {
          // No - can we consolidate with the primary instead?
          if (await this.inRange(primaryUrl, pkgTarget)) {
            this.log?.(
              'installer/installTarget',
              `${pkgName} ${pkgScope} -> ${primaryUrl} (primary consolidation)`
            );
            this.newInstalls = this.setResolution(pkgName, primaryUrl, pkgScope);
            this.setConstraint(pkgName, pkgTarget, pkgScope);
            return { installUrl: primaryUrl };
          }
          // No - for secondary installs, try best existing match before splitting:
          if (!isTopLevel) {
            const pkg = await this.getBestExistingMatch(pkgTarget);
            if (pkg) {
              this.log?.(
                'installer/installTarget',
                `${pkgName} ${pkgScope} -> ${JSON.stringify(latestPkg)} (existing match not latest)`
              );
              const installUrl = await this.resolver.pm.pkgToUrl(
                pkg,
                provider.provider,
                provider.layer
              );
              this.newInstalls = this.setResolution(pkgName, installUrl, pkgScope);
              this.setConstraint(pkgName, pkgTarget, pkgScope);
              return { installUrl };
            }
          }
          // Split - fall through to install latest
        }
      }
    } else if (
      mode !== 'freeze' &&
      !useLatest &&
      !isTopLevel &&
      latestPkg &&
      !this.tryUpgradeAllTo(latestPkg, pkgUrl, installed)
    ) {
      // Secondary install with no primary: try best existing match
      const pkg = await this.getBestExistingMatch(pkgTarget);
      if (pkg) {
        this.log?.(
          'installer/installTarget',
          `${pkgName} ${pkgScope} -> ${JSON.stringify(latestPkg)} (existing match not latest)`
        );
        const installUrl = await this.resolver.pm.pkgToUrl(pkg, provider.provider, provider.layer);
        this.newInstalls = this.setResolution(pkgName, installUrl, pkgScope);
        this.setConstraint(pkgName, pkgTarget, pkgScope);
        return { installUrl };
      }
    }

    // Otherwise we install latest and make an attempt to upgrade any existing
    // locks that are compatible to the latest version:
    this.log?.('installer/installTarget', `${pkgName} ${pkgScope} -> ${pkgUrl} (latest)`);
    this.newInstalls = this.setResolution(pkgName, pkgUrl, pkgScope);
    this.setConstraint(pkgName, pkgTarget, pkgScope);
    if (mode !== 'freeze') this.upgradeSupportedTo(latestPkg, pkgUrl, installed);
    return { installUrl: pkgUrl };
  }

  async installBuiltin(
    install: PackageTarget,
    specifier: string,
    mode: InstallMode,
    parentUrl: string
  ): Promise<InstalledResolution> {
    this.log?.('installer/install', `installing builtin ${specifier} from ${parentUrl}`);

    if (this.resolutions[install.name])
      return this.installTarget(
        install.name,
        newPackageTarget(
          this.resolutions[install.name],
          this.opts.baseUrl,
          this.defaultRegistry,
          install.name
        ),
        mode,
        null,
        parentUrl
      );

    const useLatestPjsonTarget = mode.includes('latest');

    // Find any existing locks in the current package scope, making sure
    // locks are always in-range for their parent scope pjsons:
    const existingResolution = getResolution(this.installs, install.name, null);
    if (!useLatestPjsonTarget && existingResolution) {
      this.log?.(
        'installer/install',
        `existing lock for ${install.name} from ${parentUrl} is ${JSON.stringify(
          existingResolution
        )}`
      );
      return existingResolution;
    }

    // existing primary version fallback
    if (this.installs.primary[install.name]) {
      const { installUrl } = getResolution(this.installs, install.name, null)!;
      return { installUrl };
    }

    // global install fallback
    const definitelyPkgScope = await this.installBaseUrl;
    const target = newPackageTarget(
      '*',
      new URL(definitelyPkgScope),
      this.defaultRegistry,
      install.name
    );
    const { installUrl } = await this.installTarget(install.name, target, mode, null, parentUrl);
    return { installUrl };
  }

  /**
   * Installs the given package specifier.
   *
   * @param {string} pkgName The package specifier being installed.
   * @param {InstallMode} mode Specifies how to interact with existing installs.
   * @param {`${string}/` | null} pkgScope URL of the package scope in which this install is occurring, null if it's a top-level install.
   * @param {string} parentUrl URL of the parent for this install.
   * @returns {Promise<string | InstalledResolution>}
   */
  async install(
    pkgName: string,
    mode: InstallMode,
    pkgScope: `${string}/` | null = null,
    parentUrl: string
  ): Promise<InstalledResolution> {
    return (await this.scopeInstall(pkgName, mode, pkgScope, parentUrl, false))!;
  }

  /**
   * Installs the package from what the map already holds for the scope, its
   * lock or the pins of a flattened scope, without a new install.
   */
  async installHeld(
    pkgName: string,
    mode: InstallMode,
    pkgScope: `${string}/`,
    parentUrl: string
  ): Promise<InstalledResolution | null> {
    return this.scopeInstall(pkgName, mode, pkgScope, parentUrl, true);
  }

  /**
   * Whether an install of the scope keeps a resolution of the package that
   * the scope holds: a freeze does, an update does not, and any other install
   * does where it is in range for the scope.
   */
  async holds(
    pkgName: string,
    mode: InstallMode,
    pkgScope: `${string}/`,
    installUrl: string,
    parentUrl: string
  ): Promise<boolean> {
    if (mode === 'freeze' || pkgScope == this.installBaseUrl) return true;
    const { pjsonTarget } = await this.pjsonTarget(
      pkgName,
      resolveScopeGroup(pkgScope, this.opts.linkedScopes),
      false,
      parentUrl
    );
    if (!pjsonTarget) return true;
    return mode !== 'latest-all' && (await this.inRange(installUrl, pjsonTarget.pkgTarget));
  }

  // Splits the pins of the trusted versions into the lock and the mappings of
  // the retained pins. A pin gives the version of its package and not the
  // module, so a retained pin maps to its export in that version, as the lock
  // does. A prefix pin has no one export, and maps as it was given.
  private splitPins(
    pkgName: string,
    pins: FlatInstalledResolution[],
    trusted: `${string}/`[],
    parentUrl: string
  ): Promise<PinSplit> {
    let splits = this.pinSplits.get(pins);
    if (!splits) this.pinSplits.set(pins, (splits = new Map()));
    const key = trusted.join('\n');
    let split = splits.get(key);
    if (!split) {
      split = (async () => {
        const { lock, retained } = splitFlattenedPins(
          pins.filter(pin => trusted.includes(pin.resolution.installUrl))
        );
        if (!retained.length) return { lock: lock.resolution, mappings: null };
        const mappings: Record<string, string> = Object.create(null);
        await Promise.all(
          retained.map(async pin => {
            const specifier = pkgName + pin.export.slice(1);
            mappings[specifier] = pin.target;
            if (pin.export.endsWith('/')) return;
            try {
              mappings[specifier] = await this.resolver.resolveExport(
                pin.resolution.installUrl,
                pin.export,
                false,
                false,
                specifier,
                parentUrl
              );
            } catch (e) {
              if (!(e instanceof JspmError && e.code === 'MODULE_NOT_FOUND')) throw e;
            }
          })
        );
        return { lock: lock.resolution, mappings };
      })();
      splits.set(key, split);
    }
    return split;
  }

  // The install target that the pjson of the version scope gives the package
  private async pjsonTarget(
    pkgName: string,
    versionScope: `${string}/` | null,
    isTopLevel: boolean,
    parentUrl: string
  ) {
    // Fetch the version scope's pjson for dependency ranges:
    const definitelyVersionScope = versionScope || (await this.resolver.getPackageBase(parentUrl));
    const pcfg = (await this.resolver.getPackageConfig(definitelyVersionScope)) || {};

    // By default, we take an install target from the current scope's pjson:
    const pjsonTargetStr =
      pcfg.dependencies?.[pkgName] ||
      pcfg.peerDependencies?.[pkgName] ||
      pcfg.optionalDependencies?.[pkgName] ||
      (isTopLevel && pcfg.devDependencies?.[pkgName]);
    const pjsonTarget =
      pjsonTargetStr &&
      newPackageTarget(
        pjsonTargetStr,
        new URL(definitelyVersionScope),
        this.defaultRegistry,
        pkgName
      );
    return { pjsonTarget, definitelyVersionScope };
  }

  private async scopeInstall(
    pkgName: string,
    mode: InstallMode,
    pkgScope: `${string}/` | null,
    parentUrl: string,
    heldOnly: boolean
  ): Promise<InstalledResolution | null> {
    this.log?.('installer/install', `installing ${pkgName} from ${parentUrl} in scope ${pkgScope}`);

    // Anything installed in the scope of the installer's base URL is treated
    // as top-level, and hits the primary locks. Anything else is treated as
    // a secondary dependency:
    // TODO: wire this concept through the whole codebase.
    const isTopLevel = !pkgScope || pkgScope == this.installBaseUrl;
    const versionScope =
      !isTopLevel && pkgScope ? resolveScopeGroup(pkgScope, this.opts.linkedScopes) : pkgScope;

    if (this.resolutions[pkgName]) {
      if (heldOnly) return null;
      return this.installTarget(
        pkgName,
        newPackageTarget(
          this.resolutions[pkgName],
          this.opts.baseUrl,
          this.defaultRegistry,
          pkgName
        ),
        mode,
        isTopLevel ? null : versionScope,
        parentUrl
      );
    }

    const { pjsonTarget, definitelyVersionScope } = await this.pjsonTarget(
      pkgName,
      versionScope,
      isTopLevel,
      parentUrl
    );

    const useLatestPjsonTarget =
      !!pjsonTarget &&
      ((isTopLevel && mode.includes('latest')) || (!isTopLevel && mode === 'latest-all'));

    // Find any existing locks in the version scope, making sure
    // locks are always in-range for their parent scope pjsons:
    const existingResolution = getResolution(
      this.installs,
      pkgName,
      isTopLevel ? null : versionScope
    );
    if (
      !useLatestPjsonTarget &&
      existingResolution &&
      (isTopLevel ||
        mode === 'freeze' ||
        (await this.inRange(
          existingResolution.installUrl,
          (pjsonTarget as InstallTarget).pkgTarget
        )))
    ) {
      this.log?.(
        'installer/install',
        `existing lock for ${pkgName} from ${parentUrl} in scope ${pkgScope} is ${JSON.stringify(
          existingResolution
        )}`
      );
      return existingResolution;
    }

    // Pick up resolutions from flattened scopes like 'https://ga.jspm.io/"
    // for secondary installs. A freeze install trusts every pin of the package,
    // and any other those in range for the current pjson. The pins can be for
    // more than one version, so they are split into the one lock of the scope
    // and the custom mappings of the pins that lock cannot hold. The lock then
    // stands for the pins in every later install of the scope.
    if (!isTopLevel && !useLatestPjsonTarget && this.opts.inputMapFallbacks !== false) {
      const pins = getFlattenedPins(this.installs, pkgName, versionScope!);
      if (pins) {
        let trusted = [...new Set(pins.map(pin => pin.resolution.installUrl))];
        if (mode !== 'freeze' || this.opts.inputMapFallbacks === 'semver-compatible') {
          const inRange = await Promise.all(
            trusted.map(
              async installUrl =>
                !!pjsonTarget && (await this.inRange(installUrl, pjsonTarget.pkgTarget))
            )
          );
          trusted = trusted.filter((_, i) => inRange[i]);
        }
        if (trusted.length) {
          const { lock, mappings } = await this.splitPins(pkgName, pins, trusted, parentUrl);
          // The lock is set with its mappings, so that it never stands without them
          this.newInstalls = this.setResolution(pkgName, lock.installUrl, versionScope);
          if (mappings) this.retainPins?.(versionScope!, mappings);
          return lock;
        }
      }
    }

    if (heldOnly) return null;

    // Use the pjson target if it exists:
    if (pjsonTarget) {
      return this.installTarget(
        pkgName,
        pjsonTarget,
        mode,
        isTopLevel ? null : versionScope,
        parentUrl
      );
    }

    // existing primary version fallback
    if (this.installs.primary[pkgName]) {
      const { installUrl } = getResolution(this.installs, pkgName, null)!;
      return { installUrl };
    }

    // global install fallback
    const target = newPackageTarget(
      '*',
      new URL(definitelyVersionScope),
      this.defaultRegistry,
      pkgName
    );
    const { installUrl } = await this.installTarget(
      pkgName,
      target,
      mode,
      isTopLevel ? null : versionScope,
      parentUrl
    );
    return { installUrl };
  }

  // Cached set of package URLs - built once then maintained incrementally
  private get pkgUrls(): Set<string> {
    if (this._pkgUrls) return this._pkgUrls;

    const pkgUrls = new Set<string>();
    for (const pkgUrl of Object.values(this.installs.primary)) {
      pkgUrls.add(pkgUrl.installUrl);
    }
    for (const scope of Object.keys(this.installs.secondary) as `${string}/`[]) {
      for (const { installUrl } of Object.values(this.installs.secondary[scope])) {
        pkgUrls.add(installUrl);
      }
    }
    for (const flatScope of Object.keys(this.installs.flattened) as `${string}/`[]) {
      for (const {
        resolution: { installUrl }
      } of Object.values(this.installs.flattened[flatScope]).flat()) {
        pkgUrls.add(installUrl);
      }
    }
    this._pkgUrls = pkgUrls;
    return pkgUrls;
  }

  // Set resolution and maintain caches incrementally
  private setResolution(
    name: string,
    installUrl: `${string}/`,
    pkgScope: `${string}/` | null = null
  ): boolean {
    let changed: boolean;
    if (pkgScope === null) {
      const existing = this.installs.primary[name];
      if (existing && existing.installUrl === installUrl) {
        changed = false;
      } else {
        this.installs.primary[name] = { installUrl };
        changed = true;
      }
    } else {
      this.installs.secondary[pkgScope] = this.installs.secondary[pkgScope] || {};
      const existing = this.installs.secondary[pkgScope][name];
      if (existing && existing.installUrl === installUrl) {
        changed = false;
      } else {
        this.installs.secondary[pkgScope][name] = { installUrl };
        changed = true;
      }
    }
    // Maintain the pkgUrls cache incrementally
    if (this._pkgUrls) {
      this._pkgUrls.add(installUrl);
    }
    // Maintain the pkgsByKey index incrementally
    if (this._pkgsByKey && changed) {
      const parsed = this.resolver.pm.parseUrlPkg(installUrl);
      if (parsed) {
        const key = `${parsed.pkg.registry}:${parsed.pkg.name}`;
        const list = this._pkgsByKey.get(key);
        if (list) {
          // Check if this exact version is already in the list
          if (!list.some(p => p.version === parsed.pkg.version)) {
            list.push(parsed.pkg);
          }
        } else {
          this._pkgsByKey.set(key, [parsed.pkg]);
        }
      }
    }
    return changed;
  }

  // Remove a primary lock, invalidating the package indices
  removePrimary(name: string) {
    delete this.installs.primary[name];
    this._pkgUrls = null;
    this._pkgsByKey = null;
  }

  // Set constraint and maintain the index incrementally
  private setConstraint(
    name: string,
    target: PackageTarget,
    pkgScope: `${string}/` | null = null
  ): void {
    if (pkgScope === null) {
      // Don't overwrite a specific primary constraint with a wildcard one.
      // This prevents subpath installs (e.g. react/jsx-runtime → react@*)
      // from diluting an explicit version constraint (e.g. react@18.3.1):
      const existing = this.constraints.primary[name];
      if (
        existing &&
        !(existing instanceof URL) &&
        !(target instanceof URL) &&
        !existing.range.isWildcard &&
        target.range.isWildcard
      )
        return;
      this.constraints.primary[name] = target;
    } else {
      (this.constraints.secondary[pkgScope] =
        this.constraints.secondary[pkgScope] || Object.create(null))[name] = target;
    }

    // Invalidate the index - it will be rebuilt lazily on next access
    // This is simpler and safer than trying to maintain it incrementally
    // since setConstraint can update existing constraints
    this._constraintsByKey = null;
  }

  // Get constraints for a package, building index lazily
  private getConstraintFor(name: string, registry: string): PackageConstraint[] {
    if (!this._constraintsByKey) {
      // Build the index
      const index = new Map<string, PackageConstraint[]>();
      for (const [alias, target] of Object.entries(this.constraints.primary)) {
        if (target instanceof URL) continue;
        const key = `${target.registry}:${target.name}`;
        const constraint: PackageConstraint = { alias, pkgScope: null, range: target.range };
        const list = index.get(key);
        if (list) list.push(constraint);
        else index.set(key, [constraint]);
      }
      for (const [pkgScope, scope] of Object.entries(this.constraints.secondary)) {
        for (const [alias, target] of Object.entries(scope)) {
          if (target instanceof URL) continue;
          const key = `${target.registry}:${target.name}`;
          const constraint: PackageConstraint = {
            alias,
            pkgScope: pkgScope as `${string}/`,
            range: target.range
          };
          const list = index.get(key);
          if (list) list.push(constraint);
          else index.set(key, [constraint]);
        }
      }
      this._constraintsByKey = index;
    }

    return this._constraintsByKey.get(`${registry}:${name}`) || [];
  }

  // Build the package index lazily
  private buildPkgIndex(): Map<string, ExactPackage[]> {
    if (this._pkgsByKey) return this._pkgsByKey;

    const index = new Map<string, ExactPackage[]>();
    for (const pkgUrl of this.pkgUrls) {
      const parsed = this.resolver.pm.parseUrlPkg(pkgUrl);
      if (parsed) {
        const key = `${parsed.pkg.registry}:${parsed.pkg.name}`;
        const list = index.get(key);
        if (list) {
          if (!list.some(p => p.version === parsed.pkg.version)) {
            list.push(parsed.pkg);
          }
        } else {
          index.set(key, [parsed.pkg]);
        }
      }
    }
    this._pkgsByKey = index;
    return index;
  }

  private async getBestExistingMatch(matchPkg: PackageTarget): Promise<ExactPackage | null> {
    const index = this.buildPkgIndex();
    const key = `${matchPkg.registry}:${matchPkg.name}`;
    const candidates = index.get(key);

    if (!candidates) return null;

    let bestMatch: ExactPackage | null = null;
    for (const pkg of candidates) {
      if (matchPkg.range.has(pkg.version, true)) {
        if (bestMatch) {
          bestMatch =
            Semver.compare(new Semver(bestMatch.version), pkg.version) === -1 ? pkg : bestMatch;
        } else {
          bestMatch = pkg;
        }
      }
    }
    return bestMatch;
  }

  private async inRange(pkg: ExactPackage | string, target: PackageTarget | URL | null) {
    // URL|null targets don't have ranges, so nothing is in-range for them:
    if (!target || target instanceof URL) return false;

    const pkgExact = typeof pkg === 'string' ? (await this.resolver.pm.parseUrlPkg(pkg))?.pkg : pkg;
    if (!pkgExact) return false;

    return (
      pkgExact.registry === target.registry &&
      pkgExact.name === target.name &&
      target.range.has(pkgExact.version, true)
    );
  }

  // upgrade all existing packages to this package if possible
  private tryUpgradeAllTo(
    pkg: ExactPackage,
    pkgUrl: `${string}/`,
    installed: PackageConstraint[]
  ): boolean {
    const pkgVersion = new Semver(pkg.version);

    let allCompatible = true;
    for (const { range } of installed) {
      if (!range.has(pkgVersion)) allCompatible = false;
    }

    if (!allCompatible) return false;

    // if every installed version can support this new version, update them all
    for (const { alias, pkgScope } of installed) {
      const resolution = getResolution(this.installs, alias, pkgScope);
      if (!resolution) continue;
      this.newInstalls = this.setResolution(alias, pkgUrl, pkgScope);
    }

    return true;
  }

  // upgrade some exsiting packages to the new install
  private upgradeSupportedTo(
    pkg: ExactPackage,
    pkgUrl: `${string}/`,
    installed: PackageConstraint[]
  ) {
    const pkgVersion = new Semver(pkg.version);
    for (const { alias, pkgScope, range } of installed) {
      const resolution = getResolution(this.installs, alias, pkgScope);
      if (!resolution) continue;
      if (!range.has(pkgVersion, true)) continue;
      this.newInstalls = this.setResolution(alias, pkgUrl, pkgScope);
    }
  }
}

function parseProviderStr(provider: string): PackageProvider {
  const split = provider.split('#');
  return {
    provider: split[0],
    layer: split[1] || 'default'
  };
}
