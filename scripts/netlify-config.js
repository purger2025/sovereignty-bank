/**
 * Netlify build helper — writes config.js with SOVEREIGNTY_API from env.
 * Usage: SOVEREIGNTY_API=https://api.example.com node scripts/netlify-config.js
 */
const fs = require('fs');
const path = require('path');

const api = (process.env.SOVEREIGNTY_API || process.env.API_BASE || '').replace(/\/$/, '');
const out = path.join(__dirname, '..', 'config.js');
const body =
  '/** Auto-generated for Netlify — do not put secrets here */\n' +
  'window.SOVEREIGNTY_API = ' +
  JSON.stringify(api) +
  ';\n';

fs.writeFileSync(out, body, 'utf8');
console.log('Wrote config.js SOVEREIGNTY_API=', api || '(same-origin / empty)');
