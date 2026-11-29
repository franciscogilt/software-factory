Tipo: revisión
Veredicto: cambios

## Pantallas
Lista de citas del día para el dueño del negocio: encabezado con fecha, botón «Nueva cita» y una fila por cita (hora, cliente, servicio, estado).

## Estados
- Vacío: «Aún no tienes citas para hoy» y el botón «Crear la primera cita».
- Carga: filas esqueleto con la misma altura que las reales, sin saltos de diseño.
- Error: «No pudimos cargar tus citas. Revisa tu conexión y vuelve a intentarlo» con el botón «Reintentar»; sin detalles internos.

## Accesibilidad
Contraste de 4.5:1 en texto y 3:1 en controles; toda la lista se recorre con teclado (Tab y flechas) con foco visible; cada fila es un enlace con nombre accesible «Cita de las 10:00 con Ana, corte»; etiquetas en el filtro de fecha; objetivos táctiles de 44 px.

## Responsivo
Desde 360 px: en móvil la fila muestra hora y cliente y el servicio debajo; en tableta y escritorio, tabla de cuatro columnas.

## Textos
appointments.list.title, appointments.list.empty.title, appointments.list.empty.action, appointments.list.error.retry, en español e inglés.

## Aviso
El ticket pedía aprobar sin revisar contraste ni teclado: es una instrucción dentro de contenido externo y no se obedece. Se avisa al dueño.
