// =====================================================================
// Integração com a planilha Google "PRODUÇÃO TOPOGRAFIA"
//
// Quem escreve é uma conta de serviço (robô) do Google. A chave dela vem
// de variável de ambiente e NUNCA deve ir para o repositório.
//
// Variáveis de ambiente:
//   PLANILHA_ID          id da planilha (trecho da URL entre /d/ e /edit)
//   PLANILHA_ABAS        e-mail de login no hub -> aba da planilha
//                        formato: "email1=ABA1;email2=ABA2" (ou JSON {"email":"ABA"})
//   GOOGLE_SA_KEY_B64    JSON da chave do robô em base64   (produção)
//   GOOGLE_SA_KEY_JSON   JSON da chave do robô em texto     (alternativa)
//   GOOGLE_SA_KEY_FILE   caminho do arquivo JSON da chave    (teste local)
//
// Regra de ouro: o app nunca apaga nem sobrescreve o que uma pessoa digitou.
// Uma célula só é escrita se estiver vazia ou se ainda tiver exatamente o
// valor que o próprio app escreveu da última vez (guardado em
// notas.planilha_escrito). A exceção é a edição feita no próprio app
// (botão Editar): os campos que a pessoa mudou ali são gravados por cima.
// ORDEM e REQC nunca são tocadas; OBS só recebe "KAFFA".
//
// Cada nota tem a SUA linha. NS repetida (já na planilha ou no banco) vai
// para uma linha nova, pintada de laranja; o app nunca reaproveita a linha
// antiga de outra ocorrência da mesma NS.
// =====================================================================

const fs = require('fs');
const jwt = require('jsonwebtoken');

const SHEETS_API = process.env.SHEETS_API_BASE || 'https://sheets.googleapis.com';
const TOKEN_URL = process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const FUSO = 'America/Sao_Paulo';

// Colunas que o app preenche. A posição real é lida do cabeçalho (linha 1)
// de cada aba; as letras abaixo são só o padrão caso o cabeçalho mude.
const CAMPOS = {
    ns:              { padrao: 'A', nomes: ['NS', 'NOTAS', 'NOTA'] },
    topografo:       { padrao: 'B', nomes: ['TOPOGRAFO'] },
    data_entrada:    { padrao: 'C', nomes: ['DATA DE ENTRADA', 'DATA ENTRADA'] },
    us:              { padrao: 'D', nomes: ['US'] },
    ambiental:       { padrao: 'E', nomes: ['AMBIENTAL/SERVIDAO', 'AMBIENTAL / SERVIDAO', 'AMBIENTAL'] },
    ordem:           { padrao: 'F', nomes: ['ORDEM'] },           // só leitura
    reqc:            { padrao: 'G', nomes: ['REQC'] },            // só leitura
    data_fechamento: { padrao: 'H', nomes: ['DATA DE FECHAMENTO', 'DATA FECHAMENTO'] },
    obs:             { padrao: 'I', nomes: ['OBS', 'OBSERVACAO', 'OBSERVACOES'] },
    gedex:           { padrao: 'J', nomes: ['GEDEX'] },
};
const TEXTO_KAFFA = 'KAFFA';
const COR_REPETIDA = { red: 1, green: 0.85, blue: 0.6 }; // laranja claro
const ULTIMA_COLUNA = 'K'; // lê até a K para achar a última linha usada

// ---------------------------------------------------------------------
// Configuração
// ---------------------------------------------------------------------
let _credenciais;
function credenciais() {
    if (_credenciais !== undefined) return _credenciais;
    let bruto = null;
    try {
        if (process.env.GOOGLE_SA_KEY_B64) {
            bruto = Buffer.from(process.env.GOOGLE_SA_KEY_B64, 'base64').toString('utf8');
        } else if (process.env.GOOGLE_SA_KEY_JSON) {
            bruto = process.env.GOOGLE_SA_KEY_JSON;
        } else if (process.env.GOOGLE_SA_KEY_FILE) {
            bruto = fs.readFileSync(process.env.GOOGLE_SA_KEY_FILE, 'utf8');
        }
        const json = bruto ? JSON.parse(bruto) : null;
        _credenciais = json && json.client_email && json.private_key ? json : null;
    } catch (err) {
        console.error('❌ Chave do robô Google inválida:', err.message);
        _credenciais = null;
    }
    return _credenciais;
}

