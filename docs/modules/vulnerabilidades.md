# Tickets de vulnerabilidades con plazo

Código en `scripts/src/factory/vulns.ts` y comando `factory vulns`. Cumple la regla de `docs/rules/flujo-fabrica.md`: los escaneos crean tickets con plazo según gravedad y el gerente avisa si un plazo vence.

## Cómo funciona

- **Cada día** (job `tickets` de `.github/workflows/security.yml`, también a mano con *Run workflow*) se generan dos informes: `pnpm audit --prod --json` y `trivy fs` sobre el repositorio (cubre los lockfiles de Node, Python, .NET, Java y otros).
- `factory vulns --audit pnpm-audit.json --trivy trivy-fs.json` los convierte en tickets `factory` + `origen:seguridad` + `severidad:<nivel>` + `urgencia:<nivel>`:

| Gravedad | Plazo | Tope diario |
|---|---|---|
| crítica | 24 horas | no la detiene (tope de seguridad de 25 por ejecución ante una avalancha) |
| alta | 7 días | `tickets_automaticos_por_dia` de `docs/limits.md` |
| media (y desconocida) | 30 días | igual |
| baja | sin ticket, solo se cuenta | — |

- Un mismo aviso encontrado en varios sitios, o por los dos escáneres (se usa el CVE cuando existe), es **un solo ticket** que lista todos. Un ticket abierto con la misma huella no se duplica; lo que el tope deja fuera se crea en la siguiente ejecución.
- Cada ticket lleva el plazo, dónde está, la versión que lo corrige (o que no hay corrección: decide el dueño) y el enlace al aviso (solo `https://`). El texto del escáner se trata como dato: sin saltos de línea y con `<` y `>` escapados (no se puede falsificar un marcador), y el ticket lo dice.
- **Plazos vencidos:** se comenta una vez y se añade la etiqueta `plazo-vencido`; el gerente los pone al principio del resumen diario.
- **Ya no aparece:** si el último escaneo deja de reportarlo, se comenta una vez y se añade la etiqueta `ya-no-aparece` («probablemente quedó corregida: verificar y cerrar»). Nunca se cierra solo.
- **Cerrado como «no se hará»:** si vuelve a aparecer, el ticket nuevo conserva el plazo original y lo dice. Si se cerró como resuelto y reaparece, es un problema nuevo con plazo nuevo.
- **La gravedad sube** (por ejemplo, de media a crítica): el ticket abierto cambia de etiqueta, su plazo se acorta y se comenta.
- **Reaparece** tras marcarse `ya-no-aparece`: se quita la etiqueta y se comenta.
- **Críticas retenidas por el tope o hallazgos descartados:** el job termina en rojo para que GitHub avise al dueño.
- Una sola ejecución a la vez (`concurrency`).
- **Informe roto:** un informe de pnpm audit o de Trivy con error o ilegible detiene la ejecución: nunca se toma como «nada encontrado».
- Los hallazgos sin identificador o sin paquete se cuentan en la salida (`descartadas_sin_id`).
- Se leen todas las páginas de tickets, no solo los primeros 100.
- Respeta el interruptor de emergencia. `--dry-run` muestra qué haría sin crear ni comentar nada.

## Cómo se prueba

`pnpm --filter @factory/scripts test` (`vulns.test.ts`: lectura de informes reales de pnpm audit y Trivy, texto hostil del escáner, plazos por gravedad, agrupación, tope que no detiene críticas, duplicados, vencidos una sola vez, «ya no aparece», acceso a GitHub solo por REST).

## Límites conocidos

- Los workflows programados solo corren desde la **rama por defecto** del repositorio: debe ser `main`.

- Los tickets los crea el bot de GitHub Actions, y el orquestador solo acepta tickets `factory` marcados por personas con permiso de escritura o triaje: **para que la fábrica los trabaje, el dueño vuelve a marcar `factory`** (igual que los tickets de `factory observe`). Confiar en el bot es una decisión de permisos del dueño.
- Las imágenes Docker se siguen escaneando en cada PR (job `images`, bloquea alta y crítica con corrección), pero no generan tickets: el escaneo diario es del repositorio.
- Los secretos filtrados no generan tickets: el job `secrets` bloquea el PR directamente.
