import handler from 'vinext/server/fetch-handler';
import { handleTransferRequest } from './transfer-server';

export default {
  fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;
    if (/^\/api\/(files|transfers|cleanups)(\/|$)/.test(path)) {
      return handleTransferRequest(request, env.BUCKET, { waitUntil: task => ctx.waitUntil(task) });
    }
    return handler.fetch(request, env, ctx);
  },
};