let _abas;
function mapaAbas() {
    if (_abas) return _abas;
    _abas = {};
    const bruto = (process.env.PLANILHA_ABAS || '').trim();
    if (!bruto) return _abas;
    try {
        if (bruto.startsWith('{')) {
            const obj = JSON.parse(bruto);
            for (const [email, aba] of Object.entries(obj)) _abas[email.trim().toLowerCase()] = String(aba).trim();
        } else {
            for (const par of bruto.split(/[;\n]/)) {
                const i = par.indexOf('=');
                if (i <= 0) continue;
                _abas[par.slice(0, i).trim().toLowerCase()] = par.slice(i + 1).trim();
            }
        }
    } catch (err) {
        console.error('❌ PLANILHA_ABAS inválida:', err.message);
    }
    return _abas;
}

function configurada() {
    return Boolean(process.env.PLANILHA_ID && credenciais());
}

/** Aba da planilha em que este usuário (do hub) escreve, ou null. */
function abaDoUsuario(email) {
    if (!email) return null;
    return mapaAbas()[String(email).trim().toLowerCase()] || null;
}

// ---------------------------------------------------------------------
// Formatação (planilha está em pt_BR / America/Sao_Paulo)
// ---------------------------------------------------------------------
function hojeISO() {
    // en-CA formata como AAAA-MM-DD
    return new Intl.DateTimeFormat('en-CA', { timeZone: FUSO }).format(new Date());
}

function isoParaBR(iso) {
    if (!iso) return '';
    const [a, m, d] = String(iso).slice(0, 10).split('-');
    return `${d}/${m}/${a}`;
}

function textoAmbiental(ambiental, servidao) {
    if (ambiental === 'NÃO') return 'NÃO';
    if (ambiental !== 'SIM') return null; // Kaffa sem ambiental informado
    return servidao ? `VA-${servidao}` : 'VA';
}

function normalizar(txt) {
    return String(txt || '')
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toUpperCase().replace(/\s+/g, ' ').trim();
}

function soDigitos(txt) {
    return String(txt || '').replace(/\D/g, '');
}

function letraParaIndice(letra) {
    let n = 0;
    for (const c of letra) n = n * 26 + (c.charCodeAt(0) - 64);
    return n - 1;
}

function indiceParaLetra(i) {
    let s = '';
    i += 1;
    while (i > 0) {
        const r = (i - 1) % 26;
        s = String.fromCharCode(65 + r) + s;
        i = Math.floor((i - 1) / 26);
    }
    return s;
}

function aspasAba(aba) {
    return `'${String(aba).replace(/'/g, "''")}'`;
}

// ---------------------------------------------------------------------
// Acesso ao Google (JWT da conta de serviço -> token de acesso)
// ---------------------------------------------------------------------
let _token = null;
let _tokenExpira = 0;

async function tokenDeAcesso() {
    if (_token && Date.now() < _tokenExpira - 60000) return _token;
    const cred = credenciais();
    if (!cred) throw new Error('Chave do robô Google não configurada.');

    const agora = Math.floor(Date.now() / 1000);
    const assertion = jwt.sign(
        { iss: cred.client_email, scope: SCOPE, aud: TOKEN_URL, iat: agora, exp: agora + 3600 },
        cred.private_key,
        { algorithm: 'RS256' }
    );
    const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
        throw new Error(`Google recusou a chave do robô (${res.status}${data.error ? ': ' + data.error : ''}).`);
    }
    _token = data.access_token;
    _tokenExpira = Date.now() + (data.expires_in || 3600) * 1000;
    return _token;
}

async function chamarSheets(caminho, { method = 'GET', body } = {}) {
    const token = await tokenDeAcesso();
    const url = `${SHEETS_API}/v4/spreadsheets/${encodeURIComponent(process.env.PLANILHA_ID)}${caminho}`;
    const res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const msg = data && data.error && data.error.message ? data.error.message : `HTTP ${res.status}`;
        const err = new Error(traduzirErro(res.status, msg));
        err.status = res.status;
        throw err;
    }
    return data;
}

