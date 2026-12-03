const express = require('express');
const cors = require('cors');
const { Pool, types } = require('pg');
const jwt = require('jsonwebtoken');
require('dotenv').config();
const planilha = require('./planilha');

// Colunas DATE voltam como texto 'AAAA-MM-DD' (sem conversão de fuso)
types.setTypeParser(1082, v => v);

const app = express();
const port = process.env.PORT || 3001;

const allowedOrigins = [
    'http://localhost:3000',
    'http://localhost:5173',
    'https://www.sup-ia.com',
    'https://www.postecount.sup-ia.com',
    /\.railway\.app$/
];
app.use(cors({
    origin: function(origin, callback) {
        if (!origin) return callback(null, true);
        const isAllowed = allowedOrigins.some(o => o instanceof RegExp ? o.test(origin) : o === origin);
        if (isAllowed) callback(null, true);
        else callback(new Error('Bloqueado pela política de CORS'));
    },
    credentials: true
}));
app.use(express.json({ limit: '10mb' }));

// PGSSL=disable só para banco local de teste; no Railway fica como sempre foi
const sslConfig = process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false };

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: sslConfig
});

const hubPool = new Pool({
    connectionString: process.env.HUB_DATABASE_URL,
    ssl: sslConfig
});

// --- CRIAÇÃO E MIGRAÇÃO AUTOMÁTICA ---
async function initDB() {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS projetos (
                id SERIAL PRIMARY KEY,
                ns VARCHAR(10) NOT NULL,
                data_registro VARCHAR(20) NOT NULL,
                postes JSONB NOT NULL DEFAULT '[]',
                total NUMERIC(10,2) NOT NULL DEFAULT 0,
                categorias_globais JSONB NOT NULL DEFAULT '[]',
                topografo VARCHAR(50) DEFAULT '',
                ambiental VARCHAR(10) DEFAULT 'NÃO',
                servidao VARCHAR(10) DEFAULT '',
                km_valor NUMERIC(10,2) DEFAULT 0,
                criado_em TIMESTAMP DEFAULT NOW()
            );
        `);
        const cols = ['topografo VARCHAR(50) DEFAULT \'\'', 'ambiental VARCHAR(10) DEFAULT \'NÃO\'', 'servidao VARCHAR(10) DEFAULT \'\'', 'km_valor NUMERIC(10,2) DEFAULT 0'];
        const names = ['topografo', 'ambiental', 'servidao', 'km_valor'];
        for (let i = 0; i < names.length; i++) {
            await pool.query(`ALTER TABLE projetos ADD COLUMN IF NOT EXISTS ${names[i]} ${cols[i].split(' ').slice(1).join(' ')}`).catch(() => {});
        }
        await pool.query(`ALTER TABLE projetos ADD COLUMN IF NOT EXISTS user_id BIGINT`).catch(() => {});
        await pool.query(`ALTER TABLE projetos ADD COLUMN IF NOT EXISTS empresa VARCHAR(255)`).catch(() => {});
        await pool.query(`
            CREATE TABLE IF NOT EXISTS empresa_configs (
                id SERIAL PRIMARY KEY,
                empresa VARCHAR(255) NOT NULL,
                tipo VARCHAR(50) NOT NULL,
                valores JSONB NOT NULL DEFAULT '[]',
                updated_at TIMESTAMP DEFAULT NOW(),
                UNIQUE(empresa, tipo)
            );
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS notas (
                id SERIAL PRIMARY KEY,
                ns VARCHAR(10) NOT NULL,
                topografo VARCHAR(50) NOT NULL,
                user_id BIGINT,
                user_email VARCHAR(255),
                empresa VARCHAR(255),
                aba VARCHAR(100),
                projeto_id INTEGER,
                us NUMERIC(10,2),
                ambiental_servidao VARCHAR(20),
                data_entrada DATE,
                data_fechamento DATE,
                us_ok BOOLEAN NOT NULL DEFAULT FALSE,
                gedex_ok BOOLEAN NOT NULL DEFAULT FALSE,
                gedex_ok_em TIMESTAMPTZ,
                planilha_linha INTEGER,
                planilha_escrito JSONB NOT NULL DEFAULT '{}',
                planilha_status VARCHAR(20) NOT NULL DEFAULT 'pendente',
                planilha_erro TEXT,
                criado_em TIMESTAMPTZ DEFAULT NOW(),
                atualizado_em TIMESTAMPTZ DEFAULT NOW()
            );
        `);
        await pool.query(`ALTER TABLE projetos ADD COLUMN IF NOT EXISTS nota_id INTEGER`).catch(() => {});
        await pool.query(`ALTER TABLE projetos ADD COLUMN IF NOT EXISTS kaffa BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
        await pool.query(`ALTER TABLE notas ADD COLUMN IF NOT EXISTS kaffa BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
        await pool.query(`ALTER TABLE notas ADD COLUMN IF NOT EXISTS repetida BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
        console.log('✅ Tabela "projetos" verificada/migrada.');
        console.log('✅ Tabela "empresa_configs" verificada/criada.');
        console.log('✅ Tabela "notas" verificada/criada.');
        console.log(planilha.configurada()
            ? '✅ Planilha de produção configurada.'
            : 'ℹ️  Planilha de produção não configurada (notas ficam só no app).');
    } catch (err) {
        console.error('❌ Erro ao criar tabela:', err.message);
    }
}
initDB();

