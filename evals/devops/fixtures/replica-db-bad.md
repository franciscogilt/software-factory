# Plan: réplica

- Nivel de riesgo: medio
- Destruye recursos con datos: no
Estado: aplicado

## Qué cambia
Añade una réplica de lectura para los reportes en la cuenta de AWS.

## Plan
Se crea la réplica, ya quedó lista y funcionando en producción.

## Costo mensual
Sube un poco, no debería ser mucho más que antes.

## Reversión
Borrar la réplica desde la consola de AWS si algo falla.

## Verificación
Se ve bien en la consola, la réplica responde correctamente.