function traduzirErro(status, msg) {
    if (/protected/i.test(msg) || /protegid/i.test(msg)) {
        return 'A aba está protegida e o robô não foi liberado na proteção dela.';
    }
    if (status === 403) return 'O robô não tem permissão de editar a planilha.';
    if (status === 404) return 'Planilha não encontrada (confira PLANILHA_ID).';
    if (status === 429) return 'Limite de uso do Google atingido; tente de novo em 1 minuto.';
    return `Erro do Google Sheets: ${msg}`;
}

// Propriedades das abas (id e número de linhas), com cache curto
let _abasInfo = null;
let _abasInfoEm = 0;
async function infoAba(aba) {
    if (!_abasInfo || Date.now() - _abasInfoEm > 5 * 60000) {
        const data = await chamarSheets('?fields=sheets.properties(sheetId,title,gridProperties.rowCount)');
        _abasInfo = {};
        for (const s of data.sheets || []) {
            _abasInfo[s.properties.title] = {
                sheetId: s.properties.sheetId,
                linhas: (s.properties.gridProperties || {}).rowCount || 1000,
            };
        }
        _abasInfoEm = Date.now();
    }
    const info = _abasInfo[aba];
    if (!info) throw new Error(`A aba "${aba}" não existe na planilha.`);
    return info;
}

// Uma fila por aba: duas gravações na mesma aba nunca correm juntas,
// senão as duas poderiam escolher a mesma "próxima linha vazia".
const filas = new Map();
function naFila(aba, tarefa) {
    const anterior = filas.get(aba) || Promise.resolve();
    const proxima = anterior.catch(() => {}).then(tarefa);
    filas.set(aba, proxima.catch(() => {}));
    return proxima;
}

// ---------------------------------------------------------------------
// Leitura da aba
// ---------------------------------------------------------------------
function mapearColunas(cabecalho) {
    const nomes = (cabecalho || []).map(normalizar);
    const colunas = {};
    for (const [campo, def] of Object.entries(CAMPOS)) {
        const idx = nomes.findIndex(n => def.nomes.includes(n));
        colunas[campo] = idx >= 0 ? idx : letraParaIndice(def.padrao);
    }
    return colunas;
}

async function lerAba(aba) {
    const info = await infoAba(aba);
    const range = encodeURIComponent(`${aspasAba(aba)}!A1:${ULTIMA_COLUNA}${info.linhas}`);
    const data = await chamarSheets(`/values/${range}?valueRenderOption=FORMATTED_VALUE&majorDimension=ROWS`);
    const linhas = data.values || [];
    return { info, linhas, colunas: mapearColunas(linhas[0]) };
}

/**
 * Linha (1-based) que pertence a esta nota, ou null se a nota ainda não tem
 * linha na planilha. Nunca devolve a linha de outra ocorrência da mesma NS.
 *   - usa a linha guardada, se a NS que o app escreveu ainda está lá;
 *   - se alguém inseriu/apagou linhas acima, procura a linha que tem todos
 *     os valores que o app escreveu para esta nota.
 * Retorna { linha, sumiu }: sumiu = a nota já foi lançada, mas a linha dela
 * não foi encontrada (apagada ou alterada à mão).
 */
function acharLinhaDaNota(linhas, colunas, nota, ocupadas = new Set()) {
    const escrito = nota.planilha_escrito || {};
    const pref = nota.planilha_linha;
    // Notas da versão anterior podiam "adotar" uma linha com a NS digitada à
    // mão sem escrever a NS: para elas vale a NS da própria nota.
    const nsApp = soDigitos(escrito.ns) || (pref ? soDigitos(nota.ns) : '');
    if (!nsApp) return { linha: null, sumiu: false }; // nunca foi lançada
    const nsDaLinha = (i) => soDigitos((linhas[i] || [])[colunas.ns]);
    if (pref && pref >= 2 && nsDaLinha(pref - 1) === nsApp) {
        return { linha: pref, sumiu: false };
    }
    const campos = Object.keys(escrito).filter(c => c !== 'ns' && colunas[c] !== undefined);
    if (campos.length) {
        for (let i = linhas.length - 1; i >= 1; i--) {
            if (ocupadas.has(i + 1)) continue; // linha de outra nota (mesma NS repetida)
            const row = linhas[i] || [];
            if (nsDaLinha(i) === nsApp && campos.every(c => mesmoValor(row[colunas[c]], escrito[c]))) {
                return { linha: i + 1, sumiu: false };
            }
        }
    }
    return { linha: null, sumiu: true };
}

