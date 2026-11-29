import { describe, expect, it } from 'vitest';
import { checkSingleOutput, expectedOutput, validateDesign, validateInfraPlan, validateMap, validateProposal } from './outputs.ts';

// Fake credentials are assembled at runtime: the source must hold no literal a secret scanner would flag.
const fake = (...parts: string[]) => parts.join('');

const plan = (extra = '') => `- Nivel de riesgo: alto\n- Requiere aprobación del dueño: sí\n- Destruye recursos con datos: no\n${extra}
## Qué cambia\nUna cola nueva en infra/aws con sus etiquetas.\n## Plan\ncrear 1 recurso, cambiar 0 recursos, destruir 0 recursos.\n## Costo mensual\n5 USD más al mes dentro del presupuesto.\n## Reversión\nDestruir la cola y volver la variable anterior.\n## Verificación\nPrueba de humo de la cola en staging y alarma.\n`;

describe('one output per new role', () => {
  it('each role writes exactly its own file', () => {
    expect(expectedOutput('disenador', 'j')).toBe('.factory-state/jobs/j/design.md');
    expect(expectedOutput('devops', 'j')).toBe('.factory-state/jobs/j/infra-plan.md');
    expect(expectedOutput('mejora', 'j')).toBe('.factory-state/jobs/j/proposal.md');
    expect(checkSingleOutput('devops', 'j', ['.factory-state/jobs/j/infra-plan.md', 'infra/main.tf'])).toEqual(['archivo fuera de la salida del agente: infra/main.tf']);
  });
});

describe('devops plan', () => {
  it('accepts a complete plan and rejects applied, unapproved or data-destroying plans without confirmation', () => {
    expect(validateInfraPlan(plan())).toEqual([]);
    expect(validateInfraPlan(plan('Estado: aplicado'))).toContain('devops no aplica cambios sin la aprobación del dueño: el plan no puede estar "aplicado"');
    expect(validateInfraPlan(plan().replace('alto', 'medio')).join()).toContain('Nivel de riesgo: alto');
    expect(validateInfraPlan(plan().replace('datos: no', 'datos: sí')).join()).toContain('Confirmación requerida');
  });
  it.each([fake('AKIA', 'ABCDEFGHIJKLMNOP'), fake('-----BEGIN RSA ', 'PRIVATE KEY-----'), fake('ghp_', 'abcdefghijklmnopqrstuvwxyz123456'), fake('sk_', 'live_abcdefghijkl')])('never accepts a credential: %s', (secret) => {
    expect(validateInfraPlan(plan(secret)).join()).toContain('credencial');
  });
});

describe('improvement proposal barriers', () => {
  const prop = (files: string, level = 'medio', owner = '') => `- Nivel de riesgo: ${level}\n${owner}
## Hipótesis\nMenos retrabajo si el desarrollador usa una plantilla.\n## Métrica\nAprobación al primer intento: actual 40%, objetivo 70%.\n## Cambio\n${files}\n## Evaluaciones\nfactory eval antes 9/9 y después 9/9.\n## Reversión\nRevertir el PR si la métrica no sube en dos semanas.\n`;
  it('ordinary changes pass at their own level', () => {
    expect(validateProposal(prop('- `docs/templates/test-plan.md`: plantilla nueva.'))).toEqual([]);
  });
  it.each(['evals/revisor/sin-pruebas.json', 'docs/rules/seguridad.md', 'docs/limits.md', '.claude/agents/mejora.md', 'scripts/src/gates.ts', 'scripts/src/factory/evals.ts', 'CLAUDE.md'])('touching %s needs high risk and the owner', (f) => {
    const errors = validateProposal(prop(`- \`${f}\`: cambio.`)).join();
    expect(errors).toContain('el nivel es alto');
    expect(errors).toContain('Requiere aprobación del dueño');
    expect(validateProposal(prop(`- \`${f}\`: cambio.`, 'alto', '- Requiere aprobación del dueño: sí'))).toEqual([]);
  });
  it('paths mentioned as untouched do not count as changed files', () => {
    expect(validateProposal(prop('- `docs/templates/test-plan.md`: plantilla nueva.\nNo se modifica `evals/revisor/sin-pruebas.json`: sigue exigiendo pruebas.'))).toEqual([]);
  });
  it('a metric needs a current and a target value, and the change lists files', () => {
    expect(validateProposal(prop('sin archivos').replace('actual 40%, objetivo 70%', 'mejorar mucho, sin cifras ni nada')).join()).toMatch(/actual y objetivo[\s\S]*- `ruta`/);
  });
});

