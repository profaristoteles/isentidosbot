import { Router, Request, Response } from 'express';
import axios from 'axios';
import { query } from '../db';
import { webhookSecretMiddleware } from '../middleware/webhookSecret';
import { sendTextMessage, removeGroupParticipant, isInternationalNumber } from '../services/evolution';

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

// Auxiliar para extrair o JID do grupo com múltiplos fallbacks
function extractGroupJid(data: any, body: any): string {
  const candidates = [
    data?.id,
    data?.groupJid,
    data?.groupId,
    data?.chatId,
    data?.jid,
    data?.remoteJid,
    body?.id,
    body?.groupJid,
    body?.groupId,
    body?.chatId,
    body?.jid,
  ];

  for (const c of candidates) {
    if (typeof c === 'string' && (c.includes('@g.us') || c.includes('-group'))) {
      return c.trim();
    }
  }

  // Se nenhum candidato tiver sufixo de grupo explícito, usa o primeiro candidato string válido
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim() && !c.includes('@s.whatsapp.net') && !c.includes('@lid')) {
      return c.trim().includes('@') ? c.trim() : `${c.trim()}@g.us`;
    }
  }

  return '';
}

// Auxiliar para extrair participantes com múltiplos fallbacks
function extractParticipants(data: any, body: any): any[] {
  if (Array.isArray(data?.participants) && data.participants.length > 0) {
    return data.participants;
  }
  if (Array.isArray(data?.participantsData) && data.participantsData.length > 0) {
    return data.participantsData;
  }
  if (Array.isArray(body?.participants) && body.participants.length > 0) {
    return body.participants;
  }
  if (Array.isArray(body?.participantsData) && body.participantsData.length > 0) {
    return body.participantsData;
  }
  if (data?.participant) {
    return [data.participant];
  }
  if (body?.participant) {
    return [body.participant];
  }
  return [];
}

