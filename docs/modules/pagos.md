# Pagos y suscripciones

Paquete `packages/billing` (reglas, proveedor y servicio), tablas en `packages/db` (migración `0009_billing`) y trabajos en `packages/jobs/src/billing.ts`. Especificación: `docs/specs/pagos-suscripciones.md`. Esta es la **parte 1** (núcleo); la interfaz del portal va en la parte 2.

## Cómo se activa

Solo si el producto lo declara: `payments: [simulated]` en `product.config.yaml` y, en el entorno, `BILLING_PROVIDER=simulated` y `BILLING_WEBHOOK_SECRET` (uno distinto por entorno). Sin eso, el trabajador lo dice al arrancar y no hace nada de facturación.

## Qué hace

| Pieza | Comportamiento |
|---|---|
| Proveedor | Interfaz `PaymentProvider` (cobrar, listar cobros, verificar webhooks firmados con HMAC). Hoy: **simulado**. Azul y Stripe se enchufan en `createProvider` cuando haya contrato y credenciales. |
| Proveedor simulado | Tokens `sim_ok`, `sim_decline`, `sim_insufficient`, `sim_error` (falla de red). Idempotente como uno real. |
| Suscripción | Una por organización: `trialing`, `active`, `past_due`, `canceled`. Prueba gratis una vez por organización. |
| Cobros | Todo cobro pasa por `attemptCharge` con clave de idempotencia única: doble clic, reintentos del trabajo y dos trabajadores a la vez dan **un solo cobro**. Un error de red deja el pago `pending` y se reintenta con la misma clave. |
| Facturas | `F-000001` correlativas, una por pago correcto. No son comprobante fiscal (e-CF es otro módulo). |
| Renovación | Cada hora. Fallo → `past_due` y reintentos a 1, 3 y 7 días con aviso; tras el último, cancelada con aviso. El acceso sigue durante los reintentos. |
| Cambio de plan | Subir: inmediato, cobrando la diferencia prorrateada por días. Bajar, o cambiar de moneda o intervalo: al renovar. Sin reembolsos automáticos. |
| Cancelación | Al final del periodo (se puede deshacer con `resume`) o inmediata. |
| Webhooks | Firma verificada en tiempo constante; cada evento se procesa una sola vez. |
| Conciliación | Diaria: cobros del proveedor contra nuestros pagos. Diferencias → auditoría y correo a `ALERT_EMAIL` (una vez al día). |
| Avisos | Correos en español e inglés a dueños y administradores: pago recibido (con factura), pago fallido, fin de prueba (3 días antes), cancelación, cambio de plan. Sin datos de tarjeta. |
| Límites | `checkLimit` y `recordUsage` en el servidor; «cerca» desde el 80%, bloqueo al 100%. Métricas `*_per_month` por mes. Sin suscripción rige el plan `free` si existe. |
| Seguridad | Ningún número de tarjeta se guarda ni pasa por el servidor (solo token y etiqueta). Toda lectura filtrada por organización. Cada acción queda en la auditoría. Flujo crítico `pago` con métrica de éxito y fallo. |

## Cómo se usa (desde la app, parte 2)

```ts
import { subscribe, changePlan, cancel, checkLimit, recordUsage } from '@factory/billing';
await subscribe(deps, { organizationId, planCode: 'basic', paymentMethodRef, paymentMethodLabel, requestKey }); // requestKey: uno por envío del formulario
const limit = await checkLimit(db, { organizationId, metric: 'appointments_per_month' });
if (!limit.allowed) /* explicar el límite y ofrecer subir de plan */;
```

## Cómo se prueba

`pnpm --filter @factory/billing test` (37 pruebas contra PostgreSQL en memoria: prueba gratis, primer cobro, tarjeta rechazada, doble clic, error de red, renovación, dos trabajadores, reintentos días 1-3-7 y cancelación, reactivación, sin método de pago, aviso de fin de prueba, subir y bajar de plan, cancelación y reanudación, auditoría, webhooks con firma inválida y duplicados, conciliación, límites, aislamiento entre organizaciones, ninguna tarjeta guardada, fechas con microsegundos) y `pnpm --filter @factory/jobs test` (avisos, destinatarios, recibo por la cola, alerta de conciliación). Además se ejecutó el trabajador empaquetado contra PostgreSQL real con el proveedor simulado: renovó, emitió la factura y cobró una sola vez.

## Límites conocidos

- Solo proveedor simulado. Azul: falta contrato, credenciales de prueba y confirmar si admite cobros recurrentes con token. Stripe: opcional para clientes internacionales.
- Sin interfaz todavía: portal del cliente, vista administrativa, endpoint HTTP de webhooks y formulario de pago del proveedor van en la parte 2.
- Las pruebas «a la vez» corren en una base en memoria de una sola conexión; la protección real es de diseño (clave única de idempotencia, `ON CONFLICT` y actualizaciones condicionadas al periodo).
- Sin impuestos, cupones ni facturación fiscal (e-CF).
