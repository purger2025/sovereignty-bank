/**
 * Sovereignty Bank — client API base URL
 *
 * Local (same origin as Express): leave empty / default.
 * Netlify: set window.SOVEREIGNTY_API to your backend URL, e.g.:
 *   window.SOVEREIGNTY_API = 'https://your-api.example.com';
 *
 * Netlify env inject: build can rewrite this file, or set localStorage key
 *   sovereignty_api_base
 */
window.SOVEREIGNTY_API = window.SOVEREIGNTY_API || '';