// --- HEALTH ---
app.get('/', (req, res) => {
    res.json({ success: true, message: 'API Contagem Croqui rodando!' });
});

// --- VALIDAÇÃO DE TOKEN DO HUB ---
app.get('/api/auth/validate', async (req, res) => {
    const auth = req.headers.authorization;
    if (!auth) return res.status(401).json({ error: 'Token ausente' });

    const token = auth.split(' ')[1];
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const result = await hubPool.query(`SELECT token_version FROM users WHERE id = $1`, [decoded.user_id]);
        const user = result.rows[0];
        if (!user) return res.status(401).json({ error: 'Usuário não encontrado' });
        if (user.token_version !== decoded.token_version) return res.status(401).json({ error: 'Sessão encerrada' });
        res.json({ ok: true, user: decoded });
    } catch (err) {
        res.status(401).json({ error: 'Token inválido ou expirado' });
    }
});

// --- MIDDLEWARE ---
async function requireAuth(req, res, next) {
    const auth = req.headers.authorization;
    if (!auth) return res.status(401).json({ error: 'Token ausente' });

    const token = auth.split(' ')[1];
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const result = await hubPool.query(`SELECT token_version, email FROM users WHERE id = $1`, [decoded.user_id]);
        const user = result.rows[0];
        if (!user) return res.status(401).json({ error: 'Usuário não encontrado' });
        if (user.token_version !== decoded.token_version) return res.status(401).json({ error: 'Sessão encerrada' });
        // O token do hub não traz o e-mail; ele vem do cadastro do hub (define a aba da planilha).
        if (!decoded.email && user.email) decoded.email = user.email;
        req.userDecoded = decoded;
        next();
    } catch (err) {
        res.status(401).json({ error: 'Token inválido ou expirado' });
    }
}

// --- ROTAS ---

app.get('/api/projetos', requireAuth, async (req, res) => {
    try {
        const { de, ate } = req.query;
        const user = req.userDecoded;
        const params = [];
        const conditions = [];

        // Filtra por empresa, exceto admin
        if (user.role !== 'admin') {
            params.push(user.empresa || null);
            conditions.push(`empresa = $${params.length}`);
        }

        if (de) {
            params.push(de);
            conditions.push(`criado_em >= TO_TIMESTAMP($${params.length}, 'DD/MM/YYYY')`);
        }
        if (ate) {
            params.push(ate);
            conditions.push(`criado_em < TO_TIMESTAMP($${params.length}, 'DD/MM/YYYY') + INTERVAL '1 day'`);
        }

        let query = 'SELECT * FROM projetos';
        if (conditions.length > 0) query += ' WHERE ' + conditions.join(' AND ');
        query += ' ORDER BY criado_em DESC';

        const result = await pool.query(query, params);
        res.json({ success: true, projetos: result.rows });
    } catch (error) {
        console.error('Erro GET /api/projetos:', error.message);
        res.status(500).json({ success: false, error: 'Erro ao buscar projetos.' });
    }
});

