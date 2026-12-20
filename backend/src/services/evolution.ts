import axios from 'axios';

const getEvolutionConfig = () => {
  const baseURL = (process.env.EVOLUTION_API_URL || 'http://204.168.132.246:8080').trim().replace(/\/$/, '');
  const apiKey = (process.env.EVOLUTION_API_KEY || '').trim();
  const instance = (process.env.EVOLUTION_INSTANCE || 'isentidos').trim();

  return {
    baseURL,
    apiKey,
    instance,
    headers: {
      'Content-Type': 'application/json',
      'apikey': apiKey,
    },
  };
};

export function isInternationalNumber(jidOrPhone: string): boolean {
  if (!jidOrPhone) return false;
  // Remove sufixos como @s.whatsapp.net, @c.us, @lid e caracteres não numéricos
  const clean = jidOrPhone.split('@')[0].replace(/\D/g, '');
  if (!clean) return false;

  // Números do Brasil iniciam com DDI 55 (55 + DDD de 2 dígitos + 8 ou 9 dígitos = 12 ou 13 dígitos)
  if (clean.startsWith('55') && clean.length >= 10 && clean.length <= 14) {
    return false; // É brasileiro (+55)
  }

  // Se não começa com 55, é número estrangeiro/internacional
  return true;
}

export class EvolutionApiError extends Error {
  code?: string;
  httpStatus?: number;
  uncertain?: boolean;

  constructor(message: string, options?: { code?: string; httpStatus?: number; uncertain?: boolean }) {
    super(message);
    this.name = 'EvolutionApiError';
    this.code = options?.code;
    this.httpStatus = options?.httpStatus;
    this.uncertain = options?.uncertain;
  }
}

export interface SendMessageOptions {
  delay?: number;
  mentions?: string[];
  mentionsEveryOne?: boolean;
}

export function buildTextMessagePayload(
  jid: string,
  text: string,
  options?: SendMessageOptions
) {
  const payload: any = {
    number: jid,
    text: text,
    delay: options?.delay ?? 1200,
    textMessage: {
      text: text,
    },
  };

  // IMPORTANTE (Evolution API v2.3.x): só incluir `mentionsEveryOne` quando true,
  // pois enviar `mentionsEveryOne: false` pode acionar menção global por bug da v2.3.7.
  if (options?.mentionsEveryOne === true) {
    payload.mentionsEveryOne = true;
  } else if (options?.mentions && options.mentions.length > 0) {
    payload.mentioned = options.mentions;
    payload.options = {
      mentions: options.mentions,
    };
  }

  return payload;
}

export function buildMediaMessagePayload(
  jid: string,
  mediaUrl: string,
  fileName: string,
  caption?: string,
  options?: Pick<SendMessageOptions, 'mentions' | 'mentionsEveryOne'>
) {
  let mediaType = 'document';
  const lowerName = fileName.toLowerCase();
  if (lowerName.endsWith('.png') || lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg') || lowerName.endsWith('.webp')) {
    mediaType = 'image';
  } else if (lowerName.endsWith('.mp4') || lowerName.endsWith('.mkv')) {
    mediaType = 'video';
  }

  const payload: any = {
    number: jid,
    media: mediaUrl,
    mediatype: mediaType,
    fileName: fileName,
    caption: caption || '',
  };

  // IMPORTANTE (Evolution API v2.3.x): só incluir `mentionsEveryOne` quando true.
  if (options?.mentionsEveryOne === true) {
    payload.mentionsEveryOne = true;
  } else if (options?.mentions && options.mentions.length > 0) {
    payload.mentioned = options.mentions;
    payload.options = {
      mentions: options.mentions,
    };
  }

  return payload;
}

export async function sendTextMessage(
  jid: string,
  text: string,
  options?: SendMessageOptions
) {
  const { baseURL, instance, headers } = getEvolutionConfig();
  const url = `${baseURL}/message/sendText/${instance}`;
  const payload = buildTextMessagePayload(jid, text, options);

  console.log(
    `🚀 [Evolution API Call] Disparando POST em ${url} | Instância: "${instance}"${options?.mentionsEveryOne ? ' | Marcar todos: SIM' : ''}`
  );

  try {
    const response = await axios.post(url, payload, { headers, timeout: 20000 });
    return response.data;
  } catch (error: any) {
    const detail = error?.response?.data?.message || error?.response?.data || error.message;
    const httpStatus = error?.response?.status;
    const code = error?.code;
    console.error(`❌ Erro ao enviar mensagem para ${jid} via Evolution API:`, detail);
    throw new EvolutionApiError(
      `Evolution API (${url}): ${typeof detail === 'object' ? JSON.stringify(detail) : detail}`,
      { code, httpStatus }
    );
  }
}

