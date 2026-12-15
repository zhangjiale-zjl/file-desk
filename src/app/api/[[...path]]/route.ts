import { env } from 'cloudflare:workers';
import { handleTransferRequest } from '../../../server/transfer-server';

export const dynamic = 'force-dynamic';
const handle = (request: Request) => handleTransferRequest(request, env.BUCKET);
export const GET = handle;
export const HEAD = handle;
export const POST = handle;
export const PUT = handle;
export const DELETE = handle;
