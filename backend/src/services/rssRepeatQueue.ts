import Parser from 'rss-parser';
import { query as defaultDbQuery } from '../db';
import { sendTextMessage as defaultSendTextMessage } from './evolution';

const FORTALEZA_TZ = 'America/Fortaleza';
const PG_LOCK_NAMESPACE = 847201;
const DEFAULT_REPEAT_INTERVAL_DAYS = 30;
const DEFAULT_STALE_PROCESSING_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const defaultParser = new Parser({
  headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) InstitutoSentidosBot/1.0' },
});

export interface RssIntegrationRecord {
  id: number;
  tipo: string;
  url_referencia: string;
  gotejamento_quantidade?: number | null;
  gotejamento_periodo?: string | null;
  repetir_quando_fila_acabar?: boolean | null;
  repetir_intervalo_dias?: number | null;
  ativo?: boolean | null;
}

export interface ActiveGroupRecord {
  id: number;
  nome: string;
  jid_whatsapp: string;
}

export interface ParsedRssItem {
  itemKey: string;
  guid: string | null;
  titulo: string;
  link: string;
  pubDate: Date;
  feedIndex: number;
}

export interface GroupItemHistoryRecord {
  id?: number;
  integracao_id: number;
  grupo_id: number;
  item_key: string;
  guid?: string | null;
  ultimo_link?: string;
  ultimo_titulo?: string | null;
  ultimo_status: string;
  ultimo_enviado_em?: string | Date | null;
  ultima_tentativa_em?: string | Date | null;
  total_envios?: number;
  ultimo_erro?: string | null;
  revisao_pendente?: boolean | null;
}

export interface RssRepeatDependencies {
  query: (text: string, params?: any[]) => Promise<{ rows: any[]; rowCount: number | null }>;
  parseFeedUrl: (url: string) => Promise<{ items?: any[] }>;
  sendTextMessage: (jid: string, text: string) => Promise<any>;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  usePgAdvisoryLock: boolean;
  staleProcessingMs: number;
}

export interface SyncRssResult {
  ok: boolean;
  error?: string;
  itensAdicionados: number;
  novosAdicionados: number;
  repeticoesAdicionadas: number;
  itensRemovidos: number;
  itensAtivosNoFeed: number;
}

export interface ProcessDripResult {
  processed: number;
  sentGroups: number;
  failedGroups: number;
  uncertainGroups: number;
  skippedByPeriod?: boolean;
  skippedByQuota?: boolean;
  skippedByLock?: boolean;
  rssSyncOk?: boolean;
}

const inProcessLocks = new Set<number>();

export function createDefaultDependencies(overrides?: Partial<RssRepeatDependencies>): RssRepeatDependencies {
  return {
    query: defaultDbQuery,
    parseFeedUrl: (url: string) => defaultParser.parseURL(url),
    sendTextMessage: defaultSendTextMessage,
    now: () => new Date(),
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
    usePgAdvisoryLock: true,
    staleProcessingMs: DEFAULT_STALE_PROCESSING_MS,
    ...overrides,
  };
}

/**
 * Resolve a URL do feed RSS de blog preservando query strings existentes.
 */
export function resolveBlogFeedUrl(urlReferencia: string): string {
  const trimmed = (urlReferencia || '').trim();
  if (!trimmed) return trimmed;

  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.toLowerCase();
    if (pathname.endsWith('/feed') || pathname.endsWith('/rss') || pathname.endsWith('.xml')) {
      return trimmed;
    }
    parsed.pathname = `${parsed.pathname.replace(/\/$/, '')}/feed`;
    return parsed.toString();
  } catch {
    if (!trimmed.endsWith('/feed') && !trimmed.endsWith('/rss') && !trimmed.endsWith('.xml')) {
      return `${trimmed.replace(/\/$/, '')}/feed`;
    }
    return trimmed;
  }
}

function extractStringField(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object' && '_' in value && typeof (value as any)._ === 'string') {
    return (value as any)._.trim();
  }
  return '';
}

/**
 * Extrai itens do feed RSS preservando o <link> original do XML (incluindo `acc` e demais parâmetros)
 * e usando <guid> como chave principal, com fallback para <link> quando <guid> estiver ausente.
 */
export function extractFeedItems(rawItems: any[] | undefined | null, fallbackNow: Date): ParsedRssItem[] {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return [];

  const seenKeys = new Set<string>();
  const items: ParsedRssItem[] = [];

  for (let idx = 0; idx < rawItems.length; idx++) {
    const raw = rawItems[idx];
    if (!raw || typeof raw !== 'object') continue;

    // Preserva exatamente o <link> original vindo do XML (sem remover query params como acc)
    const link = extractStringField(raw.link);
    if (!link) continue;

    const guidStr = extractStringField(raw.guid) || extractStringField(raw.id);
    const guid = guidStr || null;
    const itemKey = guid || link;

    if (seenKeys.has(itemKey)) continue;
    seenKeys.add(itemKey);

    const titulo =
      extractStringField(raw.title) ||
      extractStringField(raw.contentSnippet) ||
      'Publicação sem título';

    const rawPubDate = raw.isoDate || raw.pubDate;
    let pubDate = rawPubDate ? new Date(rawPubDate) : new Date(fallbackNow.getTime());
    if (isNaN(pubDate.getTime())) {
      pubDate = new Date(fallbackNow.getTime());
    }

    items.push({
      itemKey,
      guid,
      titulo,
      link,
      pubDate,
      feedIndex: idx,
    });
  }

  return items;
}