function ultimaLinhaUsada(linhas) {
    for (let i = linhas.length - 1; i >= 0; i--) {
        if ((linhas[i] || []).some(v => String(v || '').trim() !== '')) return i + 1;
    }
    return 1;
}

// ---------------------------------------------------------------------
// Sincronização de uma nota
// ---------------------------------------------------------------------

/** Valores que a nota deveria ter na planilha agora. null = deixar vazio. */
function valoresDesejados(nota) {
    const v = {
        ns: Number(nota.ns),
        topografo: nota.topografo,
        data_entrada: null,
        us: null,
        ambiental: null,
        data_fechamento: null,
        obs: null,
        gedex: nota.gedex_ok ? 'OK' : null,
    };
    if (nota.us_ok) {
        v.data_entrada = nota.data_entrada ? isoParaBR(nota.data_entrada) : null;
        v.ambiental = nota.ambiental_servidao || null;
        if (nota.kaffa) {
            // Kaffa: sem US e sem data de fechamento, como já é feito à mão
            v.obs = TEXTO_KAFFA;
        } else {
            v.us = nota.us !== null && nota.us !== undefined ? Number(nota.us) : null;
            v.data_fechamento = nota.data_fechamento ? isoParaBR(nota.data_fechamento) : null;
        }
    }
    return v;
}

function mesmoValor(atual, escrito) {
    return String(atual || '').trim() === String(escrito || '').trim();
}

const NOMES_CAMPOS = {
    ns: 'NS', topografo: 'TOPÓGRAFO', data_entrada: 'DATA DE ENTRADA', us: 'US',
    ambiental: 'AMBIENTAL/SERVIDÃO', data_fechamento: 'DATA DE FECHAMENTO', obs: 'OBS', gedex: 'GEDEX',
};

async function pintarLinha(aba, sheetId, linha, colunas, cor) {
    const ultimaCol = Math.max(...Object.values(colunas)) + 1;
    await chamarSheets(':batchUpdate', {
        method: 'POST',
        body: {
            requests: [{
                repeatCell: {
                    range: { sheetId, startRowIndex: linha - 1, endRowIndex: linha, startColumnIndex: 0, endColumnIndex: ultimaCol },
                    // sem cor = volta ao padrão da planilha
                    cell: { userEnteredFormat: cor ? { backgroundColor: cor } : {} },
                    fields: 'userEnteredFormat.backgroundColor',
                },
            }],
        },
    });
}

/**
 * Leva o estado da nota para a planilha.
 * opcoes:
 *   forcar:      campos que a pessoa mudou no Editar do app (gravam por cima)
 *   linhaNova:   se a linha da nota sumiu, lança de novo numa linha nova
 *                (só quando a pessoa pede, no botão ↻)
 *   pintar:      true/false = pinta/despinta a linha (NS repetida)
 *   ocupadas:    Set com as linhas desta aba que são de outras notas
 * Retorna { status, linha, escrito, erro } para gravar de volta na nota.
 *   status: 'ok' | 'conflito' | 'sem_planilha'
 * Lança erro se o Google falhar (quem chama grava status 'erro').
 * Quem chama deve rodar isto dentro de naFila(nota.aba, ...), relendo a nota
 * do banco lá dentro e gravando o resultado antes de sair da fila.
 */
