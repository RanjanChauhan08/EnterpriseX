import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { logger } from './lib/logger.js';
import { withScope } from './lib/scope.js';
import { authenticate } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { requestContext } from './middleware/request-context.js';
import { agentRoutes, mcpRoutes } from './modules/agent/routes.js';
import { aiRoutes } from './modules/ai/routes.js';
import { apRoutes } from './modules/ap/routes.js';
import { authRoutes } from './modules/auth/routes.js';
import { dashboardRoutes } from './modules/dashboard/routes.js';
import { financeRoutes } from './modules/finance/routes.js';
import { docsRoutes } from './modules/health/docs.js';
import { healthRoutes } from './modules/health/routes.js';
import { inventoryRoutes } from './modules/inventory/routes.js';
import { masterRoutes } from './modules/master/routes.js';
import { meRoutes } from './modules/me/routes.js';
import { procurementRoutes } from './modules/procurement/routes.js';
import { salesRoutes } from './modules/sales/routes.js';
import { webhookRoutes } from './modules/webhooks/routes.js';
import { workflowRoutes } from './modules/workflows/routes.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // one reverse proxy (nginx / the host's load balancer) in front
  app.use(requestContext);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request).requestId,
      autoLogging: { ignore: (req) => req.url === '/health' || req.url === '/metrics' },
      // Never log query strings or bodies (prompts and financial data stay out of logs).
      serializers: { req: (req) => ({ id: req.id, method: req.method, url: String(req.url).split('?')[0] }) },
    }),
  );
  app.use(helmet());
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store'); // financial data must not sit in shared caches
    next();
  });
  app.use(healthRoutes);
  app.use(docsRoutes);

  // Webhooks need the raw bytes to verify signatures, so they are mounted before the JSON parser.
  app.use('/api/v1/webhooks', express.raw({ type: 'application/json', limit: '64kb' }), webhookRoutes);

  const v1 = express.Router();
  v1.use(express.json({ limit: '1mb' }));
  v1.use('/auth', authRoutes);
  v1.use('/me', authenticate, meRoutes);
  const erp = express.Router();
  erp.use(authenticate, withScope);
  erp.use('/dashboard', dashboardRoutes);
  erp.use('/procurement', procurementRoutes);
  erp.use('/inventory', inventoryRoutes);
  erp.use('/ap', apRoutes);
  erp.use('/sales', salesRoutes);
  erp.use('/finance', financeRoutes);
  erp.use('/workflows', workflowRoutes);
  erp.use('/ai', aiRoutes);
  erp.use('/agent', agentRoutes);
  erp.use('/mcp', mcpRoutes);
  erp.use(masterRoutes);
  v1.use(erp);

  app.use('/api/v1', v1);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