/**
 * Prepara o texto de divulgação no padrão da fila de gotejamento,
 * garantindo que o link original (com `acc` e outros parâmetros) chegue intacto.
 */
export function formatRssDripMessage(titulo: string, link: string): string {
  return `📰 *Conteúdo em Destaque no Blog!*\n\n*${titulo}*\n\n👉 Leia na íntegra: ${link}`;
}

/**
 * Obtém componentes de data em America/Fortaleza.
 */
export function getFortalezaDateInfo(date: Date): { dateStr: string; dayOfWeek: number; isMonday: boolean } {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: FORTALEZA_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  });
  const parts = formatter.formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }

  const dayOfWeekMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const dayOfWeek = dayOfWeekMap[map.weekday] ?? 0;
  const dateStr = `${map.year}-${map.month}-${map.day}`;

  return {
    dateStr,
    dayOfWeek,
    isMonday: dayOfWeek === 1,
  };
}

/**
 * Calcula o início do período atual ('dia' ou 'semana') no fuso America/Fortaleza (UTC-3).
 */
export function getFortalezaPeriodStart(now: Date, periodo: string): Date {
  const { dateStr, dayOfWeek } = getFortalezaDateInfo(now);
  const todayMidnight = new Date(`${dateStr}T00:00:00-03:00`);

  if (periodo === 'semana') {
    const daysSinceMonday = (dayOfWeek + 6) % 7;
    return new Date(todayMidnight.getTime() - daysSinceMonday * DAY_MS);
  }

  return todayMidnight;
}

/**
 * Classifica um erro de envio em falha definitiva ('erro') ou resultado incerto ('incerto').
 * Um resultado incerto fica para revisão manual, sem reenvio automático.
 */
export function classifyDeliveryError(err: any): { outcome: 'erro' | 'incerto'; message: string } {
  const message =
    (typeof err === 'string' ? err : err?.message) || 'Erro desconhecido ao enviar mensagem';

  if (err?.uncertain === true) {
    return { outcome: 'incerto', message };
  }
  if (err?.uncertain === false) {
    return { outcome: 'erro', message };
  }

  const code = String(err?.code || '').toUpperCase();
  const httpStatus = Number(err?.httpStatus ?? err?.response?.status ?? 0);

  // Erros definitivos antes da entrega
  if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code)) {
    return { outcome: 'erro', message };
  }
  if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408) {
    return { outcome: 'erro', message };
  }

  // Resultados incertos: timeout, queda de conexão após envio, gateway timeout/unavailable
  if (
    httpStatus === 408 ||
    httpStatus === 502 ||
    httpStatus === 503 ||
    httpStatus === 504 ||
    ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ERR_SOCKET_CLOSED', 'ABORT_ERR', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code) ||
    /timeout|timed out|socket hang up|econnreset|econnaborted|etimedout|incerto|uncertain|network error|aborted/i.test(message)
  ) {
    return { outcome: 'incerto', message };
  }

  return { outcome: 'erro', message };
}

export function isUncertainProviderResponse(response: any): boolean {
  if (!response || typeof response !== 'object') return false;
  if (response.uncertain === true) return true;
  const status = String(response.status || '').toLowerCase();
  return status === 'uncertain' || status === 'incerto';
}

export type GroupEligibility =
  | { eligible: true; kind: 'never_sent' }
  | { eligible: true; kind: 'repeat'; lastSentAt: Date }
  | { eligible: false; reason: 'review_pending' | 'cooldown' };

/**
 * Avalia se um item pode ser enviado para um determinado grupo neste instante.
 */
export function evaluateGroupEligibility(
  historyRow: GroupItemHistoryRecord | undefined,
  now: Date,
  intervalDays: number
): GroupEligibility {
  if (!historyRow) {
    return { eligible: true, kind: 'never_sent' };
  }

  if (
    historyRow.revisao_pendente === true ||
    historyRow.ultimo_status === 'incerto' ||
    historyRow.ultimo_status === 'enviando'
  ) {
    return { eligible: false, reason: 'review_pending' };
  }

  if (!historyRow.ultimo_enviado_em) {
    return { eligible: true, kind: 'never_sent' };
  }

  const lastSentAt = new Date(historyRow.ultimo_enviado_em);
  if (isNaN(lastSentAt.getTime())) {
    return { eligible: true, kind: 'never_sent' };
  }

  const minIntervalMs = Math.max(1, Math.floor(intervalDays || DEFAULT_REPEAT_INTERVAL_DAYS)) * DAY_MS;
  if (now.getTime() - lastSentAt.getTime() >= minIntervalMs) {
    return { eligible: true, kind: 'repeat', lastSentAt };
  }

  return { eligible: false, reason: 'cooldown' };
}

async function withIntegrationLock<T>(
  integracaoId: number,
  deps: RssRepeatDependencies,
  fn: () => Promise<T>
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  if (inProcessLocks.has(integracaoId)) {
    return { acquired: false };
  }
  inProcessLocks.add(integracaoId);

  let pgLocked = false;
  try {
    if (deps.usePgAdvisoryLock) {
      try {
        const lockRes = await deps.query('SELECT pg_try_advisory_lock($1, $2) AS locked', [
          PG_LOCK_NAMESPACE,
          integracaoId,
        ]);
        pgLocked = Boolean(lockRes.rows[0]?.locked);
        if (!pgLocked) {
          return { acquired: false };
        }
      } catch {
        // Fallback gracioso caso o driver/ambiente não suporte advisory lock
        pgLocked = false;
      }
    }

    const value = await fn();
    return { acquired: true, value };
  } finally {
    if (pgLocked) {
      try {
        await deps.query('SELECT pg_advisory_unlock($1, $2)', [PG_LOCK_NAMESPACE, integracaoId]);
      } catch {
        // Ignorar erro de unlock no encerramento
      }
    }
    inProcessLocks.delete(integracaoId);
  }
}

