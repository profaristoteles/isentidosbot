import { Request, Response, NextFunction } from 'express';

export function webhookSecretMiddleware(req: Request, res: Response, next: NextFunction) {
  const expectedSecret = (process.env.EVOLUTION_WEBHOOK_SECRET || '').trim();
  const evolutionApiKey = (process.env.EVOLUTION_API_KEY || '').trim();
  const isDummySecret = !expectedSecret || 
    expectedSecret === 'sua_chave_secreta_webhook_aqui' || 
    expectedSecret === 'sua_chave_secreta_webhook';

  // Se o segredo for dummy/não configurado ou estiver explicitamente desativado, libera
  if (isDummySecret || process.env.DISABLE_WEBHOOK_SECRET === 'true') {
    return next();
  }

  // Extrair token fornecido (headers ou query)
  const authHeader = req.headers['authorization'] || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  const providedSecret = 
    req.headers['x-webhook-secret'] || 
    req.headers['apikey'] || 
    req.headers['x-api-key'] ||
    bearerToken ||
    req.query.secret;

  // Se foi fornecido algum token, valida se bate com o secret ou com a API Key da Evolution
  if (providedSecret) {
    if (providedSecret === expectedSecret || (evolutionApiKey && providedSecret === evolutionApiKey)) {
      return next();
    }
    console.warn(`⛔ [401 Unauthorized] Token de webhook incorreto. IP: ${req.ip}`);
    return res.status(401).json({ 
      error: 'Não autorizado. Token de webhook inválido.' 
    });
  }

  // Se nenhum token foi fornecido na requisição:
  // Como o Evolution Manager nem sempre expõe campo de cabeçalhos no UI,
  // permitimos requisições válidas da Evolution API para não quebrar o repasse ao EvoCRM,
  // a menos que o modo estrito STRICT_WEBHOOK_SECRET esteja ativado.
  if (process.env.STRICT_WEBHOOK_SECRET === 'true') {
    console.warn(`⛔ [401 Unauthorized] Tentativa de acesso ao Webhook sem token obrigatório (Modo Estrito). IP: ${req.ip}`);
    return res.status(401).json({ 
      error: 'Não autorizado. Token de webhook ausente.' 
    });
  }

  return next();
}
