import { config } from './config.js';

const methods = ['GET', 'HEAD', 'POST', 'OPTIONS'];

// Install before parsers, static files and authentication so error responses also
// carry CORS headers and unauthenticated browser preflights can complete.
export function cors(req, res, next) {
  const origin = req.get('Origin');
  if (!origin) return next();
  if (origin === `${req.protocol}://${req.get('Host')}`) return next();
  res.vary('Origin');
  const allowed = config.corsOrigins.includes('*') || config.corsOrigins.includes(origin);
  if (!allowed) {
    return res.status(403).json({ error: { message: 'Origin is not allowed by CORS policy', type: 'permission_error', code: 'CORS_ORIGIN_DENIED' } });
  }
  res.set('Access-Control-Allow-Origin', config.corsOrigins.includes('*') ? '*' : origin);
  res.set('Access-Control-Expose-Headers', 'X-Request-Id');
  // Bearer authorization is supported; cookies/credentialed fetch are not enabled.
  if (req.method !== 'OPTIONS' || !req.get('Access-Control-Request-Method')) return next();
  res.vary('Access-Control-Request-Method');
  res.vary('Access-Control-Request-Headers');
  res.vary('Access-Control-Request-Private-Network');
  const requestedMethod = req.get('Access-Control-Request-Method').toUpperCase();
  if (!methods.includes(requestedMethod)) {
    return res.status(405).json({ error: { message: 'Method is not allowed by CORS policy', type: 'invalid_request_error', code: 'CORS_METHOD_DENIED' } });
  }
  res.set('Access-Control-Allow-Methods', methods.join(', '));
  res.set('Access-Control-Allow-Headers', req.get('Access-Control-Request-Headers') || 'Authorization, Content-Type');
  res.set('Access-Control-Max-Age', '600');
  if (req.get('Access-Control-Request-Private-Network') === 'true') {
    res.set('Access-Control-Allow-Private-Network', 'true');
  }
  return res.status(204).end();
}
