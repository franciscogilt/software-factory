// Deterministic risk classification by touched files. Agents can raise the level, never lower it.
export type Level = 'bajo' | 'medio' | 'alto';

export interface Classification {
  level: Level;
  reasons: string[];
}

const ORDER: Record<Level, number> = { bajo: 0, medio: 1, alto: 2 };

export function maxLevel(a: Level, b: Level): Level {
  return ORDER[a] >= ORDER[b] ? a : b;
}

interface Rule {
  level: Level;
  reason: string;
  test: RegExp;
}

// First matching rule wins per file. High-risk rules come first so they cannot be shadowed.
// Barriers of the factory: rules, agent instructions, evaluations, limits, and every script that gates, classifies,
// merges, validates or approves (scripts/ as a whole, tests included). Changing any of them is always high risk, so
// the merge script demands the owner's approval based on the files the PR really touches, not on what an agent claims.
export const BARRIER = /^(CLAUDE\.md|AGENTS\.md|docs\/rules\/|docs\/limits\.md|\.claude\/|evals\/|scripts\/|workflows\/|\.github\/|\.gitleaks\.toml)/;

const RULES: Rule[] = [
  { level: 'alto', reason: 'migraciones', test: /^packages\/db\/(migrations|drizzle)\// },
  { level: 'alto', reason: 'migraciones', test: /(^|\/)(alembic\/versions|[Mm]igrations|db\/migrate|db\/migration|src\/main\/resources\/db\/(migration|changelog))\// },
  { level: 'alto', reason: 'configuración del producto (comandos de las puertas y stack)', test: /^product\.config\.yaml$/ },
  { level: 'alto', reason: 'infraestructura', test: /^infra\// },
  { level: 'alto', reason: 'CI/CD', test: /^(\.github\/|Jenkinsfile|azure-pipelines[^/]*\.ya?ml|\.gitlab-ci\.ya?ml)/ },
  { level: 'alto', reason: 'contenedores', test: /(^|\/)(Dockerfile[^/]*|docker-compose[^/]*\.ya?ml)$/ },
  { level: 'alto', reason: 'reglas y barreras de la fábrica', test: BARRIER },
  { level: 'alto', reason: 'pagos o facturación', test: /(payment|billing|invoice|checkout|pricing|stripe|azul)/i },
  { level: 'alto', reason: 'autenticación', test: /(^|\/)(auth|mfa|session|middleware|csp)[^/]*\.[tj]sx?$|\/auth\/|auth-config|session-token/i },
  { level: 'alto', reason: 'autenticación o permisos (carpeta)', test: /(^|\/)(auth|authn|authz|security|identity|permissions?|rbac|roles?|policies|login|sessions?|mfa|oauth)\//i },
  { level: 'alto', reason: 'autenticación', test: /(^|\/)[^/]*(auth|login|mfa|session|jwt|oauth|security)[^/]*\.(py|java|kt|cs|php|rb|go)$/i },
  { level: 'alto', reason: 'permisos y roles', test: /(authz|permission|rbac|roles?)\b|guard\.ts$/i },
  { level: 'alto', reason: 'permisos y roles', test: /(^|\/)[^/]*(authz|permission|rbac|role|policy|guard)[^/]*\.(py|java|kt|cs|php|rb|go)$/i },
  { level: 'alto', reason: 'datos personales', test: /(privacy|consent|terms)/i },
  { level: 'alto', reason: 'esquema de base de datos', test: /(^|\/)(schema\.rb|structure\.sql|[^/]*DbContext\.cs|[^/]*ModelSnapshot\.cs)$/ },
  { level: 'alto', reason: 'credenciales', test: /(^|\/)[^/]*(password|passwd|secret|credential|login)[^/]*\.(cshtml|html|erb|jinja2?|py|java|kt|cs|php|rb|go)$/i },
  { level: 'alto', reason: 'esquema de base de datos', test: /^packages\/db\/src\/schema\.ts$/ },
  { level: 'alto', reason: 'dependencias de producción o gestor', test: /^(pnpm-workspace\.yaml|\.gitleaks\.toml|scripts\/(src\/)?(risk|merge|gates|mode)[^/]*|scripts\/src\/(stack|onboard)\/[^/]+)$/ },
  { level: 'medio', reason: 'dependencias', test: /(^|\/)(package\.json|pnpm-lock\.yaml|tsconfig[^/]*\.json)$/ },
  { level: 'medio', reason: 'dependencias', test: /(^|\/)(requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|[^/]+\.(csproj|fsproj)|packages\.lock\.json|Directory\.Packages\.props|pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|composer\.(json|lock)|Gemfile(\.lock)?|go\.(mod|sum))$/ },
  { level: 'bajo', reason: 'documentación', test: /^docs\/.+\.md$|^README\.md$/ },
  { level: 'bajo', reason: 'textos de interfaz', test: /^apps\/web\/src\/i18n\/messages\/[a-z]+\.ts$/ },
  { level: 'bajo', reason: 'estilos', test: /\.(css|scss)$/ },
];

export function normalizePath(file: string): string {
  return file.trim().replace(/^`|`$/g, '').replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

export function isBarrier(file: string): boolean {
  const path = normalizePath(file);
  // Bare folder names ("evals", "docs/rules") and any case or ".." trick count as the barrier they point at.
  const resolved = path.split('/').reduce<string[]>((acc, part) => (part === '..' ? acc.slice(0, -1) : part && part !== '.' ? [...acc, part] : acc), []).join('/');
  return [path, resolved].some((p) => BARRIER.test(p) || BARRIER.test(`${p}/`) || BARRIER.test(p.toLowerCase()) || /^claude\.md$/i.test(p));
}

export function classifyFile(file: string): { level: Level; reason: string } {
  const path = normalizePath(file);
  for (const r of RULES) if (r.test.test(path)) return { level: r.level, reason: r.reason };
  return { level: 'medio', reason: 'código sin regla específica' };
}

export function classifyRisk(files: string[], suggested?: Level): Classification {
  if (files.length === 0) return { level: 'alto', reasons: ['sin archivos: se trata como nivel superior'] };
  let level: Level = 'bajo';
  const reasons = new Set<string>();
  for (const file of files) {
    const c = classifyFile(file);
    level = maxLevel(level, c.level);
    if (c.level !== 'bajo') reasons.add(`${c.reason} (${file})`);
  }
  if (suggested && ORDER[suggested] > ORDER[level]) {
    level = suggested;
    reasons.add('nivel subido por un agente');
  }
  return { level, reasons: [...reasons] };
}