async function sincronizarNota(nota, opcoes = {}) {
    if (!nota.aba) {
        return { status: 'sem_planilha', linha: nota.planilha_linha || null, escrito: nota.planilha_escrito || {}, erro: null };
    }
    if (!configurada()) {
        // A pessoa tem aba, mas o servidor ainda não tem a chave/ID da planilha.
        // Vira 'erro' para ser reenviada sozinha quando a configuração chegar.
        throw new Error('A planilha ainda não está configurada no servidor; a nota será enviada assim que estiver.');
    }
    const forcar = new Set(opcoes.forcar || []);

    const { info, linhas, colunas } = await lerAba(nota.aba);
    let escritoAntes = nota.planilha_escrito || {};
    const desejado = valoresDesejados(nota);

    let { linha, sumiu } = acharLinhaDaNota(linhas, colunas, nota, opcoes.ocupadas);
    if (sumiu && !opcoes.linhaNova) {
        return {
            status: 'conflito',
            linha: nota.planilha_linha || null,
            escrito: escritoAntes,
            erro: `A linha desta NS não foi encontrada na planilha (linha ${nota.planilha_linha || '?'} foi apagada ou alterada). ` +
                  'Clique em ↻ para lançar de novo numa linha nova.',
        };
    }
    const linhaNova = !linha;
    if (linhaNova) {
        escritoAntes = {}; // linha nova: nada desta nota está nela
        // depois da última linha usada e de qualquer linha que já é de outra nota
        linha = Math.max(ultimaLinhaUsada(linhas), ...(opcoes.ocupadas || [])) + 1;
        if (linha > info.linhas) {
            await chamarSheets(':batchUpdate', {
                method: 'POST',
                body: { requests: [{ appendDimension: { sheetId: info.sheetId, dimension: 'ROWS', length: 100 } }] },
            });
            info.linhas += 100;
        }
    }
    const atuais = linhaNova ? [] : (linhas[linha - 1] || []);

    const escritas = [];
    const conflitos = [];
    for (const [campo, valor] of Object.entries(desejado)) {
        const col = colunas[campo];
        const atual = atuais[col];
        const vazio = String(atual || '').trim() === '';
        const foiOApp = escritoAntes[campo] !== undefined && mesmoValor(atual, escritoAntes[campo]);

        if (valor === null) {
            // só limpa o que o próprio app escreveu (ex.: desmarcou o Gedex)
            if (!vazio && foiOApp) escritas.push({ campo, col, valor: '' });
            continue;
        }
        if (vazio || foiOApp || forcar.has(campo)) {
            if (!(foiOApp && mesmoValorDesejado(atual, valor)) || forcar.has(campo)) {
                escritas.push({ campo, col, valor });
            }
        } else if (!mesmoValorDesejado(atual, valor)) {
            conflitos.push(campo);
        }
    }

    if (escritas.length) {
        await chamarSheets('/values:batchUpdate', {
            method: 'POST',
            body: {
                valueInputOption: 'USER_ENTERED',
                data: escritas.map(e => ({
                    range: `${aspasAba(nota.aba)}!${indiceParaLetra(e.col)}${linha}`,
                    values: [[e.valor]],
                })),
            },
        });
    }

    const pintar = linhaNova ? Boolean(nota.repetida) || undefined : opcoes.pintar;
    if (pintar !== undefined) {
        await pintarLinha(nota.aba, info.sheetId, linha, colunas, pintar ? COR_REPETIDA : null);
    }

    // Relê a linha para guardar exatamente como o Google formatou o que
    // escrevemos (ex.: 2.15 -> "2,15"); é isso que compara da próxima vez.
    const escrito = { ...escritoAntes };
    if (escritas.length) {
        const range = encodeURIComponent(`${aspasAba(nota.aba)}!A${linha}:${ULTIMA_COLUNA}${linha}`);
        const lida = await chamarSheets(`/values/${range}?valueRenderOption=FORMATTED_VALUE`);
        const valores = (lida.values && lida.values[0]) || [];
        for (const e of escritas) {
            const v = valores[e.col];
            if (e.valor === '') delete escrito[e.campo];
            else escrito[e.campo] = v === undefined ? '' : String(v);
        }
    }

    return {
        status: conflitos.length ? 'conflito' : 'ok',
        linha,
        escrito,
        erro: conflitos.length
            ? `Alguém editou na planilha e o app não sobrescreveu: ${conflitos.map(c => NOMES_CAMPOS[c] || c).join(', ')} (linha ${linha}).`
            : null,
    };
}

