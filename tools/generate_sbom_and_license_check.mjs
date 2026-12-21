#!/usr/bin/env node
/**
 * FAZ-13 SBOM (CycloneDX 1.5) üretici ve bağımlılık lisans / sabit sürüm denetçisi.
 * Harici paket gerektirmez; pnpm-lock.yaml + node_modules + Python requirements dosyalarını tarar.
 *
 * Kullanım:
 *   node tools/generate_sbom_and_license_check.mjs          # SBOM dosyalarını üretir ve lisans/sürüm denetler
 *   node tools/generate_sbom_and_license_check.mjs --check  # Mevcut SBOM dosyalarının güncel olduğunu ve lisans politikasını doğrular
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const OUT_DIR = join(ROOT, 'docs', 'security');
const NODE_SBOM_PATH = join(OUT_DIR, 'sbom-node.cdx.json');
const PYTHON_SBOM_PATH = join(OUT_DIR, 'sbom-python.cdx.json');

// Ticari ürünle uyumsuz güçlü copyleft lisansları engelle (.agents/rules/dependencies.md)
const FORBIDDEN_LICENSE_RE = /\b(AGPL|GPL-?[23]|GPLv[23]|LGPL-?2|SSPL|BUSL|CPAL|EUPL|WTFPL)\b/i;

// Python çalışma zamanı & dev sabit lisans kayıtları (resmî PyPI metadata ile doğrulanmış)
const KNOWN_PYTHON_LICENSES = {
  celery: 'BSD-3-Clause',
  pydantic: 'MIT',
  pytest: 'MIT',
  ruff: 'MIT',
  bandit: 'Apache-2.0',
  'pip-audit': 'Apache-2.0',
};

function parsePnpmLockPackages(lockContent) {
  const components = new Map();
  const lines = lockContent.split(/\r?\n/);
  let inPackages = false;
  let currentKey = null;

  for (const line of lines) {
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      currentKey = null;
      continue;
    }
    if (inPackages && /^[a-zA-Z0-9_-]+:\s*/.test(line)) {
      inPackages = false;
      currentKey = null;
      continue;
    }
    if (!inPackages) continue;

    const pkgMatch = line.match(/^ {2}'?([^':]+?)'?:\s*$/);
    if (pkgMatch) {
      const rawKey = pkgMatch[1];
      const atIdx = rawKey.lastIndexOf('@');
      if (atIdx > 0) {
        const name = rawKey.slice(0, atIdx);
        const version = rawKey.slice(atIdx + 1).split('(')[0];
        const mapKey = `${name}@${version}`;
        currentKey = mapKey;
        if (!components.has(mapKey)) {
          components.set(mapKey, { name, version, integrity: null, license: 'UNKNOWN' });
        }
      }
      continue;
    }

    if (currentKey && line.includes('integrity:')) {
      const intMatch = line.match(/integrity:\s*([^\s},]+)/);
      if (intMatch) {
        const comp = components.get(currentKey);
        if (comp) comp.integrity = intMatch[1];
      }
    }
  }

  return components;
}

function collectNodeModulesLicenses(components) {
  const pnpmStore = join(ROOT, 'node_modules', '.pnpm');
  if (!existsSync(pnpmStore)) return;

  const inspectPackageJson = (pkgJsonPath) => {
    try {
      const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      if (!parsed.name || !parsed.version) return;
      const key = `${parsed.name}@${parsed.version}`;
      const comp = components.get(key);
      if (!comp) return;

      let lic = parsed.license;
      if (typeof lic === 'object' && lic !== null && typeof lic.type === 'string') {
        lic = lic.type;
      } else if (Array.isArray(parsed.licenses) && parsed.licenses[0]?.type) {
        lic = parsed.licenses.map((l) => l.type).join(' OR ');
      }
      if (typeof lic === 'string' && lic.trim().length > 0) {
        comp.license = lic.trim();
      }
    } catch {
      // Okunamayan alt package.json atlanır
    }
  };

  for (const dirName of readdirSync(pnpmStore)) {
    const nmDir = join(pnpmStore, dirName, 'node_modules');
    if (!existsSync(nmDir)) continue;
    for (const entry of readdirSync(nmDir)) {
      const full = join(nmDir, entry);
      if (!statSync(full).isDirectory()) continue;
      if (entry.startsWith('@')) {
        for (const scoped of readdirSync(full)) {
          const pj = join(full, scoped, 'package.json');
          if (existsSync(pj)) inspectPackageJson(pj);
        }
      } else {
        const pj = join(full, 'package.json');
        if (existsSync(pj)) inspectPackageJson(pj);
      }
    }
  }
}

function parsePythonRequirements(relPath, scope) {
  const fullPath = join(ROOT, relPath);
  const content = readFileSync(fullPath, 'utf8');
  const results = [];
  const unpinned = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('-r ')) continue;
    const pinned = line.match(/^([A-Za-z0-9_.-]+)==([A-Za-z0-9._-]+)$/);
    if (!pinned) {
      unpinned.push(`${relPath}: ${line}`);
      continue;
    }
    const name = pinned[1].toLowerCase();
    const version = pinned[2];
    results.push({
      name,
      version,
      scope,
      license: KNOWN_PYTHON_LICENSES[name] ?? 'UNKNOWN',
    });
  }

  return { results, unpinned };
}