export async function removeGroupParticipant(groupJid: string, participants: string[]) {
  const { baseURL, instance, headers } = getEvolutionConfig();
  const cleanGroupJid = groupJid.includes('@g.us') ? groupJid : `${groupJid}@g.us`;
  const url = `${baseURL}/group/updateParticipant/${instance}?groupJid=${encodeURIComponent(cleanGroupJid)}`;

  const cleanNumbers = participants
    .map((p) => p.split('@')[0].replace(/\D/g, ''))
    .filter(Boolean);

  if (cleanNumbers.length === 0) {
    console.warn('⚠️ [removeGroupParticipant] Nenhum participante válido informado para remoção.');
    return;
  }

  const payload = {
    action: 'remove',
    participants: cleanNumbers,
    groupJid: cleanGroupJid,
  };

  console.log(`🛡️ [Evolution API Call] Removendo participante(s) do grupo ${cleanGroupJid}:`, cleanNumbers);

  try {
    const response = await axios.post(url, payload, { headers, timeout: 20000 });
    return response.data;
  } catch (error: any) {
    try {
      const fallbackUrl = `${baseURL}/group/updateParticipant/${instance}`;
      const fallbackResp = await axios.post(fallbackUrl, payload, { headers, timeout: 20000 });
      return fallbackResp.data;
    } catch (err2: any) {
      const detail = error?.response?.data?.message || error?.response?.data || error.message;
      console.error(`❌ Erro ao remover participante(s) do grupo ${cleanGroupJid}:`, detail);
      throw new Error(`Evolution API updateParticipant remove: ${typeof detail === 'object' ? JSON.stringify(detail) : detail}`);
    }
  }
}

export async function sendMediaMessage(
  jid: string,
  mediaUrl: string,
  fileName: string,
  caption?: string,
  options?: Pick<SendMessageOptions, 'mentions' | 'mentionsEveryOne'>
) {
  const { baseURL, instance, headers } = getEvolutionConfig();
  const url = `${baseURL}/message/sendMedia/${instance}`;
  const payload = buildMediaMessagePayload(jid, mediaUrl, fileName, caption, options);

  console.log(
    `🚀 [Evolution API Call] Disparando POST em ${url} | Instância: "${instance}"${options?.mentionsEveryOne ? ' | Marcar todos: SIM' : ''}`
  );

  try {
    const response = await axios.post(url, payload, { headers, timeout: 35000 });
    return response.data;
  } catch (error: any) {
    const detail = error?.response?.data?.message || error?.response?.data || error.message;
    console.error(`❌ Erro ao enviar mídia para ${jid} via Evolution API:`, detail);
    throw new Error(`Evolution API (${url}): ${typeof detail === 'object' ? JSON.stringify(detail) : detail}`);
  }
}

export async function fetchGroupsFromEvolution() {
  const { baseURL, instance, headers } = getEvolutionConfig();
  const url = `${baseURL}/group/fetchAllGroups/${instance}?getParticipants=false`;

  console.log(`🚀 [Evolution API Call] Disparando GET para URL: ${url} | Instância: "${instance}" | Timeout: 45000ms`);

  try {
    const response = await axios.get(url, { headers, timeout: 45000 });
    const data = response.data;

    let groupsList: any[] = [];
    if (Array.isArray(data)) {
      groupsList = data;
    } else if (data && typeof data === 'object') {
      groupsList = data.groups || data.response || data.data || Object.values(data);
    }

    if (Array.isArray(groupsList)) {
      return groupsList
        .map((g: any) => ({
          jid: g.id || g.jid || g.groupJid,
          nome: g.subject || g.name || g.groupName || 'Grupo sem nome',
        }))
        .filter((g: any) => g.jid && typeof g.jid === 'string' && g.jid.includes('@g.us'));
    }

    return [];
  } catch (error: any) {
    const status = error?.response?.status;
    const errorData = error?.response?.data;
    const msg = errorData?.message || errorData?.error || error.message || 'Timeout ou erro de rede';
    
    console.error(`❌ [Evolution API Error] GET ${url} (Status: ${status || 'N/A'}):`, msg);

    throw new Error(`Falha no fetchAllGroups [Instância: "${instance}"] ${status ? `(HTTP ${status})` : ''}: ${typeof errorData === 'object' ? JSON.stringify(errorData) : msg}`);
  }
}
