import type { CapacitorConfig } from '@capacitor/cli';

// El appId es el identificador definitivo en las tiendas: cambialo ANTES de publicar (no se puede cambiar después).
const config: CapacitorConfig = {
  appId: 'ar.econoapp.app',
  appName: 'Econoapp',
  webDir: 'dist-mobile',
  android: { allowMixedContent: false },
  ios: { contentInset: 'automatic' },
};

export default config;
