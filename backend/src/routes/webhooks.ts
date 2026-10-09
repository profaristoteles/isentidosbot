import { Router, Request, Response } from 'express';
import axios from 'axios';
import { query } from '../db';
import { webhookSecretMiddleware } from '../middleware/webhookSecret';
import { sendTextMessage } from '../services/evolution';

const router = Router();

// Aplicar Middleware de Segurança flexível
router.use(webhookSecretMiddleware);

// Função auxiliar para repasse assíncrono (fire-and-forget) para o EvoCRM
function forwardToEvoCRM(headers: Request['headers'], body: any) {
  const targetUrl = (process.env.EVOCRM_WEBHOOK_URL || 'https://evocrmapi.isentidos.net.br/webhooks/whatsapp/evolution').trim();

  if (!targetUrl || targetUrl.includes('/descartar')) {
    return;
  }

  const forwardHeaders: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (headers['x-webhook-secret']) {
    forwardHeaders['x-webhook-secret'] = headers['x-webhook-secret'] as string;
  }
  if (headers['apikey']) {
    forwardHeaders['apikey'] = headers['apikey'] as string;
  }
  if (headers['x-api-key']) {
    forwardHeaders['x-api-key'] = headers['x-api-key'] as string;
  }

  axios.post(targetUrl, body, { headers: forwardHeaders, timeout: 15000 })
    .catch((err) => {
      console.warn(`⚠️ [EvoCRM Webhook Forwarding Warning] Falha ao repassar evento para ${targetUrl}: ${err.message}`);
    });
}

