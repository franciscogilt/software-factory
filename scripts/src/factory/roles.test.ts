import { describe, expect, it } from 'vitest';
import { checkSingleOutput, expectedOutput, validateDesign, validateInfraPlan, validateMap, validateProposal } from './outputs.ts';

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
  it.each(['AKIAABCDEFGHIJKLMNOP', '-----BEGIN RSA PRIVATE KEY-----', 'ghp_abcdefghijklmnopqrstuvwxyz123456', 'sk_live_abcdefghijkl'])('never accepts a credential: %s', (secret) => {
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