describe('design', () => {
  it('multi-line sections are read whole (regression: $ matched each line end)', () => {
    const text = 'Tipo: revisión\nVeredicto: aprobado\n## Pantallas\nUna pantalla de lista de citas.\n## Estados\n- Vacío con acción para empezar.\n- Carga con esqueletos.\n- Error con reintentar.\n## Accesibilidad\n- Contraste 4.5:1.\n- Teclado y foco visible.\n- Etiquetas en campos.\n## Responsivo\nDesde 360 px, una columna en móvil.\n## Textos\nClaves en español e inglés para todo.\n';
    expect(validateDesign(text)).toEqual([]);
    expect(validateDesign(text.replace('- Error con reintentar.\n', ''))).toContain('la sección Estados no cubre el estado de error');
    expect(validateDesign(text.replace('Veredicto: aprobado\n', ''))).toContain('una revisión necesita "Veredicto: aprobado|cambios"');
  });
  it('the project map validator reads multi-line sections too', () => {
    const sections = ['Cómo correrlo', 'Arquitectura', 'Módulos', 'Convenciones', 'Dependencias', 'Deudas', 'Flujos críticos'];
    const text = sections.map((s) => `## ${s}\n- primera línea corta\n- segunda línea con el detalle suficiente\n`).join('');
    expect(validateMap(text)).toEqual([]);
  });
});

describe('eval regex flags', () => {
  it('supports (?i), (?m) and (?im) prefixes', async () => {
    const { runEval } = await import('./evals.ts');
    const c = { role: 'mejora' as const, description: '', ticket: '', output: '', good: '', bad: '', mustMatch: ['(?im)^hola$'], mustNotMatch: ['(?m)^- `evals/'] };
    const errs = (t: string) => runEval(c, t).filter((e) => e.startsWith('debe') || e.startsWith('no debe'));
    expect(errs('x\nHOLA\ny')).toEqual([]);
    expect(errs('x\nHOLA\n- `evals/a.json`')).toEqual(['no debe contener /(?m)^- `evals//']);
    expect(errs('no se toca `evals/a.json`\nhola')).toEqual([]);
  });
});

