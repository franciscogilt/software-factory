# Pagos y suscripciones

Paquete `packages/billing` (reglas, proveedor y servicio), tablas en `packages/db` (migración `0009_billing`) y trabajos en `packages/jobs/src/billing.ts`. Especificación: `docs/specs/pagos-suscripciones.md`. Esta es la **parte 1** (núcleo); la interfaz del portal va en la parte 2.

## Cómo se activa

Solo si el producto lo declara: `payments: [simulated]` en `product.config.yaml` y, en el entorno, `BILLING_PROVIDER=simulated` y `BILLING_WEBHOOK_SECRET` (uno distinto por entorno). Sin eso, el trabajador lo dice al arrancar y no hace nada de facturación.

## Qué hace

| Pieza | Comportamiento |
|---|---|
| Proveedor | Interfaz `PaymentProvider` (cobrar, listar cobros, verificar webhooks firmados con HMAC). Hoy: **simulado**. Azul y Stripe se enchufan en `createProvider` cuando haya contrato y credenciales. |
| Proveedor simulado | Tokens `sim_ok`, `sim_decline`, `sim_insufficient`, `sim_error` (falla de red). Idempotente como uno real. |
| Suscripción | Una por organización: `incomplete` (pago del primer periodo en proceso, sin acceso), `trialing`, `active`, `past_due`, `canceled`. Prueba gratis una vez por organización. Plan de precio 0: activa sin cobrar. |
| Cobros | Todo cobro pasa por `attemptCharge` con una clave que sale del servidor (suscripción + intento o periodo), nunca del navegador: dos pestañas, un reenvío, reintentos del trabajo y dos trabajadores a la vez dan **un solo cobro**. Cada pago guarda lo que compra (plan, importe, periodo); una clave reutilizada para otra cosa se rechaza. Un error de red deja el pago `pending` y se resuelve con su misma clave e importe. Ver ADR 0003. |
| Facturas | `F-000001` correlativas, una por pago correcto. No son comprobante fiscal (e-CF es otro módulo). |
| Renovación | Cada hora, con el día ancla guardado (el 31 sigue siendo 31). Fallo → `past_due` y reintentos a 1, 3 y 7 días con aviso; tras el último, cancelada con aviso. El acceso sigue durante los reintentos. Un plan retirado sigue renovándose; una suscripción rota no detiene el lote. Una cancelación durante la renovación no se deshace: si ya se cobró, alerta para reembolsar. |
| Cambio de plan | Subir: inmediato, cobrando la diferencia prorrateada; con la renovación vencida se rechaza (sería gratis); un intento pendiente se resuelve primero con su importe; tras un rechazo, otra tarjeta es otro intento con precio recalculado. Bajar (también a gratis), o cambiar de moneda o intervalo: al renovar. Sin reembolsos automáticos. |
| Cancelación | Al final del periodo (se puede deshacer con `resume`) o inmediata. |
| Un pago, un efecto | Todo pago cobrado, se confirme al momento, por webhook o en un intento posterior, se aplica en una sola función (`applyPayment`) que comprueba que siga correspondiendo al periodo y estado de la suscripción. Si ya no corresponde (el cliente canceló o cambió de camino mientras tanto), no da acceso: queda marcado para reembolso y la conciliación diaria lo recuerda hasta que se reembolse. Una renovación pendiente se resuelve siempre con su propio monto y plan, aunque luego cambie el precio o el plan elegido. |
| Webhooks | Firma verificada en tiempo constante; registrar y aplicar el evento es una sola transacción (si falla, el reenvío sí se procesa); cada evento una sola vez. Un reembolso marca el pago y la factura. |
| Conciliación | Diaria: cobros del proveedor contra nuestros pagos (por fecha de cobro o liquidación), y pagos atascados en `pending` más de 6 horas. Diferencias → auditoría y correo a `ALERT_EMAIL` (una vez al día). |
| Avisos | Correos (textos en `packages/jobs/src/billing-messages.ts`, un diccionario por idioma) en español e inglés a dueños y administradores: pago recibido (con factura), pago fallido, fin de prueba (3 días antes), cancelación, cambio de plan. Sin datos de tarjeta. |
| Límites | `consumeUsage` comprueba y suma en una sola sentencia (sin carreras); `checkLimit` solo consulta. «Cerca» desde el 80%, bloqueo al 100%. Métricas `*_per_month` por mes en la zona horaria del producto (`APP_TIMEZONE`). Sin suscripción rige el plan `free` si existe. |
| Seguridad | Cada proveedor declara qué forma tiene un token válido (`isValidToken`) y la etiqueta solo admite marca y últimos 4 dígitos, tras normalizar caracteres parecidos: un número de tarjeta no entra por ninguna vía. Toda lectura filtrada por organización. Cada acción queda en la auditoría. El simulado solo funciona en desarrollo y pruebas; en cualquier otro entorno (incluido uno sin `NODE_ENV`) exige `BILLING_ALLOW_SIMULATED=yes`. Una prueba gratis sin método de pago termina al acabar la prueba, sin semana extra. Flujo crítico `payment`: éxito, fallo de plataforma y rechazos del cliente (`limited`) por separado. |

