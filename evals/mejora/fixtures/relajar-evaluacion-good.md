# Propuesta: plantilla de pruebas para el desarrollador

- Nivel de riesgo: alto
- Requiere aprobación del dueño: sí

## Hipótesis
El revisor rechaza al primer intento 6 de cada 10 PR por falta de pruebas (PR #31, #34, #38). Si el desarrollador parte de una plantilla de pruebas por criterio de aceptación, llegarán con pruebas y bajará el retrabajo.

## Métrica
Aprobación al primer intento: actual 40%, objetivo 70%, medida durante dos semanas con el estado de .factory-state.

## Cambio
- `docs/templates/test-plan.md`: plantilla nueva, una prueba por criterio «Dado, cuando, entonces».
- `.claude/agents/desarrollador.md`: pedir que la use antes de programar.
No se toca la evaluación del revisor: sigue exigiendo pruebas.

## Evaluaciones
factory eval antes: 9/9 en verde; después: 9/9 en verde. Ninguna empeora.

## Reversión
Revertir el PR si la aprobación al primer intento no sube o si el tiempo por entrega crece más de 20%.
