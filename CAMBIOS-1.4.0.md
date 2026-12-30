# Maneja Discos 1.4.0

## Nuevo aspecto: tema «Nocturno»
- Grafito oscuro con relieve suave: tarjetas, botones y la barra lateral parecen salir del fondo y se hunden al pulsarlos.
- Luz violeta en lo activo: la sección elegida del menú, los botones principales, las pestañas y las particiones seleccionadas brillan.
- Iconos en pozos redondos con su color como brillo.
- Las casillas de los ajustes ahora son interruptores con perilla luminosa.
- La tarjeta de avance tiene un anillo tipo termostato y una barra violeta con perilla.
- Hay variante clara (gris perla con los mismos acentos). Se cambia en *Ajustes → Tema*. Al actualizar, quien tenía «Igual que el sistema» pasa a Oscuro; quien había elegido Claro u Oscuro lo conserva.

## Corregido
- **El avance al formatear no se movía**: la barra quedaba en 0 % y saltaba al final, porque solo se avisaba al empezar y al terminar cada operación. Ahora:
  - cada operación se reparte entre sus pasos (desmontar, limpiar firmas, formatear, actualizar la tabla), y el formateo se lleva la mayor parte;
  - se lee el avance real que dan los programas del sistema cuando lo hay (fases de `mkfs.ext4`, porcentajes de `diskutil` y `mkntfs`);
  - si el programa no informa (por ejemplo `Format-Volume` en Windows), la barra avanza con una estimación según el tamaño de la partición y nunca marca 100 % antes de terminar;
  - la tarjeta muestra qué operación va (por ejemplo «2 de 3: Formatear …»), el paso actual y los segundos que lleva.
- El registro de la tarea ya no muestra los caracteres de retroceso que escribía `mkfs`.