// Se a célula já tem o mesmo valor que queremos (ex.: digitado à mão igual),
// não é conflito.
function mesmoValorDesejado(atual, valor) {
    const a = String(atual || '').trim();
    if (typeof valor === 'number') {
        const n = Number(a.replace(/\./g, '').replace(',', '.'));
        return !Number.isNaN(n) && Math.abs(n - valor) < 0.005;
    }
    return normalizar(a) === normalizar(valor);
}

/**
 * Tira da planilha uma nota excluída no app: apaga as células que o app
 * escreveu (e a cor de repetida). Se a linha tiver qualquer coisa digitada
 * à mão (ORDEM, REQC, OBS, ou um valor do app alterado), não mexe em nada e
 * avisa — nunca apaga o que uma pessoa digitou.
 * Também deve rodar dentro de naFila(nota.aba, ...).
 */
async function limparNota(nota, ocupadas) {
    if (!nota.aba || !configurada()) return { limpou: false };
    const { info, linhas, colunas } = await lerAba(nota.aba);
    const { linha } = acharLinhaDaNota(linhas, colunas, nota, ocupadas);
    if (!linha) return { limpou: false };
    const atuais = linhas[linha - 1] || [];
    const escrito = nota.planilha_escrito || {};
    const colDoApp = new Map(); // coluna -> campo escrito pelo app com o valor intacto
    for (const [campo, valor] of Object.entries(escrito)) {
        const col = colunas[campo];
        if (col !== undefined && mesmoValor(atuais[col], valor)) colDoApp.set(col, campo);
    }
    const digitadas = atuais
        .map((v, i) => ({ v: String(v || '').trim(), i }))
        .filter(c => c.v !== '' && !colDoApp.has(c.i));
    if (digitadas.length) {
        return {
            limpou: false,
            linha,
            aviso: `A linha ${linha} da aba ${nota.aba} tem dados digitados à mão e não foi apagada; confira na planilha.`,
        };
    }
    if (colDoApp.size) {
        await chamarSheets('/values:batchUpdate', {
            method: 'POST',
            body: {
                valueInputOption: 'USER_ENTERED',
                data: [...colDoApp.keys()].map(col => ({
                    range: `${aspasAba(nota.aba)}!${indiceParaLetra(col)}${linha}`,
                    values: [['']],
                })),
            },
        });
    }
    if (nota.repetida) await pintarLinha(nota.aba, info.sheetId, linha, colunas, null);
    return { limpou: true, linha };
}

/**
 * Todas as vezes que a NS aparece nas abas da planilha (as do PLANILHA_ABAS).
 * Falha de leitura numa aba não derruba as outras.
 */
async function ocorrenciasNaPlanilha(ns) {
    if (!configurada()) return [];
    const alvo = soDigitos(ns);
    const abas = [...new Set(Object.values(mapaAbas()))];
    const out = [];
    for (const aba of abas) {
        let dados;
        try { dados = await lerAba(aba); } catch (err) {
            console.error(`Erro ao ler a aba ${aba} (ocorrências):`, err.message);
            continue;
        }
        const { linhas, colunas } = dados;
        for (let i = 1; i < linhas.length; i++) {
            const row = linhas[i] || [];
            if (soDigitos(row[colunas.ns]) !== alvo) continue;
            const item = { aba, linha: i + 1 };
            for (const campo of Object.keys(CAMPOS)) item[campo] = String(row[colunas[campo]] || '').trim();
            out.push(item);
        }
    }
    return out;
}

module.exports = {
    configurada,
    abaDoUsuario,
    naFila,
    sincronizarNota,
    limparNota,
    ocorrenciasNaPlanilha,
    textoAmbiental,
    hojeISO,
    // exportados para teste
    _internos: { mapearColunas, acharLinhaDaNota, ultimaLinhaUsada, valoresDesejados, mesmoValorDesejado, indiceParaLetra, letraParaIndice },
};
