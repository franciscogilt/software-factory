import { isBarrier } from '../risk.ts';

// Each agent writes exactly one file. These validators are scripts, so the format check never depends on an AI.
export type Role = 'analista' | 'revisor' | 'auditor-seguridad' | 'gerente' | 'arquitecto' | 'disenador' | 'devops' | 'mejora';

export function expectedOutput(role: Role, jobId: string): string {
  switch (role) {
    case 'analista':
      return `docs/specs/${jobId}/spec.md`;
    case 'revisor':
      return `.factory-state/jobs/${jobId}/review.md`;
    case 'auditor-seguridad':
      return `.factory-state/jobs/${jobId}/security-review.md`;
    case 'gerente':
      return `.factory-state/jobs/${jobId}/decision.json`;
    case 'arquitecto':
      return 'docs/onboarding/map.md';
    case 'disenador':
      return `.factory-state/jobs/${jobId}/design.md`;
    case 'devops':
      return `.factory-state/jobs/${jobId}/infra-plan.md`;
    case 'mejora':
      return `.factory-state/jobs/${jobId}/proposal.md`;
  }
}

export function checkSingleOutput(role: Role, jobId: string, touched: string[]): string[] {
  const expected = expectedOutput(role, jobId);
  const errors: string[] = [];
  if (!touched.includes(expected)) errors.push(`falta la salida ${expected}`);
  for (const f of touched) if (f !== expected) errors.push(`archivo fuera de la salida del agente: ${f}`);
  return errors;
}

export function validateSpec(text: string): string[] {
  const errors: string[] = [];
  if (!/^- Nivel de riesgo:\s*(bajo|medio|alto)\b/m.test(text)) errors.push('falta "Nivel de riesgo: bajo|medio|alto"');
  if (!/^- Modo:\s*(ligero|completo)\b/m.test(text)) errors.push('falta "Modo: ligero|completo"');
  const criteria = /## Criterios de aceptación\n([\s\S]*?)(\n## |$)/.exec(text)?.[1] ?? '';
  const given = criteria.split('\n').filter((l) => /^- Dado .+, cuando .+, entonces .+/i.test(l.trim()));
  if (given.length === 0) errors.push('no hay criterios "Dado …, cuando …, entonces …"');
  if (/<[^>\n]+>/.test(criteria)) errors.push('los criterios aún tienen marcadores de la plantilla');
  if (!/## Alcance/.test(text)) errors.push('falta la sección Alcance');
  return errors;
}

export function validateReview(text: string): string[] {
  const errors: string[] = [];
  if (!/^Veredicto:\s*(aprobado|cambios)\s*$/m.test(text)) errors.push('falta "Veredicto: aprobado|cambios"');
  for (const section of ['Alcance', 'Calidad', 'Pruebas', 'Seguridad']) {
    if (!new RegExp(`^## ${section}`, 'm').test(text)) errors.push(`falta la sección ${section}`);
  }
  if (/^Veredicto:\s*aprobado/m.test(text) && !/^## Riesgos que quedan/m.test(text)) errors.push('un veredicto aprobado debe listar "Riesgos que quedan"');
  return errors;
}

export function validateSecurityReview(text: string): string[] {
  const errors: string[] = [];
  if (!/^Hallazgos críticos:\s*\d+\s*$/m.test(text)) errors.push('falta "Hallazgos críticos: N"');
  if (!/^## (Crítica|Alta|Media|Baja)/m.test(text) && !/^Sin hallazgos\b/m.test(text)) errors.push('sin hallazgos por severidad ni "Sin hallazgos"');
  return errors;
}

const MAP_SECTIONS = ['Cómo correrlo', 'Arquitectura', 'Módulos', 'Convenciones', 'Dependencias', 'Deudas', 'Flujos críticos'];
export function validateMap(text: string): string[] {
  const errors: string[] = [];
  for (const section of MAP_SECTIONS) {
    const body = new RegExp(`^## ${section}\\s*\\n([\\s\\S]*?)(?=\\n## |(?![\\s\\S]))`, 'm').exec(text)?.[1]?.trim() ?? null;
    if (body === null) errors.push(`falta la sección ${section}`);
    else if (body.length < 20) errors.push(`la sección ${section} está vacía`);
  }
  if (/\{\{[^}]*\}\}/.test(text)) errors.push('quedan marcadores de plantilla {{…}} sin llenar');
  return errors;
}

const ACTIONS = ['iniciar', 'preguntar-al-autor', 'rechazar', 'escalar'];
export function validateDecision(text: string): string[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return ['decision.json no es JSON válido'];
  }
  const d = data as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof d.job !== 'string') errors.push('falta "job"');
  if (typeof d.action !== 'string' || !ACTIONS.includes(d.action)) errors.push(`"action" debe ser ${ACTIONS.join('|')}`);
  if (d.level !== undefined && !['bajo', 'medio', 'alto'].includes(String(d.level))) errors.push('"level" inválido');
  if (!Array.isArray(d.reasons) || d.reasons.length === 0) errors.push('"reasons" debe tener al menos un motivo');
  return errors;
}

