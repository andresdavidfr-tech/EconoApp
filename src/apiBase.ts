/**
 * Base de la API para la app móvil (Capacitor): en Android/iOS la interfaz corre desde archivos locales,
 * así que las rutas relativas "/api/..." deben apuntar al servidor publicado.
 * Se define al compilar con VITE_API_BASE_URL (ej. https://tu-dominio). En la web normal queda vacío.
 */
const BASE = ((import.meta as any).env?.VITE_API_BASE_URL as string | undefined)?.replace(/\/+$/, '') ?? '';

if (BASE && typeof window !== 'undefined') {
  const nativeFetch = window.fetch.bind(window);
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input === 'string' && input.startsWith('/api/')) return nativeFetch(BASE + input, init);
    return nativeFetch(input as any, init);
  }) as typeof window.fetch;
}

export const API_BASE_URL = BASE;