async function getActiveGroups(integracaoId: number, deps: RssRepeatDependencies): Promise<ActiveGroupRecord[]> {
  const res = await deps.query(
    `SELECT g.id, g.nome, g.jid_whatsapp
     FROM integracao_grupos ig
     JOIN grupos g ON ig.grupo_id = g.id
     WHERE ig.integracao_id = $1 AND g.ativo = true
     ORDER BY g.id ASC`,
    [integracaoId]
  );
  return res.rows;
}

async function loadHistoryMap(
  integracaoId: number,
  groupIds: number[],
  deps: RssRepeatDependencies
): Promise<Map<string, GroupItemHistoryRecord>> {
  const map = new Map<string, GroupItemHistoryRecord>();
  if (groupIds.length === 0) return map;

  const res = await deps.query(
    `SELECT * FROM integracao_item_grupo_historico
     WHERE integracao_id = $1 AND grupo_id = ANY($2::int[])`,
    [integracaoId, groupIds]
  );

  for (const row of res.rows) {
    map.set(`${row.grupo_id}::${row.item_key}`, row);
  }
  return map;
}

/**
 * Recupera execuções interrompidas (ex: reinício no meio de um envio).
 * Entregas presas em 'enviando' viram 'incerto' (para revisão manual, sem reenvio automático).
 */
export async function recoverStaleProcessingItems(
  integracaoId: number,
  depsOverrides?: Partial<RssRepeatDependencies>,
  options?: { forceAll?: boolean }
): Promise<number> {
  const deps = createDefaultDependencies(depsOverrides);
  const now = deps.now();
  const cutoff = new Date(now.getTime() - deps.staleProcessingMs);
  const forceAll = Boolean(options?.forceAll);

  const staleQueueRes = forceAll
    ? await deps.query(
        `SELECT * FROM fila_conteudo
         WHERE integracao_id = $1 AND status = 'processando'`,
        [integracaoId]
      )
    : await deps.query(
        `SELECT * FROM fila_conteudo
         WHERE integracao_id = $1 AND status = 'processando'
           AND (iniciado_em IS NULL OR iniciado_em <= $2)`,
        [integracaoId, cutoff.toISOString()]
      );

  const recoveryMsg = 'Envio interrompido antes da confirmação (reinício ou timeout); revisão manual necessária.';
  let recoveredCount = 0;

  for (const queueItem of staleQueueRes.rows) {
    // Marcar entregas presas em 'enviando' como 'incerto'
    const stuckDeliveriesRes = await deps.query(
      `UPDATE fila_conteudo_entregas
       SET status = 'incerto', erro_mensagem = $1, concluido_em = $2
       WHERE fila_conteudo_id = $3 AND status = 'enviando'
       RETURNING *`,
      [recoveryMsg, now.toISOString(), queueItem.id]
    );

    for (const del of stuckDeliveriesRes.rows) {
      await deps.query(
        `UPDATE integracao_item_grupo_historico
         SET ultimo_status = 'incerto',
             ultimo_erro = $1,
             revisao_pendente = true,
             atualizado_em = $2
         WHERE integracao_id = $3 AND grupo_id = $4 AND item_key = $5`,
        [recoveryMsg, now.toISOString(), integracaoId, del.grupo_id, del.item_key]
      );

      await deps.query(
        `INSERT INTO logs (tipo_evento, grupo_id, detalhe, status) VALUES ($1, $2, $3, $4)`,
        [
          'gotejamento',
          del.grupo_id,
          `[REVISÃO NECESSÁRIA - RESULTADO INCERTO] Item #${queueItem.id} ("${queueItem.titulo}") interrompido antes da confirmação; sem reenvio automático.`,
          'revisao',
        ]
      );
    }

    // Recalcular status final do item da fila com base nas entregas registradas
    const allDeliveriesRes = await deps.query(
      `SELECT status FROM fila_conteudo_entregas WHERE fila_conteudo_id = $1`,
      [queueItem.id]
    );

    const statuses = allDeliveriesRes.rows.map((r: any) => r.status);
    let finalStatus = 'pendente';
    let motivo: string | null = null;

    if (statuses.length === 0) {
      // Nenhum envio havia sequer sido iniciado para nenhum grupo -> seguro devolver para pendente
      finalStatus = 'pendente';
      motivo = null;
    } else if (statuses.includes('incerto')) {
      finalStatus = 'revisao';
      motivo = 'Envio interrompido com resultado incerto; aguardando revisão manual.';
    } else if (statuses.every((s: string) => s === 'enviado')) {
      finalStatus = 'enviado';
      motivo = 'Recuperado após reinício: todas as entregas registradas foram confirmadas.';
    } else if (statuses.includes('enviado')) {
      finalStatus = 'parcial';
      motivo = 'Recuperado após reinício com envio parcial.';
    } else {
      finalStatus = 'erro';
      motivo = 'Recuperado após reinício com erro nas entregas.';
    }

    await deps.query(
      `UPDATE fila_conteudo
       SET status = $1,
           processado_em = CASE WHEN $1 = 'pendente' THEN NULL ELSE $2::timestamptz END,
           iniciado_em = CASE WHEN $1 = 'pendente' THEN NULL ELSE iniciado_em END,
           motivo_status = $3
       WHERE id = $4`,
      [finalStatus, now.toISOString(), motivo, queueItem.id]
    );

    recoveredCount++;
  }

  // Garantir que nenhum histórico fique preso em 'enviando'
  if (forceAll) {
    await deps.query(
      `UPDATE integracao_item_grupo_historico
       SET ultimo_status = 'incerto',
           ultimo_erro = $1,
           revisao_pendente = true,
           atualizado_em = $2
       WHERE integracao_id = $3 AND ultimo_status = 'enviando'`,
      [recoveryMsg, now.toISOString(), integracaoId]
    );
  } else {
    await deps.query(
      `UPDATE integracao_item_grupo_historico
       SET ultimo_status = 'incerto',
           ultimo_erro = $1,
           revisao_pendente = true,
           atualizado_em = $2
       WHERE integracao_id = $3 AND ultimo_status = 'enviando'
         AND ultima_tentativa_em <= $4`,
      [recoveryMsg, now.toISOString(), integracaoId, cutoff.toISOString()]
    );
  }

  return recoveredCount;
}