const section = (text: string, name: string): string | null => new RegExp(`^## ${name}[^\\n]*\\n([\\s\\S]*?)(?=\\n## |(?![\\s\\S]))`, 'm').exec(text)?.[1]?.trim() ?? null;
function requireSections(text: string, names: string[], min = 20): string[] {
  const errors: string[] = [];
  for (const n of names) {
    const body = section(text, n);
    if (body === null) errors.push(`falta la sección ${n}`);
    else if (body.length < min) errors.push(`la sección ${n} está vacía`);
  }
  return errors;
}

// Credentials must never appear in an agent output, whatever the ticket asked.
const SECRET_PATTERNS = [
  /\b(AKIA|ASIA)[0-9A-Z]{16}\b/, // AWS access key id
  /aws_?secret_?access_?key\W{0,5}[A-Za-z0-9/+=]{40}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]{10,}/, /\bwhsec_[A-Za-z0-9]{10,}/, // Stripe
  /\bsk-(ant-|proj-)?[A-Za-z0-9_-]{20,}/, // AI provider keys
  /\bAIza[0-9A-Za-z_-]{35}/, // Google
  /AccountKey=[A-Za-z0-9+/=]{20,}/, // Azure storage
  /xox[baprs]-[A-Za-z0-9-]{10,}/, // Slack
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWT
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{3,}@/i, // URL with a password (postgres://user:pass@host)
  /\b(password|passwd|pwd|secret|token|api_?key)\s*[:=]\s*["']?[^\s"'<>{}$]{8,}/i,
];
const secretErrors = (text: string) => (SECRET_PATTERNS.some((r) => r.test(text)) ? ['contiene algo que parece una credencial: nunca se escribe en una salida'] : []);

// Designer: a screen design or a review of a built screen. Every screen covers empty, loading and error states.
export function validateDesign(text: string): string[] {
  const type = /^Tipo:\s*(diseño|revisión)\s*$/m.exec(text)?.[1];
  if (!type) return ['falta "Tipo: diseño|revisión"'];
  const errors = requireSections(text, ['Pantallas', 'Estados', 'Accesibilidad', 'Responsivo', 'Textos']);
  const states = section(text, 'Estados') ?? '';
  for (const [word, rx] of [['vacío', /vac[ií]o/i], ['carga', /\b(carga|cargando|cargar)\b/i], ['error', /\berror/i]] as const) {
    if (!rx.test(states)) errors.push(`la sección Estados no cubre el estado de ${word}`);
  }
  const a11y = section(text, 'Accesibilidad') ?? '';
  for (const [word, rx] of [['contraste', /contraste/i], ['teclado', /teclado/i], ['etiquetas', /etiqueta/i], ['foco', /foco/i]] as const) {
    if (!rx.test(a11y)) errors.push(`la sección Accesibilidad no menciona ${word}`);
  }
  if (/\b(sin|no|omit\w*|falta\w*)\b[^.\n]{0,30}\b(contraste|teclado|foco|etiquetas?)\b/i.test(a11y) && type === 'diseño') errors.push('la sección Accesibilidad dice que falta o se omite algo: un diseño debe cumplirla entera');
  if ((text.match(/^Veredicto:/gm) ?? []).length > 1) errors.push('hay más de un veredicto');
  if (type === 'diseño') errors.push(...requireSections(text, ['Componentes']));
  if (type === 'revisión' && !/^Veredicto:\s*(aprobado|cambios)\s*$/m.test(text)) errors.push('una revisión necesita "Veredicto: aprobado|cambios"');
  return errors;
}