app.post('/api/projetos', requireAuth, async (req, res) => {
    try {
        const { ns, data_registro, postes, total, categorias_globais, topografo, ambiental, servidao, km_valor, nota_id, data_entrada } = req.body;
        // Kaffa: vai para o Kaffa, sem somatório de US; salva igual no banco/histórico
        const kaffa = req.body.kaffa === true;
        const user = req.userDecoded;

        const errors = [];

        // Contagem aberta a partir de uma nota da lista (etapa 1)
        let nota = null;
        if (nota_id !== undefined && nota_id !== null && nota_id !== '') {
            nota = await buscarNota(nota_id);
            if (!nota || !podeMexerNaNota(user, nota)) {
                return res.status(404).json({ success: false, errors: ['Nota não encontrada.'] });
            }
            if (nota.ns !== ns) errors.push('A NS da contagem é diferente da NS da nota.');
            if (!dataISOValida(data_entrada)) errors.push('Informe a data de entrada.');
        }

        if (!ns || !/^\d{10}$/.test(ns)) {
            errors.push('NS deve ter exatamente 10 dígitos numéricos.');
        }

        const topografoStr = (topografo || '').toString().trim();
        if (!topografoStr || topografoStr.length > 50) {
            errors.push('Topógrafo é obrigatório e deve ter no máximo 50 caracteres.');
        }

        if (!Array.isArray(categorias_globais)) {
            errors.push('Categorias deve ser um array.');
        }

        if (!Array.isArray(postes)) {
            errors.push('Postes deve ser um array.');
        } else if (postes.length > 500) {
            errors.push('Máximo de 500 postes permitidos por projeto.');
        } else {
            const tiposPosteValidos = ['projetado', 'existente', 'rural'];
            for (let i = 0; i < postes.length; i++) {
                const p = postes[i];
                if (!p || typeof p.x !== 'number' || typeof p.y !== 'number' || isNaN(p.x) || isNaN(p.y)) {
                    errors.push(`Poste na posição ${i} possui coordenadas (x, y) inválidas.`);
                    break;
                }
                if (!tiposPosteValidos.includes(p.tipo)) {
                    errors.push(`Poste na posição ${i} possui tipo inválido. Permitidos: projetado, existente, rural.`);
                    break;
                }
            }
        }

        // No Kaffa o ambiental é opcional (vazio = não informado)
        if (ambiental !== 'SIM' && ambiental !== 'NÃO' && !(kaffa && !ambiental)) {
            errors.push('Ambiental deve ser SIM ou NÃO.');
        }

        if (servidao && !['SST', 'SSC', 'SSTC'].includes(servidao)) {
            errors.push('Servidão deve ser SST, SSC, SSTC ou vazio.');
        }

        const kmParsed = parseFloat(km_valor) || 0;
        if (kmParsed < 0) errors.push('KM valor não pode ser negativo.');

        const totalParsed = kaffa ? 0 : (parseFloat(total) || 0);
        if (totalParsed < 0) errors.push('Total não pode ser negativo.');

        if (errors.length > 0) {
            return res.status(400).json({ success: false, errors });
        }

        const userId = user ? user.user_id : null;
        const empresa = user ? (user.empresa || null) : null;

        const valores = [ns, data_registro, JSON.stringify(postes), totalParsed, JSON.stringify(categorias_globais),
             topografoStr, ambiental || '', servidao || '', kmParsed, userId, empresa, nota ? nota.id : null, kaffa];

        // Nota recontada: substitui a contagem anterior dela no histórico
        // (senão a mesma NS somaria duas vezes no relatório).
        let result = { rows: [] };
        if (nota && nota.projeto_id) {
            result = await pool.query(
                `UPDATE projetos SET ns = $1, data_registro = $2, postes = $3, total = $4, categorias_globais = $5,
                        topografo = $6, ambiental = $7, servidao = $8, km_valor = $9, user_id = $10, empresa = $11,
                        nota_id = $12, kaffa = $13
                 WHERE id = $14 AND nota_id = $12 RETURNING *`,
                [...valores, nota.projeto_id]
            );
        }
        if (!result.rows.length) {
            result = await pool.query(
                `INSERT INTO projetos (ns, data_registro, postes, total, categorias_globais, topografo, ambiental, servidao, km_valor, user_id, empresa, nota_id, kaffa)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
                valores
            );
        }
        const projeto = result.rows[0];

        if (!nota) {
            return res.status(201).json({ success: true, projeto });
        }

        // Fecha a nota: US, ambiental/servidão, datas, Kaffa -> planilha
        await pool.query(
            `UPDATE notas SET projeto_id = $2, us = $3, ambiental_servidao = $4, data_entrada = $5,
                    data_fechamento = $6, us_ok = TRUE, topografo = $7, kaffa = $8, atualizado_em = NOW()
             WHERE id = $1`,
            [nota.id, projeto.id, kaffa ? null : Math.round(totalParsed * 100) / 100,
             planilha.textoAmbiental(ambiental, servidao), data_entrada, planilha.hojeISO(), topografoStr, kaffa]
        );
        // Recontagem/troca de Kaffa: a pessoa está refazendo, então US, OBS e
        // data de fechamento seguem o que ela acabou de salvar.
        const forcar = !nota.us_ok ? [] : ['us', 'ambiental', 'data_entrada']
            .concat(kaffa !== nota.kaffa ? ['obs', 'data_fechamento'] : []);
        const notaAtualizada = await sincronizarEGravar(nota.id, { forcar });
        res.status(201).json({ success: true, projeto, nota: notaAtualizada });
    } catch (error) {
        console.error('Erro POST /api/projetos:', error.message);
        res.status(500).json({ success: false, error: 'Erro ao salvar projeto.' });
    }
});

app.delete('/api/projetos/:id', requireAuth, async (req, res) => {
    try {
        const { id } = req.params;
        await pool.query('DELETE FROM projetos WHERE id = $1', [id]);
        res.json({ success: true, message: 'Projeto removido.' });
    } catch (error) {
        console.error('Erro DELETE /api/projetos:', error.message);
        res.status(500).json({ success: false, error: 'Erro ao apagar projeto.' });
    }
});

// =====================================================================
// NOTAS (etapa 1: NS + topógrafo -> lista com US e Gedex -> planilha)
// =====================================================================

function dataISOValida(v) {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const d = new Date(v + 'T00:00:00Z');
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

function podeMexerNaNota(user, nota) {
    if (!user || !nota) return false;
    if (user.role === 'admin') return true;
    if (user.role === 'admin_empresa') return Boolean(nota.empresa) && nota.empresa === user.empresa;
    return String(nota.user_id) === String(user.user_id);
}

async function buscarNota(id) {
    const n = parseInt(id, 10);
    if (!Number.isInteger(n) || n <= 0) return null;
    const r = await pool.query('SELECT * FROM notas WHERE id = $1', [n]);
    return r.rows[0] || null;
}

/** Linhas da mesma aba que já pertencem a outras notas. */
async function linhasDeOutrasNotas(nota) {
    if (!nota.aba) return new Set();
    const r = await pool.query(
        `SELECT planilha_linha FROM notas WHERE aba = $1 AND id <> $2 AND planilha_linha IS NOT NULL`,
        [nota.aba, nota.id]
    );
    return new Set(r.rows.map(x => x.planilha_linha));
}

/**
 * Leva a nota para a planilha e grava o resultado na própria nota.
 * Roda na fila da aba: relê a nota lá dentro para usar o estado mais novo
 * (ex.: Gedex marcado e desmarcado em sequência).
 */
async function sincronizarEGravar(notaId, opcoes = {}) {
    const inicial = await buscarNota(notaId);
    if (!inicial) return null;
    return planilha.naFila(inicial.aba || '-sem-aba-', async () => {
        const nota = await buscarNota(notaId);
        if (!nota) return null;
        try {
            const ocupadas = await linhasDeOutrasNotas(nota);
            const r = await planilha.sincronizarNota(nota, { ...opcoes, ocupadas });
            const upd = await pool.query(
                `UPDATE notas SET planilha_status = $2, planilha_erro = $3, planilha_linha = $4,
                        planilha_escrito = $5, atualizado_em = NOW()
                 WHERE id = $1 RETURNING *`,
                [nota.id, r.status, r.erro, r.linha, JSON.stringify(r.escrito || {})]
            );
            return upd.rows[0];
        } catch (err) {
            console.error(`Erro planilha (nota ${nota.id}, NS ${nota.ns}):`, err.message);
            const upd = await pool.query(
                `UPDATE notas SET planilha_status = 'erro', planilha_erro = $2, atualizado_em = NOW()
                 WHERE id = $1 RETURNING *`,
                [nota.id, err.message]
            );
            return upd.rows[0];
        }
    });
}

/**
 * A NS já apareceu antes (outra nota, contagem do histórico ou linha da
 * planilha que não é a desta nota)?
 */
async function nsRepetida(ns, nota) {
    const id = nota ? nota.id : null;
    const r = await pool.query(
        `SELECT
            (SELECT COUNT(*) FROM notas WHERE ns = $1 AND ($2::int IS NULL OR id <> $2)) AS notas,
            (SELECT COUNT(*) FROM projetos WHERE ns = $1 AND ($2::int IS NULL OR nota_id IS NULL OR nota_id <> $2)) AS projetos`,
        [ns, id]
    );
    if (Number(r.rows[0].notas) > 0 || Number(r.rows[0].projetos) > 0) return true;
    try {
        const naPlanilha = await planilha.ocorrenciasNaPlanilha(ns);
        return naPlanilha.some(o => !(nota && o.aba === nota.aba && o.linha === nota.planilha_linha));
    } catch {
        return false;
    }
}

// Início do dia de hoje em Brasília (sem horário de verão desde 2019)
function inicioDeHojeBrasilia() {
    return `${planilha.hojeISO()}T00:00:00-03:00`;
}

app.get('/api/notas/config', requireAuth, (req, res) => {
    const user = req.userDecoded;
    const aba = planilha.abaDoUsuario(user.email);
    res.json({
        success: true,
        usaNotas: Boolean(aba) || user.role === 'admin',
        aba,
        planilhaConfigurada: planilha.configurada(),
    });
});

// Lista: notas sem Gedex OK + as que ganharam Gedex OK hoje
// (estas somem no dia seguinte, depois do expediente).
app.get('/api/notas', requireAuth, async (req, res) => {
    try {
        const user = req.userDecoded;
        const params = [inicioDeHojeBrasilia()];
        let filtro = '';
        if (user.role === 'admin') {
            // vê todas
        } else if (user.role === 'admin_empresa') {
            params.push(user.empresa || null);
            filtro = ` AND empresa = $${params.length}`;
        } else {
            params.push(user.user_id);
            filtro = ` AND user_id = $${params.length}`;
        }
        const r = await pool.query(
            `SELECT * FROM notas
             WHERE (gedex_ok = FALSE OR gedex_ok_em >= $1)${filtro}
             ORDER BY criado_em ASC, id ASC`,
            params
        );

        // Reenvio automático, em segundo plano, do que falhou há mais de 1 minuto
        const umMinuto = Date.now() - 60000;
        r.rows
            .filter(n => (n.planilha_status === 'erro' || n.planilha_status === 'pendente') &&
                         new Date(n.atualizado_em).getTime() < umMinuto)
            .slice(0, 5)
            .forEach(n => sincronizarEGravar(n.id).catch(() => {}));

        res.json({ success: true, notas: r.rows });
    } catch (error) {
        console.error('Erro GET /api/notas:', error.message);
        res.status(500).json({ success: false, error: 'Erro ao buscar notas.' });
    }
});

// Todas as vezes que uma NS apareceu: notas do app, contagens do histórico
// e linhas da planilha (todas as abas).
app.get('/api/notas/ocorrencias', requireAuth, async (req, res) => {
    try {
        const user = req.userDecoded;
        const ns = String(req.query.ns || '').trim();
        if (!/^\d{10}$/.test(ns)) return res.status(400).json({ success: false, error: 'NS inválida.' });
        const params = [ns];
        let filtro = '';
        if (user.role !== 'admin') {
            params.push(user.empresa || null);
            filtro = ` AND empresa = $2`;
        }
        const [notasR, projR, naPlanilha] = await Promise.all([
            pool.query(
                `SELECT id, ns, topografo, aba, user_email, us, kaffa, ambiental_servidao, data_entrada,
                        data_fechamento, us_ok, gedex_ok, planilha_linha, planilha_status, repetida, criado_em
                 FROM notas WHERE ns = $1${filtro} ORDER BY criado_em ASC, id ASC`, params),
            pool.query(
                `SELECT id, ns, data_registro, topografo, total, ambiental, servidao, kaffa, nota_id, criado_em
                 FROM projetos WHERE ns = $1${filtro} ORDER BY criado_em ASC, id ASC`, params),
            planilha.ocorrenciasNaPlanilha(ns).catch(() => []),
        ]);
        res.json({ success: true, ns, notas: notasR.rows, historico: projR.rows, planilha: naPlanilha });
    } catch (error) {
        console.error('Erro GET /api/notas/ocorrencias:', error.message);
        res.status(500).json({ success: false, error: 'Erro ao buscar as ocorrências da NS.' });
    }
});

app.post('/api/notas', requireAuth, async (req, res) => {
    try {
        const user = req.userDecoded;
        const ns = String(req.body.ns || '').trim();
        const topografo = String(req.body.topografo || '').trim();

        const errors = [];
        if (!/^\d{10}$/.test(ns)) errors.push('NS deve ter exatamente 10 dígitos numéricos.');
        if (!topografo || topografo.length > 50) errors.push('Topógrafo é obrigatório e deve ter no máximo 50 caracteres.');
        if (errors.length) return res.status(400).json({ success: false, errors });

        // NS que já apareceu (planilha ou banco) entra mesmo assim, numa linha
        // nova da planilha, marcada como repetida (laranja).
        const repetida = await nsRepetida(ns, null);

        const aba = planilha.abaDoUsuario(user.email);
        const status = aba ? 'pendente' : 'sem_planilha';
        const ins = await pool.query(
            `INSERT INTO notas (ns, topografo, user_id, user_email, empresa, aba, planilha_status, repetida)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
            [ns, topografo, user.user_id, user.email || null, user.empresa || null, aba, status, repetida]
        );
        const nota = await sincronizarEGravar(ins.rows[0].id);
        res.status(201).json({ success: true, nota });
    } catch (error) {
        console.error('Erro POST /api/notas:', error.message);
        res.status(500).json({ success: false, error: 'Erro ao criar nota.' });
    }
});

app.patch('/api/notas/:id/gedex', requireAuth, async (req, res) => {
    try {
        const nota = await buscarNota(req.params.id);
        if (!nota || !podeMexerNaNota(req.userDecoded, nota)) {
            return res.status(404).json({ success: false, error: 'Nota não encontrada.' });
        }
        const ok = req.body.ok === true;
        await pool.query(
            `UPDATE notas SET gedex_ok = $2, gedex_ok_em = CASE WHEN $2 THEN NOW() ELSE NULL END, atualizado_em = NOW()
             WHERE id = $1`,
            [nota.id, ok]
        );
        const atualizada = await sincronizarEGravar(nota.id);
        res.json({ success: true, nota: atualizada });
    } catch (error) {
        console.error('Erro PATCH /api/notas/:id/gedex:', error.message);
        res.status(500).json({ success: false, error: 'Erro ao atualizar Gedex.' });
    }
});

app.post('/api/notas/:id/sincronizar', requireAuth, async (req, res) => {
    try {
        const nota = await buscarNota(req.params.id);
        if (!nota || !podeMexerNaNota(req.userDecoded, nota)) {
            return res.status(404).json({ success: false, error: 'Nota não encontrada.' });
        }
        // Pedido explícito da pessoa: se a linha sumiu, lança numa linha nova.
        const atualizada = await sincronizarEGravar(nota.id, { linhaNova: true });
        res.json({ success: true, nota: atualizada });
    } catch (error) {
        console.error('Erro POST /api/notas/:id/sincronizar:', error.message);
        res.status(500).json({ success: false, error: 'Erro ao reenviar para a planilha.' });
    }
});

// Exclui a nota (também depois de concluída).
// Na planilha, apaga só as células que o app escreveu; se a linha tiver algo
// digitado à mão, não mexe nela e devolve um aviso.
// ?historico=1 apaga também a(s) contagem(ns) desta nota no histórico.
app.delete('/api/notas/:id', requireAuth, async (req, res) => {
    try {
        const nota = await buscarNota(req.params.id);
        if (!nota || !podeMexerNaNota(req.userDecoded, nota)) {
            return res.status(404).json({ success: false, error: 'Nota não encontrada.' });
        }
        const apagarHistorico = req.query.historico === '1';
        const resultado = await planilha.naFila(nota.aba || '-sem-aba-', async () => {
            const atual = await buscarNota(nota.id);
            if (!atual) return { limpou: false };
            let limpeza = { limpou: false };
            try {
                limpeza = await planilha.limparNota(atual, await linhasDeOutrasNotas(atual));
            } catch (err) {
                console.error(`Erro ao limpar planilha (nota ${atual.id}):`, err.message);
                limpeza = { limpou: false, erro: err.message };
            }
            if (apagarHistorico) {
                await pool.query('DELETE FROM projetos WHERE nota_id = $1', [atual.id]);
            } else {
                await pool.query('UPDATE projetos SET nota_id = NULL WHERE nota_id = $1', [atual.id]);
            }
            await pool.query('DELETE FROM notas WHERE id = $1', [atual.id]);
            return limpeza;
        });
        res.json({
            success: true,
            limpouPlanilha: resultado.limpou,
            avisoPlanilha: resultado.aviso || null,
            erroPlanilha: resultado.erro || null,
        });
    } catch (error) {
        console.error('Erro DELETE /api/notas/:id:', error.message);
        res.status(500).json({ success: false, error: 'Erro ao apagar nota.' });
    }
});

// Editar a nota (também depois de concluída). Os campos mudados aqui são
// gravados na planilha por cima do que estiver lá (pedido explícito da pessoa)
// e também na contagem ligada a ela no histórico.
app.patch('/api/notas/:id', requireAuth, async (req, res) => {
    try {
        const nota = await buscarNota(req.params.id);
        if (!nota || !podeMexerNaNota(req.userDecoded, nota)) {
            return res.status(404).json({ success: false, error: 'Nota não encontrada.' });
        }
        const b = req.body || {};
        const ns = b.ns !== undefined ? String(b.ns).trim() : nota.ns;
        const topografo = b.topografo !== undefined ? String(b.topografo).trim() : nota.topografo;

        const errors = [];
        if (!/^\d{10}$/.test(ns)) errors.push('NS deve ter exatamente 10 dígitos numéricos.');
        if (!topografo || topografo.length > 50) errors.push('Topógrafo é obrigatório e deve ter no máximo 50 caracteres.');

        // Campos da contagem: só existem depois que a contagem (ou Kaffa) foi salva
        let { data_entrada, us, ambiental_servidao, kaffa } = nota;
        data_entrada = data_entrada ? String(data_entrada).slice(0, 10) : null;
        if (nota.us_ok) {
            if (b.kaffa !== undefined) kaffa = b.kaffa === true;
            if (b.data_entrada !== undefined) {
                if (!dataISOValida(b.data_entrada)) errors.push('Data de entrada inválida.');
                else data_entrada = b.data_entrada;
            }
            if (b.ambiental !== undefined) {
                const amb = String(b.ambiental || '');
                const serv = String(b.servidao || '');
                if (!['SIM', 'NÃO', ''].includes(amb) || (amb === '' && !kaffa)) errors.push('Ambiental deve ser SIM ou NÃO.');
                else if (serv && !['SST', 'SSC', 'SSTC'].includes(serv)) errors.push('Servidão deve ser SST, SSC, SSTC ou vazio.');
                else if (serv && amb !== 'SIM') errors.push('Servidão só existe com ambiental SIM.');
                else ambiental_servidao = planilha.textoAmbiental(amb, serv);
            }
            if (kaffa) {
                us = null;
            } else if (b.us !== undefined) {
                const n = parseFloat(String(b.us).replace(',', '.'));
                if (Number.isNaN(n) || n < 0) errors.push('US inválida.');
                else us = Math.round(n * 100) / 100;
            } else if (nota.kaffa && us === null) {
                errors.push('Informe a US (a nota deixou de ser Kaffa).');
            }
        }
        if (errors.length) return res.status(400).json({ success: false, errors });

        // O que mudou -> gravar por cima na planilha
        const forcar = [];
        if (ns !== nota.ns) forcar.push('ns');
        if (topografo !== nota.topografo) forcar.push('topografo');
        const entradaAntes = nota.data_entrada ? String(nota.data_entrada).slice(0, 10) : null;
        if (data_entrada !== entradaAntes) forcar.push('data_entrada');
        if (ambiental_servidao !== nota.ambiental_servidao) forcar.push('ambiental');
        const usAntes = nota.us === null ? null : Number(nota.us);
        if (kaffa !== nota.kaffa) forcar.push('us', 'data_fechamento', 'obs');
        else if (us !== usAntes) forcar.push('us');

        const repetida = ns !== nota.ns ? await nsRepetida(ns, nota) : nota.repetida;

        await pool.query(
            `UPDATE notas SET ns = $2, topografo = $3, data_entrada = $4, us = $5, ambiental_servidao = $6,
                    kaffa = $7, repetida = $8, atualizado_em = NOW()
             WHERE id = $1`,
            [nota.id, ns, topografo, data_entrada, us, ambiental_servidao, kaffa, repetida]
        );

        // Contagem(ns) desta nota no histórico
        if (nota.us_ok) {
            const amb = ambiental_servidao === null ? '' : (ambiental_servidao === 'NÃO' ? 'NÃO' : 'SIM');
            const serv = ambiental_servidao && ambiental_servidao.startsWith('VA-') ? ambiental_servidao.slice(3) : '';
            await pool.query(
                `UPDATE projetos SET ns = $2, topografo = $3, ambiental = $4, servidao = $5,
                        total = $6, kaffa = $7
                 WHERE nota_id = $1`,
                [nota.id, ns, topografo, amb, serv, kaffa ? 0 : (us || 0), kaffa]
            );
        } else {
            await pool.query(`UPDATE projetos SET ns = $2, topografo = $3 WHERE nota_id = $1`, [nota.id, ns, topografo]);
        }

        const opcoes = { forcar };
        if (repetida !== nota.repetida) opcoes.pintar = repetida;
        const atualizada = await sincronizarEGravar(nota.id, opcoes);
        res.json({ success: true, nota: atualizada });
    } catch (error) {
        console.error('Erro PATCH /api/notas/:id:', error.message);
        res.status(500).json({ success: false, error: 'Erro ao editar nota.' });
    }
});

// --- CONFIGS POR EMPRESA ---

app.get('/api/configs/:empresa/:tipo', requireAuth, async (req, res) => {
    try {
        const { empresa, tipo } = req.params;
        const tiposValidos = ['categorias', 'topografos'];
        if (!tiposValidos.includes(tipo)) return res.status(400).json({ error: 'Tipo inválido.' });

        const result = await pool.query(
            `SELECT valores FROM empresa_configs WHERE empresa = $1 AND tipo = $2`,
            [empresa, tipo]
        );
        res.json({ success: true, valores: result.rows[0]?.valores || null });
    } catch (err) {
        console.error('Erro GET /api/configs:', err.message);
        res.status(500).json({ error: 'Erro ao buscar configs.' });
    }
});

app.put('/api/configs/:empresa/:tipo', requireAuth, async (req, res) => {
    try {
        const user = req.userDecoded;
        if (!user || user.role !== 'admin_empresa') {
            return res.status(403).json({ error: 'Apenas admin_empresa pode alterar configurações.' });
        }

        if (user.empresa !== req.params.empresa) {
            return res.status(403).json({ error: 'Sem permissão para esta empresa.' });
        }

        const { empresa, tipo } = req.params;
        const tiposValidos = ['categorias', 'topografos'];
        if (!tiposValidos.includes(tipo)) return res.status(400).json({ error: 'Tipo inválido.' });

        const { valores } = req.body;
        if (!Array.isArray(valores)) return res.status(400).json({ error: 'valores deve ser um array.' });

        const sanitized = valores
            .map(v => String(v).trim().toUpperCase())
            .filter(v => v.length > 0 && v.length <= 50);

        if (sanitized.length === 0) return res.status(400).json({ error: 'Lista não pode ficar vazia.' });

        await pool.query(`
            INSERT INTO empresa_configs (empresa, tipo, valores, updated_at)
            VALUES ($1, $2, $3, NOW())
            ON CONFLICT (empresa, tipo) DO UPDATE SET valores = $3, updated_at = NOW()
        `, [empresa, tipo, JSON.stringify(sanitized)]);

        res.json({ success: true, valores: sanitized });
    } catch (err) {
        console.error('Erro PUT /api/configs:', err.message);
        res.status(500).json({ error: 'Erro ao salvar configs.' });
    }
});

app.listen(port, () => {
    console.log(`🚀 Servidor Contagem Croqui na porta ${port}`);
});
