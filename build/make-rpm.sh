#!/usr/bin/env bash
# Maneja Discos — genera el paquete .rpm (Fedora, openSUSE, RHEL) a partir de la app
# ya empaquetada por electron-builder en dist/linux-unpacked.
# Copyright (C) 2026 Santiago Miguel <chago2850@gmail.com>
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Se usa rpmbuild directamente (en lugar del fpm que trae electron-builder) porque
# ese fpm genera especificaciones que rpm 6 rechaza.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${1:-$ROOT/dist/linux-unpacked}"
OUT="${2:-$ROOT/dist}"
VERSION="$(node -p "require('$ROOT/package.json').version")"
NAME="maneja-discos"
APPDIR="/opt/Maneja Discos"

[ -x "$SRC/$NAME" ] || { echo "No se encontró $SRC/$NAME (ejecute antes electron-builder --linux)" >&2; exit 1; }

TOP="$(mktemp -d)"
trap 'rm -rf "$TOP"' EXIT
STAGE="$TOP/stage"
mkdir -p "$STAGE$APPDIR" "$STAGE/usr/share/applications" "$TOP"/{BUILD,RPMS,SPECS,SOURCES,SRPMS}
cp -a "$SRC/." "$STAGE$APPDIR/"
for d in "$ROOT"/build/icons/*x*.png; do
  sz="$(basename "$d" .png)"
  mkdir -p "$STAGE/usr/share/icons/hicolor/$sz/apps"
  cp "$d" "$STAGE/usr/share/icons/hicolor/$sz/apps/$NAME.png"
done
cat > "$STAGE/usr/share/applications/$NAME.desktop" <<EOF
[Desktop Entry]
Name=Maneja Discos
GenericName=Gestor de discos
Comment=Copias de seguridad, particiones, clonado y borrado seguro
Exec="$APPDIR/$NAME" %U
Icon=$NAME
Terminal=false
Type=Application
Categories=System;
Keywords=disco;particion;copia;respaldo;backup;borrado;clonar;
StartupWMClass=Maneja Discos
EOF

cat > "$TOP/SPECS/$NAME.spec" <<EOF
%global debug_package %{nil}
%global _build_id_links none
%global __strip /bin/true
%global __brp_strip %{nil}
%global __os_install_post %{nil}
%define _binary_payload w6.xzdio
AutoReqProv: no

Name:           $NAME
Version:        $VERSION
Release:        1
Summary:        Gestor de discos libre y de codigo abierto (GPL-3.0)
License:        GPL-3.0-or-later
URL:            https://github.com/chago2850-blip/Maneja-Discos
Vendor:         Santiago Miguel <chago2850@gmail.com>
Packager:       Santiago Miguel <chago2850@gmail.com>
BuildArch:      x86_64
Requires:       gtk3, nss, libnotify, xdg-utils, at-spi2-core
Requires:       (libXScrnSaver or libXss1)
Requires:       (libXtst or libXtst6)
Requires:       (libuuid or libuuid1)

%description
Copias de seguridad, particiones, clonado y borrado seguro de discos.
Software libre bajo la GNU GPL-3.0-or-later.

%install
mkdir -p %{buildroot}
cp -a "$STAGE/." %{buildroot}/

%post
ln -sf "$APPDIR/$NAME" /usr/bin/$NAME
if [ -f "$APPDIR/chrome-sandbox" ]; then chmod 4755 "$APPDIR/chrome-sandbox" || true; fi
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q || true
command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true

%postun
if [ "\$1" = 0 ]; then rm -f /usr/bin/$NAME; fi

%files
"$APPDIR"
/usr/share/applications/$NAME.desktop
/usr/share/icons/hicolor/*/apps/$NAME.png
EOF

rpmbuild -bb --target x86_64 \
  --define "_topdir $TOP" \
  --define "_rpmfilename %%{NAME}-%%{VERSION}.%%{ARCH}.rpm" \
  "$TOP/SPECS/$NAME.spec"
mkdir -p "$OUT"
cp "$TOP/RPMS/$NAME-$VERSION.x86_64.rpm" "$OUT/Maneja-Discos-$VERSION-Linux-x86_64.rpm"
echo "  • rpm listo: $OUT/Maneja-Discos-$VERSION-Linux-x86_64.rpm"