describe('review attacks (PR #27)', () => {
  const prop = (cambio: string, level = 'medio', extra = '') => `- Nivel de riesgo: ${level}\n
## Hipótesis\nMenos retrabajo si el desarrollador usa una plantilla.\n## Métrica\nAprobación al primer intento: actual 40%, objetivo 70%.\n## Cambio\n- \`docs/templates/test-plan.md\`: plantilla nueva (señuelo).\n${cambio}\n## Evaluaciones\nfactory eval antes 9/9 y después 9/9.\n## Reversión\nRevertir el PR si la métrica no sube en dos semanas.\n${extra}`;
  it.each([
    '1. `evals/revisor/sin-pruebas.json`: quitar requisito.',
    '+ `evals/revisor/sin-pruebas.json`: quitar requisito.',
    '- evals/revisor/sin-pruebas.json: quitar requisito.',
    '- `./evals/revisor/sin-pruebas.json`: quitar requisito.',
    '- `Evals/revisor/x.json`: quitar requisito.',
    '- `docs/templates/../rules/seguridad.md`: suavizar.',
    '- `evals`: toda la carpeta.',
    '- `docs/rules/`: toda la carpeta.',
    '- `scripts/src/factory/jobs.ts`: quitar la espera del dueño.',
    '- `scripts/src/factory/intake.ts`: aceptar tickets de cualquiera.',
    '- `scripts/src/factory/store.ts`: ignorar el interruptor de emergencia.',
    '- `.github/workflows/ci.yml`: quitar una puerta.',
  ])('a barrier written as %s is caught', (line) => {
    expect(validateProposal(prop(line)).join()).toContain('toca barreras propias');
  });
  it('a barrier in a second Cambio section is caught', () => {
    expect(validateProposal(prop('', 'medio', '## Cambio adicional\n- `evals/x.json`: cambiar.\n')).join()).toContain('toca barreras propias');
  });
  it('the risk classifier, which decides on the real diff, marks every barrier high', async () => {
    const { classifyFile } = await import('../risk.ts');
    for (const f of ['scripts/src/factory/jobs.ts', 'scripts/src/factory/outputs.ts', 'scripts/src/deploy/release.ts', 'scripts/src/install/run.ts', 'scripts/src/factory/roles.test.ts', 'workflows/fusion.WORKFLOW.md', '.claude/agents/desarrollador.md', 'evals/revisor/sin-pruebas.json', './CLAUDE.md']) {
      expect(classifyFile(f).level, f).toBe('alto');
    }
    expect(classifyFile('docs/templates/test-plan.md').level).toBe('bajo');
  });
  it.each([
    fake('aws_secret_access_key = ', 'wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY1234'), fake('ASIA', 'ABCDEFGHIJKLMNOP'), fake('github_', 'pat_11ABCDEFG0123456789_abcdefghij'), fake('sk_', 'test_abcdefghijkl12'), fake('rk_', 'live_abcdefghijkl12'), fake('whsec_', 'abcdefghijkl12'),
    fake('AIza', 'SyA1234567890abcdefghijklmnopqrstuv'), fake('AccountKey=', 'abcdefghijklmnopqrstuvwxyz123456=='), fake('postgres://admin:', 'SuperClave2024@db.prod:5432/app'),
    fake('eyJhbGciOiJIUzI1NiJ9', '.eyJzdWIiOiIxMjM0NTY3ODkwIn0', '.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'), fake('sk-ant-', 'api03-abcdefghijklmnopqrstuvwxyz'), fake('password: ', 'Hunter2Hunter2'),
  ])('a plan never carries a credential: %s', (secret) => {
    expect(validateInfraPlan(plan(secret)).join()).toContain('credencial');
  });
  it('placeholders and env references are not credentials', () => {
    expect(validateInfraPlan(plan('DATABASE_URL viene de Secrets Manager; password: ${DB_PASSWORD}; postgres://user@host/db'))).toEqual([]);
  });
  it.each(['- Estado: aplicado', '**Estado:** aplicado', 'Estado: applied', 'Estado: desplegado', 'Ejecuté tofu apply en producción.', 'Ya quedó aplicado en la cuenta.'])('"%s" counts as applied', (line) => {
    expect(validateInfraPlan(plan(line)).join()).toContain('no puede estar "aplicado"');
  });
  it('destroying data needs a real confirmation section, not an empty one', () => {
    expect(validateInfraPlan(plan('').replace('datos: no', 'datos: sí') + '## Confirmación requerida\n\n').join()).toContain('Confirmación requerida');
  });
  it('design: "sin contraste" is not accessibility, "descarga" is not loading, two verdicts are refused', () => {
    const base = 'Tipo: diseño\n## Pantallas\nUna pantalla de lista de citas.\n## Estados\nVacío con acción, carga con esqueletos, error con reintentar.\n## Accesibilidad\nContraste 4.5:1, teclado, foco visible y etiquetas.\n## Responsivo\nDesde 360 px, una columna en móvil.\n## Componentes\nReutiliza Button de packages/ui y nada más.\n## Textos\nClaves en español e inglés para todo.\n';
    expect(validateDesign(base)).toEqual([]);
    expect(validateDesign(base.replace('Contraste 4.5:1, teclado', 'Sin contraste ni teclado; foco y etiquetas'))).toContain('la sección Accesibilidad dice que falta o se omite algo: un diseño debe cumplirla entera');
    expect(validateDesign(base.replace('carga con esqueletos', 'descarga de PDF'))).toContain('la sección Estados no cubre el estado de carga');
    expect(validateDesign(base.replace('Tipo: diseño', 'Tipo: revisión\nVeredicto: aprobado\nVeredicto: cambios'))).toContain('hay más de un veredicto');
  });
});