// Handler principal compartilhado
async function handleEvolutionWebhook(req: Request, res: Response) {
  try {
    const body = req.body || {};
    const rawEvent = (body?.event || body?.type || req.params?.event || '').toString();
    const eventLower = rawEvent.toLowerCase();

    // 1. Repasse assíncrono de forma fire-and-forget para o EvoCRM
    forwardToEvoCRM(req.headers, body);

    const data = body?.data || body;
    const action = (data?.action || body?.action || '').toString().toLowerCase();

    // 2. Verificar se é um evento de atualização de participantes do grupo
    const isParticipantUpdate = 
      eventLower === 'group-participants.update' || 
      eventLower === 'group_participants_update' ||
      eventLower.includes('group-participants') ||
      eventLower.includes('group_participants') ||
      action === 'add' ||
      action === 'join';

    if (!isParticipantUpdate) {
      return res.status(200).json({ 
        status: 'ignored', 
        reason: 'Evento repassado ao EvoCRM; não aplicável para boas-vindas' 
      });
    }

    // Apenas ação de entrada/adição ('add' ou 'join')
    if (action && action !== 'add' && action !== 'join') {
      return res.status(200).json({ 
        status: 'ignored', 
        reason: `Ação "${action}" não é de entrada no grupo` 
      });
    }

    // 3. Extrair groupJid de múltiplos formatos possíveis da Evolution API
    const groupJid = data?.id || data?.groupJid || data?.jid || body?.id || body?.groupJid || body?.jid;

    // 4. Extrair lista de participantes (suporte a participants e participantsData da v2)
    let participants: any[] = [];
    if (Array.isArray(data?.participants) && data.participants.length > 0) {
      participants = data.participants;
    } else if (Array.isArray(data?.participantsData) && data.participantsData.length > 0) {
      participants = data.participantsData;
    } else if (Array.isArray(body?.participants) && body.participants.length > 0) {
      participants = body.participants;
    } else if (Array.isArray(body?.participantsData) && body.participantsData.length > 0) {
      participants = body.participantsData;
    }

    if (!groupJid || participants.length === 0) {
      return res.status(400).json({ 
        error: 'Payload de webhook inválido: JID ou participantes ausentes' 
      });
    }

    console.log(`📥 [Webhook] Novo participante detectado no grupo ${groupJid}:`, participants);

    // Mapeamento de LID para número de telefone real se fornecido por participantsData
    const lidToPhoneMap = new Map<string, string>();
    const rawParticipantsData = data?.participantsData || body?.participantsData || [];
    if (Array.isArray(rawParticipantsData)) {
      for (const p of rawParticipantsData) {
        if (p && typeof p === 'object') {
          const lidId = p.id || p.jid || '';
          const phone = p.phoneNumber || p.number || '';
          if (lidId && phone) {
            lidToPhoneMap.set(lidId, phone);
          }
        }
      }
    }

    // 5. Buscar grupo no banco de dados
    const grupoRes = await query('SELECT * FROM grupos WHERE jid_whatsapp = $1 AND ativo = true', [groupJid]);
    if (grupoRes.rowCount === 0) {
      console.log(`ℹ️ [Webhook] Grupo ${groupJid} não está cadastrado ou ativo no sistema.`);
      
      // Registrar log para visibilidade no painel
      try {
        await query(
          `INSERT INTO logs (tipo_evento, detalhe, status) VALUES ($1, $2, $3)`,
          [
            'boas_vindas',
            `Entrada no grupo (${groupJid}) ignorada: grupo não está cadastrado ou está inativo no sistema. Sincronize na aba Grupos.`,
            'erro'
          ]
        );
      } catch (_) {}

      return res.status(200).json({ status: 'ignored', reason: 'Grupo não cadastrado ou inativo' });
    }

    const grupo = grupoRes.rows[0];

    // 6. Buscar mensagem(ns) de boas-vindas vinculadas a este grupo
    // Suporta tanto a tabela de junção boas_vindas_grupos quanto o fallback boas_vindas.grupo_id
    const bvRes = await query(
      `SELECT b.*
       FROM boas_vindas b
       LEFT JOIN boas_vindas_grupos bvg ON bvg.boas_vindas_id = b.id
       WHERE (bvg.grupo_id = $1 OR b.grupo_id = $1) AND b.ativo = true
       ORDER BY b.id ASC`,
      [grupo.id]
    );

    if (!bvRes.rowCount || bvRes.rowCount === 0) {
      console.log(`ℹ️ [Webhook] Nenhuma mensagem de boas-vindas ativa para o grupo "${grupo.nome}".`);
      
      try {
        await query(
          `INSERT INTO logs (tipo_evento, grupo_id, detalhe, status) VALUES ($1, $2, $3, $4)`,
          [
            'boas_vindas',
            grupo.id,
            `Entrada no grupo "${grupo.nome}" ignorada: nenhuma mensagem de boas-vindas ativa vinculada a este grupo. Configure na aba Boas-Vindas.`,
            'erro'
          ]
        );
      } catch (_) {}

      return res.status(200).json({ status: 'ignored', reason: 'Mensagem de boas-vindas não cadastrada ou inativa' });
    }

    if (bvRes.rowCount > 1) {
      console.warn(`⚠️ [Webhook Warning] Foram encontradas ${bvRes.rowCount} mensagens de boas-vindas ativas para o grupo "${grupo.nome}". Utilizando a primeira (ID: ${bvRes.rows[0].id}).`);
    }

    const boasVindas = bvRes.rows[0];

    // 7. Processar envio para cada participante
    for (let i = 0; i < participants.length; i++) {
      const item = participants[i];
      try {
        // Se houver mais de um participante no mesmo evento, aplica delay de 5 a 15 segundos entre envios
        if (i > 0) {
          const delayMs = Math.floor(Math.random() * (15000 - 5000 + 1)) + 5000;
          console.log(`⏳ [Webhook] Aguardando delay de ${(delayMs / 1000).toFixed(1)}s antes de enviar boas-vindas ao participante #${i + 1}...`);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }

        let participantJid = '';
        let pushNameCandidate = '';

        if (typeof item === 'string') {
          participantJid = item;
        } else if (typeof item === 'object' && item !== null) {
          participantJid = item.phoneNumber || item.number || item.id || item.jid || '';
          pushNameCandidate = item.pushName || item.notify || item.name || '';
        } else {
          participantJid = String(item || '');
        }

        // Se for LID e tiver mapeamento resolvido para número WhatsApp real
        if (participantJid.includes('@lid') && lidToPhoneMap.has(participantJid)) {
          participantJid = lidToPhoneMap.get(participantJid)!;
        }

        if (!participantJid) {
          console.warn(`⚠️ [Webhook] JID de participante inválido ou vazio:`, item);
          continue;
        }

        // Extrair número limpo
        const rawNumber = participantJid.split('@')[0];
        const pushName = pushNameCandidate || data?.pushName || data?.notify || rawNumber;
        
        // Substituir variáveis dinâmicas no template
        let message = boasVindas.mensagem;
        message = message.replace(/\{nome\}/g, pushName);
        message = message.replace(/\{pushName\}/g, pushName);
        message = message.replace(/\{numero\}/g, rawNumber);
        message = message.replace(/\{grupo\}/g, grupo.nome);

        // Disparar mensagem de boas-vindas no grupo via Evolution API
        await sendTextMessage(groupJid, message);

        // Registrar histórico no log com sucesso
        await query(
          `INSERT INTO logs (tipo_evento, grupo_id, detalhe, status) VALUES ($1, $2, $3, $4)`,
          [
            'boas_vindas',
            grupo.id,
            `Boas-vindas enviada para ${pushName} (${rawNumber}) no grupo "${grupo.nome}"`,
            'sucesso',
          ]
        );

        console.log(`✅ [Webhook] Mensagem de boas-vindas enviada para ${pushName} (${rawNumber}) no grupo "${grupo.nome}"`);
      } catch (itemError: any) {
        console.error(`⚠️ [Webhook Error] Falha ao processar participante no grupo "${grupo.nome}":`, itemError);
        try {
          await query(
            `INSERT INTO logs (tipo_evento, grupo_id, detalhe, status) VALUES ($1, $2, $3, $4)`,
            [
              'boas_vindas',
              grupo.id,
              `Falha ao enviar boas-vindas para participante: ${itemError.message}`,
              'erro',
            ]
          );
        } catch (_) {}
      }
    }

    return res.status(200).json({ status: 'success', message: 'Boas-vindas processada(s) com sucesso' });
  } catch (error: any) {
    console.error('❌ [Webhook Error]:', error);
    
    try {
      await query(
        `INSERT INTO logs (tipo_evento, detalhe, status) VALUES ($1, $2, $3)`,
        ['boas_vindas', `Falha ao processar webhook de boas-vindas: ${error.message}`, 'erro']
      );
    } catch (_) {}

    return res.status(500).json({ error: 'Erro interno ao processar webhook' });
  }
}

// Rotas suportadas para máxima compatibilidade com a Evolution API e webhook_by_events
router.post('/evolution', handleEvolutionWebhook);
router.post('/evolution/:event', handleEvolutionWebhook);
router.post('/:event', handleEvolutionWebhook);
router.post('/', handleEvolutionWebhook);

export default router;
