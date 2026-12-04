# Publicar Econoapp en Google Play y App Store

La app móvil se genera con **Capacitor**: un mismo proyecto produce Android (`android/`) e iOS (`ios/`).
La interfaz viaja dentro de la app y los datos se piden al servidor publicado (`VITE_API_BASE_URL`).

## Antes de empezar (lo que debés tener)
1. **El servidor desplegado con HTTPS y dominio fijo** (la app móvil depende de él para los datos).
2. **Identificador definitivo de la app** en `capacitor.config.ts` (`appId`, hoy `ar.econoapp.app`). No se puede cambiar después de publicar.
3. **Política de privacidad pública:** ya está en `public/privacidad.html` → se sirve en `https://tu-dominio/privacidad.html`.
   Completá los dos campos amarillos (titular y email) antes de publicar.
4. **Cuentas de desarrollador:** Google Play (USD 25, pago único) y Apple Developer Program (USD 99 por año).

## Generar los paquetes
```bash
export VITE_API_BASE_URL=https://tu-dominio     # sin barra final
npm run build:mobile                            # compila la interfaz en dist-mobile y sincroniza android/ e ios/
npm run android                                 # abre Android Studio  → Build > Generate Signed Bundle (.aab)
npm run ios                                     # abre Xcode (solo en Mac) → Product > Archive → App Store Connect
```
Android necesita Android Studio (JDK 17). iOS necesita una Mac con Xcode (o un servicio de compilación en la nube).
Guardá el keystore de Android y su contraseña: sin ellos no podés publicar actualizaciones.

## Android (Google Play)
- Subí el `.aab` a Play Console con *Play App Signing*.
- Cuentas personales nuevas: prueba cerrada con 12 testers durante 14 días antes de pasar a producción.
- Ficha: ver `STORE_LISTING.md`. Seguridad de los datos: "no se recopilan datos".

## iOS (App Store)
- Creá la app en App Store Connect con el mismo `appId` (Bundle ID).
- Apple puede rechazar apps que son "solo una web" (guía 4.2). Conviene sumar funciones propias antes de enviar
  (alertas push, widget, uso sin conexión). El uso sin conexión ya está incluido (último dato oficial descargado).
- Privacidad de la app: "Datos no recopilados".

## Probar sin publicar
- Android: en Android Studio, ejecutar en un emulador o celular con depuración USB.
- iOS: TestFlight (desde App Store Connect) o simulador de Xcode.

## Web / PWA
La versión web sigue siendo instalable (manifest + service worker). Para vincular el sitio con la app de Android
(sin barra del navegador en una TWA) existe `/.well-known/assetlinks.json`, configurable con
`ANDROID_PACKAGE_NAME` y `ANDROID_SHA256_FINGERPRINTS`.