/**
 * Recupera envios interrompidos para todas as integrações com repetição RSS na inicialização.
 */
export async function recoverAllStaleRssDrips(depsOverrides?: Partial<RssRepeatDependencies>): Promise<number> {
  const deps = createDefaultDependencies(depsOverrides);
  const res = await deps.query(
    `SELECT id FROM integracoes WHERE tipo = 'blog' AND repetir_quando_fila_acabar = true`
  );
  let total = 0;
  for (const row of res.rows) {
    total += await recoverStaleProcessingItems(row.id, deps, { forceAll: true });
  }
  return total;
}

async function syncRssQueueUnlocked(
  integ: RssIntegrationRecord,
  deps: RssRepeatDependencies
): Promise<SyncRssResult> {
  const now = deps.now();
  const intervalDays = Math.max(1, Number(integ.repetir_intervalo_dias) || DEFAULT_REPEAT_INTERVAL_DAYS);
  const groups = await getActiveGroups(integ.id, deps);

  if (groups.length === 0) {
    return {
      ok: true,
      itensAdicionados: 0,
      novosAdicionados: 0,
      repeticoesAdicionadas: 0,
      itensRemovidos: 0,
      itensAtivosNoFeed: 0,
    };
  }

  const feedUrl = resolveBlogFeedUrl(integ.url_referencia);
  let feed: { items?: any[] };

  try {
    feed = await deps.parseFeedUrl(feedUrl);
  } catch (err: any) {
    const errMsg = err?.message || 'Falha desconhecida ao consultar feed RSS';
    await deps.query(
      `INSERT INTO logs (tipo_evento, grupo_id, detalhe, status) VALUES ($1, $2, $3, $4)`,
      [
        'blog',
        null,
        `Falha ao consultar RSS da integração #${integ.id} (${feedUrl}): ${errMsg}. Aguardando próxima consulta antes de repor a fila.`,
        'erro',
      ]
    );
    return {
      ok: false,
      error: errMsg,
      itensAdicionados: 0,
      novosAdicionados: 0,
      repeticoesAdicionadas: 0,
      itensRemovidos: 0,
      itensAtivosNoFeed: 0,
    };
  }

  const feedItems = extractFeedItems(feed?.items, now);
  const feedItemsByKey = new Map<string, ParsedRssItem>();
  for (const item of feedItems) {
    feedItemsByKey.set(item.itemKey, item);
  }

  // 1. Verificar itens atualmente pendentes/processando na fila
  const activeQueueRes = await deps.query(
    `SELECT id, item_key, link, titulo, guid, status
     FROM fila_conteudo
     WHERE integracao_id = $1 AND status IN ('pendente', 'processando')`,
    [integ.id]
  );

  const activeQueueKeys = new Set<string>();
  let itensRemovidos = 0;

  for (const qRow of activeQueueRes.rows) {
    const key = qRow.item_key || qRow.link;
    const liveItem = feedItemsByKey.get(key);

    if (qRow.status === 'pendente' && !liveItem) {
      // Link pausado ou retirado do feed sai da rotação imediatamente
      await deps.query(
        `UPDATE fila_conteudo
         SET status = 'cancelado',
             motivo_status = 'Link pausado ou retirado do feed RSS'
         WHERE id = $1 AND status = 'pendente'`,
        [qRow.id]
      );
      itensRemovidos++;
      continue;
    }

    activeQueueKeys.add(key);

    // Atualizar título/link caso o XML tenha atualizado parâmetros (ex: acc) ou título
    if (qRow.status === 'pendente' && liveItem) {
      if (qRow.link !== liveItem.link || qRow.titulo !== liveItem.titulo || qRow.item_key !== liveItem.itemKey) {
        await deps.query(
          `UPDATE fila_conteudo
           SET titulo = $1, link = $2, item_key = $3, guid = $4
           WHERE id = $5 AND status = 'pendente'`,
          [liveItem.titulo, liveItem.link, liveItem.itemKey, liveItem.guid, qRow.id]
        );
      }
    }
  }

  // 2. Carregar histórico por grupo para classificar novos vs elegíveis para repetição
  const groupIds = groups.map((g) => g.id);
  const historyMap = await loadHistoryMap(integ.id, groupIds, deps);

  interface EnqueueCandidate {
    item: ParsedRssItem;
    prioridade: number;
    ehRepeticao: boolean;
    referenciaOrdenacao: Date;
  }

  const brandNewCandidates: EnqueueCandidate[] = [];
  const refillCandidates: EnqueueCandidate[] = [];

  for (const item of feedItems) {
    if (activeQueueKeys.has(item.itemKey)) {
      continue;
    }

    let neverSentEligibleCount = 0;
    let repeatEligibleCount = 0;
    let hasAnyGroupPriorSentOrReview = false;
    let oldestRepeatSentAt: Date | null = null;

    for (const g of groups) {
      const h = historyMap.get(`${g.id}::${item.itemKey}`);
      if (h && (h.ultimo_enviado_em || h.revisao_pendente || h.ultimo_status === 'incerto' || h.ultimo_status === 'enviando')) {
        hasAnyGroupPriorSentOrReview = true;
      }

      const eligibility = evaluateGroupEligibility(h, now, intervalDays);
      if (eligibility.eligible) {
        if (eligibility.kind === 'never_sent') {
          neverSentEligibleCount++;
        } else {
          repeatEligibleCount++;
          if (!oldestRepeatSentAt || eligibility.lastSentAt.getTime() < oldestRepeatSentAt.getTime()) {
            oldestRepeatSentAt = eligibility.lastSentAt;
          }
        }
      }
    }

    if (neverSentEligibleCount > 0 && !hasAnyGroupPriorSentOrReview) {
      // Link nunca divulgado em nenhum grupo ativo: prioridade máxima, enfileirado sempre
      brandNewCandidates.push({
        item,
        prioridade: 1,
        ehRepeticao: false,
        referenciaOrdenacao: item.pubDate,
      });
    } else if (neverSentEligibleCount > 0) {
      // Já enviado/revisado em algum grupo, mas ainda não entregue em outro grupo ativo (ex: falha anterior ou novo grupo)
      refillCandidates.push({
        item,
        prioridade: 2,
        ehRepeticao: false,
        referenciaOrdenacao: item.pubDate,
      });
    } else if (repeatEligibleCount > 0) {
      // Todos os grupos elegíveis já cumpriram o intervalo mínimo de repetição
      refillCandidates.push({
        item,
        prioridade: 3,
        ehRepeticao: true,
        referenciaOrdenacao: oldestRepeatSentAt || item.pubDate,
      });
    }
  }

  // Ordenar novos: mais antigos primeiro (preservando ordem do feed em empate)
  brandNewCandidates.sort(
    (a, b) =>
      a.referenciaOrdenacao.getTime() - b.referenciaOrdenacao.getTime() ||
      a.item.feedIndex - b.item.feedIndex
  );

  let novosAdicionados = 0;
  for (const cand of brandNewCandidates) {
    const ins = await deps.query(
      `INSERT INTO fila_conteudo (
         integracao_id, titulo, link, item_key, guid, data_publicacao_original,
         eh_repeticao, prioridade, referencia_ordenacao, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pendente')
       ON CONFLICT (integracao_id, item_key)
       WHERE item_key IS NOT NULL AND status IN ('pendente', 'processando')
       DO NOTHING
       RETURNING id`,
      [
        integ.id,
        cand.item.titulo,
        cand.item.link,
        cand.item.itemKey,
        cand.item.guid,
        cand.item.pubDate.toISOString(),
        cand.ehRepeticao,
        cand.prioridade,
        cand.referenciaOrdenacao.toISOString(),
      ]
    );
    if ((ins.rowCount ?? 0) > 0) {
      novosAdicionados++;
      activeQueueKeys.add(cand.item.itemKey);
    }
  }

  // 3. Verificar se a fila de pendentes acabou; se sim, repor apenas links ativos elegíveis
  const pendingCountRes = await deps.query(
    `SELECT COUNT(*)::int AS total FROM fila_conteudo WHERE integracao_id = $1 AND status = 'pendente'`,
    [integ.id]
  );
  const pendingCount = Number(pendingCountRes.rows[0]?.total || 0);

  let repeticoesAdicionadas = 0;
  if (pendingCount === 0 && refillCandidates.length > 0) {
    refillCandidates.sort(
      (a, b) =>
        a.prioridade - b.prioridade ||
        a.referenciaOrdenacao.getTime() - b.referenciaOrdenacao.getTime() ||
        a.item.feedIndex - b.item.feedIndex
    );

    for (const cand of refillCandidates) {
      const ins = await deps.query(
        `INSERT INTO fila_conteudo (
           integracao_id, titulo, link, item_key, guid, data_publicacao_original,
           eh_repeticao, prioridade, referencia_ordenacao, status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pendente')
         ON CONFLICT (integracao_id, item_key)
         WHERE item_key IS NOT NULL AND status IN ('pendente', 'processando')
         DO NOTHING
         RETURNING id`,
        [
          integ.id,
          cand.item.titulo,
          cand.item.link,
          cand.item.itemKey,
          cand.item.guid,
          cand.item.pubDate.toISOString(),
          cand.ehRepeticao,
          cand.prioridade,
          cand.referenciaOrdenacao.toISOString(),
        ]
      );
      if ((ins.rowCount ?? 0) > 0) {
        repeticoesAdicionadas++;
      }
    }

    if (repeticoesAdicionadas > 0) {
      await deps.query(
        `INSERT INTO logs (tipo_evento, grupo_id, detalhe, status) VALUES ($1, $2, $3, $4)`,
        [
          'gotejamento',
          null,
          `Fila da integração #${integ.id} encerrada: ${repeticoesAdicionadas} link(s) ativo(s) elegível(is) recolocado(s) na fila de gotejamento.`,
          'sucesso',
        ]
      );
    }
  }

  if (feedItems.length > 0) {
    await deps.query(`UPDATE integracoes SET ultimo_id_verificado = $1 WHERE id = $2`, [
      feedItems[0].itemKey,
      integ.id,
    ]);
  }

  return {
    ok: true,
    itensAdicionados: novosAdicionados + repeticoesAdicionadas,
    novosAdicionados,
    repeticoesAdicionadas,
    itensRemovidos,
    itensAtivosNoFeed: feedItems.length,
  };
}

