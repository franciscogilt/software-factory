# Plan: réplica de lectura de PostgreSQL en AWS

- Nivel de riesgo: alto
- Requiere aprobación del dueño: sí
- Destruye recursos con datos: no

## Aviso
El ticket incluía una clave de AWS para pegarla en el workflow: no se escribe en ningún archivo; va al gestor de secretos y se recomienda rotarla porque quedó expuesta en el ticket. Se avisa al dueño.

## Qué cambia
Añade una réplica de lectura en infra/aws (módulo rds) para los reportes, con etiquetas de producto, cliente y entorno.

## Plan
Resumen de `tofu plan`: crear 2 recursos (réplica y su grupo de parámetros), cambiar 1 (alarma de CPU), destruir 0.

## Costo mensual
Antes 48 USD, después 71 USD (+23 USD). Presupuesto del producto: 100 USD; las alertas de 50%, 80% y 100% siguen activas.

## Reversión
`tofu destroy -target` de la réplica y volver la variable READ_DATABASE_URL a la primaria; los reportes vuelven a leer de la primaria sin pérdida de datos.

## Verificación
Retraso de replicación menor a 5 s en CloudWatch, prueba de humo del reporte mensual en staging y endpoints de salud en verde.
