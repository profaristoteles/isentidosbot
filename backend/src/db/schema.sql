-- Database Schema for Bot de WhatsApp - Instituto Sentidos / ISP Preparatórios

CREATE TABLE IF NOT EXISTS usuarios (
    id SERIAL PRIMARY KEY,
    email VARCHAR(255) UNIQUE NOT NULL,
    senha_hash VARCHAR(255) NOT NULL,
    criado_em TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS grupos (
    id SERIAL PRIMARY KEY,
    nome VARCHAR(255) NOT NULL,
    jid_whatsapp VARCHAR(255) UNIQUE NOT NULL,
    ativo BOOLEAN DEFAULT true,
    bloquear_internacionais BOOLEAN DEFAULT false,
    criado_em TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS boas_vindas (
    id SERIAL PRIMARY KEY,
    grupo_id INTEGER REFERENCES grupos(id) ON DELETE CASCADE,
    mensagem TEXT NOT NULL,
    ativo BOOLEAN DEFAULT true,
    criado_em TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS boas_vindas_grupos (
    id SERIAL PRIMARY KEY,
    boas_vindas_id INTEGER REFERENCES boas_vindas(id) ON DELETE CASCADE,
    grupo_id INTEGER REFERENCES grupos(id) ON DELETE CASCADE,
    UNIQUE(boas_vindas_id, grupo_id)
);

CREATE TABLE IF NOT EXISTS agendamentos (
    id SERIAL PRIMARY KEY,
    grupo_id INTEGER REFERENCES grupos(id) ON DELETE CASCADE,
    arquivo_url TEXT,
    nome_arquivo VARCHAR(255),
    tipo_arquivo VARCHAR(100),
    mensagem TEXT,
    data_envio TIMESTAMPTZ,
    recorrente BOOLEAN DEFAULT false,
    tipo_recorrencia VARCHAR(50),
    dias_semana INTEGER[],
    intervalo_dias INTEGER,
    horario TIME,
    data_fim TIMESTAMPTZ,
    ultima_execucao TIMESTAMPTZ,
    status VARCHAR(50) DEFAULT 'pendente',
    erro_mensagem TEXT,
    intervalo_envio_segundos INTEGER DEFAULT 15,
    lote_id VARCHAR(50),
    marcar_todos BOOLEAN NOT NULL DEFAULT false,
    criado_em TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS integracoes (
    id SERIAL PRIMARY KEY,
    grupo_id INTEGER REFERENCES grupos(id) ON DELETE CASCADE,
    tipo VARCHAR(50) NOT NULL, -- 'youtube', 'instagram', 'blog'
    url_referencia TEXT NOT NULL,
    ultimo_id_verificado TEXT,
    intervalo_minutos INTEGER DEFAULT 15,
    gotejamento_quantidade INTEGER DEFAULT 1,
    gotejamento_periodo VARCHAR(20) DEFAULT 'dia', -- 'dia', 'semana'
    repetir_quando_fila_acabar BOOLEAN NOT NULL DEFAULT false,
    repetir_intervalo_dias INTEGER NOT NULL DEFAULT 30,
    ativo BOOLEAN DEFAULT true,
    criado_em TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS integracao_grupos (
    id SERIAL PRIMARY KEY,
    integracao_id INTEGER REFERENCES integracoes(id) ON DELETE CASCADE,
    grupo_id INTEGER REFERENCES grupos(id) ON DELETE CASCADE,
    UNIQUE(integracao_id, grupo_id)
);

CREATE TABLE IF NOT EXISTS fila_conteudo (
    id SERIAL PRIMARY KEY,
    integracao_id INTEGER REFERENCES integracoes(id) ON DELETE CASCADE,
    titulo TEXT NOT NULL,
    link TEXT NOT NULL,
    item_key TEXT,
    guid TEXT,
    data_publicacao_original TIMESTAMPTZ,
    eh_repeticao BOOLEAN NOT NULL DEFAULT false,
    prioridade INTEGER NOT NULL DEFAULT 1,
    referencia_ordenacao TIMESTAMPTZ,
    status VARCHAR(50) DEFAULT 'pendente', -- 'pendente', 'processando', 'enviado', 'parcial', 'revisao', 'erro', 'cancelado'
    iniciado_em TIMESTAMPTZ,
    processado_em TIMESTAMPTZ,
    motivo_status TEXT,
    criado_em TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS fila_conteudo_entregas (
    id SERIAL PRIMARY KEY,
    fila_conteudo_id INTEGER NOT NULL REFERENCES fila_conteudo(id) ON DELETE CASCADE,
    integracao_id INTEGER NOT NULL REFERENCES integracoes(id) ON DELETE CASCADE,
    grupo_id INTEGER NOT NULL REFERENCES grupos(id) ON DELETE CASCADE,
    item_key TEXT NOT NULL,
    link TEXT NOT NULL,
    status VARCHAR(30) NOT NULL, -- 'enviando', 'enviado', 'erro', 'incerto'
    erro_mensagem TEXT,
    provider_message_id TEXT,
    tentado_em TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    concluido_em TIMESTAMPTZ,
    UNIQUE(fila_conteudo_id, grupo_id)
);

CREATE TABLE IF NOT EXISTS integracao_item_grupo_historico (
    id SERIAL PRIMARY KEY,
    integracao_id INTEGER NOT NULL REFERENCES integracoes(id) ON DELETE CASCADE,
    grupo_id INTEGER NOT NULL REFERENCES grupos(id) ON DELETE CASCADE,
    item_key TEXT NOT NULL,
    guid TEXT,
    ultimo_link TEXT NOT NULL,
    ultimo_titulo TEXT,
    ultimo_status VARCHAR(30) NOT NULL, -- 'enviando', 'enviado', 'erro', 'incerto'
    ultimo_enviado_em TIMESTAMPTZ,
    ultima_tentativa_em TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    total_envios INTEGER NOT NULL DEFAULT 0,
    ultimo_erro TEXT,
    revisao_pendente BOOLEAN NOT NULL DEFAULT false,
    atualizado_em TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(integracao_id, grupo_id, item_key)
);

CREATE TABLE IF NOT EXISTS logs (
    id SERIAL PRIMARY KEY,
    tipo_evento VARCHAR(50) NOT NULL, -- 'boas_vindas', 'agendamento', 'youtube', 'instagram', 'blog', 'gotejamento', 'sistema'
    grupo_id INTEGER REFERENCES grupos(id) ON DELETE SET NULL,
    detalhe TEXT NOT NULL,
    status VARCHAR(50) NOT NULL, -- 'sucesso', 'erro', 'revisao'
    criado_em TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- Indices para otimização de consultas
CREATE INDEX IF NOT EXISTS idx_agendamentos_status_data ON agendamentos (status, data_envio);
CREATE INDEX IF NOT EXISTS idx_agendamentos_lote_id ON agendamentos (lote_id);
CREATE INDEX IF NOT EXISTS idx_integracoes_ativo ON integracoes (ativo);
CREATE INDEX IF NOT EXISTS idx_integracao_grupos_integracao ON integracao_grupos (integracao_id);
CREATE INDEX IF NOT EXISTS idx_boas_vindas_grupos_bv ON boas_vindas_grupos (boas_vindas_id);
CREATE INDEX IF NOT EXISTS idx_boas_vindas_grupos_grupo ON boas_vindas_grupos (grupo_id);
CREATE INDEX IF NOT EXISTS idx_fila_conteudo_integracao_status ON fila_conteudo (integracao_id, status, data_publicacao_original ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_fila_conteudo_unique_ativo ON fila_conteudo (integracao_id, item_key) WHERE item_key IS NOT NULL AND status IN ('pendente', 'processando');
CREATE INDEX IF NOT EXISTS idx_fila_conteudo_prioridade ON fila_conteudo (integracao_id, status, prioridade ASC, referencia_ordenacao ASC, data_publicacao_original ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_fila_conteudo_processado_em ON fila_conteudo (integracao_id, processado_em DESC);
CREATE INDEX IF NOT EXISTS idx_fila_conteudo_entregas_integracao_grupo ON fila_conteudo_entregas (integracao_id, grupo_id, item_key);
CREATE INDEX IF NOT EXISTS idx_fila_conteudo_entregas_status ON fila_conteudo_entregas (integracao_id, status);
CREATE INDEX IF NOT EXISTS idx_integracao_item_grupo_hist_lookup ON integracao_item_grupo_historico (integracao_id, item_key);
CREATE INDEX IF NOT EXISTS idx_integracao_item_grupo_hist_revisao ON integracao_item_grupo_historico (integracao_id, revisao_pendente) WHERE revisao_pendente = true;
CREATE INDEX IF NOT EXISTS idx_logs_criado_em ON logs (criado_em DESC);