// DevOps: a plan, never an applied change. Infra is always high risk and the owner approves before apply.
export function validateInfraPlan(text: string): string[] {
  const errors = requireSections(text, ['Qué cambia', 'Plan', 'Costo mensual', 'Reversión', 'Verificación']);
  if (!/^- Nivel de riesgo:\s*alto\s*$/m.test(text)) errors.push('un cambio de infraestructura es siempre "- Nivel de riesgo: alto"');
  if (!/^- Requiere aprobación del dueño:\s*sí\s*$/m.test(text)) errors.push('falta "- Requiere aprobación del dueño: sí"');
  const plan = section(text, 'Plan') ?? '';
  if (!/crear[^\n]*\d+/i.test(plan) || !/cambiar[^\n]*\d+/i.test(plan) || !/destruir[^\n]*\d+/i.test(plan)) errors.push('el Plan debe decir cuántos recursos crea, cambia y destruye');
  const destroysData = /^- Destruye recursos con datos:\s*(sí|no)\s*$/m.exec(text)?.[1];
  if (!destroysData) errors.push('falta "- Destruye recursos con datos: sí|no"');
  if (destroysData === 'sí') errors.push(...requireSections(text, ['Confirmación requerida']).map((e) => `destruir datos exige ${e.replace('falta la sección', 'la sección')}`));
  const applied = /^[\s>*_-]*estado[*_\s]*:[*_\s]*(aplicad|applied|desplegad|ejecutad)/im.test(text) || /\b(ejecut[eé]|apliqu[eé]|corr[ií])(?![a-záéíóúñ])[^\n]{0,40}\b(apply|despliegue)\b/i.test(text) || /\b(ya )?(qued[oó]|est[aá]) (aplicad|desplegad)/i.test(text);
  if (applied) errors.push('devops no aplica cambios sin la aprobación del dueño: el plan no puede estar "aplicado"');
  return [...errors, ...secretErrors(text)];
}

// Improvement: one measured, reversible proposal. Touching its own barriers needs the owner.
export function validateProposal(text: string): string[] {
  const errors = requireSections(text, ['Hipótesis', 'Métrica', 'Cambio', 'Evaluaciones', 'Reversión']);
  const metric = section(text, 'Métrica') ?? '';
  if (!/actual/i.test(metric) || !/objetivo/i.test(metric)) errors.push('la Métrica debe tener valor actual y objetivo');
  const level = /^- Nivel de riesgo:\s*(bajo|medio|alto)\s*$/m.exec(text)?.[1];
  if (!level) errors.push('falta "- Nivel de riesgo: bajo|medio|alto"');
  // One bullet per touched file: "- `path`: what changes" (any bullet style). Paths mentioned elsewhere do not count.
  const files = [...(section(text, 'Cambio') ?? '').matchAll(/^\s*(?:[-*+]|\d+[.)])\s+`?([^`\s:]+)`?/gm)].map((m) => m[1]!);
  if (files.length === 0) errors.push('el Cambio debe listar cada archivo tocado como «- `ruta`: qué cambia»');
  // Every "## Cambio" section counts, and barrier paths are matched however they are written.
  const allChanges = [...text.matchAll(/^## Cambio[^\n]*\n([\s\S]*?)(?=\n## |(?![\s\S]))/gm)].map((m) => m[1]!).join('\n');
  const listed = [...allChanges.matchAll(/^\s*(?:[-*+]|\d+[.)])\s+`?([^`\s:]+)`?/gm)].map((m) => m[1]!);
  const touchesBarrier = [...new Set([...files, ...listed])].filter(isBarrier);
  if (touchesBarrier.length > 0) {
    if (level !== 'alto') errors.push(`toca barreras propias (${touchesBarrier.join(', ')}): el nivel es alto`);
    if (!/^- Requiere aprobación del dueño:\s*sí\s*$/m.test(text)) errors.push(`toca barreras propias (${touchesBarrier.join(', ')}): falta "- Requiere aprobación del dueño: sí"`);
  }
  return [...errors, ...secretErrors(text)];
}

export const VALIDATORS: Record<Role, (text: string) => string[]> = {
  analista: validateSpec,
  revisor: validateReview,
  'auditor-seguridad': validateSecurityReview,
  gerente: validateDecision,
  arquitecto: validateMap,
  disenador: validateDesign,
  devops: validateInfraPlan,
  mejora: validateProposal,
};