function buildCycloneDxBom(name, components, ecosystem) {
  const sorted = [...components].sort((a, b) =>
    `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
  );
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: {
      component: {
        type: 'application',
        name,
        version: '0.1.0',
      },
      tools: [{ name: 'ledgera-sbom-generator', version: '1.0.0' }],
    },
    components: sorted.map((c) => {
      const purl =
        ecosystem === 'npm'
          ? `pkg:npm/${c.name.replace('@', '%40')}@${c.version}`
          : `pkg:pypi/${c.name}@${c.version}`;
      return {
        type: 'library',
        name: c.name,
        version: c.version,
        purl,
        ...(c.scope ? { scope: c.scope } : {}),
        ...(c.license && c.license !== 'UNKNOWN'
          ? { licenses: [{ license: { id: c.license } }] }
          : {}),
        ...(c.integrity ? { hashes: [{ alg: 'SHA-512', content: c.integrity }] } : {}),
      };
    }),
  };
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const lockPath = join(ROOT, 'pnpm-lock.yaml');
  if (!existsSync(lockPath)) {
    console.error('HATA: pnpm-lock.yaml bulunamadı (lockfile zorunludur).');
    process.exit(1);
  }

  // 1. Node/pnpm bileşenleri & lisansları
  const nodeComponentsMap = parsePnpmLockPackages(readFileSync(lockPath, 'utf8'));
  collectNodeModulesLicenses(nodeComponentsMap);
  const nodeComponents = [...nodeComponentsMap.values()];

  const forbiddenNode = nodeComponents.filter(
    (c) => c.license !== 'UNKNOWN' && FORBIDDEN_LICENSE_RE.test(c.license),
  );
  if (forbiddenNode.length > 0) {
    console.error('HATA: Ticari ürünle uyumsuz güçlü copyleft lisans tespit edildi:');
    for (const item of forbiddenNode) {
      console.error(`  - ${item.name}@${item.version}: ${item.license}`);
    }
    process.exit(1);
  }

  // 2. Python bileşenleri & sabit sürüm kontrolü
  const pyRuntime = parsePythonRequirements('apps/worker/requirements.txt', 'required');
  const pyDev = parsePythonRequirements('apps/worker/requirements-dev.txt', 'optional');
  const unpinnedPy = [...pyRuntime.unpinned, ...pyDev.unpinned];
  if (unpinnedPy.length > 0) {
    console.error('HATA: Sabitlenmemiş (== olmayan) Python bağımlılığı tespit edildi:');
    for (const u of unpinnedPy) console.error(`  - ${u}`);
    process.exit(1);
  }

  const pyComponents = [...pyRuntime.results, ...pyDev.results];
  const forbiddenPy = pyComponents.filter((c) => FORBIDDEN_LICENSE_RE.test(c.license));
  if (forbiddenPy.length > 0) {
    console.error('HATA: Yasaklı Python bağımlılık lisansı:', forbiddenPy);
    process.exit(1);
  }

  // 3. Dockerfile base image :latest kontrolü
  const workerDockerfile = readFileSync(join(ROOT, 'apps/worker/Dockerfile'), 'utf8');
  if (/^FROM\s+\S+:latest\b/im.test(workerDockerfile)) {
    console.error('HATA: Dockerfile içinde :latest etiketi yasaktır.');
    process.exit(1);
  }

  const nodeBomJson = `${JSON.stringify(buildCycloneDxBom('ledgera-monorepo-node', nodeComponents, 'npm'), null, 2)}\n`;
  const pyBomJson = `${JSON.stringify(buildCycloneDxBom('ledgera-worker-python', pyComponents, 'pypi'), null, 2)}\n`;

  if (checkOnly) {
    if (!existsSync(NODE_SBOM_PATH) || !existsSync(PYTHON_SBOM_PATH)) {
      console.error('HATA: SBOM dosyaları eksik. Önce `pnpm sbom:generate` çalıştırın.');
      process.exit(1);
    }
    const existingNode = readFileSync(NODE_SBOM_PATH, 'utf8');
    const existingPy = readFileSync(PYTHON_SBOM_PATH, 'utf8');
    if (existingNode !== nodeBomJson || existingPy !== pyBomJson) {
      console.error(
        'HATA: SBOM dosyaları lockfile/requirements ile senkron değil (`pnpm sbom:generate` çalıştırın).',
      );
      process.exit(1);
    }
    console.log(
      `TAMAM: SBOM ve lisans doğrulaması geçti (Node=${nodeComponents.length} paket, Python=${pyComponents.length} paket, 0 yasaklı lisans, 0 sabitlenmemiş sürüm).`,
    );
    return;
  }

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(NODE_SBOM_PATH, nodeBomJson, 'utf8');
  writeFileSync(PYTHON_SBOM_PATH, pyBomJson, 'utf8');

  const licensedNodeCount = nodeComponents.filter((c) => c.license !== 'UNKNOWN').length;
  console.log(
    `TAMAM: CycloneDX 1.5 SBOM üretildi -> docs/security/sbom-node.cdx.json (${nodeComponents.length} bileşen, ${licensedNodeCount} lisans çözümlendi) & docs/security/sbom-python.cdx.json (${pyComponents.length} bileşen). 0 yasaklı lisans.`,
  );
}

main();
