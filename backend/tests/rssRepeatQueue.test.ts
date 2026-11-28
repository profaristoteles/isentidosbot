import test from 'node:test';
import assert from 'node:assert/strict';
import Parser from 'rss-parser';
import {
  syncRssQueueForIntegration,
  processRssDripForIntegration,
  recoverAllStaleRssDrips,
  resolveBlogFeedUrl,
  classifyDeliveryError,
  RssIntegrationRecord,
  RssRepeatDependencies,
} from '../src/services/rssRepeatQueue';
import { EvolutionApiError } from '../src/services/evolution';

const xmlParser = new Parser();

interface FakeDbState {
  nextIds: {
    fila_conteudo: number;
    fila_conteudo_entregas: number;
    integracao_item_grupo_historico: number;
    logs: number;
  };
  integracoes: any[];
  grupos: any[];
  integracao_grupos: { integracao_id: number; grupo_id: number }[];
  fila_conteudo: any[];
  fila_conteudo_entregas: any[];
  integracao_item_grupo_historico: any[];
  logs: any[];
}

/**
 * Banco em memória persistível (suporta snapshot/restore para simular reinício)
 * com semântica fiel das restrições UNIQUE, índices parciais e queries SQL usadas em rssRepeatQueue.ts.
 */
class FakePersistentDb {
  state: FakeDbState;

  constructor(initial?: Partial<FakeDbState>) {
    this.state = {
      nextIds: {
        fila_conteudo: 1,
        fila_conteudo_entregas: 1,
        integracao_item_grupo_historico: 1,
        logs: 1,
      },
      integracoes: [],
      grupos: [],
      integracao_grupos: [],
      fila_conteudo: [],
      fila_conteudo_entregas: [],
      integracao_item_grupo_historico: [],
      logs: [],
      ...initial,
    };
  }

  snapshot(): string {
    return JSON.stringify(this.state);
  }

  static restore(serialized: string): FakePersistentDb {
    return new FakePersistentDb(JSON.parse(serialized));
  }

