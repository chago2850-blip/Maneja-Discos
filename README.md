<p align="center">
  <img src="build/icon-256.png" width="150" alt="Maneja Discos">
</p>

<h1 align="center">Maneja Discos</h1>
<p align="center"><b>Copias de seguridad, particiones, clonado y borrado seguro de discos.<br>Libre, gratuito y de código abierto para Windows, Linux y macOS.</b></p>

<p align="center">
  <a href="LICENSE"><img alt="Licencia: GPL-3.0-or-later" src="https://img.shields.io/badge/licencia-GPL--3.0--or--later-blue.svg"></a>
  <img alt="Código abierto" src="https://img.shields.io/badge/c%C3%B3digo-abierto-brightgreen.svg">
  <img alt="Windows · Linux · macOS" src="https://img.shields.io/badge/plataformas-Windows%20%C2%B7%20Linux%20%C2%B7%20macOS-informational.svg">
  <a href="https://github.com/chago2850-blip/Maneja-Discos/releases/latest"><img alt="Última versión" src="https://img.shields.io/github/v/release/chago2850-blip/Maneja-Discos"></a>
</p>

---

Maneja Discos es una alternativa abierta a las suites comerciales de gestión de discos. No tiene licencias, periodos de prueba ni límites.

## Funciones

### Particiones
- **Mapa visual** de discos y particiones, con el espacio usado y el espacio libre.
- **Operaciones pendientes**: los cambios se acumulan en una cola y se pueden revisar con **Diseño actual / Diseño nuevo**, deshacer, rehacer, descartar o **exportar como script** (`.sh` o `.ps1`) antes de **Aplicar**.
- **Avanzado**: **dividir** una partición en dos, **combinar** con la siguiente (su contenido pasa a una carpeta), **mover** particiones y **pasar espacio** a la partición vecina, **corregir la alineación 4K** y **convertir el sistema de archivos** NTFS ↔ FAT32 ↔ exFAT sin perder datos.
- **Recuperar particiones perdidas o borradas**: búsqueda rápida o profunda en el espacio sin asignar (NTFS, FAT, exFAT, ext2/3/4, XFS, Btrfs, HFS+, APFS); al restaurar solo se reescribe la tabla.
- **Operaciones**: crear, formatear, eliminar, redimensionar, cambiar etiqueta, cambiar letra (Windows), marcar como activa u ocultar (MBR), inicializar el disco (GPT/MBR), **convertir el disco GPT↔MBR sin borrar datos** (Windows, Linux y macOS) y **convertir una partición lógica en primaria** (MBR). Ambas opciones están también en la sección *Partición* del panel.
- **Sistemas de archivos**:
  - Windows: NTFS, exFAT, FAT32 y ReFS.
  - Linux: ext4, NTFS, FAT32, exFAT, Btrfs, XFS, ext2/3 y swap.
  - macOS: APFS, Mac OS Plus, exFAT y FAT32 (NTFS con [MacNTFS](https://github.com/chago2850-blip/MacNTFS)).

### Copias de seguridad
- **Imagen de disco o partición** sector a sector. Los bloques vacíos no ocupan espacio.
- **Copia de archivos y carpetas** con exclusiones por máscara (`*.tmp`, `node_modules`…).
- Copias **completas, incrementales y diferenciales**, organizadas en cadenas.
- **Compresión** en cuatro niveles y **división** en archivos de 4 GB, CD, DVD o Blu-ray.
- **Cifrado AES-256-GCM** con contraseña (clave derivada con scrypt).
- **Verificación** de integridad con un hash por bloque.
- **Tareas programadas** con estrategias (1 completa + 6 incrementales, diferenciales, solo completas, una sola copia), por horas, diaria, semanal o mensual, con **retención** y puntos **fijados**.
- **Restauración** del disco o la partición original, de otro destino, **exportación a `.img`** o de **archivos sueltos** con búsqueda.

### Copiar y migrar
- **Clonar** un disco o una partición a otro destino igual o mayor, con verificación.
- **Migrar** el sistema a un SSD clonando el disco completo.

### Borrado seguro
- **Algoritmos**: Ceros, Aleatorio, GOST R 50739-95, DoD 5220.22-M (3 y 7 pasadas), HMG IS5, NAVSO P-5239-26, NSA 130-2, VSITR, Schneier y Gutmann (35 pasadas).
- **Algoritmo propio** de hasta 4 patrones.
- **Qué se puede borrar**: un disco o una partición, **solo el espacio libre** o **archivos y carpetas** concretos.
- **Comprobación**: verificación de un porcentaje de los bloques, **informe HTML/JSON**, sello opcional en el primer sector y **TRIM** para SSD.

### Optimizar
- **Análisis de fragmentación** con **mapa del volumen**, archivos más fragmentados, huecos de espacio libre y mayor hueco libre (Windows: FSCTL; Linux: FIEMAP y mapa de bloques de ext2/3/4).
- **Métodos**: *Inteligente* (según HDD o SSD), *Solo desfragmentar*, *Consolidar espacio libre*, *Optimizar SSD* (TRIM) y *Archivos de arranque* (Windows).
- **Prioridad baja o normal**, comparación **antes/después**, **informe HTML** y **optimización automática en reposo** del propio sistema (tarea ScheduledDefrag de Windows, `fstrim.timer` en Linux).

### Salud S.M.A.R.T.
- Estado (bueno, precaución, malo), **temperatura con historial**, horas de uso, ciclos, **vida útil restante del SSD**, sectores reasignados y pendientes, datos escritos.
- **Modo avanzado** con la tabla completa de atributos y **alertas** cuando el estado empeora o la temperatura pasa del límite.
- Fuentes: smartctl (si está instalado), Windows (Get-StorageReliabilityCounter y WMI) y diskutil (macOS).

### Espacio
- **Limpieza** de temporales, cachés, miniaturas, informes de errores, cachés de navegadores y papelera.
- **Qué ocupa más**: tamaño por carpeta navegable y archivos más grandes.
- **Duplicados**: comparación por contenido (SHA-256); los marcados se envían a la papelera.

### Herramientas
- **Compatibilidad con Windows 11**: TPM 2.0, UEFI, arranque seguro, procesador, memoria, almacenamiento y disco GPT.
- **Reparar el arranque de Windows** (bcdboot, UEFI o BIOS), útil después de clonar o migrar.
- **Quitar el solo lectura y reparar unidades RAW**.
- Prueba de superficie con mapa de sectores lentos o dañados.
- Comprobación y reparación del sistema de archivos (`chkdsk` en Windows, `fsck` en Linux, `diskutil` en macOS).
- Grabar una imagen ISO o IMG en una memoria USB, para crear un medio de rescate.
- Registro de actividad de cada operación.

## Descargar

Los instaladores están en **[Releases](https://github.com/chago2850-blip/Maneja-Discos/releases/latest)**:

| Sistema | Archivo |
|---|---|
| Windows | `…-Windows-x64-Instalador.exe` · `…-Portable.exe` · `…-arm64-Instalador.exe` |
| macOS | `…-macOS-arm64.dmg` (Apple Silicon) · `…-macOS-x64.dmg` (Intel) |
| Linux | `…-amd64.deb` · `…-x86_64.AppImage` · versiones arm64 |

- **Linux:** instala las herramientas de disco que la app necesita:
  ```bash
  sudo apt install parted fdisk gdisk dosfstools ntfs-3g exfatprogs policykit-1
  ```
- **macOS:**
  - La app no está firmada con una cuenta de desarrollador de Apple. La primera vez que la abras, ve a *Ajustes del Sistema → Privacidad y seguridad → Abrir igualmente*.
  - Para leer o escribir discos externos en crudo, activa Maneja Discos en *Acceso total al disco*.
- **Permisos:** la app se ejecuta como usuario normal. Para cada operación de disco pide permisos de administrador (UAC en Windows, `pkexec` en Linux, contraseña de administrador en macOS).

## Seguridad de los datos

- Nada se escribe en un disco hasta que pulsas **Aplicar** y escribes la palabra de confirmación.
- El disco y las particiones del sistema en uso están protegidos: no se pueden formatear, eliminar, borrar ni restaurar encima.
- Antes de cada operación se vuelve a leer el estado real de los discos. Si algo cambió, la cola se detiene.
- **Haz siempre una copia de seguridad antes de redimensionar o convertir particiones.**

## Desarrollo

```bash
npm install
npm start                 # abrir la app
npm test                  # pruebas del motor
sudo MD_INCLUDE_LOOP=1 node --test test/engine.test.js   # incluye discos reales (loop) en Linux
npm run dist              # instaladores del sistema actual
```

```
src/engine/   motor en Node puro (sin dependencias; se ejecuta con permisos elevados)
  platform/   adaptadores: linux.js (lsblk, parted, sfdisk, sgdisk, mkfs) · win32.js (PowerShell Storage) · darwin.js (diskutil)
  partition.js  validación, script y aplicación de operaciones pendientes
  imaging.js    imágenes por bloques: completa/incremental/diferencial, restaurar, clonar
  filebackup.js copias de archivos con exclusiones
  container.js  formato de copia: gzip + AES-256-GCM, archivos divididos
  wipe.js       algoritmos de borrado, espacio libre, triturado, verificación e informes
  surface.js    prueba de superficie
  worker.js     proceso de trabajo (progreso en JSON por líneas)
src/main/     proceso principal de Electron: ventana, bandeja, permisos, tareas programadas
src/renderer/ interfaz (HTML, CSS y JavaScript sin frameworks)
replica/      análisis funcional del producto de referencia
```

## Licencia

Copyright © 2026 **Santiago Miguel** · chago2850@gmail.com

Maneja Discos es **software libre**: puedes usarlo, estudiarlo, compartirlo y modificarlo bajo los términos de la **[Licencia Pública General GNU, versión 3](LICENSE)** o, a tu elección, cualquier versión posterior (`GPL-3.0-or-later`).

Lo que significa en la práctica:
- **Libertades:** cualquiera puede usar la app para cualquier fin, estudiar y cambiar el código, y redistribuir copias, también por dinero.
- **Copyleft:** quien distribuya la app o una versión modificada debe hacerlo bajo la misma GPL-3, entregar el código fuente, conservar los avisos de copyright y señalar los cambios. Nadie puede convertirla en software cerrado.
- **Sin garantía:** el programa se ofrece "tal cual", sin ninguna garantía (secciones 15 y 16 de la licencia).

¿Quieres colaborar? Lee [CONTRIBUTING.md](CONTRIBUTING.md): toda contribución se acepta bajo la misma licencia GPL-3.0-or-later.

Cada archivo de código lleva el aviso de copyright y la etiqueta `SPDX-License-Identifier: GPL-3.0-or-later`. La app muestra la licencia en *Ajustes → Acerca de*, y el instalador de Windows la muestra antes de instalar. Los componentes de terceros y sus licencias están en [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