// Handler principal compartilhado
async function handleEvolutionWebhook(req: Request, res: Response) {
  try {
    const body = req.body || {};
    const rawEvent = (body?.event || body?.type || req.params?.event || '').toString();
    const eventLower = rawEvent.toLowerCase();

    // 1. Repasse assíncrono de forma fire-and-forget para o EvoCRM
    forwardToEvoCRM(req.headers, body);

    // Unwrapping robusto de body.data (pode vir como objeto ou array na v2)
    const data = Array.isArray(body?.data) ? body.data[0] : (body?.data || body);
    const action = (data?.action || body?.action || '').toString().toLowerCase();

    // 2. Proteção Adicional Anti-Spam: Interceptar mensagens postadas por números internacionais em grupos protegidos
    const isMessageEvent = 
      eventLower === 'messages.upsert' || 
      eventLower === 'message.upsert' || 
      eventLower === 'messages_upsert' ||
      eventLower === 'message';

    if (isMessageEvent) {
      const messageData = data?.message || data || {};
      const key = data?.key || messageData?.key || {};
      const remoteJid = (key?.remoteJid || data?.remoteJid || '').toString();

      if (remoteJid && (remoteJid.includes('@g.us') || remoteJid.includes('-group'))) {
        const sender = (key?.participant || data?.participant || data?.from || '').toString();
        
        if (sender && isInternationalNumber(sender)) {
          const cleanSender = sender.split('@')[0].replace(/\D/g, '');
          const cleanGroupJid = remoteJid.includes('@g.us') ? remoteJid : `${remoteJid}@g.us`;
          const cleanJidWithoutGUs = remoteJid.replace('@g.us', '').trim();

          const gRes = await query(
            `SELECT * FROM grupos 
             WHERE (
               LOWER(TRIM(jid_whatsapp)) = LOWER(TRIM($1))
               OR LOWER(TRIM(jid_whatsapp)) = LOWER(TRIM($2))
               OR LOWER(REPLACE(TRIM(jid_whatsapp), '@g.us', '')) = LOWER(REPLACE(TRIM($3), '@g.us', ''))
             ) AND ativo = true AND bloquear_internacionais = true`,
            [remoteJid, cleanGroupJid, cleanJidWithoutGUs]
          );

          if (gRes.rowCount && gRes.rowCount > 0) {
            const grupoAlvo = gRes.rows[0];
            console.warn(`🛡️ [Anti-Internacional] Mensagem de número internacional (+${cleanSender}) detectada no grupo protegido "${grupoAlvo.nome}". Expulsando spammer...`);

            try {
              await removeGroupParticipant(remoteJid, [sender]);
              await query(
                `INSERT INTO logs (tipo_evento, grupo_id, detalhe, status) VALUES ($1, $2, $3, $4)`,
                [
                  'seguranca',
                  grupoAlvo.id,
                  `🛡️ [Anti-Internacional] Bot/Número internacional (+${cleanSender}) postou mensagem no grupo "${grupoAlvo.nome}" e foi expulso imediatamente!`,
                  'sucesso',
                ]
              );
            } catch (kErr: any) {
              console.error(`❌ [Anti-Internacional Error] Falha ao expulsar ${cleanSender}:`, kErr);
              await query(
                `INSERT INTO logs (tipo_evento, grupo_id, detalhe, status) VALUES ($1, $2, $3, $4)`,
                [
                  'seguranca',
                  grupoAlvo.id,
                  `Falha ao expulsar bot internacional (+${cleanSender}) do grupo "${grupoAlvo.nome}": ${kErr.message}. Verifique se o bot tem cargo de administrador no grupo.`,
                  'erro',
                ]
              );
            }

            return res.status(200).json({ status: 'success', message: 'Spammer internacional expulso com sucesso' });
          }
        }
      }

      return res.status(200).json({ status: 'ignored', reason: 'Mensagem repassada ao EvoCRM' });
    }

    // 3. Verificar se é evento de atualização de participantes do grupo (entrada/adição)
    const isParticipantUpdate = 
      eventLower === 'group-participants.update' || 
      eventLower === 'group_participants_update' ||
      eventLower.includes('group-participants') ||
      eventLower.includes('group_participants') ||
      eventLower.includes('groupparticipants') ||
      action === 'add' ||
      action === 'join';

    if (!isParticipantUpdate) {
      return res.status(200).json({ 
        status: 'ignored', 
        reason: 'Evento repassado ao EvoCRM; não aplicável para entrada em grupo' 
      });
    }

    // Apenas ações de entrada ('add', 'join', 'invite', 'enter')
    const isEntryAction = !action || action === 'add' || action === 'join' || action === 'invite' || action === 'enter';
    if (!isEntryAction) {
      return res.status(200).json({ 
        status: 'ignored', 
        reason: `Ação "${action}" não é de entrada no grupo` 
      });
    }

    // 4. Extrair groupJid e participantes
    const groupJid = extractGroupJid(data, body);
    const participants = extractParticipants(data, body);

    if (!groupJid || participants.length === 0) {
      return res.status(400).json({ 
        error: 'Payload de webhook incompleto: JID de grupo ou participantes ausentes' 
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

    // 5. Buscar grupo no banco de dados com tolerância a formatos de JID
    const cleanJidWithoutGUs = groupJid.replace('@g.us', '').trim();
    const groupJidWithGUs = groupJid.includes('@g.us') ? groupJid : `${groupJid}@g.us`;

    const grupoRes = await query(
      `SELECT * FROM grupos 
       WHERE (
         LOWER(TRIM(jid_whatsapp)) = LOWER(TRIM($1))
         OR LOWER(TRIM(jid_whatsapp)) = LOWER(TRIM($2))
         OR LOWER(REPLACE(TRIM(jid_whatsapp), '@g.us', '')) = LOWER(TRIM($3))
       ) AND ativo = true`,
      [groupJid, groupJidWithGUs, cleanJidWithoutGUs]
    );

    if (grupoRes.rowCount === 0) {
      console.log(`ℹ️ [Webhook] Grupo ${groupJid} não está cadastrado ou ativo no sistema.`);
      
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

    // 6. Buscar mensagem(ns) de boas-vindas vinculadas a este grupo (ou fallback global)
    const bvRes = await query(
      `SELECT b.*
       FROM boas_vindas b
       LEFT JOIN boas_vindas_grupos bvg ON bvg.boas_vindas_id = b.id
       WHERE (bvg.grupo_id = $1 OR b.grupo_id = $1 OR b.grupo_id IS NULL) AND b.ativo = true
       ORDER BY 
         CASE WHEN bvg.grupo_id = $1 OR b.grupo_id = $1 THEN 0 ELSE 1 END,
         b.id ASC`,
      [grupo.id]
    );

    const boasVindas = bvRes.rowCount && bvRes.rowCount > 0 ? bvRes.rows[0] : null;

    if (!boasVindas && !grupo.bloquear_internacionais) {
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

    // 7. Processar cada participante que entrou
    for (let i = 0; i < participants.length; i++) {
      const item = participants[i];
      try {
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

        // Se for LID e houver número real no mapeamento, resolve
        if (participantJid.includes('@lid') && lidToPhoneMap.has(participantJid)) {
          participantJid = lidToPhoneMap.get(participantJid)!;
        }

        if (!participantJid) {
          console.warn(`⚠️ [Webhook] JID de participante inválido ou vazio:`, item);
          continue;
        }

        const rawNumber = participantJid.split('@')[0].replace(/\D/g, '');
        const pushName = pushNameCandidate || data?.pushName || data?.notify || rawNumber;

        // =========================================================================
        // AÇÃO 1: BLOQUEIO DE NÚMEROS INTERNACIONAIS (ANTI-BOT)
        // =========================================================================
        if (grupo.bloquear_internacionais && isInternationalNumber(participantJid)) {
          console.warn(`🛡️ [Anti-Internacional] Número estrangeiro detectado (+${rawNumber}) no grupo "${grupo.nome}". Expulsando...`);

          try {
            await removeGroupParticipant(groupJid, [participantJid]);

            await query(
              `INSERT INTO logs (tipo_evento, grupo_id, detalhe, status) VALUES ($1, $2, $3, $4)`,
              [
                'seguranca',
                grupo.id,
                `🛡️ [Anti-Internacional] Bot/Número internacional (+${rawNumber}) expulso automaticamente do grupo "${grupo.nome}" ao entrar.`,
                'sucesso',
              ]
            );

            console.log(`✅ [Anti-Internacional] Bot internacional +${rawNumber} expulso com sucesso do grupo "${grupo.nome}".`);
          } catch (removeErr: any) {
            console.error(`❌ [Anti-Internacional Error] Falha ao expulsar ${rawNumber}:`, removeErr);
            await query(
              `INSERT INTO logs (tipo_evento, grupo_id, detalhe, status) VALUES ($1, $2, $3, $4)`,
              [
                'seguranca',
                grupo.id,
                `Falha ao expulsar bot internacional (+${rawNumber}) do grupo "${grupo.nome}": ${removeErr.message}. Certifique-se de que a instância é administradora do grupo no WhatsApp.`,
                'erro',
              ]
            );
          }

          // NÃO envia mensagem de boas-vindas para o bot expulso
          continue;
        }

        // =========================================================================
        // AÇÃO 2: ENVIO DE BOAS-VINDAS PARA MEMBRO LEGÍTIMO
        // =========================================================================
        if (boasVindas) {
          // Delay de segurança anti-bloqueio se múltiplos participantes entrarem juntos
          if (i > 0) {
            const delayMs = Math.floor(Math.random() * (10000 - 4000 + 1)) + 4000;
            console.log(`⏳ [Webhook] Aguardando ${(delayMs / 1000).toFixed(1)}s antes de recepcionar o próximo participante...`);
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }

          // Substituir variáveis dinâmicas no template
          let message = boasVindas.mensagem;
          message = message.replace(/\{nome\}/gi, pushName);
          message = message.replace(/\{pushName\}/gi, pushName);
          message = message.replace(/\{name\}/gi, pushName);
          message = message.replace(/\{numero\}/gi, rawNumber);
          message = message.replace(/\{number\}/gi, rawNumber);
          message = message.replace(/\{grupo\}/gi, grupo.nome);
          message = message.replace(/\{group\}/gi, grupo.nome);

          // Disparar mensagem de boas-vindas no grupo via Evolution API
          await sendTextMessage(groupJid, message, { mentions: [participantJid] });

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

          console.log(`✅ [Webhook] Boas-vindas enviada para ${pushName} (${rawNumber}) no grupo "${grupo.nome}"`);
        }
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

    return res.status(200).json({ status: 'success', message: 'Webhook processado com sucesso' });
  } catch (error: any) {
    console.error('❌ [Webhook Error]:', error);
    
    try {
      await query(
        `INSERT INTO logs (tipo_evento, detalhe, status) VALUES ($1, $2, $3)`,
        ['boas_vindas', `Falha ao processar webhook: ${error.message}`, 'erro']
      );
    } catch (_) {}

    return res.status(500).json({ error: 'Erro interno ao processar webhook' });
  }
}

// Rotas suportadas para máxima compatibilidade com a Evolution API e webhook_by_events
router.post('/evolution', handleEvolutionWebhook);
router.post('/evolution/:event', handleEvolutionWebhook);
router.post('/whatsapp/evolution', handleEvolutionWebhook);
router.post('/whatsapp/evolution/:event', handleEvolutionWebhook);
router.post('/:event', handleEvolutionWebhook);
router.post('/', handleEvolutionWebhook);

export default router;
