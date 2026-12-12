# Especificación: pagos y suscripciones (parte 1, núcleo con proveedor simulado)

- Origen: decisión del dueño («cada SaaS ya tenga resuelto pagos, suscripciones…»; empezar con proveedor simulado).
- Producto: starter kit (`packages/billing`, `packages/db`, `packages/jobs`).
- Nivel de riesgo: **alto** (pagos, migración, datos de facturación). Lo aprueba el dueño.
- Modo: completo.
- Alcance de este PR: parte 1 de 2. La parte 2 es la interfaz (portal de facturación del cliente, vista administrativa, endpoint de webhooks en la app y correos con plantilla).

## Problema

Todo SaaS de la fábrica tiene que cobrar, y el catálogo exige «pagos a prueba de fallos»: idempotencia en cada cobro, webhooks procesados una sola vez, estados explícitos, conciliación diaria con alerta, y pruebas de reintentos, doble clic y webhooks duplicados. Hoy no existe nada de eso.

## Alcance

Incluye:

- **Capa de pagos con proveedor intercambiable** (`PaymentProvider`): cobrar, listar cobros para conciliar y verificar webhooks firmados. La tarjeta nunca pasa por nuestros servidores: solo un token del proveedor y una etiqueta («Visa •••• 4242»).
- **Proveedor simulado** completo y determinista, para desarrollo, pruebas y demostraciones: tokens `sim_ok`, `sim_decline`, `sim_insufficient` y `sim_error` (falla de red). Respeta la idempotencia como un proveedor real.
- **Modelo de datos** (migración nueva, sin tocar tablas existentes): planes con precio, moneda, intervalo, días de prueba y límites; una suscripción por organización; pagos con estado explícito y clave de idempotencia única; facturas numeradas; eventos de webhook; cobros del proveedor simulado.
- **Reglas**: prueba gratuita; renovación; cambio a un plan más caro inmediato con cobro prorrateado; cambio a uno más barato al final del periodo; cancelación al final del periodo o inmediata; cobros fallidos con reintentos a 1, 3 y 7 días y cancelación tras el último; acceso mantenido durante los reintentos (`past_due`).
- **Avisos al cliente**: correo encolado por pago correcto (con número de factura), pago fallido, fin de prueba en 3 días y cancelación. Sin datos de tarjeta en los correos.
- **Trabajos en segundo plano**: renovaciones y reintentos que vencen, avisos de fin de prueba, y **conciliación diaria** con el proveedor que crea una alerta si hay diferencias.
- **Límites por plan** comprobados en el servidor, con aviso al acercarse (80%).
- **Auditoría** de cada acción de facturación.
- Todo se activa solo si el producto declara un proveedor en `product.config.yaml` (`payments: [simulated]`).

No incluye: Azul ni Stripe reales (necesitan contrato y credenciales del dueño; Azul además confirmar qué admite para cobros recurrentes), facturación fiscal e-CF, impuestos, cupones, la interfaz (parte 2).

## Criterios de aceptación

- Dado un plan con prueba de 14 días, cuando una organización se suscribe, entonces queda `trialing` sin cobro y se renueva (cobra) al terminar la prueba.
- Dado un plan sin prueba, cuando se suscribe con `sim_ok`, entonces se cobra el primer periodo, queda `active` y se emite una factura con número correlativo.
- Dado un cobro que se repite (reintento del trabajo, doble clic, dos pestañas, reenvío tras un error de red, dos trabajadores a la vez), entonces existe **un solo cobro** en el proveedor, un solo pago y una sola factura; la clave sale del servidor, no del navegador.
- Dada una clave reutilizada para otro importe, plan u organización, entonces se rechaza.
- Dado un plan de precio 0, entonces nunca se llama al proveedor (suscribir y renovar activan sin cobrar).
- Dada una cancelación inmediata mientras se renueva, entonces la suscripción queda cancelada y, si se cobró, se alerta para reembolsar.
- Dada una subida con la renovación vencida, entonces se rechaza; dada una subida pendiente, entonces se resuelve con su propio importe antes de otra.
- Dado un error de red del proveedor, entonces el pago queda `pending` y el siguiente intento usa la misma clave: nunca se cobra dos veces.
- Dado un cobro rechazado en la renovación, entonces la suscripción queda `past_due`, se avisa al cliente y se reintenta a 1, 3 y 7 días; si todos fallan, queda `canceled` y se avisa. Si un reintento sale bien, vuelve a `active` y avanza el periodo.
- Dado un cambio a un plan más caro a mitad de periodo, entonces se cobra solo la diferencia prorrateada por los días que faltan y el plan cambia ya; si el cobro falla, el plan no cambia.
- Dado un cambio a un plan más barato, entonces se aplica en la siguiente renovación, sin cobro ni reembolso.
- Dado un webhook con firma inválida, entonces se rechaza; dado el mismo evento dos veces, entonces se procesa una sola vez.
- Dada la conciliación diaria, cuando un cobro del proveedor no está en nuestros pagos, o difieren importe o estado, entonces se registra una alerta con la diferencia; sin diferencias, no hay alerta.
- Dado un límite del plan, cuando el uso llega al 80% se marca «cerca del límite» y al 100% se niega, también con peticiones simultáneas; sin suscripción activa, rige el plan gratuito si existe y si no se niega.
- Dada cualquier consulta (pagos, facturas, suscripción), entonces está siempre filtrada por organización: un cliente nunca ve la facturación de otro.
- Ningún número de tarjeta se guarda, registra ni envía.
- Dado un pago cobrado que se confirma tarde (webhook o reintento), entonces produce exactamente el efecto que compró si la suscripción sigue en ese periodo; si no (cancelada, otro plan, periodo ya renovado), no da acceso y queda marcado para reembolso, reportado cada día hasta resolverse.
- Dada una prueba gratis sin método de pago, cuando termina, entonces la suscripción se cancela ese día (sin reintentos).

## Flujo crítico nuevo

`payment` (cobro de suscripción): métrica de éxito, fallo de plataforma y rechazo del cliente por cada cobro, alerta del monitor si la tasa de fallo supera el umbral, y alerta de conciliación.

## Decisiones tomadas por el agente (revisables en el PR)

1. Una suscripción por organización.
2. Montos en unidades menores (centavos) y moneda por plan.
3. Reintentos a 1, 3 y 7 días; acceso durante los reintentos; cancelación tras el último.
4. Subir de plan: inmediato y prorrateado por días. Bajar: al renovar. Sin reembolsos automáticos.
5. Los reembolsos que hagan falta se hacen a mano en el proveedor; el sistema los detecta y avisa, no los ejecuta.
6. Números de factura `F-000001` correlativos por instalación (no es comprobante fiscal).

## Preguntas abiertas para el dueño (no bloquean la parte 1)

- Azul: contrato, credenciales de prueba y si admite cobros recurrentes con token.
- Monedas y precios de los planes de cada producto.
