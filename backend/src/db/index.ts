import { Pool } from 'pg';
import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';

const connectionString = process.env.DATABASE_URL || 'postgres://isentidos:isentidos_secret_2026@localhost:5432/isentidosbot';

export const pool = new Pool({
  connectionString,
});

export async function initDb() {
  const client = await pool.connect();
  try {
    console.log('📦 Inicializando banco de dados PostgreSQL...');
    
    // Executar Schema SQL base
    const schemaPath = path.join(__dirname, 'schema.sql');
    if (fs.existsSync(schemaPath)) {
      const sql = fs.readFileSync(schemaPath, 'utf8');
      try {
        await client.query(sql);
        console.log('  ✅ [DB Step OK] Execução do schema.sql');
      } catch (err: any) {
        console.warn(`  ⚠️ [DB Step Warning] Execução do schema.sql: ${err.message}`);
      }
    }

    const runStep = async (description: string, querySql: string) => {
      try {
        await client.query(querySql);
        console.log(`  ✅ [DB Step OK] ${description}`);
      } catch (err: any) {
        console.warn(`  ⚠️ [DB Step Warning] ${description}: ${err.message}`);
      }
    };

    // 1. Migrações de Integrações & Gotejamento
    await runStep('Adicionar coluna gotejamento_quantidade em integracoes', 'ALTER TABLE integracoes ADD COLUMN IF NOT EXISTS gotejamento_quantidade INTEGER DEFAULT 1;');
    await runStep('Adicionar coluna gotejamento_periodo em integracoes', "ALTER TABLE integracoes ADD COLUMN IF NOT EXISTS gotejamento_periodo VARCHAR(20) DEFAULT 'dia';");

    // 2. Tabela integracao_grupos
    await runStep('Criar tabela integracao_grupos', `
      CREATE TABLE IF NOT EXISTS integracao_grupos (
          id SERIAL PRIMARY KEY,
          integracao_id INTEGER REFERENCES integracoes(id) ON DELETE CASCADE,
          grupo_id INTEGER REFERENCES grupos(id) ON DELETE CASCADE,
          UNIQUE(integracao_id, grupo_id)
      );
    `);
    await runStep('Migrar dados existentes para integracao_grupos', `
      INSERT INTO integracao_grupos (integracao_id, grupo_id)
      SELECT id, grupo_id FROM integracoes WHERE grupo_id IS NOT NULL
      ON CONFLICT (integracao_id, grupo_id) DO NOTHING;
    `);
    await runStep('Criar índice idx_integracao_grupos_integracao', 'CREATE INDEX IF NOT EXISTS idx_integracao_grupos_integracao ON integracao_grupos (integracao_id);');

    // 3. Tabela fila_conteudo
    await runStep('Criar tabela fila_conteudo', `
      CREATE TABLE IF NOT EXISTS fila_conteudo (
          id SERIAL PRIMARY KEY,
          integracao_id INTEGER REFERENCES integracoes(id) ON DELETE CASCADE,
          titulo TEXT NOT NULL,
          link TEXT NOT NULL,
          data_publicacao_original TIMESTAMPTZ,
          status VARCHAR(50) DEFAULT 'pendente',
          criado_em TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await runStep('Criar índice idx_fila_conteudo_integracao_status', 'CREATE INDEX IF NOT EXISTS idx_fila_conteudo_integracao_status ON fila_conteudo (integracao_id, status, data_publicacao_original ASC);');

    // 4. Migração de Boas-Vindas para Múltiplos Grupos
    // Busca dinâmica do nome real de qualquer constraint UNIQUE em boas_vindas.grupo_id
    try {
      const constraintRes = await client.query(`
        SELECT tc.constraint_name 
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu 
          ON tc.constraint_name = kcu.constraint_name 
          AND tc.table_schema = kcu.table_schema
        WHERE tc.table_name = 'boas_vindas' 
          AND kcu.column_name = 'grupo_id' 
          AND tc.constraint_type = 'UNIQUE'
      `);
      for (const row of constraintRes.rows) {
        const cName = row.constraint_name;
        await runStep(`Remover constraint UNIQUE real (${cName}) de boas_vindas.grupo_id`, `ALTER TABLE boas_vindas DROP CONSTRAINT IF EXISTS "${cName}"`);
      }
    } catch (err: any) {
      console.warn(`  ⚠️ [DB Step Warning] Falha ao consultar information_schema para constraint UNIQUE: ${err.message}`);
    }
    await runStep('Remover constraint UNIQUE fallback (boas_vindas_grupo_id_key)', 'ALTER TABLE boas_vindas DROP CONSTRAINT IF EXISTS boas_vindas_grupo_id_key;');
    await runStep('Remover NOT NULL de boas_vindas.grupo_id (se houver)', 'ALTER TABLE boas_vindas ALTER COLUMN grupo_id DROP NOT NULL;');

    await runStep('Criar tabela boas_vindas_grupos', `
      CREATE TABLE IF NOT EXISTS boas_vindas_grupos (
          id SERIAL PRIMARY KEY,
          boas_vindas_id INTEGER REFERENCES boas_vindas(id) ON DELETE CASCADE,
          grupo_id INTEGER REFERENCES grupos(id) ON DELETE CASCADE,
          UNIQUE(boas_vindas_id, grupo_id)
      );
    `);
    await runStep('Migrar dados de boas_vindas para boas_vindas_grupos', `
      INSERT INTO boas_vindas_grupos (boas_vindas_id, grupo_id)
      SELECT id, grupo_id FROM boas_vindas WHERE grupo_id IS NOT NULL
      ON CONFLICT (boas_vindas_id, grupo_id) DO NOTHING;
    `);
    await runStep('Criar índice idx_boas_vindas_grupos_bv', 'CREATE INDEX IF NOT EXISTS idx_boas_vindas_grupos_bv ON boas_vindas_grupos (boas_vindas_id);');
    await runStep('Criar índice idx_boas_vindas_grupos_grupo', 'CREATE INDEX IF NOT EXISTS idx_boas_vindas_grupos_grupo ON boas_vindas_grupos (grupo_id);');

    // 5. Migrações de Agendamento Recorrente
    await runStep('Adicionar coluna recorrente em agendamentos', 'ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS recorrente BOOLEAN DEFAULT false;');
    await runStep('Adicionar coluna tipo_recorrencia em agendamentos', 'ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS tipo_recorrencia VARCHAR(50);');
    await runStep('Adicionar coluna dias_semana em agendamentos', 'ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS dias_semana INTEGER[];');
    await runStep('Adicionar coluna intervalo_dias em agendamentos', 'ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS intervalo_dias INTEGER;');
    await runStep('Adicionar coluna horario em agendamentos', 'ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS horario TIME;');
    await runStep('Adicionar coluna data_fim em agendamentos', 'ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS data_fim TIMESTAMPTZ;');
    await runStep('Adicionar coluna ultima_execucao em agendamentos', 'ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS ultima_execucao TIMESTAMPTZ;');
    await runStep('Remover NOT NULL de agendamentos.data_envio', 'ALTER TABLE agendamentos ALTER COLUMN data_envio DROP NOT NULL;');

    // 6. Migrações de Multi-grupos e Controle de Intervalo Anti-Bloqueio
    await runStep('Adicionar coluna intervalo_envio_segundos em agendamentos', 'ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS intervalo_envio_segundos INTEGER DEFAULT 15;');
    await runStep('Adicionar coluna lote_id em agendamentos', 'ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS lote_id VARCHAR(50);');
    await runStep('Adicionar coluna marcar_todos em agendamentos', 'ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS marcar_todos BOOLEAN NOT NULL DEFAULT false;');
    await runStep('Criar índice idx_agendamentos_lote_id', 'CREATE INDEX IF NOT EXISTS idx_agendamentos_lote_id ON agendamentos (lote_id);');

    // 7. Migrações de Segurança Anti-Spam / Anti-Bots Internacionais
    await runStep('Adicionar coluna bloquear_internacionais em grupos', 'ALTER TABLE grupos ADD COLUMN IF NOT EXISTS bloquear_internacionais BOOLEAN DEFAULT false;');

    // 8. Migrações de Repetição RSS quando a fila acabar + Histórico e Entregas por Grupo
    await runStep(
      'Adicionar coluna repetir_quando_fila_acabar em integracoes',
      'ALTER TABLE integracoes ADD COLUMN IF NOT EXISTS repetir_quando_fila_acabar BOOLEAN NOT NULL DEFAULT false;'
    );
    await runStep(
      'Adicionar coluna repetir_intervalo_dias em integracoes',
      'ALTER TABLE integracoes ADD COLUMN IF NOT EXISTS repetir_intervalo_dias INTEGER NOT NULL DEFAULT 30;'
    );
    await runStep('Adicionar coluna item_key em fila_conteudo', 'ALTER TABLE fila_conteudo ADD COLUMN IF NOT EXISTS item_key TEXT;');
    await runStep('Adicionar coluna guid em fila_conteudo', 'ALTER TABLE fila_conteudo ADD COLUMN IF NOT EXISTS guid TEXT;');
    await runStep(
      'Adicionar coluna eh_repeticao em fila_conteudo',
      'ALTER TABLE fila_conteudo ADD COLUMN IF NOT EXISTS eh_repeticao BOOLEAN NOT NULL DEFAULT false;'
    );
    await runStep(
      'Adicionar coluna prioridade em fila_conteudo',
      'ALTER TABLE fila_conteudo ADD COLUMN IF NOT EXISTS prioridade INTEGER NOT NULL DEFAULT 1;'
    );
    await runStep(
      'Adicionar coluna referencia_ordenacao em fila_conteudo',
      'ALTER TABLE fila_conteudo ADD COLUMN IF NOT EXISTS referencia_ordenacao TIMESTAMPTZ;'
    );
    await runStep(
      'Adicionar coluna iniciado_em em fila_conteudo',
      'ALTER TABLE fila_conteudo ADD COLUMN IF NOT EXISTS iniciado_em TIMESTAMPTZ;'
    );
    await runStep(
      'Adicionar coluna processado_em em fila_conteudo',
      'ALTER TABLE fila_conteudo ADD COLUMN IF NOT EXISTS processado_em TIMESTAMPTZ;'
    );
    await runStep(
      'Adicionar coluna motivo_status em fila_conteudo',
      'ALTER TABLE fila_conteudo ADD COLUMN IF NOT EXISTS motivo_status TEXT;'
    );
    await runStep(
      'Preencher item_key legado em fila_conteudo',
      'UPDATE fila_conteudo SET item_key = link WHERE item_key IS NULL AND link IS NOT NULL;'
    );
    await runStep(
      'Cancelar duplicatas ativas legadas em fila_conteudo antes do índice único',
      `WITH duplicatas AS (
         SELECT id,
                ROW_NUMBER() OVER (
                  PARTITION BY integracao_id, item_key
                  ORDER BY data_publicacao_original ASC NULLS LAST, id ASC
                ) AS rn
         FROM fila_conteudo
         WHERE item_key IS NOT NULL AND status IN ('pendente', 'processando')
       )
       UPDATE fila_conteudo
       SET status = 'cancelado',
           motivo_status = 'Duplicata legada removida na migração'
       WHERE id IN (SELECT id FROM duplicatas WHERE rn > 1);`
    );
    await runStep(
      'Criar índice único parcial idx_fila_conteudo_unique_ativo',
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_fila_conteudo_unique_ativo ON fila_conteudo (integracao_id, item_key) WHERE item_key IS NOT NULL AND status IN ('pendente', 'processando');"
    );
    await runStep(
      'Criar índice idx_fila_conteudo_prioridade',
      'CREATE INDEX IF NOT EXISTS idx_fila_conteudo_prioridade ON fila_conteudo (integracao_id, status, prioridade ASC, referencia_ordenacao ASC, data_publicacao_original ASC, id ASC);'
    );
    await runStep(
      'Criar índice idx_fila_conteudo_processado_em',
      'CREATE INDEX IF NOT EXISTS idx_fila_conteudo_processado_em ON fila_conteudo (integracao_id, processado_em DESC);'
    );
    await runStep('Criar tabela fila_conteudo_entregas', `
      CREATE TABLE IF NOT EXISTS fila_conteudo_entregas (
          id SERIAL PRIMARY KEY,
          fila_conteudo_id INTEGER NOT NULL REFERENCES fila_conteudo(id) ON DELETE CASCADE,
          integracao_id INTEGER NOT NULL REFERENCES integracoes(id) ON DELETE CASCADE,
          grupo_id INTEGER NOT NULL REFERENCES grupos(id) ON DELETE CASCADE,
          item_key TEXT NOT NULL,
          link TEXT NOT NULL,
          status VARCHAR(30) NOT NULL,
          erro_mensagem TEXT,
          provider_message_id TEXT,
          tentado_em TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
          concluido_em TIMESTAMPTZ,
          UNIQUE(fila_conteudo_id, grupo_id)
      );
    `);
    await runStep(
      'Criar índice idx_fila_conteudo_entregas_integracao_grupo',
      'CREATE INDEX IF NOT EXISTS idx_fila_conteudo_entregas_integracao_grupo ON fila_conteudo_entregas (integracao_id, grupo_id, item_key);'
    );
    await runStep(
      'Criar índice idx_fila_conteudo_entregas_status',
      'CREATE INDEX IF NOT EXISTS idx_fila_conteudo_entregas_status ON fila_conteudo_entregas (integracao_id, status);'
    );
    await runStep('Criar tabela integracao_item_grupo_historico', `
      CREATE TABLE IF NOT EXISTS integracao_item_grupo_historico (
          id SERIAL PRIMARY KEY,
          integracao_id INTEGER NOT NULL REFERENCES integracoes(id) ON DELETE CASCADE,
          grupo_id INTEGER NOT NULL REFERENCES grupos(id) ON DELETE CASCADE,
          item_key TEXT NOT NULL,
          guid TEXT,
          ultimo_link TEXT NOT NULL,
          ultimo_titulo TEXT,
          ultimo_status VARCHAR(30) NOT NULL,
          ultimo_enviado_em TIMESTAMPTZ,
          ultima_tentativa_em TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
          total_envios INTEGER NOT NULL DEFAULT 0,
          ultimo_erro TEXT,
          revisao_pendente BOOLEAN NOT NULL DEFAULT false,
          atualizado_em TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(integracao_id, grupo_id, item_key)
      );
    `);
    await runStep(
      'Criar índice idx_integracao_item_grupo_hist_lookup',
      'CREATE INDEX IF NOT EXISTS idx_integracao_item_grupo_hist_lookup ON integracao_item_grupo_historico (integracao_id, item_key);'
    );
    await runStep(
      'Criar índice idx_integracao_item_grupo_hist_revisao',
      'CREATE INDEX IF NOT EXISTS idx_integracao_item_grupo_hist_revisao ON integracao_item_grupo_historico (integracao_id, revisao_pendente) WHERE revisao_pendente = true;'
    );

    console.log('✅ Todas as tabelas, migrações e índices foram verificados e sincronizados com sucesso.');

    // Criar Usuário Admin Padrão se não existir
    const adminEmail = process.env.ADMIN_EMAIL || 'admin@isentidos.com.br';
    const adminPassword = process.env.ADMIN_PASSWORD || 'admin123';

    const userRes = await client.query('SELECT id FROM usuarios WHERE email = $1', [adminEmail]);
    if (userRes.rowCount === 0) {
      const salt = await bcrypt.genSalt(10);
      const hash = await bcrypt.hash(adminPassword, salt);
      await client.query(
        'INSERT INTO usuarios (email, senha_hash) VALUES ($1, $2)',
        [adminEmail, hash]
      );
      console.log(`👤 Usuário administrador padrão criado (${adminEmail}).`);
    }

  } catch (error) {
    console.error('❌ Erro ao inicializar banco de dados:', error);
    throw error;
  } finally {
    client.release();
  }
}

export async function query(text: string, params?: any[]) {
  return pool.query(text, params);
}
