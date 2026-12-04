# Publicar Econoapp en Google Play (Android)

La app se publica como **TWA (Trusted Web Activity)**: un envoltorio de Android que abre tu sitio en pantalla completa.
Los datos siguen viniendo del servidor, así que **el sitio debe estar online en HTTPS** antes de empezar.

## Ya resuelto en el repo
- `public/manifest.webmanifest`, íconos (`public/icons/`, incluido el maskable) y service worker (`public/sw.js`).
- Ruta `/.well-known/assetlinks.json` (se completa con variables de entorno, ver paso 4).

## Pasos
1. **Cuenta de Google Play Console** (pago único de USD 25). Las cuentas personales nuevas deben hacer una prueba cerrada
   (12 testers por 14 días) antes de pasar a producción.
2. **Desplegar el sitio** con HTTPS y un dominio fijo (ej. `https://tu-dominio`). Verificar que `/manifest.webmanifest` abre.
3. **Generar el paquete** (necesita Node, Java 17 y Android SDK; Bubblewrap los descarga):
   ```bash
   npm i -g @bubblewrap/cli
   bubblewrap init --manifest=https://tu-dominio/manifest.webmanifest
   bubblewrap build        # genera app-release-bundle.aab y app-release-signed.apk
   ```
   Guardá el archivo `.keystore` y su contraseña: sin ellos no se pueden publicar actualizaciones.
4. **Vincular la app con el sitio.** Subí el `.aab` a Play Console con *Play App Signing*, copiá la huella SHA-256 del
   certificado (Configuración → Integridad de la app) y configurá en el servidor:
   ```
   ANDROID_PACKAGE_NAME=el.paquete.que.elegiste
   ANDROID_SHA256_FINGERPRINTS=AA:BB:...   # separadas por coma si hay más de una (firma de Play + upload key)
   ```
   Verificá que `https://tu-dominio/.well-known/assetlinks.json` responda el JSON. Si no, la app muestra una barra de navegador.
5. **Ficha de Play Store:** ícono 512×512 (`public/icons/icon-512.png`), gráfico de funciones 1024×500, capturas de pantalla,
   política de privacidad (URL pública), cuestionario de contenido y de seguridad de datos (la app no recolecta datos personales).
6. Enviar a revisión (suele tardar de horas a unos días).

## Para pruebas rápidas sin Play Store
`bubblewrap build` también genera un `.apk` firmado que se puede instalar directamente en un celular Android.