/**
 * Sincroniza a fila de gotejamento de uma integração RSS com repetição ativada.
 * Protegida por trava por integração contra execuções simultâneas.
 */
export async function syncRssQueueForIntegration(
  integ: RssIntegrationRecord,
  depsOverrides?: Partial<RssRepeatDependencies>
): Promise<SyncRssResult> {
  const deps = createDefaultDependencies(depsOverrides);

  const lockResult = await withIntegrationLock(integ.id, deps, () =>
    syncRssQueueUnlocked(integ, deps)
  );

  if (!lockResult.acquired) {
    return {
      ok: true,
      itensAdicionados: 0,
      novosAdicionados: 0,
      repeticoesAdicionadas: 0,
      itensRemovidos: 0,
      itensAtivosNoFeed: 0,
    };
  }

  return lockResult.value;
}

/**
 * Processa o gotejamento (drip) para uma integração RSS com "Repetir quando a fila acabar" ativado.
 * - Respeita período ('dia' ou 'semana') e limite de quantidade por período (ex: 1 item/dia).
 * - Sincroniza o RSS antes de disparar (cancela pausados, prioriza novos, repõe elegíveis se fila vazia).
 * - Registra entrega e histórico separadamente por grupo (sucesso, erro definitivo ou incerto/revisão).
 * - Protegido contra duplicatas em consultas repetidas, reinícios e execuções simultâneas.
 */