  async query(sql: string, params: any[] = []): Promise<{ rows: any[]; rowCount: number | null }> {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    // Advisory locks (simulados como sempre disponíveis em single-node; concorrência real testada via lock e constraints)
    if (normalized.startsWith('SELECT pg_try_advisory_lock')) {
      return { rows: [{ locked: true }], rowCount: 1 };
    }
    if (normalized.startsWith('SELECT pg_advisory_unlock')) {
      return { rows: [{ pg_advisory_unlock: true }], rowCount: 1 };
    }

    // Grupos ativos vinculados à integração
    if (normalized.includes('FROM integracao_grupos ig JOIN grupos g')) {
      const integId = Number(params[0]);
      const gids = new Set(
        this.state.integracao_grupos
          .filter((ig) => ig.integracao_id === integId)
          .map((ig) => ig.grupo_id)
      );
      const rows = this.state.grupos
        .filter((g) => gids.has(g.id) && g.ativo === true)
        .sort((a, b) => a.id - b.id)
        .map((g) => ({ id: g.id, nome: g.nome, jid_whatsapp: g.jid_whatsapp }));
      return { rows, rowCount: rows.length };
    }

    // Integrações com repetição RSS (recoverAllStaleRssDrips)
    if (normalized.startsWith("SELECT id FROM integracoes WHERE tipo = 'blog' AND repetir_quando_fila_acabar = true")) {
      const rows = this.state.integracoes
        .filter((i) => i.tipo === 'blog' && i.repetir_quando_fila_acabar === true)
        .map((i) => ({ id: i.id }));
      return { rows, rowCount: rows.length };
    }

    // Atualizar ultimo_id_verificado em integracoes
    if (normalized.startsWith('UPDATE integracoes SET ultimo_id_verificado = $1 WHERE id = $2')) {
      const integ = this.state.integracoes.find((i) => i.id === Number(params[1]));
      if (integ) integ.ultimo_id_verificado = params[0];
      return { rows: [], rowCount: integ ? 1 : 0 };
    }

    // Carregar histórico por integração e grupos
    if (normalized.startsWith('SELECT * FROM integracao_item_grupo_historico WHERE integracao_id = $1 AND grupo_id = ANY($2::int[])')) {
      const integId = Number(params[0]);
      const groupIds = new Set((params[1] as number[]).map(Number));
      const rows = this.state.integracao_item_grupo_historico
        .filter((h) => h.integracao_id === integId && groupIds.has(h.grupo_id))
        .map((r) => ({ ...r }));
      return { rows, rowCount: rows.length };
    }

    // Fila: buscar itens em 'processando' (stale recovery)
    if (normalized.startsWith("SELECT * FROM fila_conteudo WHERE integracao_id = $1 AND status = 'processando'")) {
      const integId = Number(params[0]);
      const hasCutoff = normalized.includes('iniciado_em <= $2');
      const cutoffMs = hasCutoff ? new Date(params[1]).getTime() : Infinity;
      const rows = this.state.fila_conteudo
        .filter((f) => {
          if (f.integracao_id !== integId || f.status !== 'processando') return false;
          if (!hasCutoff) return true;
          return !f.iniciado_em || new Date(f.iniciado_em).getTime() <= cutoffMs;
        })
        .map((r) => ({ ...r }));
      return { rows, rowCount: rows.length };
    }

    // Fila: buscar pendentes/processando ativos
    if (normalized.startsWith("SELECT id, item_key, link, titulo, guid, status FROM fila_conteudo WHERE integracao_id = $1 AND status IN ('pendente', 'processando')")) {
      const integId = Number(params[0]);
      const rows = this.state.fila_conteudo
        .filter((f) => f.integracao_id === integId && (f.status === 'pendente' || f.status === 'processando'))
        .map((r) => ({ ...r }));
      return { rows, rowCount: rows.length };
    }

    // Fila: cancelar item pendente (pausado/removido do feed)
    if (normalized.startsWith("UPDATE fila_conteudo SET status = 'cancelado', motivo_status = 'Link pausado ou retirado do feed RSS' WHERE id = $1 AND status = 'pendente'")) {
      const row = this.state.fila_conteudo.find((f) => f.id === Number(params[0]) && f.status === 'pendente');
      if (row) {
        row.status = 'cancelado';
        row.motivo_status = 'Link pausado ou retirado do feed RSS';
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // Fila: atualizar metadados de item pendente
    if (normalized.startsWith('UPDATE fila_conteudo SET titulo = $1, link = $2, item_key = $3, guid = $4 WHERE id = $5 AND status = \'pendente\'')) {
      const row = this.state.fila_conteudo.find((f) => f.id === Number(params[4]) && f.status === 'pendente');
      if (row) {
        row.titulo = params[0];
        row.link = params[1];
        row.item_key = params[2];
        row.guid = params[3];
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // Fila: inserir com índice único parcial ON CONFLICT DO NOTHING
    if (normalized.startsWith('INSERT INTO fila_conteudo (')) {
      const [
        integracao_id,
        titulo,
        link,
        item_key,
        guid,
        data_publicacao_original,
        eh_repeticao,
        prioridade,
        referencia_ordenacao,
      ] = params;

      const existsActive = this.state.fila_conteudo.some(
        (f) =>
          f.integracao_id === Number(integracao_id) &&
          f.item_key === item_key &&
          (f.status === 'pendente' || f.status === 'processando')
      );
      if (existsActive) {
        return { rows: [], rowCount: 0 };
      }

      const row = {
        id: this.state.nextIds.fila_conteudo++,
        integracao_id: Number(integracao_id),
        titulo,
        link,
        item_key,
        guid,
        data_publicacao_original,
        eh_repeticao: Boolean(eh_repeticao),
        prioridade: Number(prioridade),
        referencia_ordenacao,
        status: 'pendente',
        iniciado_em: null,
        processado_em: null,
        motivo_status: null,
        criado_em: new Date().toISOString(),
      };
      this.state.fila_conteudo.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    // Fila: contar pendentes
    if (normalized.startsWith("SELECT COUNT(*)::int AS total FROM fila_conteudo WHERE integracao_id = $1 AND status = 'pendente'")) {
      const integId = Number(params[0]);
      const total = this.state.fila_conteudo.filter(
        (f) => f.integracao_id === integId && f.status === 'pendente'
      ).length;
      return { rows: [{ total }], rowCount: 1 };
    }

    // Fila: contar cota consumida no período
    if (normalized.includes("AND status IN ('processando', 'enviado', 'parcial', 'revisao', 'erro') AND COALESCE(processado_em, iniciado_em) >= $2")) {
      const integId = Number(params[0]);
      const periodStartMs = new Date(params[1]).getTime();
      const total = this.state.fila_conteudo.filter((f) => {
        if (f.integracao_id !== integId) return false;
        if (!['processando', 'enviado', 'parcial', 'revisao', 'erro'].includes(f.status)) return false;
        const ts = f.processado_em || f.iniciado_em;
        return ts && new Date(ts).getTime() >= periodStartMs;
      }).length;
      return { rows: [{ total }], rowCount: 1 };
    }

    // Fila: selecionar próximo pendente por prioridade
    if (normalized.startsWith("SELECT * FROM fila_conteudo WHERE integracao_id = $1 AND status = 'pendente' ORDER BY prioridade ASC")) {
      const integId = Number(params[0]);
      const pending = this.state.fila_conteudo
        .filter((f) => f.integracao_id === integId && f.status === 'pendente')
        .sort((a, b) => {
          if (a.prioridade !== b.prioridade) return a.prioridade - b.prioridade;
          const refA = new Date(a.referencia_ordenacao || a.data_publicacao_original || a.criado_em).getTime();
          const refB = new Date(b.referencia_ordenacao || b.data_publicacao_original || b.criado_em).getTime();
          if (refA !== refB) return refA - refB;
          return a.id - b.id;
        });
      const rows = pending.slice(0, 1).map((r) => ({ ...r }));
      return { rows, rowCount: rows.length };
    }

    // Fila: claim atômico 'pendente' -> 'processando'
    if (normalized.startsWith("UPDATE fila_conteudo SET status = 'processando', iniciado_em = $2 WHERE id = $1 AND status = 'pendente' RETURNING *")) {
      const row = this.state.fila_conteudo.find((f) => f.id === Number(params[0]) && f.status === 'pendente');
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'processando';
      row.iniciado_em = params[1];
      return { rows: [{ ...row }], rowCount: 1 };
    }

    // Fila: cancelar quando nenhum grupo está elegível
    if (normalized.startsWith("UPDATE fila_conteudo SET status = 'cancelado', iniciado_em = NULL, motivo_status = 'Nenhum grupo elegível")) {
      const row = this.state.fila_conteudo.find((f) => f.id === Number(params[0]));
      if (row) {
        row.status = 'cancelado';
        row.iniciado_em = null;
        row.motivo_status = 'Nenhum grupo elegível (intervalo mínimo ou revisão pendente)';
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // Fila: finalizar status após envio
    if (normalized.startsWith('UPDATE fila_conteudo SET status = $1, processado_em = $2, motivo_status = $3 WHERE id = $4')) {
      const row = this.state.fila_conteudo.find((f) => f.id === Number(params[3]));
      if (row) {
        row.status = params[0];
        row.processado_em = params[1];
        row.motivo_status = params[2];
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // Fila: recovery UPDATE com CASE
    if (normalized.startsWith('UPDATE fila_conteudo SET status = $1, processado_em = CASE')) {
      const row = this.state.fila_conteudo.find((f) => f.id === Number(params[3]));
      if (row) {
        row.status = params[0];
        row.processado_em = params[0] === 'pendente' ? null : params[1];
        if (params[0] === 'pendente') row.iniciado_em = null;
        row.motivo_status = params[2];
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // Entregas: inserir 'enviando' com UNIQUE(fila_conteudo_id, grupo_id)
    if (normalized.startsWith('INSERT INTO fila_conteudo_entregas (')) {
      const [fila_conteudo_id, integracao_id, grupo_id, item_key, link, tentado_em] = params;
      const exists = this.state.fila_conteudo_entregas.some(
        (e) => e.fila_conteudo_id === Number(fila_conteudo_id) && e.grupo_id === Number(grupo_id)
      );
      if (exists) return { rows: [], rowCount: 0 };
      const row = {
        id: this.state.nextIds.fila_conteudo_entregas++,
        fila_conteudo_id: Number(fila_conteudo_id),
        integracao_id: Number(integracao_id),
        grupo_id: Number(grupo_id),
        item_key,
        link,
        status: 'enviando',
        erro_mensagem: null,
        provider_message_id: null,
        tentado_em,
        concluido_em: null,
      };
      this.state.fila_conteudo_entregas.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    // Entregas: recovery de 'enviando' -> 'incerto'
    if (normalized.startsWith("UPDATE fila_conteudo_entregas SET status = 'incerto', erro_mensagem = $1, concluido_em = $2 WHERE fila_conteudo_id = $3 AND status = 'enviando' RETURNING *")) {
      const matched = this.state.fila_conteudo_entregas.filter(
        (e) => e.fila_conteudo_id === Number(params[2]) && e.status === 'enviando'
      );
      for (const e of matched) {
        e.status = 'incerto';
        e.erro_mensagem = params[0];
        e.concluido_em = params[1];
      }
      return { rows: matched.map((m) => ({ ...m })), rowCount: matched.length };
    }

    // Entregas: consultar status das entregas de um item da fila
    if (normalized.startsWith('SELECT status FROM fila_conteudo_entregas WHERE fila_conteudo_id = $1')) {
      const rows = this.state.fila_conteudo_entregas
        .filter((e) => e.fila_conteudo_id === Number(params[0]))
        .map((e) => ({ status: e.status }));
      return { rows, rowCount: rows.length };
    }

    // Entregas: marcar 'enviado'
    if (normalized.startsWith("UPDATE fila_conteudo_entregas SET status = 'enviado'")) {
      const row = this.state.fila_conteudo_entregas.find(
        (e) => e.fila_conteudo_id === Number(params[2]) && e.grupo_id === Number(params[3])
      );
      if (row) {
        row.status = 'enviado';
        row.erro_mensagem = null;
        row.provider_message_id = params[0];
        row.concluido_em = params[1];
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // Entregas: marcar 'incerto' ou 'erro'
    if (normalized.startsWith("UPDATE fila_conteudo_entregas SET status = 'incerto', erro_mensagem = $1, concluido_em = $2 WHERE fila_conteudo_id = $3 AND grupo_id = $4")) {
      const row = this.state.fila_conteudo_entregas.find(
        (e) => e.fila_conteudo_id === Number(params[2]) && e.grupo_id === Number(params[3])
      );
      if (row) {
        row.status = 'incerto';
        row.erro_mensagem = params[0];
        row.concluido_em = params[1];
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (normalized.startsWith("UPDATE fila_conteudo_entregas SET status = 'erro', erro_mensagem = $1, concluido_em = $2 WHERE fila_conteudo_id = $3 AND grupo_id = $4")) {
      const row = this.state.fila_conteudo_entregas.find(
        (e) => e.fila_conteudo_id === Number(params[2]) && e.grupo_id === Number(params[3])
      );
      if (row) {
        row.status = 'erro';
        row.erro_mensagem = params[0];
        row.concluido_em = params[1];
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // Histórico: upsert 'enviando'
    if (normalized.startsWith('INSERT INTO integracao_item_grupo_historico (')) {
      const [integracao_id, grupo_id, item_key, guid, ultimo_link, ultimo_titulo, ts] = params;
      const existing = this.state.integracao_item_grupo_historico.find(
        (h) =>
          h.integracao_id === Number(integracao_id) &&
          h.grupo_id === Number(grupo_id) &&
          h.item_key === item_key
      );
      if (existing) {
        existing.guid = guid ?? existing.guid;
        existing.ultimo_link = ultimo_link;
        existing.ultimo_titulo = ultimo_titulo;
        existing.ultimo_status = 'enviando';
        existing.ultima_tentativa_em = ts;
        existing.atualizado_em = ts;
      } else {
        this.state.integracao_item_grupo_historico.push({
          id: this.state.nextIds.integracao_item_grupo_historico++,
          integracao_id: Number(integracao_id),
          grupo_id: Number(grupo_id),
          item_key,
          guid,
          ultimo_link,
          ultimo_titulo,
          ultimo_status: 'enviando',
          ultimo_enviado_em: null,
          ultima_tentativa_em: ts,
          total_envios: 0,
          ultimo_erro: null,
          revisao_pendente: false,
          atualizado_em: ts,
        });
      }
      return { rows: [], rowCount: 1 };
    }

    // Histórico: marcar 'enviado'
    if (normalized.startsWith("UPDATE integracao_item_grupo_historico SET ultimo_status = 'enviado'")) {
      const [ts, integracao_id, grupo_id, item_key] = params;
      const row = this.state.integracao_item_grupo_historico.find(
        (h) =>
          h.integracao_id === Number(integracao_id) &&
          h.grupo_id === Number(grupo_id) &&
          h.item_key === item_key
      );
      if (row) {
        row.ultimo_status = 'enviado';
        row.ultimo_enviado_em = ts;
        row.total_envios = (row.total_envios || 0) + 1;
        row.ultimo_erro = null;
        row.revisao_pendente = false;
        row.atualizado_em = ts;
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // Histórico: marcar 'incerto' para item específico
    if (normalized.startsWith("UPDATE integracao_item_grupo_historico SET ultimo_status = 'incerto', ultimo_erro = $1, revisao_pendente = true, atualizado_em = $2 WHERE integracao_id = $3 AND grupo_id = $4 AND item_key = $5")) {
      const [errMsg, ts, integracao_id, grupo_id, item_key] = params;
      const row = this.state.integracao_item_grupo_historico.find(
        (h) =>
          h.integracao_id === Number(integracao_id) &&
          h.grupo_id === Number(grupo_id) &&
          h.item_key === item_key
      );
      if (row) {
        row.ultimo_status = 'incerto';
        row.ultimo_erro = errMsg;
        row.revisao_pendente = true;
        row.atualizado_em = ts;
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // Histórico: marcar 'incerto' em lote para 'enviando' órfãos
    if (normalized.startsWith("UPDATE integracao_item_grupo_historico SET ultimo_status = 'incerto', ultimo_erro = $1, revisao_pendente = true, atualizado_em = $2 WHERE integracao_id = $3 AND ultimo_status = 'enviando'")) {
      const [errMsg, ts, integracao_id, cutoff] = params;
      const cutoffMs = cutoff ? new Date(cutoff).getTime() : Infinity;
      let count = 0;
      for (const h of this.state.integracao_item_grupo_historico) {
        if (h.integracao_id === Number(integracao_id) && h.ultimo_status === 'enviando') {
          if (!cutoff || new Date(h.ultima_tentativa_em).getTime() <= cutoffMs) {
            h.ultimo_status = 'incerto';
            h.ultimo_erro = errMsg;
            h.revisao_pendente = true;
            h.atualizado_em = ts;
            count++;
          }
        }
      }
      return { rows: [], rowCount: count };
    }

    // Histórico: marcar 'erro'
    if (normalized.startsWith("UPDATE integracao_item_grupo_historico SET ultimo_status = 'erro'")) {
      const [errMsg, ts, integracao_id, grupo_id, item_key] = params;
      const row = this.state.integracao_item_grupo_historico.find(
        (h) =>
          h.integracao_id === Number(integracao_id) &&
          h.grupo_id === Number(grupo_id) &&
          h.item_key === item_key
      );
      if (row) {
        row.ultimo_status = 'erro';
        row.ultimo_erro = errMsg;
        row.revisao_pendente = false;
        row.atualizado_em = ts;
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // Logs
    if (normalized.startsWith('INSERT INTO logs (')) {
      const [tipo_evento, grupo_id, detalhe, status] = params;
      const row = {
        id: this.state.nextIds.logs++,
        tipo_evento,
        grupo_id: grupo_id ?? null,
        detalhe,
        status,
        criado_em: new Date().toISOString(),
      };
      this.state.logs.push(row);
      return { rows: [row], rowCount: 1 };
    }

    throw new Error(`Query não suportada no FakePersistentDb: ${normalized}`);
  }
}

function buildRssXml(items: Array<{ title: string; link: string; guid?: string; pubDate?: string }>): string {
  const xmlEscape = (s: string) =>
    s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

  const itemsXml = items
    .map((item) => {
      const guidTag = item.guid ? `<guid isPermaLink="false">${xmlEscape(item.guid)}</guid>` : '';
      const pubDateTag = item.pubDate ? `<pubDate>${item.pubDate}</pubDate>` : '';
      return `<item><title>${xmlEscape(item.title)}</title><link>${xmlEscape(item.link)}</link>${guidTag}${pubDateTag}</item>`;
    })
    .join('');

  return `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>RSS - ISentidos</title><link>https://rss.isentidos.com.br/</link>${itemsXml}</channel></rss>`;
}

function createBaseFixture() {
  const integ: RssIntegrationRecord = {
    id: 10,
    tipo: 'blog',
    url_referencia: 'https://rss.isentidos.com.br/rss.xml',
    gotejamento_quantidade: 1,
    gotejamento_periodo: 'dia',
    repetir_quando_fila_acabar: true,
    repetir_intervalo_dias: 30,
    ativo: true,
  };

  const db = new FakePersistentDb({
    integracoes: [integ],
    grupos: [
      { id: 1, nome: 'Grupo Concursos MA', jid_whatsapp: '120363000000000001@g.us', ativo: true },
      { id: 2, nome: 'Grupo Apostilas ISP', jid_whatsapp: '120363000000000002@g.us', ativo: true },
    ],
    integracao_grupos: [
      { integracao_id: 10, grupo_id: 1 },
      { integracao_id: 10, grupo_id: 2 },
    ],
  });

  return { integ, db };
}

test('1. Dois links novos na mesma consulta (com GUID e fallback para URL) sem duplicatas e preservando parametro acc', async () => {
  const { integ, db } = createBaseFixture();
  let currentNow = new Date('2026-11-28T12:00:00Z'); // 09:00 Fortaleza

  const linkComAcc =
    'https://www.editorasolucao.com.br/apostila/concurso-unificado-ma-professor-matematica?acc=9232fe81225bcaef853ae32870a2b0fe&utm_source=rss';
  const linkSemGuid =
    'https://www.editorasolucao.com.br/combo/concurso-unificado-ma-lingua-portuguesa?acc=9232fe81225bcaef853ae32870a2b0fe';

  const xml = buildRssXml([
    {
      title: 'Apostila SEDUC MA - Matemática',
      link: linkComAcc,
      guid: 'urn:uuid:09449109-88fd-40c4-a615-a9ff55d2aa9b',
      pubDate: 'Sat, 28 Nov 2026 10:00:00 GMT',
    },
    {
      title: 'Combo SEDUC MA - Língua Portuguesa (sem GUID)',
      link: linkSemGuid,
      pubDate: 'Sat, 28 Nov 2026 11:00:00 GMT',
    },
  ]);

  const sentMessages: Array<{ jid: string; text: string }> = [];
  const deps: Partial<RssRepeatDependencies> = {
    query: (sql, params) => db.query(sql, params),
    parseFeedUrl: async () => xmlParser.parseString(xml),
    sendTextMessage: async (jid, text) => {
      sentMessages.push({ jid, text });
      return { key: { id: `sim-${sentMessages.length}` } };
    },
    now: () => currentNow,
    sleep: async () => {},
    usePgAdvisoryLock: false,
  };

  // Primeira consulta: deve enfileirar os DOIS itens (não apenas o primeiro!)
  const sync1 = await syncRssQueueForIntegration(integ, deps);
  assert.equal(sync1.ok, true);
  assert.equal(sync1.novosAdicionados, 2);
  assert.equal(db.state.fila_conteudo.length, 2);
  assert.equal(db.state.fila_conteudo[0].item_key, 'urn:uuid:09449109-88fd-40c4-a615-a9ff55d2aa9b');
  assert.equal(db.state.fila_conteudo[0].link, linkComAcc);
  assert.equal(db.state.fila_conteudo[1].item_key, linkSemGuid); // fallback para URL quando GUID ausente
  assert.equal(db.state.fila_conteudo[1].link, linkSemGuid);

  // Segunda consulta repetida: ZERO duplicatas
  const sync2 = await syncRssQueueForIntegration(integ, deps);
  assert.equal(sync2.itensAdicionados, 0);
  assert.equal(db.state.fila_conteudo.length, 2);

  // Drip no Dia 1 (limite 1 item/dia): envia o primeiro item e preserva `acc` intacto na mensagem
  const drip1 = await processRssDripForIntegration(integ, deps);
  assert.equal(drip1.processed, 1);
  assert.equal(drip1.sentGroups, 2);
  assert.equal(sentMessages.length, 2);
  for (const msg of sentMessages) {
    assert.ok(
      msg.text.includes(linkComAcc),
      `Esperava link com acc intacto na mensagem preparada, recebeu: ${msg.text}`
    );
  }
});

test('2. Limite de 1 item por dia mesmo com múltiplas execuções e reposição no mesmo dia', async () => {
  const { integ, db } = createBaseFixture();
  let currentNow = new Date('2026-11-28T12:00:00Z'); // Dia 1 09:00 Fortaleza

  const xml = buildRssXml([
    {
      title: 'Link 1',
      link: 'https://www.editorasolucao.com.br/a?acc=111',
      guid: 'urn:uuid:item-1',
      pubDate: 'Sat, 28 Nov 2026 09:00:00 GMT',
    },
    {
      title: 'Link 2',
      link: 'https://www.editorasolucao.com.br/b?acc=222',
      guid: 'urn:uuid:item-2',
      pubDate: 'Sat, 28 Nov 2026 10:00:00 GMT',
    },
  ]);

  const sentMessages: Array<{ jid: string; text: string }> = [];
  const deps: Partial<RssRepeatDependencies> = {
    query: (sql, params) => db.query(sql, params),
    parseFeedUrl: async () => xmlParser.parseString(xml),
    sendTextMessage: async (jid, text) => {
      sentMessages.push({ jid, text });
      return { key: { id: `sim-${sentMessages.length}` } };
    },
    now: () => currentNow,
    sleep: async () => {},
    usePgAdvisoryLock: false,
  };

  // Dia 1: envia apenas 1 item (para os 2 grupos = 2 mensagens)
  const dripDay1First = await processRssDripForIntegration(integ, deps);
  assert.equal(dripDay1First.processed, 1);
  assert.equal(sentMessages.length, 2);

  // Nova tentativa no mesmo dia (Dia 1 às 15:00 Fortaleza): respeita limite de 1 item/dia
  currentNow = new Date('2026-11-28T18:00:00Z');
  const dripDay1Second = await processRssDripForIntegration(integ, deps);
  assert.equal(dripDay1Second.processed, 0);
  assert.equal(dripDay1Second.skippedByQuota, true);
  assert.equal(sentMessages.length, 2);

  // Dia 2 às 09:00 Fortaleza: libera o 2º item
  currentNow = new Date('2026-11-29T12:00:00Z');
  const dripDay2 = await processRssDripForIntegration(integ, deps);
  assert.equal(dripDay2.processed, 1);
  assert.equal(sentMessages.length, 4);
  assert.ok(sentMessages[2].text.includes('https://www.editorasolucao.com.br/b?acc=222'));
});

test('3. Fila encerrada: bloqueio dentro de 30 dias, reposição após 30 dias e prioridade para link novo', async () => {
  const { integ, db } = createBaseFixture();
  let currentNow = new Date('2026-11-01T12:00:00Z'); // Dia 1

  let feedItems = [
    {
      title: 'Apostila Antiga A',
      link: 'https://www.editorasolucao.com.br/antiga-a?acc=abc',
      guid: 'urn:uuid:antiga-a',
      pubDate: 'Sun, 01 Nov 2026 08:00:00 GMT',
    },
    {
      title: 'Apostila Antiga B',
      link: 'https://www.editorasolucao.com.br/antiga-b?acc=abc',
      guid: 'urn:uuid:antiga-b',
      pubDate: 'Sun, 01 Nov 2026 09:00:00 GMT',
    },
  ];

  const sentTitles: string[] = [];
  const deps: Partial<RssRepeatDependencies> = {
    query: (sql, params) => db.query(sql, params),
    parseFeedUrl: async () => xmlParser.parseString(buildRssXml(feedItems)),
    sendTextMessage: async (_jid, text) => {
      sentTitles.push(text);
      return { key: { id: `msg-${sentTitles.length}` } };
    },
    now: () => currentNow,
    sleep: async () => {},
    usePgAdvisoryLock: false,
  };

  // Dia 1: envia A
  await processRssDripForIntegration(integ, deps);
  assert.equal(sentTitles.length, 2);
  assert.ok(sentTitles[0].includes('Apostila Antiga A'));

  // Dia 2: envia B -> fila agora está encerrada (0 pendentes)
  currentNow = new Date('2026-11-02T12:00:00Z');
  await processRssDripForIntegration(integ, deps);
  assert.equal(sentTitles.length, 4);
  assert.ok(sentTitles[2].includes('Apostila Antiga B'));

  // Dia 15 (ainda dentro dos 30 dias): consulta RSS e drip não recolocam nenhum item
  currentNow = new Date('2026-11-15T12:00:00Z');
  const syncDay15 = await syncRssQueueForIntegration(integ, deps);
  assert.equal(syncDay15.itensAdicionados, 0);
  const dripDay15 = await processRssDripForIntegration(integ, deps);
  assert.equal(dripDay15.processed, 0);
  assert.equal(sentTitles.length, 4);

  // Dia 30 (29 dias desde Dia 1): ainda dentro dos 30 dias
  currentNow = new Date('2026-11-30T12:00:00Z');
  const dripDay30 = await processRssDripForIntegration(integ, deps);
  assert.equal(dripDay30.processed, 0);

  // Dia 35 (A e B já cumpriram >= 30 dias) E surge um link NOVO C no feed
  currentNow = new Date('2026-12-06T12:00:00Z');
  feedItems = [
    ...feedItems,
    {
      title: 'Concurso Novo C',
      link: 'https://www.editorasolucao.com.br/novo-c?acc=xyz',
      guid: 'urn:uuid:novo-c',
      pubDate: 'Sun, 06 Dec 2026 08:00:00 GMT',
    },
  ];

  // Dia 35: link NOVO C deve ter prioridade sobre repetições A e B
  const dripDay35 = await processRssDripForIntegration(integ, deps);
  assert.equal(dripDay35.processed, 1);
  assert.equal(sentTitles.length, 6);
  assert.ok(sentTitles[4].includes('Concurso Novo C'));

  // Dia 36: fila esvaziou -> repõe A e B (ativos e >= 30 dias), enviando A primeiro (enviado há mais tempo)
  currentNow = new Date('2026-12-07T12:00:00Z');
  const dripDay36 = await processRssDripForIntegration(integ, deps);
  assert.equal(dripDay36.processed, 1);
  assert.equal(sentTitles.length, 8);
  assert.ok(sentTitles[6].includes('Apostila Antiga A'));
  assert.ok(sentTitles[6].includes('?acc=abc'));

  // Dia 37: envia B
  currentNow = new Date('2026-12-08T12:00:00Z');
  const dripDay37 = await processRssDripForIntegration(integ, deps);
  assert.equal(dripDay37.processed, 1);
  assert.equal(sentTitles.length, 10);
  assert.ok(sentTitles[8].includes('Apostila Antiga B'));
});

test('4. Item pausado ou retirado do feed sai da fila pendente e da rotação de repetição', async () => {
  const { integ, db } = createBaseFixture();
  let currentNow = new Date('2026-11-01T12:00:00Z');

  let feedItems = [
    {
      title: 'Apostila Ativa 1',
      link: 'https://www.editorasolucao.com.br/ativa-1?acc=1',
      guid: 'urn:uuid:ativa-1',
      pubDate: 'Sun, 01 Nov 2026 08:00:00 GMT',
    },
    {
      title: 'Apostila Que Sera Pausada',
      link: 'https://www.editorasolucao.com.br/pausada?acc=2',
      guid: 'urn:uuid:pausada',
      pubDate: 'Sun, 01 Nov 2026 09:00:00 GMT',
    },
  ];

  const sent: string[] = [];
  const deps: Partial<RssRepeatDependencies> = {
    query: (sql, params) => db.query(sql, params),
    parseFeedUrl: async () => xmlParser.parseString(buildRssXml(feedItems)),
    sendTextMessage: async (_jid, text) => {
      sent.push(text);
      return { key: { id: `m-${sent.length}` } };
    },
    now: () => currentNow,
    sleep: async () => {},
    usePgAdvisoryLock: false,
  };

  // Consulta inicial enfileira ambos
  await syncRssQueueForIntegration(integ, deps);
  assert.equal(db.state.fila_conteudo.filter((f) => f.status === 'pendente').length, 2);

  // Pausa/remove o segundo item do feed ANTES do envio
  feedItems = [feedItems[0]];

  // Dia 1: envia Ativa 1 e cancela o item pausado
  await processRssDripForIntegration(integ, deps);
  const pausedRow = db.state.fila_conteudo.find((f) => f.item_key === 'urn:uuid:pausada');
  assert.equal(pausedRow.status, 'cancelado');
  assert.equal(sent.length, 2);

  // Dia 2: nada mais pendente (o pausado não é enviado)
  currentNow = new Date('2026-11-02T12:00:00Z');
  const dripDay2 = await processRssDripForIntegration(integ, deps);
  assert.equal(dripDay2.processed, 0);

  // Agora pausa também Ativa 1 após 35 dias -> mesmo após 30 dias, fora do feed não volta para rotação
  feedItems = [];
  currentNow = new Date('2026-12-10T12:00:00Z');
  const dripDay40 = await processRssDripForIntegration(integ, deps);
  assert.equal(dripDay40.processed, 0);
  assert.equal(sent.length, 2);
});

test('5. Falha em apenas um de dois grupos (erro definitivo vs resultado incerto para revisão)', async () => {
  // Parte A: Falha definitiva (HTTP 400) apenas no Grupo 2
  {
    const { integ, db } = createBaseFixture();
    let currentNow = new Date('2026-11-01T12:00:00Z');
    const xml = buildRssXml([
      {
        title: 'Concurso Parcial',
        link: 'https://www.editorasolucao.com.br/parcial?acc=p1',
        guid: 'urn:uuid:parcial-1',
        pubDate: 'Sun, 01 Nov 2026 08:00:00 GMT',
      },
    ]);

    let failGroup2 = true;
    const deliveriesByGroup: Record<string, number> = {};
    const deps: Partial<RssRepeatDependencies> = {
      query: (sql, params) => db.query(sql, params),
      parseFeedUrl: async () => xmlParser.parseString(xml),
      sendTextMessage: async (jid) => {
        if (jid.endsWith('002@g.us') && failGroup2) {
          throw new EvolutionApiError('Bad Request: destino inválido', { httpStatus: 400 });
        }
        deliveriesByGroup[jid] = (deliveriesByGroup[jid] || 0) + 1;
        return { key: { id: `ok-${jid}` } };
      },
      now: () => currentNow,
      sleep: async () => {},
      usePgAdvisoryLock: false,
    };

    const resDay1 = await processRssDripForIntegration(integ, deps);
    assert.equal(resDay1.processed, 1);
    assert.equal(resDay1.sentGroups, 1);
    assert.equal(resDay1.failedGroups, 1);
    assert.equal(resDay1.uncertainGroups, 0);

    // Item da fila NÃO pode ser marcado como 'enviado' quando um grupo falhou!
    assert.equal(db.state.fila_conteudo[0].status, 'parcial');

    const histG1 = db.state.integracao_item_grupo_historico.find((h) => h.grupo_id === 1);
    const histG2 = db.state.integracao_item_grupo_historico.find((h) => h.grupo_id === 2);
    assert.equal(histG1.ultimo_status, 'enviado');
    assert.ok(histG1.ultimo_enviado_em);
    assert.equal(histG2.ultimo_status, 'erro');
    assert.equal(histG2.ultimo_enviado_em, null);
    assert.equal(histG2.revisao_pendente, false);

    // Dia 2: Grupo 2 volta a funcionar -> envia SOMENTE para Grupo 2, preservando Grupo 1 sem duplicata!
    failGroup2 = false;
    currentNow = new Date('2026-11-02T12:00:00Z');
    const resDay2 = await processRssDripForIntegration(integ, deps);
    assert.equal(resDay2.processed, 1);
    assert.equal(resDay2.sentGroups, 1);
    assert.equal(deliveriesByGroup['120363000000000001@g.us'], 1); // Grupo 1 preservado (sem duplicata)
    assert.equal(deliveriesByGroup['120363000000000002@g.us'], 1); // Grupo 2 recebeu
  }

  // Parte B: Resultado incerto (timeout ETIMEDOUT) no Grupo 2 -> fica para revisão, SEM reenvio automático
  {
    const { integ, db } = createBaseFixture();
    let currentNow = new Date('2026-11-01T12:00:00Z');
    const xml = buildRssXml([
      {
        title: 'Concurso Incerto',
        link: 'https://www.editorasolucao.com.br/incerto?acc=i1',
        guid: 'urn:uuid:incerto-1',
        pubDate: 'Sun, 01 Nov 2026 08:00:00 GMT',
      },
    ]);

    let timeoutGroup2 = true;
    const deliveriesByGroup: Record<string, number> = {};
    const deps: Partial<RssRepeatDependencies> = {
      query: (sql, params) => db.query(sql, params),
      parseFeedUrl: async () => xmlParser.parseString(xml),
      sendTextMessage: async (jid) => {
        if (jid.endsWith('002@g.us') && timeoutGroup2) {
          throw new EvolutionApiError('timeout of 20000ms exceeded', { code: 'ECONNABORTED' });
        }
        deliveriesByGroup[jid] = (deliveriesByGroup[jid] || 0) + 1;
        return { key: { id: `ok-${jid}` } };
      },
      now: () => currentNow,
      sleep: async () => {},
      usePgAdvisoryLock: false,
    };

    const resDay1 = await processRssDripForIntegration(integ, deps);
    assert.equal(resDay1.sentGroups, 1);
    assert.equal(resDay1.uncertainGroups, 1);
    assert.equal(db.state.fila_conteudo[0].status, 'revisao');

    const histG1 = db.state.integracao_item_grupo_historico.find((h) => h.grupo_id === 1);
    const histG2 = db.state.integracao_item_grupo_historico.find((h) => h.grupo_id === 2);
    assert.equal(histG1.ultimo_status, 'enviado');
    assert.equal(histG2.ultimo_status, 'incerto');
    assert.equal(histG2.revisao_pendente, true);
    assert.ok(db.state.logs.some((l) => l.grupo_id === 2 && l.status === 'revisao'));

    // Dia 2 (mesmo com provedor saudável): NÃO reenvia automaticamente para o Grupo 2
    timeoutGroup2 = false;
    currentNow = new Date('2026-11-02T12:00:00Z');
    const resDay2 = await processRssDripForIntegration(integ, deps);
    assert.equal(resDay2.processed, 0);
    assert.equal(deliveriesByGroup['120363000000000002@g.us'] || 0, 0);

    // Dia 35 (após 30 dias): repete normalmente para Grupo 1, MAS ainda NÃO reenvia para Grupo 2 em revisão!
    currentNow = new Date('2026-12-06T12:00:00Z');
    const resDay35 = await processRssDripForIntegration(integ, deps);
    assert.equal(resDay35.processed, 1);
    assert.equal(resDay35.sentGroups, 1);
    assert.equal(deliveriesByGroup['120363000000000001@g.us'], 2);
    assert.equal(deliveriesByGroup['120363000000000002@g.us'] || 0, 0);
  }
});

test('6. Reinício do processo: preserva histórico/cota e marca envio interrompido como incerto sem reenvio automático', async () => {
  const { integ, db } = createBaseFixture();
  const day1 = new Date('2026-11-01T12:00:00Z');

  const xml = buildRssXml([
    {
      title: 'Item Reinicio 1',
      link: 'https://www.editorasolucao.com.br/r1?acc=r1',
      guid: 'urn:uuid:r1',
      pubDate: 'Sun, 01 Nov 2026 08:00:00 GMT',
    },
    {
      title: 'Item Reinicio 2',
      link: 'https://www.editorasolucao.com.br/r2?acc=r2',
      guid: 'urn:uuid:r2',
      pubDate: 'Sun, 01 Nov 2026 09:00:00 GMT',
    },
  ]);

  let sentCount = 0;
  const makeDeps = (database: FakePersistentDb, nowDate: Date): Partial<RssRepeatDependencies> => ({
    query: (sql, params) => database.query(sql, params),
    parseFeedUrl: async () => xmlParser.parseString(xml),
    sendTextMessage: async () => {
      sentCount++;
      return { key: { id: `r-${sentCount}` } };
    },
    now: () => nowDate,
    sleep: async () => {},
    usePgAdvisoryLock: false,
  });

  // Antes do reinício: envia Item 1 no Dia 1
  await processRssDripForIntegration(integ, makeDeps(db, day1));
  assert.equal(sentCount, 2);

  // Simula reinício completo do bot restaurando apenas o estado persistido no banco
  const restartedDb = FakePersistentDb.restore(db.snapshot());

  // Ainda no Dia 1 após reinício: cota diária e histórico impedem duplicatas e segundo envio
  const afterRestartSameDay = await processRssDripForIntegration(integ, makeDeps(restartedDb, new Date('2026-11-01T15:00:00Z')));
  assert.equal(afterRestartSameDay.processed, 0);
  assert.equal(afterRestartSameDay.skippedByQuota, true);
  assert.equal(sentCount, 2);

  // Simula queda abrupta no meio do envio do Item 2 (Grupo 1 confirmado, Grupo 2 ficou em 'enviando')
  const item2 = restartedDb.state.fila_conteudo.find((f) => f.item_key === 'urn:uuid:r2');
  item2.status = 'processando';
  item2.iniciado_em = '2026-11-02T12:00:00.000Z';
  restartedDb.state.fila_conteudo_entregas.push(
    {
      id: restartedDb.state.nextIds.fila_conteudo_entregas++,
      fila_conteudo_id: item2.id,
      integracao_id: integ.id,
      grupo_id: 1,
      item_key: 'urn:uuid:r2',
      link: item2.link,
      status: 'enviado',
      erro_mensagem: null,
      provider_message_id: 'msg-ok-g1',
      tentado_em: '2026-11-02T12:00:00.000Z',
      concluido_em: '2026-11-02T12:00:01.000Z',
    },
    {
      id: restartedDb.state.nextIds.fila_conteudo_entregas++,
      fila_conteudo_id: item2.id,
      integracao_id: integ.id,
      grupo_id: 2,
      item_key: 'urn:uuid:r2',
      link: item2.link,
      status: 'enviando',
      erro_mensagem: null,
      provider_message_id: null,
      tentado_em: '2026-11-02T12:00:02.000Z',
      concluido_em: null,
    }
  );
  restartedDb.state.integracao_item_grupo_historico.push(
    {
      id: restartedDb.state.nextIds.integracao_item_grupo_historico++,
      integracao_id: integ.id,
      grupo_id: 1,
      item_key: 'urn:uuid:r2',
      guid: 'urn:uuid:r2',
      ultimo_link: item2.link,
      ultimo_titulo: item2.titulo,
      ultimo_status: 'enviado',
      ultimo_enviado_em: '2026-11-02T12:00:01.000Z',
      ultima_tentativa_em: '2026-11-02T12:00:00.000Z',
      total_envios: 1,
      ultimo_erro: null,
      revisao_pendente: false,
      atualizado_em: '2026-11-02T12:00:01.000Z',
    },
    {
      id: restartedDb.state.nextIds.integracao_item_grupo_historico++,
      integracao_id: integ.id,
      grupo_id: 2,
      item_key: 'urn:uuid:r2',
      guid: 'urn:uuid:r2',
      ultimo_link: item2.link,
      ultimo_titulo: item2.titulo,
      ultimo_status: 'enviando',
      ultimo_enviado_em: null,
      ultima_tentativa_em: '2026-11-02T12:00:02.000Z',
      total_envios: 0,
      ultimo_erro: null,
      revisao_pendente: false,
      atualizado_em: '2026-11-02T12:00:02.000Z',
    }
  );

  // Novo reinício dispara recuperação de startup
  const recoveredDb = FakePersistentDb.restore(restartedDb.snapshot());
  const recovered = await recoverAllStaleRssDrips(makeDeps(recoveredDb, new Date('2026-11-02T12:01:00Z')));
  assert.equal(recovered, 1);

  const recoveredItem2 = recoveredDb.state.fila_conteudo.find((f) => f.item_key === 'urn:uuid:r2');
  assert.equal(recoveredItem2.status, 'revisao');

  const recHistG1 = recoveredDb.state.integracao_item_grupo_historico.find((h) => h.item_key === 'urn:uuid:r2' && h.grupo_id === 1);
  const recHistG2 = recoveredDb.state.integracao_item_grupo_historico.find((h) => h.item_key === 'urn:uuid:r2' && h.grupo_id === 2);
  assert.equal(recHistG1.ultimo_status, 'enviado'); // Preservado!
  assert.equal(recHistG2.ultimo_status, 'incerto');
  assert.equal(recHistG2.revisao_pendente, true);

  // Dia 3: Grupo 2 NÃO recebe reenvio automático do item interrompido
  const beforeDay3 = sentCount;
  await processRssDripForIntegration(integ, makeDeps(recoveredDb, new Date('2026-11-03T12:00:00Z')));
  assert.equal(sentCount, beforeDay3);
});

test('7. Execuções simultâneas (sync concorrente e drip concorrente) não geram duplicatas', async () => {
  const { integ, db } = createBaseFixture();
  const currentNow = new Date('2026-11-28T12:00:00Z');

  const xml = buildRssXml([
    {
      title: 'Concorrencia 1',
      link: 'https://www.editorasolucao.com.br/c1?acc=c1',
      guid: 'urn:uuid:conc-1',
      pubDate: 'Sat, 28 Nov 2026 08:00:00 GMT',
    },
    {
      title: 'Concorrencia 2',
      link: 'https://www.editorasolucao.com.br/c2?acc=c2',
      guid: 'urn:uuid:conc-2',
      pubDate: 'Sat, 28 Nov 2026 09:00:00 GMT',
    },
  ]);

  const sentMessages: Array<{ jid: string; text: string }> = [];
  const deps: Partial<RssRepeatDependencies> = {
    query: (sql, params) => db.query(sql, params),
    parseFeedUrl: async () => {
      await new Promise((r) => setTimeout(r, 20));
      return xmlParser.parseString(xml);
    },
    sendTextMessage: async (jid, text) => {
      await new Promise((r) => setTimeout(r, 25));
      sentMessages.push({ jid, text });
      return { key: { id: `conc-${sentMessages.length}` } };
    },
    now: () => currentNow,
    sleep: async () => {},
    usePgAdvisoryLock: false,
  };

  // 5 syncs simultâneos -> exatamente 2 itens na fila (sem duplicatas)
  await Promise.all([
    syncRssQueueForIntegration(integ, deps),
    syncRssQueueForIntegration(integ, deps),
    syncRssQueueForIntegration(integ, deps),
    syncRssQueueForIntegration(integ, deps),
    syncRssQueueForIntegration(integ, deps),
  ]);
  assert.equal(db.state.fila_conteudo.length, 2);

  // 5 drips simultâneos no mesmo dia -> apenas 1 item disparado (2 grupos = 2 mensagens no total)
  const dripResults = await Promise.all([
    processRssDripForIntegration(integ, deps),
    processRssDripForIntegration(integ, deps),
    processRssDripForIntegration(integ, deps),
    processRssDripForIntegration(integ, deps),
    processRssDripForIntegration(integ, deps),
  ]);

  const totalProcessed = dripResults.reduce((acc, r) => acc + r.processed, 0);
  assert.equal(totalProcessed, 1);
  assert.equal(sentMessages.length, 2);
});

test('8. Falha na consulta ao RSS registra erro e aguarda próxima consulta antes de repor a fila', async () => {
  const { integ, db } = createBaseFixture();
  const currentNow = new Date('2026-12-15T12:00:00Z');

  // Histórico antigo (> 30 dias) com fila vazia
  db.state.integracao_item_grupo_historico.push(
    {
      id: 1,
      integracao_id: integ.id,
      grupo_id: 1,
      item_key: 'urn:uuid:recupera-1',
      guid: 'urn:uuid:recupera-1',
      ultimo_link: 'https://www.editorasolucao.com.br/rec?acc=999',
      ultimo_titulo: 'Apostila Recuperação',
      ultimo_status: 'enviado',
      ultimo_enviado_em: '2026-11-01T12:00:00.000Z',
      ultima_tentativa_em: '2026-11-01T12:00:00.000Z',
      total_envios: 1,
      ultimo_erro: null,
      revisao_pendente: false,
      atualizado_em: '2026-11-01T12:00:00.000Z',
    },
    {
      id: 2,
      integracao_id: integ.id,
      grupo_id: 2,
      item_key: 'urn:uuid:recupera-1',
      guid: 'urn:uuid:recupera-1',
      ultimo_link: 'https://www.editorasolucao.com.br/rec?acc=999',
      ultimo_titulo: 'Apostila Recuperação',
      ultimo_status: 'enviado',
      ultimo_enviado_em: '2026-11-01T12:00:00.000Z',
      ultima_tentativa_em: '2026-11-01T12:00:00.000Z',
      total_envios: 1,
      ultimo_erro: null,
      revisao_pendente: false,
      atualizado_em: '2026-11-01T12:00:00.000Z',
    }
  );

  let rssOnline = false;
  const sent: string[] = [];
  const deps: Partial<RssRepeatDependencies> = {
    query: (sql, params) => db.query(sql, params),
    parseFeedUrl: async () => {
      if (!rssOnline) {
        throw new Error('Status code 503 - Service Unavailable');
      }
      return xmlParser.parseString(
        buildRssXml([
          {
            title: 'Apostila Recuperação',
            link: 'https://www.editorasolucao.com.br/rec?acc=999',
            guid: 'urn:uuid:recupera-1',
            pubDate: 'Sun, 01 Nov 2026 08:00:00 GMT',
          },
        ])
      );
    },
    sendTextMessage: async (_jid, text) => {
      sent.push(text);
      return { key: { id: `rec-${sent.length}` } };
    },
    now: () => currentNow,
    sleep: async () => {},
    usePgAdvisoryLock: false,
  };

  // RSS fora do ar: registra erro em logs e não repõe a fila
  const dripOffline = await processRssDripForIntegration(integ, deps);
  assert.equal(dripOffline.processed, 0);
  assert.equal(dripOffline.rssSyncOk, false);
  assert.equal(db.state.fila_conteudo.length, 0);
  assert.ok(db.state.logs.some((l) => l.status === 'erro' && l.detalhe.includes('503')));

  // Próxima consulta com RSS recuperado: repõe e envia normalmente
  rssOnline = true;
  const dripOnline = await processRssDripForIntegration(integ, deps);
  assert.equal(dripOnline.processed, 1);
  assert.equal(dripOnline.rssSyncOk, true);
  assert.equal(sent.length, 2);
  assert.ok(sent[0].includes('https://www.editorasolucao.com.br/rec?acc=999'));
});

test('9. Helpers: resolução de URL de feed RSS e classificação de erros definitivos vs incertos', () => {
  assert.equal(resolveBlogFeedUrl('https://rss.isentidos.com.br/rss.xml'), 'https://rss.isentidos.com.br/rss.xml');
  assert.equal(resolveBlogFeedUrl('https://isentidos.com.br/'), 'https://isentidos.com.br/feed');
  assert.equal(resolveBlogFeedUrl('https://isentidos.com.br/feed'), 'https://isentidos.com.br/feed');

  assert.equal(classifyDeliveryError(new EvolutionApiError('Bad Request', { httpStatus: 400 })).outcome, 'erro');
  assert.equal(classifyDeliveryError(new EvolutionApiError('Connection refused', { code: 'ECONNREFUSED' })).outcome, 'erro');
  assert.equal(classifyDeliveryError(new EvolutionApiError('Timeout', { code: 'ECONNABORTED' })).outcome, 'incerto');
  assert.equal(classifyDeliveryError(new EvolutionApiError('Gateway Timeout', { httpStatus: 504 })).outcome, 'incerto');
  assert.equal(classifyDeliveryError(new EvolutionApiError('socket hang up')).outcome, 'incerto');
});
