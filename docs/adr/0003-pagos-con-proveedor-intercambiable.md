# ADR 0003: pagos con proveedor intercambiable e idempotencia derivada del servidor

- Fecha: 2026-12-12
- Estado: propuesto (requiere aprobación del dueño: pagos y migración)

## Contexto

Todo SaaS de la fábrica cobra suscripciones. Azul (local) y Stripe (internacional) aún no tienen contrato ni credenciales, y el catálogo exige pagos a prueba de fallos: idempotencia, webhooks una sola vez, estados explícitos, conciliación diaria y pruebas de reintentos, doble clic y webhooks duplicados.

## Decisión

1. **Proveedor detrás de una interfaz propia** (`PaymentProvider`: cobrar, listar cobros, verificar webhooks). Hoy existe un proveedor **simulado** determinista; Azul y Stripe se enchufan en `createProvider` sin tocar la lógica. El simulado solo arranca con `NODE_ENV` de desarrollo o pruebas; en cualquier otro caso (también sin `NODE_ENV`) exige `BILLING_ALLOW_SIMULATED=yes` (solo staging o demos). Cada proveedor declara la forma de sus tokens (`isValidToken`).
2. **La clave de idempotencia sale del estado del servidor, nunca del navegador**: id de la suscripción + contador de intento (`subscribe:<id>:<n>`, `upgrade:<id>:<n>`) o periodo (`renew:<id>:<fin>`, `retry:<id>:<fin>:<n>`). Al suscribirse, la suscripción existe primero como `incomplete` (sin acceso) para que dos pestañas o un reenvío compartan el cobro. Un rechazo aumenta el contador: otra tarjeta es otro intento.
3. **Cada pago guarda lo que compra** (plan objetivo, importe, periodo). Una clave reutilizada para otro importe, plan u organización se rechaza. Un pago pendiente se resuelve siempre con su propio importe antes de empezar otro.
4. **Transiciones condicionadas al estado leído** (estado, fin de periodo a precisión de milisegundos, contador de intento): una escritura concurrente convierte la segunda en un no-op. Una cancelación durante la renovación nunca se deshace; si ya se cobró, se marca para reembolso y se alerta.
5. **Una suscripción por organización**, montos en unidades menores, reintentos a 1-3-7 días con acceso durante los reintentos, subida inmediata prorrateada por tiempo, bajada al renovar, sin reembolsos automáticos.
6. **Un solo lugar convierte dinero en acceso**: `applyPayment` aplica el efecto de cualquier pago cobrado (primer periodo, renovación, reintento, subida), venga de la respuesta directa, de un webhook o de un intento posterior, comprobando que el pago siga correspondiendo al periodo y estado actuales. Si no corresponde, el pago queda con `refundNeededAt` y la conciliación diaria lo reporta hasta que alguien lo reembolse.
7. Los planes de precio 0 nunca llegan al proveedor. Un plan retirado sigue renovándose para quien ya lo tiene.

## Alternativas consideradas

- **Clave enviada por el cliente** (`requestKey`): la primera versión. La revisión mostró que dos pestañas con claves distintas cobraban dos veces y que reutilizarla permitía comprar un plan caro con el pago de uno barato. Descartada.
- **Bloqueos de base de datos durante el cobro**: el cobro es una llamada de red de duración incierta; mantener una transacción o un bloqueo abierto durante ella es frágil con conexiones en pool.
- **Integrar Stripe directamente**: ataría la lógica a un proveedor y dejaría sin resolver el mercado local (Azul).

## Consecuencias

- Una suscripción pagada pasa por `incomplete` antes de activarse; la interfaz (parte 2) debe mostrarlo como «pago en proceso» y ofrecer reintentar.
- Las facturas F-000001 son correlativas pero pueden tener huecos (una inserción revertida consume un número): no son comprobante fiscal (e-CF es otro módulo).
- La prueba gratuita es una por organización; crear organizaciones es libre, así que un usuario podría encadenar pruebas. Si se vuelve un problema, se ata la prueba al método de pago.
- Al borrar una organización, sus pagos y facturas se borran en cascada. **Decisión pendiente del dueño con el contador**: la retención contable puede exigir conservarlas.
- Un reembolso marca el pago y la factura y queda auditado, pero no cambia el acceso: la política de reembolsos la decide el dueño.

## Plan de reversión de la migración `0009_billing`

La migración solo **crea** tipos, tablas, índices y claves foráneas nuevas; no modifica ni borra nada existente.

1. Antes de aplicarla: respaldo verificado (job `backup` del CI y restauración de prueba).
2. Para revertir: detener el trabajador (para que no cobre), desplegar la versión anterior de la app y ejecutar:
   ```sql
   DROP TABLE IF EXISTS invoice, billing_event, usage_counter, billing_simulated_charge, payment, subscription, billing_plan CASCADE;
   DROP TYPE IF EXISTS payment_status, subscription_status, plan_interval;
   DELETE FROM drizzle.__drizzle_migrations WHERE hash = '<hash de 0009_billing>';
   ```
3. Si ya hubo cobros reales (no aplica mientras solo exista el proveedor simulado), exportar `payment` e `invoice` antes de borrar.