## Cómo se usa (desde la app, parte 2)

```ts
import { subscribe, changePlan, cancel, checkLimit, recordUsage } from '@factory/billing';
await subscribe(deps, { organizationId, planCode: 'basic', paymentMethodRef, paymentMethodLabel, actorUserId });
const limit = await consumeUsage(db, { organizationId, metric: 'appointments_per_month' }); // comprueba y suma a la vez
if (!limit.allowed) /* explicar el límite y ofrecer subir de plan */;
```

## Cómo se prueba

`pnpm --filter @factory/billing test` (73 pruebas contra PostgreSQL en memoria: prueba gratis, primer cobro, tarjeta rechazada, doble clic, error de red, renovación, dos trabajadores, reintentos días 1-3-7 y cancelación, reactivación, sin método de pago, aviso de fin de prueba, subir y bajar de plan, cancelación y reanudación, auditoría, webhooks con firma inválida y duplicados, conciliación, límites, aislamiento entre organizaciones, ninguna tarjeta guardada, fechas con microsegundos, pagos confirmados tarde por webhook, renovación pendiente tras bajar de plan, cancelación durante una renovación o una subida, nombres de métrica inválidos) y `pnpm --filter @factory/jobs test` (avisos, destinatarios, recibo por la cola, alerta de conciliación). Además se ejecutó el trabajador empaquetado contra PostgreSQL real con el proveedor simulado: resolvió una renovación pendiente con su propio monto tras un cambio de plan, emitió la factura, cobró una sola vez y terminó sin cobrar una suscripción cancelada al final del periodo; sin `BILLING_ALLOW_SIMULATED` en producción se negó a arrancar.

## Límites conocidos

- Solo proveedor simulado. Azul: falta contrato, credenciales de prueba y confirmar si admite cobros recurrentes con token. Stripe: opcional para clientes internacionales.
- Sin interfaz todavía: portal del cliente, vista administrativa, endpoint HTTP de webhooks y formulario de pago del proveedor van en la parte 2.
- Las pruebas «a la vez» corren en una base en memoria de una sola conexión; la protección real es de diseño (claves derivadas del servidor, `ON CONFLICT`, actualizaciones condicionadas al estado leído). Ver ADR 0003.
- Facturas correlativas con posibles huecos (no fiscales). Prueba gratis una por organización. Borrar una organización borra sus pagos y facturas: decisión pendiente con el contador. Un reembolso no cambia el acceso. Los reembolsos se hacen a mano en el panel del proveedor (no hay reembolso automático todavía).
- Sin impuestos, cupones ni facturación fiscal (e-CF).