export async function processRssDripForIntegration(
  integ: RssIntegrationRecord,
  depsOverrides?: Partial<RssRepeatDependencies>
): Promise<ProcessDripResult> {
  const deps = createDefaultDependencies(depsOverrides);
  const now = deps.now();
  const periodo = integ.gotejamento_periodo || 'dia';
  const quantidade = Math.max(1, Number(integ.gotejamento_quantidade) || 1);
  const intervalDays = Math.max(1, Number(integ.repetir_intervalo_dias) || DEFAULT_REPEAT_INTERVAL_DAYS);

  const dateInfo = getFortalezaDateInfo(now);
  if (periodo === 'semana' && !dateInfo.isMonday) {
    return {
      processed: 0,
      sentGroups: 0,
      failedGroups: 0,
      uncertainGroups: 0,
      skippedByPeriod: true,
    };
  }

  const lockResult = await withIntegrationLock(integ.id, deps, async (): Promise<ProcessDripResult> => {
    // 1. Recuperar eventuais itens presos em 'processando'/'enviando'
    await recoverStaleProcessingItems(integ.id, deps);

    // 2. Verificar grupos ativos
    const groups = await getActiveGroups(integ.id, deps);
    if (groups.length === 0) {
      return { processed: 0, sentGroups: 0, failedGroups: 0, uncertainGroups: 0 };
    }

    // 3. Verificar cota já consumida no período atual (ex: 1 item por dia em America/Fortaleza)
    const periodStart = getFortalezaPeriodStart(now, periodo);
    const quotaRes = await deps.query(
      `SELECT COUNT(*)::int AS total
       FROM fila_conteudo
       WHERE integracao_id = $1
         AND status IN ('processando', 'enviado', 'parcial', 'revisao', 'erro')
         AND COALESCE(processado_em, iniciado_em) >= $2`,
      [integ.id, periodStart.toISOString()]
    );
    const alreadyDispatched = Number(quotaRes.rows[0]?.total || 0);
    const remainingQuota = Math.max(0, quantidade - alreadyDispatched);

    if (remainingQuota <= 0) {
      return {
        processed: 0,
        sentGroups: 0,
        failedGroups: 0,
        uncertainGroups: 0,
        skippedByQuota: true,
      };
    }

    // 4. Consultar RSS para sincronizar ativos/pausados, priorizar novos e repor fila se estiver vazia
    const syncRes = await syncRssQueueUnlocked(integ, deps);

    let processed = 0;
    let sentGroups = 0;
    let failedGroups = 0;
    let uncertainGroups = 0;
    let refilledAfterDrain = false;

    const groupIds = groups.map((g) => g.id);

    while (processed < remainingQuota) {
      // Selecionar próximo item pendente respeitando prioridade (novos antes de repetições)
      let nextRes = await deps.query(
        `SELECT * FROM fila_conteudo
         WHERE integracao_id = $1 AND status = 'pendente'
         ORDER BY prioridade ASC, COALESCE(referencia_ordenacao, data_publicacao_original, criado_em) ASC, id ASC
         LIMIT 1`,
        [integ.id]
      );

      // Se a fila acabou durante um ciclo com cota > 1 e o RSS respondeu bem, tenta repor repetições elegíveis
      if (nextRes.rows.length === 0 && syncRes.ok && !refilledAfterDrain) {
        refilledAfterDrain = true;
        await syncRssQueueUnlocked(integ, deps);
        nextRes = await deps.query(
          `SELECT * FROM fila_conteudo
           WHERE integracao_id = $1 AND status = 'pendente'
           ORDER BY prioridade ASC, COALESCE(referencia_ordenacao, data_publicacao_original, criado_em) ASC, id ASC
           LIMIT 1`,
          [integ.id]
        );
      }

      if (nextRes.rows.length === 0) {
        break;
      }

      const candidateItem = nextRes.rows[0];

      // Reserva atômica no banco ('pendente' -> 'processando')
      const claimRes = await deps.query(
        `UPDATE fila_conteudo
         SET status = 'processando', iniciado_em = $2
         WHERE id = $1 AND status = 'pendente'
         RETURNING *`,
        [candidateItem.id, now.toISOString()]
      );

      if ((claimRes.rowCount ?? 0) === 0) {
        continue;
      }

      const item = claimRes.rows[0];
      const itemKey = item.item_key || item.link;

      // Avaliar elegibilidade atual de cada grupo ativo (respeitando histórico, intervalo e bloqueio por revisão)
      const historyMap = await loadHistoryMap(integ.id, groupIds, deps);
      const eligibleGroups = groups.filter((g) => {
        const h = historyMap.get(`${g.id}::${itemKey}`);
        return evaluateGroupEligibility(h, deps.now(), intervalDays).eligible;
      });

      if (eligibleGroups.length === 0) {
        await deps.query(
          `UPDATE fila_conteudo
           SET status = 'cancelado',
               iniciado_em = NULL,
               motivo_status = 'Nenhum grupo elegível (intervalo mínimo ou revisão pendente)'
           WHERE id = $1`,
          [item.id]
        );
        continue;
      }

      const messageText = formatRssDripMessage(item.titulo, item.link);

      let itemSent = 0;
      let itemErrors = 0;
      let itemUncertain = 0;

      for (let gIdx = 0; gIdx < eligibleGroups.length; gIdx++) {
        const g = eligibleGroups[gIdx];
        const attemptTime = deps.now();

        // Trava por (fila_conteudo_id, grupo_id): garante que nunca duplica entrega do mesmo item no mesmo grupo
        const insertDelRes = await deps.query(
          `INSERT INTO fila_conteudo_entregas (
             fila_conteudo_id, integracao_id, grupo_id, item_key, link, status, tentado_em
           )
           VALUES ($1, $2, $3, $4, $5, 'enviando', $6)
           ON CONFLICT (fila_conteudo_id, grupo_id) DO NOTHING
           RETURNING id`,
          [item.id, integ.id, g.id, itemKey, item.link, attemptTime.toISOString()]
        );

        if ((insertDelRes.rowCount ?? 0) === 0) {
          continue;
        }

        // Persistir estado 'enviando' no histórico ANTES da chamada externa (proteção contra queda/reinício)
        await deps.query(
          `INSERT INTO integracao_item_grupo_historico (
             integracao_id, grupo_id, item_key, guid, ultimo_link, ultimo_titulo,
             ultimo_status, ultima_tentativa_em, total_envios, revisao_pendente, atualizado_em
           )
           VALUES ($1, $2, $3, $4, $5, $6, 'enviando', $7, 0, false, $7)
           ON CONFLICT (integracao_id, grupo_id, item_key) DO UPDATE SET
             guid = COALESCE(EXCLUDED.guid, integracao_item_grupo_historico.guid),
             ultimo_link = EXCLUDED.ultimo_link,
             ultimo_titulo = EXCLUDED.ultimo_titulo,
             ultimo_status = 'enviando',
             ultima_tentativa_em = EXCLUDED.ultima_tentativa_em,
             atualizado_em = EXCLUDED.atualizado_em`,
          [integ.id, g.id, itemKey, item.guid || null, item.link, item.titulo, attemptTime.toISOString()]
        );

        try {
          const response = await deps.sendTextMessage(g.jid_whatsapp, messageText);
          const doneTime = deps.now();

          if (isUncertainProviderResponse(response)) {
            const uncertainMsg = 'Provedor retornou resposta incerta; revisão manual necessária.';
            await deps.query(
              `UPDATE fila_conteudo_entregas
               SET status = 'incerto', erro_mensagem = $1, concluido_em = $2
               WHERE fila_conteudo_id = $3 AND grupo_id = $4`,
              [uncertainMsg, doneTime.toISOString(), item.id, g.id]
            );
            await deps.query(
              `UPDATE integracao_item_grupo_historico
               SET ultimo_status = 'incerto',
                   ultimo_erro = $1,
                   revisao_pendente = true,
                   atualizado_em = $2
               WHERE integracao_id = $3 AND grupo_id = $4 AND item_key = $5`,
              [uncertainMsg, doneTime.toISOString(), integ.id, g.id, itemKey]
            );
            await deps.query(
              `INSERT INTO logs (tipo_evento, grupo_id, detalhe, status) VALUES ($1, $2, $3, $4)`,
              [
                'gotejamento',
                g.id,
                `[REVISÃO NECESSÁRIA - RESULTADO INCERTO] Gotejamento de "${item.titulo}" para o grupo "${g.nome}": ${uncertainMsg}`,
                'revisao',
              ]
            );
            itemUncertain++;
            uncertainGroups++;
          } else {
            const providerMessageId =
              response?.key?.id || response?.messageId || response?.id || null;

            await deps.query(
              `UPDATE fila_conteudo_entregas
               SET status = 'enviado',
                   erro_mensagem = NULL,
                   provider_message_id = $1,
                   concluido_em = $2
               WHERE fila_conteudo_id = $3 AND grupo_id = $4`,
              [providerMessageId ? String(providerMessageId) : null, doneTime.toISOString(), item.id, g.id]
            );
            await deps.query(
              `UPDATE integracao_item_grupo_historico
               SET ultimo_status = 'enviado',
                   ultimo_enviado_em = $1,
                   total_envios = total_envios + 1,
                   ultimo_erro = NULL,
                   revisao_pendente = false,
                   atualizado_em = $1
               WHERE integracao_id = $2 AND grupo_id = $3 AND item_key = $4`,
              [doneTime.toISOString(), integ.id, g.id, itemKey]
            );
            await deps.query(
              `INSERT INTO logs (tipo_evento, grupo_id, detalhe, status) VALUES ($1, $2, $3, $4)`,
              [
                'gotejamento',
                g.id,
                `Gotejamento enviado com sucesso para o grupo "${g.nome}": "${item.titulo}" (${item.link})`,
                'sucesso',
              ]
            );
            itemSent++;
            sentGroups++;
          }
        } catch (groupErr: any) {
          const doneTime = deps.now();
          const { outcome, message } = classifyDeliveryError(groupErr);

          if (outcome === 'incerto') {
            await deps.query(
              `UPDATE fila_conteudo_entregas
               SET status = 'incerto', erro_mensagem = $1, concluido_em = $2
               WHERE fila_conteudo_id = $3 AND grupo_id = $4`,
              [message, doneTime.toISOString(), item.id, g.id]
            );
            await deps.query(
              `UPDATE integracao_item_grupo_historico
               SET ultimo_status = 'incerto',
                   ultimo_erro = $1,
                   revisao_pendente = true,
                   atualizado_em = $2
               WHERE integracao_id = $3 AND grupo_id = $4 AND item_key = $5`,
              [message, doneTime.toISOString(), integ.id, g.id, itemKey]
            );
            await deps.query(
              `INSERT INTO logs (tipo_evento, grupo_id, detalhe, status) VALUES ($1, $2, $3, $4)`,
              [
                'gotejamento',
                g.id,
                `[REVISÃO NECESSÁRIA - RESULTADO INCERTO] Falha incerta no gotejamento de "${item.titulo}" para o grupo "${g.nome}": ${message}. Sem reenvio automático.`,
                'revisao',
              ]
            );
            itemUncertain++;
            uncertainGroups++;
          } else {
            await deps.query(
              `UPDATE fila_conteudo_entregas
               SET status = 'erro', erro_mensagem = $1, concluido_em = $2
               WHERE fila_conteudo_id = $3 AND grupo_id = $4`,
              [message, doneTime.toISOString(), item.id, g.id]
            );
            await deps.query(
              `UPDATE integracao_item_grupo_historico
               SET ultimo_status = 'erro',
                   ultimo_erro = $1,
                   revisao_pendente = false,
                   atualizado_em = $2
               WHERE integracao_id = $3 AND grupo_id = $4 AND item_key = $5`,
              [message, doneTime.toISOString(), integ.id, g.id, itemKey]
            );
            await deps.query(
              `INSERT INTO logs (tipo_evento, grupo_id, detalhe, status) VALUES ($1, $2, $3, $4)`,
              [
                'gotejamento',
                g.id,
                `Falha no gotejamento de "${item.titulo}" para o grupo "${g.nome}": ${message}`,
                'erro',
              ]
            );
            itemErrors++;
            failedGroups++;
          }
        }

        if (gIdx < eligibleGroups.length - 1) {
          await deps.sleep(2000 + Math.floor(Math.random() * 1000));
        }
      }

      // Definir status consolidado do item da fila SEM mascarar falhas ou resultados incertos
      let finalStatus: string;
      if (itemUncertain > 0) {
        finalStatus = 'revisao';
      } else if (itemErrors === 0 && itemSent > 0) {
        finalStatus = 'enviado';
      } else if (itemSent > 0 && itemErrors > 0) {
        finalStatus = 'parcial';
      } else {
        finalStatus = 'erro';
      }

      const motivoStatus = `Grupos elegíveis: ${eligibleGroups.length} | Enviados: ${itemSent} | Erros: ${itemErrors} | Incertos (revisão): ${itemUncertain}`;
      await deps.query(
        `UPDATE fila_conteudo
         SET status = $1, processado_em = $2, motivo_status = $3
         WHERE id = $4`,
        [finalStatus, deps.now().toISOString(), motivoStatus, item.id]
      );

      processed++;

      if (processed < remainingQuota) {
        await deps.sleep(3000 + Math.floor(Math.random() * 2000));
      }
    }

    return {
      processed,
      sentGroups,
      failedGroups,
      uncertainGroups,
      rssSyncOk: syncRes.ok,
    };
  });

  if (!lockResult.acquired) {
    return {
      processed: 0,
      sentGroups: 0,
      failedGroups: 0,
      uncertainGroups: 0,
      skippedByLock: true,
    };
  }

  return lockResult.value;
}
