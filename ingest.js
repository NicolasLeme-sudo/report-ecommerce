/* =========================================================================
   INGEST.JS — Report E-commerce · Outbound
   ---------------------------------------------------------------------
   O que este script faz:
     1) Lê os arquivos brutos (TSV/XLSX) que o Admin sobe na tela de
        "Abastecimento de Dados"
     2) Cruza tudo (pedidos + itens + embalagem + acrônimos + SAP)
     3) Calcula os indicadores que definimos (status, leadtimes, OTIF,
        backlog FIFO)
     4) Sobe pro Supabase (tabelas pedidos / pedido_itens / dim_* )
     5) Gera o payload consolidado do dashboard e salva em
        dashboard_snapshots (isso é o que vira o "Histórico de Versões")

   Dependência externa (adicionar no <head> da página de Abastecimento):
     <script src="https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js"></script>
     <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
   ========================================================================= */

// -------------------------------------------------------------------------
// 0) CONEXÃO COM O SUPABASE — troque pelas suas chaves (Project Settings > API)
// -------------------------------------------------------------------------
const SUPABASE_URL = "https://tawliuofpmfohylqdnix.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable__a5cJ6yFJIMgf505C4v7vQ_igDbuv5k";
// persistSession: false — não guarda a sessão no localStorage. Sem isso o
// Supabase Auth lembra o login entre recarregamentos/fechamentos de aba;
// com isso, todo F5 (ou reabrir a página) cai na tela de login de novo,
// mesmo com usuário/senha corretos guardados no navegador.
const supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: false },
});


// -------------------------------------------------------------------------
// 1) CALENDÁRIO DE DIAS ÚTEIS — Extrema-MG
//    Pontos facultativos NÃO entram aqui (vocês trabalham normalmente,
//    confirmado). Só feriados oficiais (nacional + municipal).
//    IMPORTANTE: essa lista precisa ser atualizada todo ano.
// -------------------------------------------------------------------------
const FERIADOS_2026 = new Set([
  "2026-01-01", // Confraternização Universal
  "2026-04-18", // Sexta-feira Santa
  "2026-04-21", // Tiradentes
  "2026-05-01", // Dia do Trabalho
  "2026-05-22", // Dia de Santa Rita (municipal — Extrema/MG)
  "2026-09-07", // Independência do Brasil
  "2026-09-18", // Aniversário de Extrema (municipal) — remanejado de 16/09
                // (quarta) pra 18/09 (sexta) a pedido da operação.
  "2026-10-12", // Nossa Senhora Aparecida
  "2026-11-02", // Finados
  "2026-11-15", // Proclamação da República
  "2026-11-20", // Consciência Negra
  "2026-12-25", // Natal
]);

// Dias marcados a mão em Abastecimento › Dias fora do calendário (um a um, nunca "todo sábado"):
// DIA_TRABALHADO vale como dia útil mesmo em fim de semana ou feriado; DIA_FOLGA tira o dia útil.
// Carregados uma vez por processamento (carregarDiasOperacao); vazios = calendário normal.
const DIAS_TRABALHADOS = new Set(), DIAS_FOLGA = new Set();

function ehDiaUtil(date) {
  const ano = date.getFullYear();
  const mes = String(date.getMonth() + 1).padStart(2, "0");
  const dia = String(date.getDate()).padStart(2, "0");
  const iso = `${ano}-${mes}-${dia}`;
  if (DIAS_FOLGA.has(iso)) return false;
  if (DIAS_TRABALHADOS.has(iso)) return true;
  const dow = date.getDay(); // 0=domingo, 6=sábado
  if (dow === 0 || dow === 6) return false;
  return !FERIADOS_2026.has(iso);
}

// Soma N dias úteis a uma data, preservando o horário
function somarDiasUteis(dataInicial, n) {
  const d = new Date(dataInicial);
  let contados = 0;
  while (contados < n) {
    d.setDate(d.getDate() + 1);
    if (ehDiaUtil(d)) contados++;
  }
  return d;
}

// Diferença em dias úteis completos entre duas datas (usado no Backlog FIFO)
function diferencaDiasUteis(dataInicial, dataFinal) {
  const ini = new Date(dataInicial.getFullYear(), dataInicial.getMonth(), dataInicial.getDate());
  const fim = new Date(dataFinal.getFullYear(), dataFinal.getMonth(), dataFinal.getDate());
  let contados = 0;
  const d = new Date(ini);
  while (d <= fim) {
    if (ehDiaUtil(d)) contados++;
    d.setDate(d.getDate() + 1);
  }
  return contados - 1;
}

// NOTA / SUPOSIÇÃO A CONFIRMAR: o prazo de "2 dias úteis" é contado
// preservando o horário de Importado em (ex: importado seg 14h -> prazo
// qua 14h). Se a regra da operação for "até o fim do 2º dia útil"
// (ex: qua 23:59), me avisa que ajusto essa função.


// Converte um número serial de data do Excel (ex: 46235) em Date
function excelSerialParaData(serial) {
  const epoch = new Date(Date.UTC(1899, 11, 30));
  return new Date(epoch.getTime() + serial * 86400000);
}

// Formata uma Date como "yyyy-mm-dd" usando o horário LOCAL (evita bug de
// fuso horário que o toISOString() causaria, já que ele converte pra UTC)
// Dia OPERACIONAL (25/11/2026): a operação trabalha das 01h às 01h (o 2º turno vai até 00h16 e a primeira hora da madrugada ainda é o
// dia anterior), igual ao telão da Produtividade (RegrasBlack.diaOperacional). Usado na expedição por dia.
function diaOperacionalISO(date) {
  return paraDataISOLocal(new Date(date.getTime() - 3600 * 1000));
}
function paraDataISOLocal(date) {
  const ano = date.getFullYear();
  const mes = String(date.getMonth() + 1).padStart(2, "0");
  const dia = String(date.getDate()).padStart(2, "0");
  return `${ano}-${mes}-${dia}`;
}

// Formata uma Date como "yyyy-mm-dd" usando horário UTC — necessário para datas
// vindas de seriais do Excel (excelSerialParaData), que são criadas à meia-noite UTC.
// Se usarmos getFullYear/getMonth/getDate (local), em fusos negativos como BRT (UTC-3)
// a data cai 1 dia atrás (meia-noite UTC = 21h do dia anterior em BRT).
function paraDataISOUTC(date) {
  const ano = date.getUTCFullYear();
  const mes = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dia = String(date.getUTCDate()).padStart(2, "0");
  return `${ano}-${mes}-${dia}`;
}



// -------------------------------------------------------------------------
// NORMALIZAÇÃO DE ENCODING
// Alguns exports chegam com encoding quebrado (ANSI lido como UTF-8).
// Ex: "CALÃ‡ADOS" em vez de "CALÇADOS". Esta função corrige para garantir
// que o cruzamento com dim_embalas funcione corretamente.
// -------------------------------------------------------------------------
function normalizarEncoding(str) {
  if (!str || typeof str !== 'string') return str;
  return str
    .replace(/CALÃ‡ADOS/gi, 'Calçados')
    .replace(/CONFECÃ‡ÃƒO/gi, 'Confecção')
    .replace(/VESTUÃ\u0081RIOS/gi, 'Vestuários')
    .replace(/ACESSÃ"RIOS/gi, 'Acessórios')
    .replace(/Ã§/g, 'ç').replace(/Ã£/g, 'ã').replace(/Ã¢/g, 'â')
    .replace(/Ã©/g, 'é').replace(/Ã¡/g, 'á').replace(/Ã³/g, 'ó')
    .replace(/Ãª/g, 'ê').replace(/Ã­/g, 'í').replace(/Ãº/g, 'ú')
    .trim();
}

// Padroniza o segmento vindo de dim_embalas.segmento pra uma grafia única.
// A base traz o mesmo segmento em grafias diferentes (ex.: "CALÇADOS" em
// 114 mil linhas e "Calçados" em só 30 — provavelmente cadastros manuais
// pontuais) — usar o texto cru como chave de agrupamento faz o mesmo
// segmento aparecer duplicado no card "Itens por Segmento" (um bucket pra
// cada grafia, cada um com uma fatia do que deveria ser um total só).
// Comparação sempre por palavra-chave em maiúsculo, saída sempre na mesma
// grafia — não importa como o dado chegou.
function canonicalizarSegmento(raw) {
  var s = normalizarEncoding(String(raw || "")).trim().toUpperCase();
  if (s.indexOf("CAL") !== -1)    return "Calçados";
  if (s.indexOf("VEST") !== -1)   return "Vestuários";
  if (s.indexOf("CHINEL") !== -1) return "Chinelos";
  if (s.indexOf("MEIA") !== -1)   return "Meias";
  if (s.indexOf("ACESS") !== -1)  return "Acessórios";
  return raw || "Calçados"; // grafia não reconhecida: mantém como veio, nunca cai vazio
}

// Converte "dd/mm/yyyy HH:mm:ss" (ou só "dd/mm/yyyy") em Date. Retorna null se vazio.
function parseDataBR(str) {
  if (!str || !str.trim()) return null;
  const [dataParte, horaParte] = str.trim().split(" ");
  const [dd, mm, yyyy] = dataParte.split("/").map(Number);
  if (!dd || !mm || !yyyy) return null;
  let hh = 0, mi = 0, ss = 0;
  if (horaParte) [hh, mi, ss] = horaParte.split(":").map(Number);
  return new Date(yyyy, mm - 1, dd, hh || 0, mi || 0, ss || 0);
}

// Parser de TSV enxuto: só extrai as colunas que a gente precisa,
// para não estourar memória em arquivos grandes (ex: Acompanhamento_Exp ~164MB)
function parseTSVSelecionado(texto, colunasDesejadas) {
  const linhas = texto.split("\n");
  const header = linhas[0].split("\t");
  const idx = {};
  colunasDesejadas.forEach(c => { idx[c] = header.indexOf(c); });

  const registros = [];
  for (let i = 1; i < linhas.length; i++) {
    if (!linhas[i]) continue;
    const campos = linhas[i].split("\t");
    const registro = {};
    for (const c of colunasDesejadas) {
      registro[c] = campos[idx[c]] ?? "";
    }
    registros.push(registro);
  }
  return registros;
}

// Estoque WMS (estoque completo do WMS): um arquivo só alimenta o Recebimento Stage do Inbound
// (Setor = RECEBIMENTO - STAGE), o Estoque da Operação (Tipo do Local = PICKING) e o Balanço (24/11).
// Lido uma vez por arquivo: o resultado fica guardado pelo próprio File até liberarEstoqueWMS().
const COLUNAS_ESTOQUE_WMS = ["Setor", "Região", "Local", "Tipo do Local", "Barra", "Produto", "Código do Produto", "Estoque (UN)"];
const _cacheEstoqueWMS = new WeakMap();
function lerEstoqueWMS(file) {
  if (!file) return Promise.resolve(null);
  if (!_cacheEstoqueWMS.has(file)) {
    const p = (async function() {
      if (/\.(xlsx|xls|xlsb)$/.test(String(file.name || "").toLowerCase())) return await parseXLSX(file);
      let texto = await file.text();
      if (texto.charCodeAt(0) === 0xFEFF) texto = texto.slice(1);
      const fim = texto.indexOf("\n");
      const cab = (fim < 0 ? texto : texto.slice(0, fim)).split("\t").map(function(c) { return c.trim(); });
      const faltando = ["Setor", "Local", "Tipo do Local", "Barra", "Estoque (UN)"].filter(function(c) { return cab.indexOf(c) < 0; });
      if (faltando.length) throw new Error('Arquivo inválido para "Estoque WMS". Colunas faltando: ' + faltando.join(", ") + ". Primeiras colunas encontradas: " + cab.slice(0, 8).join(", "));
      return parseTSVSelecionado(texto, COLUNAS_ESTOQUE_WMS);
    })();
    _cacheEstoqueWMS.set(file, p);
    p.catch(function() { _cacheEstoqueWMS.delete(file); });
  }
  return _cacheEstoqueWMS.get(file);
}
function liberarEstoqueWMS(file) { if (file) _cacheEstoqueWMS.delete(file); }
// "RECEBIMENTO - STAGE" no arquivo; aceita variação de hífen/espaço/acento. "REVERSA - STAGE" fica de fora.
function ehSetorRecebimentoStage(setor) {
  const t = String(setor || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
  return t.indexOf("RECEBIMENTO") >= 0 && t.indexOf("STAGE") >= 0;
}

// Texto de arquivo exportado do SAP/WMS: UTF-8 quando é UTF-8 válido, senão Windows-1252 (Latin-1).
async function lerTextoComEncoding(file) {
  const buf = await file.arrayBuffer();
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf).replace(/^\uFEFF/, ""); }
  catch (e) { return new TextDecoder("windows-1252").decode(buf); }
}
// Pedidos E-comm Geral: .xlsx ou o .csv do SAP ("SAP_ddmmaaaa_ddmmaaaa.csv", ";" e Latin-1), mesmas colunas (24/11).
// No CSV tudo vem como texto: datas dd/mm/aaaa viram Date e o "Total do pedido" ("1.299,99", em reais) vira CENTAVOS
// (129999), que é o que o .xlsx traz na célula e o que o /100 do valor_pedido espera. Sem isso o pedido gravava R$ 12,99.
async function lerPedidosEcomm(file) {
  if (/\.(xlsx|xls|xlsb|xlsm)$/.test(String(file.name || "").toLowerCase())) return await validarArquivoXLSX(file, "ecomm", "Pedidos E-comm Geral");
  const texto = await lerTextoComEncoding(file);
  const linhas = texto.split(/\r?\n/).filter(function(l) { return l.trim() !== ""; });
  if (!linhas.length) throw new Error('Arquivo "Pedidos E-comm Geral" está vazio.');
  const sep = linhas[0].indexOf("\t") >= 0 ? "\t" : (linhas[0].indexOf(";") >= 0 ? ";" : ",");
  const campos = function(l) { return l.split(sep).map(function(c) { return c.trim().replace(/^"(.*)"$/, "$1"); }); };
  const cab = campos(linhas[0]);
  const r = validarColunas(cab, "ecomm");
  if (!r.ok) throw new Error('Arquivo inválido para "Pedidos E-comm Geral".\nColunas obrigatórias não encontradas:\n  • ' + r.faltando.join("\n  • ") + "\n\nPrimeiras colunas encontradas no arquivo:\n  " + r.encontradas.join(", "));
  const ehData = cab.map(function(c) { return /^data/i.test(c); });
  const ehValor = cab.map(function(c) { return /^total do pedido$/i.test(c); });
  const out = [];
  for (let i = 1; i < linhas.length; i++) {
    const c = campos(linhas[i]), o = {};
    for (let j = 0; j < cab.length; j++) {
      let v = c[j] == null ? "" : c[j];
      const m = ehData[j] ? /^(\d{2})\/(\d{2})\/(\d{4})/.exec(v) : null;
      if (m) v = new Date(+m[3], +m[2] - 1, +m[1]);
      else if (ehValor[j] && v !== "") { const n = Number(v.replace(/\./g, "").replace(",", ".")); v = isNaN(n) ? v : Math.round(n * 100); }
      o[cab[j]] = v;
    }
    out.push(o);
  }
  return out;
}

// Parser de XLSX usando SheetJS (window.XLSX precisa estar carregado)
async function parseXLSX(file) {
  const buffer = await file.arrayBuffer();
  const wb = XLSX.read(buffer, { type: "array", cellDates: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(ws, { defval: "" });
}


// -------------------------------------------------------------------------
// 3) CAMPOS QUE PRECISAMOS DE CADA TSV (Acompanhamento_Op / Acompanhamento_Exp)
// -------------------------------------------------------------------------
const CAMPOS_ACOMPANHAMENTO = [
  "Pedido de Venda", "Nota Fiscal", "Classificação Tipo Pedido",
  "Qtde. Total de Produto", "Status da Nota Fiscal", "Cancelado Pelo ERP",
  "Importado em", "Separado em", "Enviado para Faturamento", "Faturado em",
  "Conferido em", "Coletado em", "Processado em", "Data Esperada para Embarque",
  "Transportadora", "Cidade do Destinatário", "UF Destinatário"
];

const CAMPOS_ITENS_NF = [
  "Pedido de Venda", "Código do Produto", "Produto", "Barra",
  "Quantidade", "Qtde. Atendida", "Qtde. Faturada"
];

// Colunas mínimas obrigatórias para validar cada fonte antes de processar.
// São menos que CAMPOS_ACOMPANHAMENTO porque só precisamos confirmar que
// o arquivo é o certo — não precisamos de todas as colunas pra isso.
const COLUNAS_OBRIGATORIAS = {
  op:       ["Pedido de Venda", "Importado em", "Status da Nota Fiscal", "Cancelado Pelo ERP"],
  exp:      ["Pedido de Venda", "Importado em", "Status da Nota Fiscal", "Processado em"],
  itensNF:  ["Pedido de Venda", "Barra", "Quantidade", "Qtde. Faturada"],
  ecomm:    ["Primário", "Marketplace", "Marca"],
  embalas:  ["MARCA", "SEGMENTO"],
  acronimos:["Acronimo", "Razão Social"],
};

// Lê só o cabeçalho de um arquivo TSV (primeira linha) e retorna o array de colunas.
function lerCabecalhoTSV(texto) {
  const primeira = texto.split("\n")[0];
  return primeira.split("\t").map(c => c.trim().replace(/\r/g, ""));
}

// Valida se as colunas obrigatórias existem no cabeçalho.
// Retorna { ok: true } ou { ok: false, faltando: [...], encontradas: [...] }
function validarColunas(cabecalho, tipo) {
  const obrigatorias = COLUNAS_OBRIGATORIAS[tipo] || [];
  const faltando = obrigatorias.filter(c => !cabecalho.includes(c));
  if (faltando.length === 0) return { ok: true };
  return {
    ok: false,
    faltando: faltando,
    encontradas: cabecalho.slice(0, 8), // mostra as primeiras 8 pra ajudar no diagnóstico
  };
}

// Valida um arquivo TSV completo: lê o texto, extrai o cabeçalho e valida.
// Lança um erro com mensagem clara se a validação falhar.
async function validarArquivoTSV(file, tipo, nomeAmigavel) {
  const texto = await file.text();
  const cabecalho = lerCabecalhoTSV(texto);
  const resultado = validarColunas(cabecalho, tipo);
  if (!resultado.ok) {
    throw new Error(
      `Arquivo inválido para "${nomeAmigavel}".\n` +
      `Colunas obrigatórias não encontradas:\n  • ${resultado.faltando.join("\n  • ")}\n\n` +
      `Primeiras colunas encontradas no arquivo:\n  ${resultado.encontradas.join(", ")}\n\n` +
      `Verifique se o arquivo correto foi selecionado.`
    );
  }
  return texto; // retorna o texto já lido, pra não ler duas vezes
}

// Valida um arquivo XLSX: lê as colunas do cabeçalho (primeira linha) e valida.
async function validarArquivoXLSX(file, tipo, nomeAmigavel) {
  const linhas = await parseXLSX(file);
  if (!linhas || linhas.length === 0) {
    throw new Error(`Arquivo "${nomeAmigavel}" está vazio ou não pôde ser lido.`);
  }
  // As chaves da primeira linha são os nomes das colunas (o parseXLSX já usa a 1ª linha como header)
  const cabecalho = Object.keys(linhas[0]);
  const resultado = validarColunas(cabecalho, tipo);
  if (!resultado.ok) {
    throw new Error(
      `Arquivo inválido para "${nomeAmigavel}".\n` +
      `Colunas obrigatórias não encontradas:\n  • ${resultado.faltando.join("\n  • ")}\n\n` +
      `Primeiras colunas encontradas no arquivo:\n  ${resultado.encontradas.join(", ")}\n\n` +
      `Verifique se o arquivo correto foi selecionado.`
    );
  }
  return linhas; // retorna as linhas já lidas
}



// -------------------------------------------------------------------------
// 4) CÁLCULO DO STATUS — combina Status da NF (WMS) com datas
//
// Por que não usar só as datas?
// Pedidos em "01 - Gerar" já têm Importado em preenchido (eles chegaram
// no WMS mas ainda não foram liberados para roteirização). O campo que
// define isso é o Status da Nota Fiscal: "IMPORTADO" e
// "AG. FORMAÇÃO DE ROMANEIO/ONDA" são os status de Gerar.
// -------------------------------------------------------------------------
function calcularStatus(p) {
  if (p.cancelado_pelo_erp) return "Cancelado";

  const wms = (p.status_nf || "").toUpperCase();

  // Quarentena (10/12): cancelamento já solicitado ao fiscal, conta como cancelado.
  if (wms === "QUARENTENA") return "Cancelado";

  // 01 - Gerar: pedido importado mas ainda não liberado para separação
  if (wms === "IMPORTADO" || wms === "AG. FORMAÇÃO DE ROMANEIO/ONDA" ||
      wms === "AG. FORMACAO DE ROMANEIO/ONDA") {
    return "01 - Gerar";
  }

  // 02 - Em Separação: onda gerada ou separação em andamento
  if (wms === "AG. SEPARAÇÃO" || wms === "AG. SEPARACAO" ||
      wms === "SEPARAÇÃO INICIADA" || wms === "SEPARACAO INICIADA" ||
      wms === "AG. RESOLUÇÃO QUEBRA - SEPARAÇÃO" ||
      wms === "AG. RESOLUCAO QUEBRA - SEPARACAO") {
    return "02 - Em Separação";
  }

  // 03 - Aguardando NF: enviado para faturamento mas NF ainda não emitida
  if (wms === "ENVIADO PARA FATURAMENTO" && !p.faturado_em) {
    return "03 - Separado - Aguardando NF";
  }

  // 04 - Conferir: NF emitida (faturado_em preenchido) mas conferência pendente
  if (wms === "ENVIADO PARA FATURAMENTO" && p.faturado_em && !p.conferido_em) {
    return "04 - Separado - Conferir";
  }
  if (wms === "FATURADO" && !p.conferido_em) {
    return "04 - Separado - Conferir";
  }

  // 05 - Despachar: conferido, aguardando coleta/processamento
  if (!p.processado_em) return "05 - Conferido - Despachar";

  // 06 - Despachado: processado (coletado pela transportadora)
  return "06 - Despachado";
}

// -------------------------------------------------------------------------
// 5) LEADTIMES (em horas) — cada um calculado só se as duas datas existirem
// -------------------------------------------------------------------------
function horasEntre(d1, d2) {
  if (!d1 || !d2) return null;
  return (d2 - d1) / 3600000; // ms -> horas
}

function calcularLeadtimes(p) {
  return {
    sap_wms_horas: horasEntre(p.data_pedido_sap, p.importado_em),
    nf_horas:      horasEntre(p.enviado_faturamento_em, p.faturado_em),
    cd_horas:      horasEntre(p.importado_em, p.processado_em),
  };
}

// -------------------------------------------------------------------------
// 6) OTIF — On Time (prazo) + In Full (quantidade)
// -------------------------------------------------------------------------
function calcularOnTime(p) {
  if (!p.importado_em || !p.processado_em) return null; // ainda não despachado
  const prazo = somarDiasUteis(p.importado_em, 2);
  return p.processado_em <= prazo;
}

// itensDoPedido: lista de {quantidade, qtde_faturada} do pedido (Itens de NF)
function calcularInFull(itensDoPedido) {
  if (!itensDoPedido || itensDoPedido.length === 0) return null; // sem NF ainda
  return itensDoPedido.every(it => Number(it.quantidade) === Number(it.qtde_faturada));
}

// -------------------------------------------------------------------------
// 7) BACKLOG FIFO (dias úteis desde Importado em) — só pedidos ainda ABERTOS
//
// REGRA: o prazo é de 2 dias úteis. Um pedido importado hoje OU ontem
// ainda está no dia 01 (dentro do prazo do dia corrente).
// Importado 2 dias úteis atrás = dia 02 (1 dia de atraso), e assim por diante.
//
// Exemplo numa sexta-feira:
//   importado na sexta ou quinta → 01
//   importado na quarta          → 02
//   importado na terça           → 03
//   importado na segunda ou antes → 04+
// -------------------------------------------------------------------------
function calcularBucketFifo(importadoEm, hoje) {
  const dias = diferencaDiasUteis(importadoEm, hoje);
  if (dias <= 1) return "01";
  if (dias === 2) return "02";
  if (dias === 3) return "03";
  return "04+";
}


// -------------------------------------------------------------------------
// 8) TRANSFORMAÇÃO PRINCIPAL — Acompanhamento_Op + Exp + Pedidos_E-comm_Geral
// -------------------------------------------------------------------------
async function processarRelatoriosDaOperacao(files, options) {
  const onProgress = (options && options.onProgress) || function(){};
  const arquivoOp = files.arquivoOp;
  const arquivoExp = files.arquivoExp;
  const arquivoItensNF = files.arquivoItensNF;
  const arquivoPedidosEcomm = files.arquivoPedidosEcomm;
  await carregarDiasOperacao();   // sábados trabalhados / folgas marcados a mão entram no prazo em dias úteis
  await uploadArquivoOriginal("outbound/Acompanhamento_Op.tsv", arquivoOp);

  onProgress("Validando e lendo Acompanhamento_Op...");
  const textoOp = await validarArquivoTSV(arquivoOp, "op", "Acompanhamento_Op");
  const linhasOp = parseTSVSelecionado(textoOp, CAMPOS_ACOMPANHAMENTO).map(function(r){ return Object.assign({}, r, {origem: "Acompanhamento_Op"}); });

  onProgress("Validando e lendo Acompanhamento_Exp...");
  const textoExp = await validarArquivoTSV(arquivoExp, "exp", "Acompanhamento_Exp");
  const linhasExp = parseTSVSelecionado(textoExp, CAMPOS_ACOMPANHAMENTO).map(function(r){ return Object.assign({}, r, {origem: "Acompanhamento_Exp"}); });

  onProgress("Validando e lendo Itens de NF de Saída...");
  const textoItens = await validarArquivoTSV(arquivoItensNF, "itensNF", "Itens de NF de Saída");
  const linhasItens = parseTSVSelecionado(textoItens, CAMPOS_ITENS_NF);

  onProgress("Validando e lendo Pedidos E-comm Geral...");
  const linhasSap = await lerPedidosEcomm(arquivoPedidosEcomm);

  // ---- Índice do SAP por "Pedido de Venda" (campo "Primário") ----
  const sapPorPedido = new Map();
  for (const r of linhasSap) {
    sapPorPedido.set(String(r["Primário"]), r);
  }

  // ---- Índice de segmento por código de barras (via dim_embalas no Supabase) ----
  // Busca a tabela inteira em lotes de 1000 (limite da API) e monta um Map local.
  // Fallback: se a barra não for encontrada, usa "Calçados" (segmento dominante)
  // para garantir que os totais sempre fechem independente da base de embalagem.
  onProgress("Carregando base de embalagem do Supabase...");
  const embalasMap = new Map();
  let embalasOffset = 0;
  // Pede em lotes "grandes" (5000) pra reduzir o número de requisições, mas o
  // Supabase/PostgREST costuma ter um teto próprio por requisição (comumente
  // 1000 linhas) independente do que a gente pede no range — pedir 5000 e
  // considerar "chegou ao fim" só quando devolve MENOS que 5000 é um bug: se
  // o teto do servidor for 1000, toda página real também devolve só 1000,
  // e o loop para na primeira página, achando que só existem 1000 linhas.
  // Por isso aqui o corte de "acabou" é sempre por página vazia, e o
  // avanço do offset usa o tamanho REAL devolvido, não o tamanho pedido.
  const LOTE_EMBALAS = 5000;
  while (true) {
    const { data: loteEmbalas, error: erroEmbalas } = await supabaseClient
      .from("dim_embalas")
      .select("codigo_barra, segmento, marca")
      .range(embalasOffset, embalasOffset + LOTE_EMBALAS - 1);
    if (erroEmbalas || !loteEmbalas || loteEmbalas.length === 0) break;
    loteEmbalas.forEach(function(e) {
      embalasMap.set(String(e.codigo_barra).trim(), { segmento: e.segmento, marca: e.marca });
    });
    embalasOffset += loteEmbalas.length;
  }
  onProgress("Base de embalagem: " + embalasMap.size + " SKUs carregados.");

  // ---- Índice de itens por pedido (com segmento resolvido) ----
  const itensPorPedido = new Map();
  for (const r of linhasItens) {
    const chave = String(r["Pedido de Venda"]).trim();
    if (!itensPorPedido.has(chave)) itensPorPedido.set(chave, []);
    const barra = String(r["Barra"] || "").trim();
    const emb = embalasMap.get(barra);
    // Fallback para "Calçados" se não encontrar na base de embalagem
    const segmento = canonicalizarSegmento(emb ? emb.segmento : "Calçados");
    const descricaoProduto = normalizarEncoding(r["Produto"] || r["Descrição do item"] || "");
    const marcaItem = (emb && emb.marca) ? emb.marca : inferirMarcaPorDescricao(descricaoProduto);
    itensPorPedido.get(chave).push({
      codigo_produto: r["Código do Produto"],
      produto: descricaoProduto,
      barra: barra,
      quantidade: Number(r["Quantidade"]) || 0,
      qtde_faturada: Number(r["Qtde. Faturada"]) || 0,
      segmento: segmento,
      marca_item: marcaItem,
    });
  }

  const hoje = new Date();
  // Um único timestamp pra rodada inteira: toda linha vinda do
  // Acompanhamento_Op nesta execução recebe exatamente este valor em
  // presente_no_op_em. É o que permite, depois, achar "os pedidos em
  // operação agora" com uma comparação simples de igualdade — nunca
  // precisa de uma limpeza manual de pedido que sumiu do Op de um dia
  // pro outro (ver migration add_presente_no_op_em).
  const momentoOpIso = hoje.toISOString();
  const pedidosProcessados = [];

  // Deduplica por Pedido de Venda ANTES de processar qualquer coisa — mesmo
  // problema já documentado em upsertPedidoItens, aqui no nível do pedido
  // inteiro: o arquivo de origem pode trazer o mesmo pedido mais de uma vez
  // (duplicata dentro do próprio Acompanhamento_Op/Exp, ou o pedido aparece
  // nos dois arquivos na mesma extração — foi capturado ainda aberto no Op e
  // já tinha expedido no instante em que o Exp foi extraído). Sem isso, cada
  // linha duplicada virava um objeto A MAIS em pedidosProcessados, e esse
  // array bruto é usado tanto pros KPIs/gráficos (soma tudo) quanto pra
  // gravação no banco (upsertPedidos, onConflict:"pedido_venda" — só fica
  // com a ÚLTIMA linha enviada). Resultado: o KPI contava a duplicata, mas o
  // banco só gravava uma — os dois saíam com números diferentes da MESMA
  // rodada, sem nenhum erro visível. Foi assim que "Itens em Fluxo" do
  // snapshot (5.059) ficou maior que o mesmo filtro reconstruído direto no
  // banco depois (4.759): 300 pedidos que o KPI contou como "aberto" (cópia
  // vinda do Op) tinham sido sobrescritos no banco pela cópia do Exp.
  //
  // Prioridade quando o mesmo pedido aparece mais de uma vez: uma linha do
  // Acompanhamento_Exp vence uma do Op — se ele já aparece expedido em
  // QUALQUER lugar do arquivo, ele realmente já saiu (a cópia no Op é sempre
  // a mais desatualizada, capturada num instante anterior da mesma
  // extração). Entre duas linhas da MESMA origem, fica a primeira —
  // duplicata dentro do mesmo arquivo é sujeira de exportação do WMS, não
  // dois eventos reais (mesmo princípio já usado pra itens de NF).
  const linhaPorPedido = new Map();
  for (const linha of linhasOp.concat(linhasExp)) {
    const chave = String(linha["Pedido de Venda"]);
    const existente = linhaPorPedido.get(chave);
    if (!existente) { linhaPorPedido.set(chave, linha); continue; }
    if (linha.origem === "Acompanhamento_Exp" && existente.origem !== "Acompanhamento_Exp") {
      linhaPorPedido.set(chave, linha);
    }
    // demais casos: mantém a que já está lá (primeira ganha)
  }
  const todasLinhas = Array.from(linhaPorPedido.values());
  for (const linha of todasLinhas) {
    const pedidoVenda = linha["Pedido de Venda"];
    const sap = sapPorPedido.get(String(pedidoVenda)) || {};

    const p = {
      pedido_venda: Number(pedidoVenda),
      // "Em operação" é sempre derivado de presença no Acompanhamento_Op da
      // rodada atual — nunca do Acompanhamento_Exp, e nunca herdado de uma
      // rodada anterior (ver README, seção sobre pedidos "fantasma").
      presente_no_op_em: linha.origem === "Acompanhamento_Op" ? momentoOpIso : null,
      nota_fiscal: linha["Nota Fiscal"],
      classificacao_tipo_pedido: linha["Classificação Tipo Pedido"],
      qtd_total_produto: Number(linha["Qtde. Total de Produto"]) || 0,
      status_nf: linha["Status da Nota Fiscal"],
      cancelado_pelo_erp: linha["Cancelado Pelo ERP"] === "1",

      importado_em: parseDataBR(linha["Importado em"]),
      separado_em: parseDataBR(linha["Separado em"]),
      enviado_faturamento_em: parseDataBR(linha["Enviado para Faturamento"]),
      faturado_em: parseDataBR(linha["Faturado em"]),
      conferido_em: parseDataBR(linha["Conferido em"]),
      coletado_em: parseDataBR(linha["Coletado em"]),
      processado_em: parseDataBR(linha["Processado em"]),
      data_esperada_embarque: parseDataBR(linha["Data Esperada para Embarque"]),

      transportadora: linha["Transportadora"],
      destinatario_cidade: linha["Cidade do Destinatário"],
      destinatario_uf: linha["UF Destinatário"],

      // Vindo do SAP (Pedidos_E-comm_Geral)
      data_pedido_sap: sap["Data do pedido SAP"] ? new Date(sap["Data do pedido SAP"]) : null,
      marca: sap["Marca"] || null, // fallback aplicado abaixo
      marketplace_acronimo: sap["Marketplace"] || null,
      // Usados no arquivo de exportação "Pedidos SAP" (report diário) — mesmo
      // cruzamento de sapPorPedido acima, só dois campos a mais que antes não
      // eram aproveitados.
      pedido_vtex: sap["Pedido VTEX"] || null,
      // "Total do pedido" vem do SAP em centavos como valor bruto da célula
      // (a formatação "587,06" é só exibição no Excel — o valor real gravado
      // na planilha é 58706). Confirmado batendo contra a faixa de preço real
      // de calçado (~R$250-300 médio); sem o /100 o valor médio de pedido
      // dava ~R$30 mil, implausível.
      valor_pedido: sap["Total do pedido"] != null && sap["Total do pedido"] !== ""
        ? Number(sap["Total do pedido"]) / 100 : null,

      situacao: linha.origem === "Acompanhamento_Exp"
        ? (linha["Status da Nota Fiscal"] === "CANCELADO" ? "CANCELADO" : "EXPEDIDO")
        : "ABERTO",
      origem_arquivo: linha.origem,
    };

    // Fallback de marca: se SAP não retornou, inferir pelos itens do pedido
    if (!p.marca) {
      var itensP = itensPorPedido.get(String(pedidoVenda)) || [];
      for (var ii = 0; ii < itensP.length; ii++) {
        if (itensP[ii].marca_item) { p.marca = itensP[ii].marca_item; break; }
      }
    }
    // Segundo fallback: inferir pelo campo produto/descrição dos itens
    if (!p.marca) {
      var itensP2 = itensPorPedido.get(String(pedidoVenda)) || [];
      for (var jj = 0; jj < itensP2.length; jj++) {
        var inf = inferirMarcaPorDescricao(itensP2[jj].produto);
        if (inf) { p.marca = inf; break; }
      }
    }

    p.status_calculado = calcularStatus(p);

    const lt = calcularLeadtimes(p);
    p.leadtime_sap_wms_horas = lt.sap_wms_horas;
    p.leadtime_nf_horas = lt.nf_horas;
    p.leadtime_cd_horas = lt.cd_horas;

    p.on_time = calcularOnTime(p);
    p.in_full = calcularInFull(itensPorPedido.get(String(pedidoVenda)));
    p.otif = p.on_time === null ? null : (p.on_time === true && p.in_full === true);

    if (p.situacao === "ABERTO" && p.importado_em) {
      p.backlog_fifo_bucket = calcularBucketFifo(p.importado_em, hoje);
    } else {
      p.backlog_fifo_bucket = null;
    }

    pedidosProcessados.push(p);
  }

  // Contagens para diagnóstico
  const pedidosAbertos    = pedidosProcessados.filter(function(p){ return p.situacao === "ABERTO"; }).length;
  const pedidosExpedidos  = pedidosProcessados.filter(function(p){ return p.situacao === "EXPEDIDO"; }).length;
  const pedidosCancelados = pedidosProcessados.filter(function(p){ return p.situacao === "CANCELADO"; }).length;
  const totalItens = Array.from(itensPorPedido.values()).reduce(function(a,b){ return a+b.length; }, 0);

  onProgress(
    "Processados " + pedidosProcessados.length + " pedidos " +
    "(" + pedidosAbertos + " abertos, " + pedidosExpedidos + " expedidos, " + pedidosCancelados + " cancelados). " +
    totalItens + " itens. Enviando para o Supabase..."
  );

  // Pedido encerrado há mais de DIAS_PEDIDOS_NO_BANCO dias NÃO é gravado: a limpeza semanal
  // já o arquivou e o robô (que baixa o Exp desde o pedido aberto mais antigo) o traria de volta.
  // KPIs e snapshot seguem usando a lista completa em memória.
  const aGravar = await pedidosParaGravar(pedidosProcessados);
  if (aGravar.length < pedidosProcessados.length) {
    onProgress("Gravando " + aGravar.length + " de " + pedidosProcessados.length + " pedidos (" +
      (pedidosProcessados.length - aGravar.length) + " encerrados há mais de " + DIAS_PEDIDOS_NO_BANCO + " dias ficam só no snapshot).");
  }
  await upsertPedidos(aGravar);
  // pedido_itens tem FK pra pedidos.pedido_venda — mas itensPorPedido vem do
  // arquivo "Itens de NF de Saída", uma fonte independente de
  // Acompanhamento_Op/Exp, e pode citar um pedido_venda que não existe (ou
  // ainda não existe) em pedidos. Sem filtrar, isso derruba o lote inteiro
  // com "violates foreign key constraint pedido_itens_pedido_venda_fkey".
  const pedidosValidos = new Set(aGravar.map(function(p){ return p.pedido_venda; }));
  await upsertPedidoItens(itensPorPedido, pedidosValidos);

  onProgress("Gerando payload do dashboard...");
  const payload = await gerarPayloadOutbound(pedidosProcessados, itensPorPedido);

  // Diagnóstico de segmento — verificar quantos itens têm barra na dim_embalas
  const { data: segCheck } = await supabaseClient
    .from("pedido_itens")
    .select("segmento")
    .limit(1000);
  const comSegmento = (segCheck||[]).filter(function(r){ return r.segmento; }).length;
  const semSegmento = (segCheck||[]).length - comSegmento;

  await salvarSnapshot("outbound", "auto", payload);
  await registrarLog("operacao", "Acompanhamento_Op/Exp + Itens NF + Pedidos E-comm", pedidosProcessados.length);

  onProgress(
    "✓ Concluído! " + pedidosProcessados.length + " pedidos | " + totalItens + " itens | " +
    "Segmento: " + comSegmento + " identificados, " + semSegmento + " sem correspondência na base de embalagem."
  );
  return payload;
}


// -------------------------------------------------------------------------
// 9) UPSERTS NO SUPABASE
// -------------------------------------------------------------------------
// Vários pontos de gravação crítica (o que a tela realmente exibe) só
// logavam o erro no console e seguiam em frente — o processamento inteiro
// terminava reportando "✓ Atualizado com sucesso" mesmo quando a gravação
// de verdade tinha falhado (sessão expirada, RLS, rede). Usar em escrita
// que alimenta diretamente uma tela; deixar como só-log pontos que já têm
// tratamento próprio de resiliência (retry com aviso de incompleto, etc.)
// ou que são só diagnóstico/leitura auxiliar.
function falharSeErro(resultado, contexto) {
  if (resultado && resultado.error) {
    console.error(contexto + ":", resultado.error);
    throw new Error(contexto + ": " + resultado.error.message);
  }
}

// Mesma regra da limpeza semanal (backup-supabase\semanal.js, regraEcommerce):
// encerrado (situacao != ABERTO) e data de referência (processado_em, senão coletado_em,
// senão importado_em) anterior ao corte. A data é comparada em UTC (toISOString), como o banco
// guarda e como a limpeza lê; o corte é o dia local ao meio-dia menos N dias, igual ao diasAtras da limpeza.
// Nunca menos de 6 dias: o telão relê os últimos 5 dias pela função produtividade_faturado.
const MIN_DIAS_PEDIDOS_NO_BANCO = 6;
function corteDePedidosNoBanco() {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - Math.max(MIN_DIAS_PEDIDOS_NO_BANCO, DIAS_PEDIDOS_NO_BANCO));
  return paraDataISOLocal(d);
}
function pedidoEncerradoAntigo(p, corte) {
  if (p.situacao === "ABERTO") return false;
  const ref = p.processado_em || p.coletado_em || p.importado_em;
  return !!ref && ref.toISOString().slice(0, 10) < corte;
}
async function pedidosParaGravar(pedidos) {
  const corte = corteDePedidosNoBanco();
  const antigos = pedidos.filter(function(p){ return pedidoEncerradoAntigo(p, corte); });
  if (antigos.length === 0) return pedidos;
  // Exceção: pedido ainda ABERTO no banco precisa ser gravado para fechar.
  const abertosNoBanco = new Set();
  const PAGINA = 1000;
  for (let ate = 0; ; ate += PAGINA) {
    const { data, error } = await supabaseClient.from("pedidos").select("pedido_venda")
      .eq("situacao", "ABERTO").order("pedido_venda", { ascending: true }).range(ate, ate + PAGINA - 1);
    // Sem conseguir ler, grava tudo (o comportamento antigo) em vez de deixar pedido aberto para trás.
    if (error) { console.error("Erro ao ler pedidos abertos do banco:", error); return pedidos; }
    (data || []).forEach(function(r){ abertosNoBanco.add(Number(r.pedido_venda)); });
    if (!data || data.length < PAGINA) break;
  }
  const descartar = new Set(antigos.filter(function(p){ return !abertosNoBanco.has(p.pedido_venda); })
    .map(function(p){ return p.pedido_venda; }));
  return pedidos.filter(function(p){ return !descartar.has(p.pedido_venda); });
}

async function upsertPedidos(pedidos) {
  // Envia em lotes de 500, com até 6 lotes em paralelo por vez
  // (concorrência limitada para não estourar o pool de conexões do Supabase)
  const TAMANHO_LOTE = 500;
  const CONCORRENCIA = 6;

  const lotes = [];
  for (let i = 0; i < pedidos.length; i += TAMANHO_LOTE) {
    lotes.push(pedidos.slice(i, i + TAMANHO_LOTE));
  }

  // CRÍTICO: se algum lote falhar aqui (RLS, sessão expirada, rede), precisa
  // interromper e avisar — não seguir em frente gerando um snapshot como se
  // TODOS os pedidos tivessem sido gravados. Sem isso, o payload do
  // dashboard (calculado sobre pedidosProcessados em memória) e o que
  // realmente ficou no banco divergem silenciosamente: a tela mostra um
  // número que nem todo mundo com acesso direto ao banco vê, e o próximo
  // export ao vivo (Pedidos SAP/Backlog FIFO) lê o banco, não o snapshot.
  const errosLotes = [];
  for (let i = 0; i < lotes.length; i += CONCORRENCIA) {
    const grupo = lotes.slice(i, i + CONCORRENCIA);
    const resultados = await Promise.all(
      grupo.map(function(lote) {
        return supabaseClient.from("pedidos").upsert(lote, { onConflict: "pedido_venda" });
      })
    );
    resultados.forEach(function(resultado) {
      if (resultado.error) { console.error("Erro ao gravar pedidos:", resultado.error); errosLotes.push(resultado.error); }
    });
  }
  if (errosLotes.length > 0) {
    throw new Error(
      errosLotes.length + " de " + lotes.length + " lote(s) de pedidos falharam ao gravar: " +
      errosLotes[0].message
    );
  }
}

async function upsertPedidoItens(itensPorPedido, pedidosValidos) {
  const registros = [];
  const pedidosAfetados = [];
  let ignoradosSemPedido = 0;
  for (const par of itensPorPedido) {
    const pedidoVenda = par[0];
    const itens = par[1];
    // Só grava itens de um pedido que realmente existe em `pedidos` — senão
    // a FK derruba o lote inteiro (ver comentário no call site).
    if (pedidosValidos && !pedidosValidos.has(Number(pedidoVenda))) {
      ignoradosSemPedido += itens.length;
      continue;
    }
    pedidosAfetados.push(Number(pedidoVenda));
    for (const it of itens) {
      registros.push(Object.assign({ pedido_venda: Number(pedidoVenda) }, it));
    }
  }

  // DEDUPLICAÇÃO: o arquivo de origem pode trazer o mesmo produto mais de uma vez
  // no mesmo pedido (ex: mesmo SKU em endereços/lotes diferentes da NF). Quando isso
  // acontece, o insert() do Postgres rejeita o lote inteiro com erro 409 (conflito de
  // chave), mesmo com o delete prévio, porque a duplicidade ocorre dentro do próprio
  // lote sendo inserido. Aqui somamos a quantidade de duplicatas em um único registro
  // por pedido+produto, evitando o conflito sem perder volume.
  const dedupMap = new Map();
  registros.forEach(function(r){
    const chave = r.pedido_venda + "||" + (r.codigo_produto || r.barra || "");
    if (dedupMap.has(chave)) {
      const existente = dedupMap.get(chave);
      existente.quantidade = (Number(existente.quantidade) || 0) + (Number(r.quantidade) || 0);
      existente.qtde_faturada = (Number(existente.qtde_faturada) || 0) + (Number(r.qtde_faturada) || 0);
    } else {
      dedupMap.set(chave, r);
    }
  });
  const registrosDedup = Array.from(dedupMap.values());

  if (ignoradosSemPedido > 0) {
    console.warn("upsertPedidoItens: " + ignoradosSemPedido + " item(ns) ignorado(s) — pedido_venda sem correspondência em pedidos.");
  }

  // CORREÇÃO ANTI-DUPLICAÇÃO: antes de inserir, apaga os itens já
  // gravados desses mesmos pedidos. Sem isso, cada clique em "Atualizar"
  // acumulava uma cópia nova de cada item (insert puro não substitui).
  // O delete é feito em lotes porque a URL da API tem limite de tamanho
  // e não comporta uma lista de milhares de pedidos de uma vez.
  const LOTE_DELETE = 200;
  for (let i = 0; i < pedidosAfetados.length; i += LOTE_DELETE) {
    const lote = pedidosAfetados.slice(i, i + LOTE_DELETE);
    const resultado = await supabaseClient.from("pedido_itens").delete().in("pedido_venda", lote);
    falharSeErro(resultado, "Erro ao limpar pedido_itens");
  }

  const TAMANHO_LOTE = 500;
  for (let i = 0; i < registrosDedup.length; i += TAMANHO_LOTE) {
    const lote = registrosDedup.slice(i, i + TAMANHO_LOTE);
    const resultado = await supabaseClient.from("pedido_itens").insert(lote);
    falharSeErro(resultado, "Erro ao gravar pedido_itens");
  }
}

// Guarda uma cópia do arquivo original (sem nenhum tratamento) no Supabase
// Storage, pra alimentar o botão "Exportar Arquivo" de cada tela. Sempre
// sobrescreve (upsert) — o mesmo caminho fixo é usado a cada reabastecimento.
async function uploadArquivoOriginal(caminho, file) {
  if (!file) return false;
  // Comprime em gzip antes de subir — os relatórios maiores (Estoque_Picking,
  // Controle_NF_Reversa) passavam do limite de tamanho do bucket. O texto de
  // um TSV comprime bem, então isso resolve a maior parte dos casos sem
  // depender de mudar configuração do Supabase. O botão "Exportar Arquivo"
  // (baixarArquivoOriginal, em index.html) descompacta na hora do download.
  let corpo = file;
  let tipo = file.type || "text/plain";
  try {
    if (typeof CompressionStream !== "undefined") {
      const cs = file.stream().pipeThrough(new CompressionStream("gzip"));
      corpo = await new Response(cs).blob();
      tipo = "application/gzip";
    }
  } catch (e) {
    console.error("Erro ao comprimir " + caminho + ", enviando sem compressão:", e);
    corpo = file;
    tipo = file.type || "text/plain";
  }
  const { error } = await supabaseClient.storage
    .from("arquivos-abastecimento")
    .upload(caminho, corpo, { upsert: true, contentType: tipo });
  if (error) {
    // "exceeded the maximum allowed size" acontece com arquivos WMS muito
    // grandes (centenas de milhares de linhas) — é só a cópia de backup do
    // arquivo bruto (pro botão "Exportar Arquivo") que falha, não afeta o
    // cálculo do balanço em si. Mensagem mais clara pra não parecer que
    // travou tudo quando só essa parte não-crítica falhou.
    var mensagemAmigavel = String(error.message || "").includes("maximum allowed size")
      ? "arquivo grande demais pra guardar a cópia de backup — segue processando normal"
      : error.message;
    console.error("Aviso: não guardou cópia de backup de " + caminho + " (" + mensagemAmigavel + ")");
    return false;
  }
  return true;
}

// Lê (e descompacta) um arquivo que o Inbound guardou em Storage. A Reversa usa o mesmo
// Itens_de_NF_de_Entrada.tsv do Inbound, então não precisa ser abastecido duas vezes.
async function lerArquivoGuardado(caminho) {
  const { data, error } = await supabaseClient.storage.from("arquivos-abastecimento").download(caminho);
  if (error || !data) return null;
  const desc = await descomprimirGzip(data);
  return (desc || data).text();
}

// Detalhe do Estoque WMS por endereço (último Atualizar Balanço) como arquivo
// gzip no Storage, no lugar da tabela balanco_wms_detalhado (18/12/2026).
// Formato compacto: { gerado_em, colunas, linhas: [[local, tipo_local, barra,
// codigo_produto, estoque_total], ...] }. Lido por carregarWmsDetalhado (index.html).
var CAMINHO_WMS_DETALHADO = "balanco/wms_detalhado.json.gz";
async function gravarDetalheWmsArquivo(registros, onProgress) {
  try {
    if (typeof CompressionStream === "undefined") return false;
    const corpoJson = JSON.stringify({
      gerado_em: new Date().toISOString(),
      colunas: ["local", "tipo_local", "barra", "codigo_produto", "estoque_total"],
      linhas: registros.map(function (r) { return [r.local, r.tipo_local, r.barra, r.codigo_produto, r.estoque_total]; }),
    });
    const gz = await new Response(new Blob([corpoJson]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
    const { error } = await supabaseClient.storage.from("arquivos-abastecimento")
      .upload(CAMINHO_WMS_DETALHADO, gz, { upsert: true, contentType: "application/gzip" });
    if (error) { console.error("Detalhe WMS no Storage:", error); return false; }
    if (onProgress) onProgress("Detalhe por endereço: " + registros.length.toLocaleString('pt-BR') + " linhas guardadas em arquivo (" + Math.round(gz.size / 1024) + " KB).");
    return true;
  } catch (e) {
    console.error("Detalhe WMS no Storage:", e);
    return false;
  }
}

// Planta 3D (tela Estoque): ocupação agregada por bloco × rua × prédio × piso,
// mesma regra da antiga vw_ocupacao_mapa (só PICKING, endereço no padrão
// [ABCEFG] + 8 dígitos). ~8 mil linhas no lugar das ~290 mil do detalhe.
async function gravarOcupacaoMapa(registros, onProgress) {
  const agora = new Date().toISOString();
  const grupos = new Map();
  registros.forEach(function (r) {
    const local = String(r.local || "");
    if (r.tipo_local !== "PICKING" || !/^[ABCEFG][0-9]{8}$/.test(local)) return;
    const k = local.substring(0, 1) + "|" + local.substring(1, 3) + "|" + local.substring(3, 6) + "|" + local.substring(6, 7);
    let g = grupos.get(k);
    if (!g) {
      g = { bloco: local.substring(0, 1), rua: parseInt(local.substring(1, 3), 10), predio: parseInt(local.substring(3, 6), 10),
            piso: parseInt(local.substring(6, 7), 10), locais: new Set(), saldo: 0 };
      grupos.set(k, g);
    }
    g.locais.add(local);
    g.saldo += Number(r.estoque_total) || 0;
  });
  const linhas = Array.from(grupos.values()).map(function (g) {
    return { bloco: g.bloco, rua: g.rua, predio: g.predio, piso: g.piso, enderecos: g.locais.size, saldo: g.saldo, gerado_em: agora };
  });
  const del = await supabaseClient.from("balanco_ocupacao_mapa").delete().gte("rua", 0);
  if (del.error) { if (onProgress) onProgress("⚠ Planta 3D não atualizada: " + del.error.message); return; }
  for (let i = 0; i < linhas.length; i += 2000) {
    const r = await supabaseClient.from("balanco_ocupacao_mapa").insert(linhas.slice(i, i + 2000));
    if (r.error) { if (onProgress) onProgress("⚠ Planta 3D não atualizada: " + r.error.message); return; }
  }
}

// Carimbo de versão do ingest.js. Serve para saber QUAL código gerou um
// snapshot: o ingest.js roda no navegador do operador, então uma aba aberta
// desde antes de um deploy (ou um arquivo em cache) continua processando com
// a versão antiga e gravando números defasados sem erro nenhum. Já aconteceu:
// correções do balanço publicadas de manhã só entraram no dado no dia seguinte.
// Atualizar esta data ao mexer em regra de cálculo deste arquivo.
var INGEST_VERSAO = "2026-12-03";

async function salvarSnapshot(pagina, tipo, payload) {
  // Grava a versão junto do payload — assim dá pra auditar depois qual código
  // produziu cada número, sem depender de reconstruir a linha do tempo à mão.
  if (payload && typeof payload === "object" && !payload.ingest_versao) {
    payload.ingest_versao = INGEST_VERSAO;
  }
  const resultado = await supabaseClient.from("dashboard_snapshots").insert({
    pagina: pagina, tipo_snapshot: tipo,
    data_snapshot: new Date().toISOString().slice(0, 10),
    payload: payload,
  });
  // CRÍTICO: precisa relançar o erro, não só logar. Sem isso, quem chamou
  // (processarRelatoriosDaOperacao/Inbound/Estoque/Balanço/Reversa) segue em
  // frente normalmente, e ligarBotao (index.html) mostra "✓ Atualizado com
  // sucesso" mesmo quando o passo que grava o que a TELA lê falhou por
  // completo — o usuário sai achando que reprocessou e a tela nunca muda,
  // sem nenhum aviso de que algo deu errado (ex.: sessão expirada e a
  // policy de escrita do dashboard_snapshots, restrita a Admin, bloqueou o
  // insert). Relançando, o erro real do Supabase aparece pro usuário em
  // "✗ Erro: ...", em vez de um falso positivo.
  if (resultado.error) {
    console.error("Erro ao salvar snapshot:", resultado.error);
    throw new Error("Falha ao salvar o snapshot de '" + pagina + "': " + resultado.error.message);
  }
}

async function registrarLog(tipoBase, arquivoNome, linhasProcessadas) {
  const resultado = await supabaseClient.from("import_log").insert({
    tipo_base: tipoBase, arquivo_nome: arquivoNome,
    linhas_processadas: linhasProcessadas, status: "sucesso",
    concluido_em: new Date().toISOString(),
  });
  if (resultado.error) console.error("Erro ao gravar log:", resultado.error);
}


// -------------------------------------------------------------------------
// 10) BASE DE EMBALAGEM (botão próprio — atualiza toda terça)
// -------------------------------------------------------------------------
async function processarBaseEmbalagem(file, options) {
  const onProgress = (options && options.onProgress) || function(){};
  onProgress("Validando e lendo Embalas.xlsx...");
  const linhas = await validarArquivoXLSX(file, "embalas", "Base de Embalagem");

  // Deduplica por código de barras ANTES de enviar — o arquivo consolida as
  // abas Mizuno/Olympikus/Under Armour, e se o mesmo código aparecer duas
  // vezes no MESMO lote de 1000, o upsert (onConflict: codigo_barra) falha
  // inteiro com "ON CONFLICT DO UPDATE command cannot affect row a second
  // time" — um erro de servidor (500) que o Postgres levanta em runtime, não
  // uma validação que a gente possa contornar registro a registro. Fica com
  // a ÚLTIMA ocorrência (mesma regra já usada pra duplicata de arquivo em
  // outras bases deste ingest — dado mais recente da mesma extração vence).
  const porBarra = new Map();
  linhas.forEach(function(r){
    porBarra.set(String(r["Códigodebarras"]), {
      codigo_barra: String(r["Códigodebarras"]),
      sku: r["SKU"],
      material_vulca: r["MaterialVulca"],
      marca: r["MARCA"],
      segmento: r["SEGMENTO"],
      descricao_item: r["Descrição do item"],
    });
  });
  const registros = Array.from(porBarra.values());
  const duplicados = linhas.length - registros.length;

  onProgress("Enviando " + registros.length + " SKUs para o Supabase..." +
    (duplicados > 0 ? " (" + duplicados + " código(s) de barras duplicado(s) no arquivo, mantida a última ocorrência)" : ""));
  const TAMANHO_LOTE = 1000;
  // CRÍTICO: sem isso, um lote que falhasse (500 do servidor, rede) era só
  // logado no console e o processamento seguia em frente dizendo
  // "Concluído." — o usuário saía achando que a base estava completa com
  // ela pela metade (foi exatamente o que aconteceu: 133.823 de 266.828
  // linhas gravadas, sem nenhum aviso na tela). Agora tenta cada lote até 3
  // vezes (falha de servidor costuma ser passageira) e, se ainda assim
  // sobrar erro, avisa quantos lotes falharam em vez de dizer que deu certo.
  const errosLotes = [];
  for (let i = 0; i < registros.length; i += TAMANHO_LOTE) {
    const lote = registros.slice(i, i + TAMANHO_LOTE);
    let erro = null;
    for (let tentativa = 1; tentativa <= 3; tentativa++) {
      const resultado = await supabaseClient.from("dim_embalas").upsert(lote, { onConflict: "codigo_barra" });
      erro = resultado.error;
      if (!erro) break;
      console.error("Erro ao gravar dim_embalas (lote " + i + ", tentativa " + tentativa + "):", erro);
      if (tentativa < 3) await new Promise(function(resolve){ setTimeout(resolve, 1500); });
    }
    if (erro) errosLotes.push(erro);
  }
  if (errosLotes.length > 0) {
    throw new Error(
      errosLotes.length + " de " + Math.ceil(registros.length / TAMANHO_LOTE) +
      " lote(s) da Base de Embalagem falharam ao gravar, mesmo após 3 tentativas: " + errosLotes[0].message
    );
  }

  await registrarLog("embalagem", file.name, registros.length);
  onProgress("Concluído.");
}


// -------------------------------------------------------------------------
// 11) BASE DE ACRÔNIMOS (botão próprio — atualiza raramente)
// -------------------------------------------------------------------------
async function processarBaseAcronimos(file, options) {
  const onProgress = (options && options.onProgress) || function(){};
  onProgress("Validando e lendo Base_Acrônimos.xlsx...");
  const linhas = await validarArquivoXLSX(file, "acronimos", "Base de Acrônimos");

  const registros = linhas.map(function(r){
    return {
      acronimo: r["Acronimo"],
      razao_social: r["Razão Social"],
    };
  });

  // Limpa a tabela inteira antes de recarregar (base pequena, ~100 linhas,
  // e o acrônimo não é chave única — ver observação sobre BWY)
  const resultadoDeleteAcr = await supabaseClient.from("dim_acronimos").delete().neq("id", 0);
  falharSeErro(resultadoDeleteAcr, "Erro ao limpar dim_acronimos");

  const resultado = await supabaseClient.from("dim_acronimos").insert(registros);
  falharSeErro(resultado, "Erro ao gravar dim_acronimos");

  await registrarLog("acronimos", file.name, registros.length);
  onProgress("Concluído.");
}


// -------------------------------------------------------------------------
// 12) FORECAST MENSAL (botão próprio — atualiza mensalmente)
//     Layout do arquivo: aba do mês (sempre a 1ª aba), linha de dados a
//     partir da linha 4 (índice 3). Colunas fixas (0-indexado):
//       1  = Data (serial Excel ou Date)
//       2,3,4   = Mizuno: Itens, Pedidos, Faturamento
//       6,7,8   = Olympikus: Itens, Pedidos, Faturamento
//       10,11,12 = Under Armour: Itens, Pedidos, Faturamento
//       14,15,16 = TOTAL ECOM: Itens, Pedidos, Faturamento
// -------------------------------------------------------------------------
// -------------------------------------------------------------------------
// 12) FORECAST MENSAL — corrigido com índices reais confirmados no arquivo:
// -------------------------------------------------------------------------
// FORECAST MENSAL — estrutura simplificada (a partir de ago/2026):
//   Linha 1 (índice 0): marcas — MZ, OLY, UA, TOTAL ECOM (colunas C, D, E, F)
//   Linha 2 (índice 1): cabeçalhos — "Data" (col B) e "Itens" repetido nas demais
//   Linha 3+ (índice 2+): dados — col B(1)=Data serial, C(2)=MZ, D(3)=OLY, E(4)=UA, F(5)=TOTAL
// O card "Expedição x Forecast" usa exclusivamente a coluna TOTAL (índice 5).
// As colunas por marca (C/D/E) são gravadas apenas para uso futuro, sem uso no
// dashboard hoje.
// -------------------------------------------------------------------------
// -------------------------------------------------------------------------
// FORECAST — layout cru do planejamento. Achado por NOME de cabeçalho (não por
// posição fixa), então aguenta o mês seguinte com colunas deslocadas:
//   linha de marcas:  ... "TOTAL ECOM" ...        (bloco Itens/Pedidos/Faturamento)
//   linha de títulos: "Data" ... "Itens" ... "Capacity" "Ent. Prevista"
//                     "Posição Inicial" "Backlog"
// Backlog previsto do dia = Posição Inicial + Ent. Prevista − Capacity.
// Devolve null se a planilha não tiver esse cabeçalho (aí vale o layout antigo).
// -------------------------------------------------------------------------
// Etiquetas aceitas na linha das marcas do forecast: a planilha já apareceu como "MZ/OLY/UA/TOTAL ECOM"
// e como "Mizuno/Olympikus/Under Armour/Total Geral". O nome gravado em forecast_diario é o mesmo que o
// WMS usa nas marcas, para o telão cruzar previsto × realizado sem tradução.
const ROTULOS_FORECAST = [
  { nome: "Mizuno", chaves: ["mz", "mizuno"] },
  { nome: "Olympikus", chaves: ["oly", "olympikus"] },
  { nome: "Under Armour", chaves: ["ua", "under armour"] },
  { nome: "TOTAL", chaves: ["total ecom", "total geral"] },
];
// Colunas de Itens, Pedidos e Faturamento de cada bloco de marca. A etiqueta fica numa linha ACIMA do
// cabeçalho e é uma célula mesclada — no arquivo isso é o valor só na 1ª coluna do bloco, as outras
// vazias —, então cada bloco vai da sua etiqueta até onde começa a próxima. Achado por nome, nunca por
// posição fixa: inserir uma coluna no meio da planilha não quebra a leitura.
function acharBlocosDeMarca(linhas, hdr, titulos) {
  const marcados = [];
  for (let r = Math.max(0, hdr - 4); r < hdr; r++) {
    (linhas[r] || []).forEach(function (v, c) {
      const n = stripAccents(String(v == null ? "" : v));
      const alvo = ROTULOS_FORECAST.find(function (x) { return x.chaves.indexOf(n) > -1; });
      if (alvo && !marcados.some(function (m) { return m.nome === alvo.nome; })) marcados.push({ nome: alvo.nome, col: c });
    });
  }
  marcados.sort(function (a, b) { return a.col - b.col; });
  const blocos = {};
  marcados.forEach(function (m, i) {
    const fim = i + 1 < marcados.length ? marcados[i + 1].col : titulos.length;
    const achar = function (titulo) {
      for (let c = m.col; c < fim; c++) if (titulos[c] === titulo) return c;
      return -1;
    };
    blocos[m.nome] = { itens: achar("itens"), pedidos: achar("pedidos"), faturamento: achar("faturamento") };
  });
  return blocos;
}

function lerForecastCru(wb) {
  for (const aba of wb.SheetNames) {
    const linhas = XLSX.utils.sheet_to_json(wb.Sheets[aba], { header: 1, raw: true, defval: null });
    let hdr = -1;
    for (let r = 0; r < Math.min(linhas.length, 15); r++) {
      const norm = (linhas[r] || []).map(function(v){ return stripAccents(String(v == null ? "" : v)); });
      if (norm.indexOf("data") > -1 && norm.indexOf("capacity") > -1 && norm.indexOf("ent. prevista") > -1) { hdr = r; break; }
    }
    if (hdr < 0) continue;
    const titulos = (linhas[hdr] || []).map(function(v){ return stripAccents(String(v == null ? "" : v)); });
    const col = function(nome){ return titulos.indexOf(nome); };
    const cData = col("data"), cCap = col("capacity"), cEnt = col("ent. prevista");
    const cPos = col("posicao inicial"), cBack = col("backlog");

    // coluna "Itens" do bloco TOTAL ECOM: a etiqueta da marca fica na linha de cima
    let cTotal = -1;
    for (let r = Math.max(0, hdr - 3); r < hdr && cTotal < 0; r++) {
      const c = (linhas[r] || []).findIndex(function(v){ return stripAccents(String(v == null ? "" : v)) === "total ecom"; });
      if (c > -1) cTotal = c;
    }
    if (cTotal > -1 && titulos[cTotal] !== "itens") {
      const c2 = titulos.indexOf("itens", cTotal);
      cTotal = c2;
    }
    if (cTotal < 0 || cPos < 0 || cBack < 0) continue;

    const blocos = acharBlocosDeMarca(linhas, hdr, titulos);

    const registros = [];
    for (let r = hdr + 1; r < linhas.length; r++) {
      const linha = linhas[r] || [];
      const serial = Number(linha[cData]);
      if (isNaN(serial) || serial < 40000 || serial > 60000) continue; // pula linha TOTAL/vazias
      const dataISO = paraDataISOUTC(excelSerialParaData(serial));
      // Itens/Pedidos/Faturamento por marca e do total. Coluna não encontrada vira -1 e cai em 0.
      const marcas = {};
      Object.keys(blocos).forEach(function (nome) {
        const b = blocos[nome];
        marcas[nome] = {
          itens: Math.round(Number(linha[b.itens]) || 0),
          pedidos: Math.round(Number(linha[b.pedidos]) || 0),
          faturamento: Math.round((Number(linha[b.faturamento]) || 0) * 100) / 100,
        };
      });
      registros.push({
        data: dataISO,
        dow: excelSerialParaData(serial).getUTCDay(),
        itens: Math.round(Number(linha[cTotal]) || 0),
        entrada: Math.round(Number(linha[cEnt]) || 0),
        capacity: Math.round(Number(linha[cCap]) || 0),
        posicao: Math.round(Number(linha[cPos]) || 0),
        backlog: Math.round(Number(linha[cBack]) || 0),
        marcas: marcas,
      });
    }
    if (registros.length) return { aba: aba, dias: registros.length, registros: registros };
  }
  return null;
}

// Grava o forecast do layout cru em forecast_diario:
//  - marca "TOTAL": itens_forecast = curva de faturamento (o que o gráfico
//    Forecast × Expedição já lê);
//  - marcas extras, uma linha por dia, valor em itens_forecast:
//    ENT_PREVISTA, CAPACITY (= saída prevista), POSICAO_INICIAL,
//    BACKLOG_PREVISTO — alimentam "Análise Prevista de Backlog".
// Reaproveita a tabela existente (sem coluna nova): a marca funciona como o
// nome da série. Quem lê forecast_diario sempre filtra por marca.
async function gravarForecastCru(cru, file, onProgress) {
  const total = [], extras = [];
  cru.registros.forEach(function(r){
    // sábado/domingo: só resíduo de fórmula é zerado; valor de verdade (ex.: fim de semana da Black Friday) fica
    const itens = forecastFimDeSemana(r.dow, r.itens);
    // Pedidos e faturamento previstos acompanham os itens: dia zerado por resíduo de fim de semana
    // zera os três, senão sobraria R$ previsto sem volume previsto do lado.
    const t = (r.marcas && r.marcas.TOTAL) || {};
    total.push({ data: r.data, marca: "TOTAL", itens_forecast: itens,
      pedidos_forecast: itens ? (t.pedidos || 0) : 0, faturamento_forecast: itens ? (t.faturamento || 0) : 0 });
    // Uma linha por marca (nomes iguais aos do WMS), para o previsto × realizado por marca no telão.
    ["Mizuno", "Olympikus", "Under Armour"].forEach(function(nome){
      const m = r.marcas && r.marcas[nome];
      if (!m) return;
      const mi = forecastFimDeSemana(r.dow, m.itens);
      extras.push({ data: r.data, marca: nome, itens_forecast: mi,
        pedidos_forecast: mi ? m.pedidos : 0, faturamento_forecast: mi ? m.faturamento : 0 });
    });
    [["ENT_PREVISTA", r.entrada], ["CAPACITY", r.capacity],
     ["POSICAO_INICIAL", r.posicao], ["BACKLOG_PREVISTO", r.backlog]].forEach(function(par){
      extras.push({ data: r.data, marca: par[0], itens_forecast: par[1], pedidos_forecast: 0, faturamento_forecast: 0 });
    });
  });

  // apaga só os dias deste arquivo (todas as marcas) e regrava — corrigir um
  // mês já lançado substitui; subir um mês novo só acrescenta
  const datas = total.map(function(r){ return r.data; });
  falharSeErro(await supabaseClient.from("forecast_diario").delete().in("data", datas).not("marca", "in", MARCAS_PRESERVADAS), "Erro ao limpar forecast_diario");

  const TAMANHO_LOTE = 200;
  for (let i = 0; i < total.length; i += TAMANHO_LOTE) {
    falharSeErro(await supabaseClient.from("forecast_diario").insert(total.slice(i, i + TAMANHO_LOTE)),
      "Erro ao gravar o forecast (TOTAL)");
  }
  let erroExtras = null;
  for (let i = 0; i < extras.length; i += TAMANHO_LOTE) {
    const res = await supabaseClient.from("forecast_diario").insert(extras.slice(i, i + TAMANHO_LOTE));
    if (res.error) { erroExtras = res.error; console.error("Erro ao gravar forecast_diario (backlog):", res.error); break; }
  }

  await registrarLog("forecast", file.name, total.length + extras.length);
  if (erroExtras) {
    throw new Error("Forecast (curva) gravado, mas a análise de backlog NÃO: " + erroExtras.message +
      " — provável restrição da tabela forecast_diario sobre o valor de 'marca'.");
  }
  onProgress(`✓ ${total.length} dias gravados (curva de faturamento + entrada, saída e backlog previstos). Atualizando o gráfico...`);
  let atualizou = false;
  try { atualizou = await atualizarForecastNoSnapshotOutbound(); } catch (e) { console.error("Erro ao atualizar o gráfico com o forecast:", e); }
  onProgress(`✓ ${total.length} dias gravados. ` + (atualizou ? "Gráfico do Outbound atualizado." : 'Para o gráfico refletir, rode "Atualizar Relatórios da Operação".'));
}

// Forecast de sábado/domingo: antes era sempre zerado (proteção contra resíduo de fórmulas de rateio
// semanal), o que apagava o fim de semana da Black Friday (14 mil itens/dia em nov/26). Agora só
// zera valor pequeno (abaixo de 500 itens), que é resíduo; acima disso é dia trabalhado de verdade.
const FORECAST_MINIMO_FIM_DE_SEMANA = 500;
function forecastFimDeSemana(dow, itens) {
  if (dow !== 0 && dow !== 6) return itens;
  return itens >= FORECAST_MINIMO_FIM_DE_SEMANA ? itens : 0;
}

// Colunas do layout simples de forecast: { cData, cTotal (Itens do bloco total), inicio (1ª linha de dados) }.
// Cabeçalho com "Data" e "Itens" nas primeiras linhas; a etiqueta do bloco total ("Total Geral" /
// "TOTAL ECOM") fica numa linha acima e pode estar deslocada uma coluna (célula mesclada).
// Sem cabeçalho "Data", cai no formato mais antigo: marcas na linha 1 e data numa das 4 primeiras colunas.
function acharColunasCurvaSimples(linhas) {
  const norm = function(v){ return stripAccents(String(v == null ? "" : v)).trim(); };
  for (let r = 0; r < Math.min(linhas.length, 15); r++) {
    const t = (linhas[r] || []).map(norm);
    const cData = t.indexOf("data");
    if (cData < 0 || t.indexOf("itens") < 0) continue;
    let rotulo = -1;
    for (let q = Math.max(0, r - 4); q < r && rotulo < 0; q++) {
      rotulo = (linhas[q] || []).findIndex(function(v){ const n = norm(v); return n === "total geral" || n === "total ecom" || n === "total"; });
    }
    if (rotulo < 0) continue;
    const itens = [];
    t.forEach(function(v, c){ if (v === "itens") itens.push(c); });
    // o "Itens" do bloco: o último que começa até a etiqueta (no máximo 3 colunas antes); senão, o 1º depois dela
    let cTotal = -1;
    itens.forEach(function(c){ if (c <= rotulo && rotulo - c <= 3) cTotal = c; });
    if (cTotal < 0) cTotal = itens.find(function(c){ return c >= rotulo; });
    if (cTotal === undefined || cTotal < 0) continue;
    // Pedidos/Faturamento do MESMO bloco, quando o arquivo os traz: ficam logo ao lado do "Itens"
    // (no máximo 3 colunas depois), antes do próximo bloco.
    const noBloco = function(titulo){
      for (let c = cTotal; c < Math.min(t.length, cTotal + 4); c++) if (t[c] === titulo) return c;
      return -1;
    };
    return { cData: cData, cTotal: cTotal, cPedidos: noBloco("pedidos"), cFaturamento: noBloco("faturamento"), inicio: r + 1 };
  }
  // formato antigo: "MZ" e "TOTAL ECOM" na 1ª linha; data numa das 4 primeiras colunas; total 4 colunas depois
  const l0 = (linhas[0] || []).map(norm);
  if (l0.indexOf("mz") < 0 || !l0.some(function(v){ return v.indexOf("total ecom") > -1; })) return null;
  for (let i = 2; i < linhas.length; i++) {
    for (let c = 0; c < 4; c++) {
      const v = Number((linhas[i] || [])[c]);
      if (!isNaN(v) && v >= 40000 && v <= 60000) return { cData: c, cTotal: c + 4, cPedidos: -1, cFaturamento: -1, inicio: 2 };
    }
  }
  return null;
}

async function processarForecastMensal(file, options) {
  const onProgress = (options && options.onProgress) || function(){};
  onProgress("Lendo arquivo de forecast...");

  const buffer = await file.arrayBuffer();

  // O SheetJS lê .xlsb com o mesmo método do .xlsx
  // raw:true mantém os seriais de data como número (processamos com excelSerialParaData)
  const wb = XLSX.read(buffer, { type: "array", raw: true });

  // Layout CRU do planejamento ("Faturamento CD - <mês> + Prévia de Backlog"):
  // curva por marca + Capacity / Ent. Prevista / Posição Inicial / Backlog.
  // Tentado primeiro; se o arquivo não tiver esse cabeçalho, cai no layout
  // simplificado antigo logo abaixo.
  const cru = lerForecastCru(wb);
  if (cru) {
    onProgress(`Layout do planejamento detectado (aba "${cru.aba}"): ${cru.dias} dias. Gravando...`);
    await gravarForecastCru(cru, file, onProgress);
    return;
  }

  const ws = wb.Sheets[wb.SheetNames[0]];
  const linhas = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });

  // Layout simples (só a curva de faturamento): acha as colunas pelo NOME. Serve para o layout
  // antigo ("MZ … TOTAL ECOM" na 1ª linha) e para a "Curva de Faturamento CD" de nov/26 em diante
  // ("Mizuno … Total Geral", e cada marca com Itens/Pedidos/Faturamento + uma coluna vazia).
  const lay = acharColunasCurvaSimples(linhas);
  if (!lay) {
    throw new Error(
      'Arquivo inválido para Forecast. Esperado o cabeçalho "Data" e o bloco "Total Geral" (ou "TOTAL ECOM") com a coluna "Itens". ' +
      'Verifique se selecionou o arquivo correto (Curva de Faturamento CD).' +
      '\nEncontrado na linha 1: ' + JSON.stringify((linhas[0] || []).slice(0, 8))
    );
  }

  const registros = [];
  let linhasLidas = 0;

  for (let i = lay.inicio; i < linhas.length; i++) {
    const linha = linhas[i];
    if (!linha) continue;

    const serial = Number(linha[lay.cData]);
    if (isNaN(serial) || serial < 40000 || serial > 60000) continue;   // pula a linha TOTAL e as vazias
    const colTotal = lay.cTotal;

    const data = excelSerialParaData(serial);
    const dataISO = paraDataISOUTC(data); // UTC obrigatório: serial do Excel é meia-noite UTC
    const diaSemana = data.getUTCDay(); // 0=domingo, 6=sábado (serial já é UTC-based)

    // Sábado/domingo: zera só o resíduo de fórmula de rateio; fim de semana trabalhado com forecast
    // de verdade (ex.: sábado e domingo da Black Friday) é mantido.
    const totalItens = forecastFimDeSemana(diaSemana, Math.round(Number(linha[colTotal]) || 0));

    // Pedidos e faturamento previstos acompanham os itens (dia zerado por resíduo zera os três)
    const totalPedidos = Math.round(Number(linha[lay.cPedidos]) || 0);
    const totalFaturamento = Math.round((Number(linha[lay.cFaturamento]) || 0) * 100) / 100;
    registros.push({ data: dataISO, marca: "TOTAL", itens_forecast: totalItens,
      pedidos_forecast: totalItens ? totalPedidos : 0, faturamento_forecast: totalItens ? totalFaturamento : 0 });

    linhasLidas++;
  }

  if (linhasLidas === 0) {
    throw new Error('Nenhuma linha de dados válida encontrada no arquivo de forecast. Verifique se o arquivo tem dados a partir da linha 3.');
  }

  onProgress(`${linhasLidas} dias de forecast lidos. Gravando ${registros.length} registros...`);

  // Apaga só os dias que estão NESTE arquivo antes de inserir — garante que
  // dados corrigidos sempre sobrescrevem os anteriores PARA ESSAS DATAS, sem
  // depender do upsert resolver conflitos corretamente. Antes isso era um
  // delete completo da tabela (sem filtro de data): funcionava pra corrigir
  // um mês já lançado, mas também apagava qualquer OUTRO mês já gravado —
  // subir o forecast de setembro apagava o de agosto inteiro. Filtrando por
  // data, subir um mês novo só adiciona; subir de novo um mês já lançado
  // continua substituindo (comportamento de correção preservado).
  const datasDoArquivo = registros.map(function(r){ return r.data; });
  // só a curva (marca TOTAL): este layout não traz a prévia de backlog, então não pode apagar a que
  // outro arquivo do planejamento já gravou para esses dias
  const resultadoDeleteForecast = await supabaseClient.from("forecast_diario").delete().in("data", datasDoArquivo).eq("marca", "TOTAL");
  falharSeErro(resultadoDeleteForecast, "Erro ao limpar forecast_diario");

  let erros = 0;
  const TAMANHO_LOTE = 200;
  for (let i = 0; i < registros.length; i += TAMANHO_LOTE) {
    const lote = registros.slice(i, i + TAMANHO_LOTE);
    const resultado = await supabaseClient.from("forecast_diario").insert(lote);
    if (resultado.error) { console.error("Erro ao gravar forecast_diario:", resultado.error); erros++; }
  }

  await registrarLog("forecast", file.name, registros.length);

  if (erros > 0) {
    onProgress(`⚠ Forecast parcialmente gravado — ${erros} lote(s) com erro. Verifique o console.`);
    return;
  }
  // este layout traz só a curva de faturamento: a Análise Prevista de Backlog desses dias continua
  // dependendo do arquivo com a prévia de backlog (Capacity, Ent. Prevista, Posição Inicial)
  onProgress(`✓ ${linhasLidas} dias de forecast gravados (só a curva de faturamento). Atualizando o gráfico...`);
  let atualizou = false;
  try { atualizou = await atualizarForecastNoSnapshotOutbound(); } catch (e) { console.error("Erro ao atualizar o gráfico com o forecast:", e); }
  onProgress(`✓ ${linhasLidas} dias de forecast gravados (curva de faturamento). ` +
    (atualizou ? "Gráfico do Outbound atualizado." : 'Para o gráfico refletir, rode "Atualizar Relatórios da Operação".') +
    " A Análise Prevista de Backlog desses dias precisa do arquivo com a prévia de backlog (Capacity / Ent. Prevista).");
}


// -------------------------------------------------------------------------
// 13) BUSCAR FORECAST + MARKETPLACE + SEGMENTO (views já prontas no Supabase)
// -------------------------------------------------------------------------
async function buscarForecastUltimos7Dias() {
  const hoje = new Date();
  const seteDiasAtras = new Date(hoje);
  seteDiasAtras.setDate(hoje.getDate() - 6);

  const resultado = await supabaseClient
    .from("forecast_diario")
    .select("*")
    .eq("marca", "TOTAL")
    .gte("data", paraDataISOLocal(seteDiasAtras))
    .lte("data", paraDataISOLocal(hoje));

  if (resultado.error) {
    console.error("Erro ao buscar forecast:", resultado.error);
    return [];
  }
  return resultado.data;
}

// Forecast TOTAL de D-15 a D+15 (gráfico Expedição × Forecast, com rolagem).
async function buscarForecastJanela15() {
  const hoje = new Date();
  const ini = new Date(hoje); ini.setDate(hoje.getDate() - 30);
  const fim = new Date(hoje); fim.setDate(hoje.getDate() + 30);
  const resultado = await supabaseClient
    .from("forecast_diario")
    .select("*")
    .eq("marca", "TOTAL")
    .gte("data", paraDataISOLocal(ini))
    .lte("data", paraDataISOLocal(fim));
  if (resultado.error) {
    console.error("Erro ao buscar forecast (janela):", resultado.error);
    return [];
  }
  return resultado.data;
}

async function buscarMarketplaces() {
  const resultado = await supabaseClient.from("vw_marketplace_resumo").select("*");
  if (resultado.error) {
    console.error("Erro ao buscar marketplaces:", resultado.error);
    return [];
  }
  return resultado.data;
}

async function buscarSegmentos() {
  const resultado = await supabaseClient.from("vw_segmento_resumo").select("*");
  if (resultado.error) {
    console.error("Erro ao buscar segmentos:", resultado.error);
    return [];
  }
  return resultado.data;
}

// Teto fixo pro sparkline de "Integração de Itens no WMS": em vez de cada
// render escalar a linha entre o próprio min e o próprio max dos 7 dias
// visíveis (o que faz uma variação de 10% parecer do mesmo tamanho visual
// que uma queda de 50%, e faz o teto/piso do gráfico pular toda semana),
// busca o maior total diário de itens importados dos últimos 60 dias
// direto na tabela pedidos (não só o que sobrou no Acompanhamento_Op/Exp
// da rodada atual) e usa isso como teto fixo — o piso do eixo Y fica em
// zero (escala absoluta, não relativa). Paginado por página vazia, nunca
// por tamanho fixo (ver README 3.1).
// Itens integrados por dia (importado_em) dos últimos 60 dias, direto da tabela
// pedidos. Alimenta o teto da mini-curva de integração e a "entrada efetiva" do
// gráfico de backlog previsto — buscado uma vez por processamento (cache curto).
// Ordenado e paginado até a página vazia, senão a paginação pula/repete linhas.
let _integracaoCache = null;
// Pedido cancelado vem com situacao CANCELADO (o status_calculado dele pode ser uma etapa qualquer).
function pedidoCancelado(p) { return p.situacao === "CANCELADO" || p.status_calculado === "Cancelado"; }
async function carregarPedidosJanela() {
  if (_integracaoCache && Date.now() - _integracaoCache.ts < 120000) return _integracaoCache;
  const desde = new Date();
  desde.setDate(desde.getDate() - 60);
  const desdeISO = paraDataISOLocal(desde);

  const porDia = {}, ordens = [];
  const LOTE = 2000;
  // Paginação pela própria data de importação, que é o índice idx_pedidos_importado_em:
  // por offset (ou por pedido_venda) o banco relia a tabela inteira a cada página e a
  // atualização levava minutos (13/11). O Set descarta o que repete na virada da página.
  const vistos = new Set();
  let desdePag = desdeISO + "T00:00:00.000Z";   // ISO completo: proximaPagina compara como data
  while (true) {
    const { data, error } = await supabaseClient
      .from("pedidos")
      .select("pedido_venda, importado_em, processado_em, situacao, status_calculado, qtd_total_produto")
      .gte("importado_em", desdePag)
      .order("importado_em", { ascending: true })
      .limit(LOTE);
    if (error) { console.error("Erro ao buscar pedidos da janela:", error); break; }
    if (!data || data.length === 0) break;

    data.forEach(function(r) {
      if (!r.importado_em) return;
      if (vistos.has(r.pedido_venda)) return;
      vistos.add(r.pedido_venda);
      const qtd = Number(r.qtd_total_produto) || 0;
      const imp = paraDataISOLocal(dataDoBanco(r.importado_em));
      if (pedidoCancelado(r)) return;                    // cancelado não conta como importado
      porDia[imp] = (porDia[imp] || 0) + qtd;
      const exp = (r.situacao === "EXPEDIDO" && r.processado_em) ? paraDataISOLocal(dataDoBanco(r.processado_em)) : null;
      ordens.push({ imp: imp, exp: exp, qtd: qtd,
        impT: dataDoBanco(r.importado_em).getTime(),
        expT: (r.situacao === "EXPEDIDO" && r.processado_em) ? dataDoBanco(r.processado_em).getTime() : null });
    });
    if (data.length < LOTE) break;
    avisarPaginaNoMesmoInstante(data, "importado_em", LOTE);
    desdePag = proximaPagina(desdePag, data[data.length - 1].importado_em);
  }
  await completarComResumoImportacao(porDia, desdeISO);
  _integracaoCache = { ts: Date.now(), porDia: porDia, ordens: ordens };
  return _integracaoCache;
}
// Pedidos antigos são arquivados fora do banco: nos dias com mais de DIAS_PEDIDOS_NO_BANCO vale o resumo
// gravado antes da limpeza (importacao_diaria), para o teto histórico de 60 dias não encolher.
const DIAS_PEDIDOS_NO_BANCO = 10;   // mesmo corte da limpeza semanal (backup-supabase\semanal.js, DIAS_PEDIDOS)
async function completarComResumoImportacao(porDia, desdeISO) {
  const corte = new Date();
  corte.setDate(corte.getDate() - DIAS_PEDIDOS_NO_BANCO);
  const { data, error } = await supabaseClient.from("importacao_diaria")
    .select("data, itens, itens_cancelados").gte("data", desdeISO).lt("data", paraDataISOLocal(corte));
  if (error) { console.error("Erro ao ler o resumo de importação:", error); return; }
  (data || []).forEach(function(r) {
    const itens = Number(r.itens) - Number(r.itens_cancelados || 0);
    if (itens > (porDia[r.data] || 0)) porDia[r.data] = itens;
  });
}
async function buscarIntegracaoPorDia() { return (await carregarPedidosJanela()).porDia; }

// Foto diária do backlog (tabela backlog_diario): os últimos dias encerrados são regravados a cada
// processamento; os mais antigos ficam como estão, mesmo depois que os pedidos deles forem arquivados.
const DIAS_REGRAVA_BACKLOG = 7;
async function guardarBacklogDiario(dias, hojeISO, calculado) {
  try {
    const linhas = [];
    dias.forEach(function(d, i) {
      if (d < hojeISO && calculado.valores[i] != null) linhas.push({ dia: d, backlog_itens: calculado.valores[i], origem: calculado.origem[i], atualizado_em: new Date().toISOString() });
    });
    if (!linhas.length) return;
    const { error } = await supabaseClient.from("backlog_diario").upsert(linhas.slice(-DIAS_REGRAVA_BACKLOG), { onConflict: "dia" });
    if (error) console.error("Não gravei a foto diária do backlog:", error);
  } catch (e) { console.error("Não gravei a foto diária do backlog:", e); }
}

// Backlog EFETIVO no fim de cada dia da janela: itens já integrados (importado_em <= dia)
// e ainda não expedidos naquele dia (sem processado_em, ou processado depois). Cancelados
// ficam de fora. Só faz sentido até hoje; a precisão depende de o banco ter os pedidos do dia.
async function calcularBacklogEfetivo(dias, hojeISO) {
  const { ordens } = await carregarPedidosJanela();
  const idx = {}; dias.forEach(function(d, i){ idx[d] = i; });
  const diff = new Array(dias.length + 1).fill(0);
  ordens.forEach(function(o) {
    if (o.imp > dias[dias.length - 1]) return;
    const ini = o.imp < dias[0] ? 0 : idx[o.imp];
    let fim = dias.length - 1;
    if (o.exp) {
      if (o.exp < dias[0]) return;                       // já saiu antes da janela
      fim = o.exp > dias[dias.length - 1] ? dias.length - 1 : idx[o.exp] - 1;
    }
    if (ini === undefined || fim < ini) return;
    diff[ini] += o.qtd; diff[fim + 1] -= o.qtd;
  });
  let acum = 0;
  return dias.map(function(d, i){ acum += diff[i]; return d <= hojeISO ? Math.round(acum) : null; });
}

// "Foto" do backlog de cada dia = Itens em fluxo da PRIMEIRA atualização da Operação daquele dia,
// lida dos snapshots já salvos (kpis.itens_em_fluxo). Devolve { "YYYY-MM-DD": { itens, t } }.
async function buscarFotosBacklog(desdeISO) {
  const fotos = {};
  try {
    const { data, error } = await supabaseClient
      .from("dashboard_snapshots")
      .select("gerado_em, itens:payload->kpis->>itens_em_fluxo")
      .eq("pagina", "outbound")
      .gte("gerado_em", desdeISO)
      .order("gerado_em", { ascending: true })
      .limit(1000);
    if (error) throw error;
    (data || []).forEach(function(r) {
      const itens = Number(r.itens);
      if (!isFinite(itens) || r.itens === null) return;
      const t = dataDoBanco(r.gerado_em);
      const dia = paraDataISOLocal(t);
      if (!fotos[dia]) fotos[dia] = { itens: itens, t: t.getTime() };   // ordenado: a primeira do dia fica
    });
  } catch (e) { console.error("Erro ao ler as fotos do backlog:", e); }
  return fotos;
}

// Backlog EFETIVO de cada dia da janela = o que ficou em tela no FIM do dia (23h59), sempre:
//  - reconstruído a partir da atualização SEGUINTE (1ª atualização da Operação do dia seguinte, ou
//    a próxima que houver — ex.: a de segunda para sábado e domingo): foto − importados + processados
//    entre o fim do dia e a foto, pelos horários reais dos pedidos (devolve o que saiu de 05h às 08h30);
//  - sem atualização depois do dia: calculado a partir da atualização anterior (foto + importados −
//    processados até o fim do dia);
//  - hoje: Itens em fluxo de agora (parcial — é refeito quando entrar a atualização de amanhã).
// Devolve { valores, origem } com origem "foto" | "seguinte" | "calc" | "parcial" | null.
async function calcularBacklogEfetivoPorFoto(dias, hojeISO, itensEmFluxo) {
  const { ordens } = await carregarPedidosJanela();
  const ini = new Date(dias[0] + "T12:00:00"); ini.setDate(ini.getDate() - 10);
  const fotos = await buscarFotosBacklog(paraDataISOLocal(ini));
  if (itensEmFluxo != null) fotos[hojeISO] = { itens: Number(itensEmFluxo), t: Date.now() };
  const listaFotos = Object.keys(fotos).sort().map(function(k){ return fotos[k]; });

  const fimDoDia = function(dia) { const p = dia.split("-"); return new Date(+p[0], +p[1] - 1, +p[2], 23, 59, 59, 999).getTime(); };
  // movimento entre dois instantes: + importados, − processados
  const mov = function(a, b) {
    let v = 0;
    ordens.forEach(function(o) {
      if (o.impT > a && o.impT <= b) v += o.qtd;
      if (o.expT && o.expT > a && o.expT <= b) v -= o.qtd;
    });
    return v;
  };

  // dias além dos pedidos guardados no banco: vale a foto diária já gravada (backlog_diario)
  // (os últimos DIAS_REGRAVA_BACKLOG dias seguem recalculados e regravados; DIAS_PEDIDOS_NO_BANCO dá a folga)
  const corte = new Date(); corte.setDate(corte.getDate() - DIAS_REGRAVA_BACKLOG);
  const corteISO = paraDataISOLocal(corte);
  const salvo = {};
  try {
    const { data: bd, error: eb } = await supabaseClient.from("backlog_diario").select("dia, backlog_itens").gte("dia", dias[0]).lt("dia", corteISO);
    if (eb) throw eb;
    (bd || []).forEach(function(r){ if (r.backlog_itens != null) salvo[r.dia] = Number(r.backlog_itens); });
  } catch (e) { console.error("Erro ao ler a foto diária do backlog:", e); }

  const valores = [], origem = [];
  dias.forEach(function(d) {
    if (d > hojeISO) { valores.push(null); origem.push(null); return; }
    if (d < corteISO && salvo[d] !== undefined) { valores.push(salvo[d]); origem.push("foto"); return; }
    if (d === hojeISO) { valores.push(fotos[d] ? Math.round(fotos[d].itens) : null); origem.push("parcial"); return; }
    const T = fimDoDia(d);
    const prox = listaFotos.find(function(f){ return f.t >= T; });
    if (prox) { valores.push(Math.max(0, Math.round(prox.itens - mov(T, prox.t)))); origem.push("seguinte"); return; }
    let base = null;
    listaFotos.forEach(function(f){ if (f.t <= T) base = f; });
    if (base) { valores.push(Math.max(0, Math.round(base.itens + mov(base.t, T)))); origem.push("calc"); return; }
    valores.push(null); origem.push(null);
  });
  return { valores: valores, origem: origem };
}

async function buscarTetoHistoricoIntegracao() {
  const totaisDiarios = Object.values(await buscarIntegracaoPorDia());
  return totaisDiarios.length ? Math.max(...totaisDiarios) : 0;
}

async function computarIntegracao7Dias(pedidos) {
  // CORREÇÃO: conta ITENS integrados (qtd_total_produto), não pedidos.
  // Itens são o que move o faturamento — dado mais relevante operacionalmente.
  const hoje = new Date();
  const dias = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(hoje);
    d.setDate(hoje.getDate() - i);
    dias.push(paraDataISOLocal(d));
  }

  const itensPorDia = {};
  dias.forEach(function(d){ itensPorDia[d] = 0; });
  pedidos.forEach(function(p){
    if (p.importado_em && !pedidoCancelado(p)) {
      const diaISO = paraDataISOLocal(p.importado_em);
      if (itensPorDia[diaISO] !== undefined) {
        itensPorDia[diaISO] += (p.qtd_total_produto || 0);
      }
    }
  });

  const valoresDias = dias.map(function(d){ return itensPorDia[d]; });
  const tetoHistorico = await buscarTetoHistoricoIntegracao();

  return {
    dias: dias.map(function(d){ return d.slice(8,10) + "/" + d.slice(5,7); }),
    itens_integrados: valoresDias,
    // Maior valor entre o teto histórico (60 dias) e os próprios 7 dias
    // visíveis — nunca deixa a linha estourar o topo do gráfico caso a
    // semana atual bata um recorde acima da janela histórica considerada.
    escala_maxima: Math.max(tetoHistorico, ...valoresDias, 1),
  };
}
// Grava o dia D-1 (ontem, dia corrido, sem pular fim de semana/feriado) como
// registro FECHADO de Expedição. Uma vez gravado, esse dia não muda mais
// sozinho em reprocessamentos futuros — só se você chamar de novo passando
// esse mesmo dia manualmente (dataAlvo).
async function fecharExpedicaoDoDia(pedidos, dataAlvo) {
  // dataAlvo: string "yyyy-mm-dd". Se não informado, usa ontem (hoje - 1 dia corrido).
  let diaISO = dataAlvo;
  if (!diaISO) {
    const ontem = new Date();
    ontem.setDate(ontem.getDate() - 1);
    diaISO = diaOperacionalISO(ontem);
  }

  const doDia = pedidos.filter(function(p) {
    if (p.situacao !== "EXPEDIDO" || p.status_calculado === "Cancelado") return false;
    if (!p.processado_em) return false;
    return diaOperacionalISO(p.processado_em) === diaISO;
  });

  const itens = doDia.reduce(function(s, p) { return s + (p.qtd_total_produto || 0); }, 0);
  const qtdPedidos = doDia.length;

  // UPSERT: grava ou atualiza o dia sem risco de conflito de chave (409)
  const resultado = await supabaseClient.from("expedicao_diaria").upsert({
    data: diaISO,
    itens_expedidos: itens,
    pedidos_expedidos: qtdPedidos,
  }, { onConflict: "data" });
  falharSeErro(resultado, "Erro ao gravar expedicao_diaria (" + diaISO + ")");

  return { data: diaISO, itens: itens, pedidos: qtdPedidos };
}
// As colunas de data de pedidos são "timestamp without time zone" e recebem
// o Date do navegador serializado em UTC (toISOString) — ou seja, o valor
// gravado é o horário UTC, sem o "Z". Lido de volta, "2026-09-05T02:05:49"
// seria interpretado como horário LOCAL e ficaria 3h adiantado: tudo que foi
// processado depois das 21h caía no dia seguinte (movimento em sábado e
// feriado, 31/08 à noite contando em setembro). Aqui o texto é lido como UTC.
function dataDoBanco(valor) {
  if (!valor) return null;
  if (valor instanceof Date) return valor;
  const txt = String(valor).replace(" ", "T");
  return new Date(/(Z|[+-]\d{2}:?\d{2})$/.test(txt) ? txt : txt + "Z");
}

// A paginação por data só pularia pedidos se um mesmo instante tivesse mais pedidos que o
// tamanho da página (hoje o maior instante tem algumas dezenas, contra páginas de 2.000).
// Se um dia chegar perto disso, o aviso aparece no console em vez de sumir um dia do gráfico.
function avisarPaginaNoMesmoInstante(pagina, campo, tamanho) {
  if (!pagina || pagina.length < tamanho) return;
  if (dataDoBanco(pagina[0][campo]).getTime() !== dataDoBanco(pagina[pagina.length - 1][campo]).getTime()) return;
  console.error("Atenção: " + tamanho + " pedidos com o mesmo " + campo + " (" + pagina[0][campo] +
    "). A página seguinte pode pular pedidos desse instante — aumentar o tamanho da página.");
}

// Próximo ponto de uma paginação por data: a página seguinte recomeça no último instante
// lido (quem já foi contado é descartado por um Set de pedidos vistos). Se a página inteira
// caiu no mesmo instante em que começou, anda 1 ms para não repetir a mesma página sempre.
function proximaPagina(desde, ultimo) {
  const tUltimo = dataDoBanco(ultimo).getTime();
  const tDesde = dataDoBanco(desde).getTime();
  return tUltimo > tDesde ? ultimo : new Date(tDesde + 1).toISOString();
}

// Expedição por dia (itens e pedidos) a partir da tabela pedidos do banco,
// que acumula TODOS os uploads — não só o arquivo da rodada atual. Antes o
// fechamento dos últimos 7 dias usava apenas os pedidos do upload atual: se
// o Acompanhamento_Exp da rodada não cobria a semana inteira, os dias mais
// antigos eram regravados com menos pedidos do que tiveram, e o acumulado do
// mês ficava abaixo do real. Critério igual ao anterior: situacao EXPEDIDO,
// não cancelado, dia local de "Processado em".
async function expedicaoPorDiaDoBanco(desdeISO) {
  const inicio = new Date(desdeISO + "T00:00:00");
  const porDia = {};
  const PAGINA = 2000;
  // Paginação pela PRÓPRIA data (processado_em), que é o índice que o banco usa
  // (situacao, processado_em): cada página sai direto dele. Por offset — ou por pedido_venda,
  // como ficou em 10/11 — o banco relia a tabela inteira a cada página (2,2 s por página
  // contra 0,2 s; a atualização levava minutos, 13/11). Um mesmo instante tem no máximo
  // algumas dezenas de pedidos, então a página seguinte recomeça no último instante lido
  // e o Set descarta o que já foi contado.
  const vistos = new Set();
  let desde = inicio.toISOString();
  for (;;) {
    const { data, error } = await supabaseClient
      .from("pedidos")
      .select("pedido_venda, processado_em, qtd_total_produto, status_calculado")
      .eq("situacao", "EXPEDIDO")
      .gte("processado_em", desde)
      .order("processado_em", { ascending: true })
      .limit(PAGINA);
    if (error) throw new Error("Erro ao ler pedidos expedidos: " + error.message);
    if (!data || data.length === 0) break;
    data.forEach(function(p) {
      if (vistos.has(p.pedido_venda)) return;
      vistos.add(p.pedido_venda);
      if (!p.processado_em || p.status_calculado === "Cancelado") return;
      const dia = diaOperacionalISO(dataDoBanco(p.processado_em));
      if (!porDia[dia]) porDia[dia] = { itens: 0, pedidos: 0 };
      porDia[dia].itens += Number(p.qtd_total_produto) || 0;
      porDia[dia].pedidos += 1;
    });
    if (data.length < PAGINA) break;
    avisarPaginaNoMesmoInstante(data, "processado_em", PAGINA);
    desde = proximaPagina(desde, data[data.length - 1].processado_em);
  }
  return porDia;
}

// Refecha em expedicao_diaria todos os dias do mês atual até ontem (e os
// últimos 7 dias, se o mês acabou de virar) usando o histórico do banco.
// O banco é a fonte de verdade: o dia é sempre regravado com o valor dele,
// inclusive para baixo — registros antigos em expedicao_diaria podiam estar
// inflados (gravados antes da deduplicação de pedidos), e manter o maior
// valor deixava o acumulado do mês acima do real.
async function refecharExpedicaoDoMesPeloBanco() {
  // Faz o refechamento direto no banco (SQL com fuso correto), sem paginação
  // no navegador. A função refechar_expedicao_mes() roda como SECURITY DEFINER
  // e converte processado_em de UTC para BRT antes de agrupar por dia.
  const { error } = await supabaseClient.rpc("refechar_expedicao_mes");
  if (error) {
    console.error("Erro ao refechar expedição pelo banco (RPC):", error);
    // Fallback: tenta pelo navegador como antes, mas sem sobrescrever com zeros
    console.log("Tentando refechamento pelo navegador (fallback)...");
    const hoje = new Date();
    const hojeISO = diaOperacionalISO(hoje);
    const seteDias = new Date(hoje); seteDias.setDate(hoje.getDate() - 7);
    const inicioMes = new Date(hoje.getFullYear(), hoje.getMonth(), 1);
    const inicio = seteDias < inicioMes ? seteDias : inicioMes;
    const inicioISO = paraDataISOLocal(inicio);
    const porDia = await expedicaoPorDiaDoBanco(inicioISO);
    const diasComDado = Object.keys(porDia).length;
    if (diasComDado === 0) {
      console.warn("expedicaoPorDiaDoBanco retornou vazio desde " + inicioISO + " — não sobrescreve expedicao_diaria.");
      return;
    }
    const linhas = [];
    for (let d = new Date(inicio); paraDataISOLocal(d) < hojeISO; d.setDate(d.getDate() + 1)) {
      const dia = paraDataISOLocal(d);
      var banco = porDia[dia];
      if (banco) linhas.push({ data: dia, itens_expedidos: banco.itens, pedidos_expedidos: banco.pedidos });
    }
    if (linhas.length > 0) {
      const resultado = await supabaseClient.from("expedicao_diaria").upsert(linhas, { onConflict: "data" });
      falharSeErro(resultado, "Erro ao gravar expedicao_diaria");
    }
    console.log("Expedição refechada pelo navegador (fallback, " + linhas.length + " dias).");
    return;
  }
  console.log("Expedição refechada pelo banco (RPC refechar_expedicao_mes).");
}
// -------------------------------------------------------------------------
// CAPACIDADE DE SAÍDA INFORMADA (Abastecimento → Capacidade de saída)
// A capacity do arquivo do planejamento é fixa (ex.: 7.500 / 11.700), mas a
// capacidade real varia por semana com o quadro, a mão de obra terceira e a
// integração de itens. O usuário informa "X itens por dia útil a partir do dia
// D"; cada informação vale até a próxima (degrau). Fica em forecast_diario
// como marca CAPACIDADE_INFORMADA (data = início da vigência), que os uploads
// de forecast preservam (ver .neq acima).
// -------------------------------------------------------------------------
const MARCA_CAPACIDADE_INFORMADA = "CAPACIDADE_INFORMADA";
// Dias fora do calendário do planejamento (a capacity do arquivo é 0 em sábado/domingo/feriado):
//  DIA_EXTRA = dia TRABALHADO mesmo assim (sábado de HE, troca de feriado). itens_forecast = capacidade
//              só desse dia; 0 = usa a capacidade vigente.
//  DIA_FOLGA = dia NÃO trabalhado mesmo com capacity no arquivo (feriado/ponte).
const MARCA_DIA_EXTRA = "DIA_EXTRA", MARCA_DIA_FOLGA = "DIA_FOLGA";
const MARCAS_PRESERVADAS = "(" + MARCA_CAPACIDADE_INFORMADA + "," + MARCA_DIA_EXTRA + "," + MARCA_DIA_FOLGA + ")";

async function listarCapacidadesSaida() {
  const { data, error } = await supabaseClient.from("forecast_diario")
    .select("data, itens_forecast").eq("marca", MARCA_CAPACIDADE_INFORMADA).order("data", { ascending: true });
  if (error) throw new Error("Erro ao ler as capacidades informadas: " + error.message);
  return (data || []).map(function(r){ return { data: r.data, valor: Number(r.itens_forecast) }; });
}
async function salvarCapacidadeSaida(valor, desdeISO) {
  valor = Math.round(Number(valor));
  if (!isFinite(valor) || valor <= 0) throw new Error("Informe uma capacidade maior que zero (itens por dia útil).");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desdeISO || "")) throw new Error("Informe a data a partir da qual a capacidade vale.");
  // (data, marca) é única: informar de novo para a mesma data substitui
  falharSeErro(await supabaseClient.from("forecast_diario").upsert(
    { data: desdeISO, marca: MARCA_CAPACIDADE_INFORMADA, itens_forecast: valor, pedidos_forecast: 0, faturamento_forecast: 0 },
    { onConflict: "data,marca" }), "Erro ao salvar a capacidade");
}
async function listarDiasEspeciais() {
  const { data, error } = await supabaseClient.from("forecast_diario")
    .select("data, marca, itens_forecast").in("marca", [MARCA_DIA_EXTRA, MARCA_DIA_FOLGA]).order("data", { ascending: true });
  if (error) throw new Error("Erro ao ler os dias especiais: " + error.message);
  return (data || []).map(function(r){ return { data: r.data, tipo: r.marca === MARCA_DIA_EXTRA ? "extra" : "folga", itens: Number(r.itens_forecast) || 0 }; });
}
// Põe os dias marcados a mão nos Sets que o ehDiaUtil consulta (prazo de 2 dias úteis e Backlog
// FIFO). Chamado no começo de cada processamento. Se a leitura falhar, segue o calendário normal.
async function carregarDiasOperacao() {
  try {
    const lista = await listarDiasEspeciais();
    DIAS_TRABALHADOS.clear(); DIAS_FOLGA.clear();
    lista.forEach(function(d){ (d.tipo === "extra" ? DIAS_TRABALHADOS : DIAS_FOLGA).add(d.data); });
  } catch (e) { console.error("Não consegui ler os dias trabalhados — usando o calendário normal:", e); }
}

async function salvarDiaEspecial(tipo, dataISO, itens) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dataISO || "")) throw new Error("Informe a data.");
  const marca = tipo === "extra" ? MARCA_DIA_EXTRA : MARCA_DIA_FOLGA;
  const outra = tipo === "extra" ? MARCA_DIA_FOLGA : MARCA_DIA_EXTRA;
  // um dia não pode ser trabalhado e folga ao mesmo tempo: marcar um desmarca o outro
  falharSeErro(await supabaseClient.from("forecast_diario").delete().eq("marca", outra).eq("data", dataISO), "Erro ao atualizar o dia");
  falharSeErro(await supabaseClient.from("forecast_diario").upsert(
    { data: dataISO, marca: marca, itens_forecast: tipo === "extra" ? Math.max(0, Math.round(Number(itens) || 0)) : 1, pedidos_forecast: 0, faturamento_forecast: 0 },
    { onConflict: "data,marca" }), "Erro ao salvar o dia");
}
async function removerDiaEspecial(tipo, dataISO) {
  falharSeErro(await supabaseClient.from("forecast_diario").delete()
    .eq("marca", tipo === "extra" ? MARCA_DIA_EXTRA : MARCA_DIA_FOLGA).eq("data", dataISO), "Erro ao remover o dia");
}
async function removerCapacidadeSaida(desdeISO) {
  falharSeErro(await supabaseClient.from("forecast_diario").delete()
    .eq("marca", MARCA_CAPACIDADE_INFORMADA).eq("data", desdeISO), "Erro ao remover a capacidade");
}

// "Análise Prevista de Backlog": entrada prevista, saída prevista (capacity) e
// backlog previsto por dia, de D-15 a D+15 — tudo vindo do forecast (marcas extras
// de forecast_diario, ver gravarForecastCru). null quando o forecast ainda não
// foi carregado no layout do planejamento.
async function computarBacklogPrevisto(efetivosProntos, itensEmFluxo) {   // itensEmFluxo: itens em operação (KPI "Itens em fluxo") = backlog real de hoje   // efetivosProntos: reaproveita os efetivos de um snapshot do dia (evita reler milhares de pedidos)
  const hoje = new Date();
  const dias = [];
  for (let i = -30; i <= 30; i++) { const d = new Date(hoje); d.setDate(hoje.getDate() + i); dias.push(paraDataISOLocal(d)); }

  // capacidade informada: degraus (vale da data em diante, até o próximo degrau)
  let vig = [];
  try { vig = await listarCapacidadesSaida(); } catch (e) { console.error(e); }
  // se um degrau começou antes da janela, a conta do backlog precisa partir dele
  const inicioConta = dias[0];

  const { data, error } = await supabaseClient
    .from("forecast_diario")
    .select("data, marca, itens_forecast")
    .in("marca", ["ENT_PREVISTA", "CAPACITY", "POSICAO_INICIAL", "BACKLOG_PREVISTO", MARCA_DIA_EXTRA, MARCA_DIA_FOLGA])
    .gte("data", inicioConta).lte("data", dias[dias.length - 1]);
  if (error) { console.error("Erro ao buscar backlog previsto:", error); return null; }
  const porMarca = { ENT_PREVISTA: {}, CAPACITY: {}, POSICAO_INICIAL: {}, BACKLOG_PREVISTO: {}, DIA_EXTRA: {}, DIA_FOLGA: {} };
  (data || []).forEach(function(r){ if (porMarca[r.marca]) porMarca[r.marca][r.data] = Number(r.itens_forecast); });
  if (!Object.keys(porMarca.BACKLOG_PREVISTO).length) return null;
  const val = function(marca, d){ return porMarca[marca][d] === undefined ? null : porMarca[marca][d]; };

  // Efetivos (real) para comparar com o previsto.
  const hojeISO = paraDataISOLocal(hoje);
  const integracao = efetivosProntos ? {} : await buscarIntegracaoPorDia();
  let backlogEfetivo, origemEfetivo;
  if (efetivosProntos) { backlogEfetivo = efetivosProntos.backlog_efetivo; origemEfetivo = efetivosProntos.backlog_efetivo_origem || null; }
  else { const r = await calcularBacklogEfetivoPorFoto(dias, hojeISO, itensEmFluxo); backlogEfetivo = r.valores; origemEfetivo = r.origem; await guardarBacklogDiario(dias, hojeISO, r); }

  const idxHoje = dias.indexOf(hojeISO);
  // Backlog real de hoje = itens em operação (Itens em fluxo, calculado só em itens), não o derivado dos pedidos
  if (idxHoje >= 0 && itensEmFluxo != null && backlogEfetivo) { backlogEfetivo = backlogEfetivo.slice(); backlogEfetivo[idxHoje] = Number(itensEmFluxo); }
  const ancora = idxHoje >= 0 && backlogEfetivo && backlogEfetivo[idxHoje] != null ? Number(backlogEfetivo[idxHoje]) : null;

  // Mesma conta do Excel: posição inicial de D = backlog de D-1 + entrada de D-1 − saída de D-1, e o backlog
  // mostrado é o do fim do dia D (posição inicial + entrada − saída de D),
  // nunca abaixo de zero. Até hoje vale a cadeia do arquivo (posição inicial no 1º dia e na virada
  // do mês); de hoje em diante parte do backlog REAL de hoje (aba Plan1 do planejamento) e segue
  // com a entrada prevista e a Capacity. Dia sem capacidade no arquivo
  // (fim de semana/feriado) continua sem saída, salvo dia extra marcado.
  const capInformada = function(d){
    let v = null; vig.forEach(function(g){ if (g.data <= d) v = g.valor; }); return v;
  };
  const todos = Object.keys(porMarca.BACKLOG_PREVISTO).sort();
  const saidaEf = {}, backlogEf = {}, posEf = {}, informada = {}, fimPrev = {};
  let corrente = null;
  todos.forEach(function(d){
    const ci = capInformada(d), capArq = val("CAPACITY", d), ent = val("ENT_PREVISTA", d);
    posEf[d] = val("POSICAO_INICIAL", d);
    if (capArq === null || ent === null) { corrente = null; saidaEf[d] = capArq; backlogEf[d] = val("BACKLOG_PREVISTO", d); fimPrev[d] = backlogEf[d]; return; }
    // saída prevista = coluna "Capacity" do planejamento (0 = fim de semana/feriado), com as exceções
    // marcadas pelo usuário: dia extra trabalhado (valor informado, ou a capacidade informada/do arquivo) e folga
    const extra = porMarca.DIA_EXTRA[d], folga = porMarca.DIA_FOLGA[d] !== undefined;
    let cap;
    if (folga) cap = 0;
    else if (extra !== undefined) cap = extra > 0 ? extra : (capArq > 0 ? capArq : (ci || 0));
    else cap = capArq;
    // posição inicial: a do arquivo no 1º dia da janela e na virada do mês (excedente do mês anterior
    // informado no planejamento); nos demais, o backlog do dia anterior
    // (só até hoje: da projeção em diante a cadeia parte do backlog REAL de hoje e não pode ser
    // trocada pela posição inicial do arquivo — em 01/11 isso jogava o backlog para 1.000)
    const viradaMes = d.slice(8, 10) === "01" && val("POSICAO_INICIAL", d) !== null && !(ancora !== null && d > hojeISO);
    let pos = corrente === null || viradaMes ? val("POSICAO_INICIAL", d) : corrente;
    // o PREVISTO de hoje continua sendo o do planejamento (para comparar com o real); é a projeção
    // dos dias seguintes que parte do backlog real de hoje (Itens em fluxo)
    posEf[d] = pos === null ? null : Math.round(pos);
    const fimPlano = Math.max(0, (pos || 0) + ent - cap);   // fim do dia pelo planejamento
    if (d === hojeISO && ancora !== null) pos = ancora;
    corrente = Math.max(0, (pos || 0) + ent - cap);
    saidaEf[d] = cap; backlogEf[d] = Math.round(corrente);
    // backlog mostrado = FIM do dia (a mesma base do efetivo, medido às 23:59). Hoje o previsto é o do
    // planejamento (para comparar com o real); a partir de amanhã a cadeia parte do real de hoje.
    fimPrev[d] = Math.round(d === hojeISO ? fimPlano : corrente);
  });

  const SEM = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
  return {
    dias: dias.map(function(d){ return d.slice(8, 10) + "/" + d.slice(5, 7); }),
    dias_semana: dias.map(function(d){ return SEM[new Date(d + "T00:00:00Z").getUTCDay()]; }),
    entrada: dias.map(function(d){ return val("ENT_PREVISTA", d); }),
    // entrada EFETIVA: itens integrados no WMS no dia (importado_em, hora de Brasília) —
    // bate com o que o time apura à mão. Só até hoje; dias sem nenhum pedido no banco = null.
    backlog_efetivo: backlogEfetivo,
    backlog_efetivo_origem: origemEfetivo,
    entrada_efetiva: efetivosProntos ? efetivosProntos.entrada_efetiva : dias.map(function(d){ return d <= hojeISO && integracao[d] !== undefined ? Math.round(integracao[d]) : null; }),
    saida: dias.map(function(d){ return saidaEf[d] === undefined ? val("CAPACITY", d) : saidaEf[d]; }),
    // Backlog = quanto FICA em tela no fim do dia (backlog do dia anterior + entrada − saída do dia),
    // previsto e efetivo na mesma base (o efetivo é a posição às 23:59, ver calcularBacklogEfetivoPorFoto).
    // Ex.: sábado sem saída com 5.258 de entrada, partindo de 0, fecha com 5.258.
    backlog: dias.map(function(d){ return fimPrev[d] === undefined ? null : fimPrev[d]; }),
    dia_especial: dias.map(function(d){ return porMarca.DIA_FOLGA[d] !== undefined ? "folga" : (porMarca.DIA_EXTRA[d] !== undefined ? "extra" : null); }),
    capacidade_informada: dias.some(function(d){ return informada[d]; }),
    hoje_idx: dias.indexOf(hojeISO),
  };
}

// Depois de mudar forecast, capacidade ou dias trabalhados (Abastecimento), refaz SÓ a parte de
// forecast do snapshot de Outbound de HOJE (curva do Forecast x Expedição e a Análise Prevista de
// Backlog), sem precisar reprocessar os relatórios da operação. Reaproveita do snapshot o resto
// (inclusive os efetivos já calculados). Devolve false se não houver snapshot de hoje — aí vale rodar
// "Atualizar Relatórios da Operação".
async function atualizarForecastNoSnapshotOutbound() {
  const res = await supabaseClient.from("dashboard_snapshots").select("payload, gerado_em")
    .eq("pagina", "outbound").order("gerado_em", { ascending: false }).limit(1);
  const snap = res.data && res.data[0];
  if (res.error || !snap || !snap.payload) return false;
  const p = snap.payload;
  const hoje = new Date(), hojeISO = paraDataISOLocal(hoje);
  if (paraDataISOLocal(dataDoBanco(snap.gerado_em)) !== hojeISO) return false;   // snapshot de outro dia: janela de datas não bate

  const antigo = p.backlog_previsto || null;
  p.backlog_previsto = await computarBacklogPrevisto(antigo && antigo.backlog_efetivo && antigo.entrada_efetiva
    ? { backlog_efetivo: antigo.backlog_efetivo, backlog_efetivo_origem: antigo.backlog_efetivo_origem, entrada_efetiva: antigo.entrada_efetiva } : undefined,
    p.kpis ? p.kpis.itens_em_fluxo : undefined);

  if (p.expedicao_semana && p.expedicao_semana.dias && p.expedicao_semana.dias.length === 61) {
    const rows = await buscarForecastJanela15();
    const porDia = {}; rows.forEach(function(r){ porDia[r.data] = r.itens_forecast; });
    const forecast = [];
    for (let i = -30; i <= 30; i++) { const d = new Date(hoje); d.setDate(hoje.getDate() + i); const k = paraDataISOLocal(d); forecast.push(porDia[k] === undefined ? null : porDia[k]); }
    p.expedicao_semana.forecast = forecast;
  }
  await salvarSnapshot("outbound", "auto", p);
  return true;
}

async function computarExpedicaoSemana(pedidos, forecastRows) {
  // Janela de D-30 a D+30 (61 dias): passado com expedição fechada, hoje ao
  // vivo, futuro só com forecast (expedido = null, a linha não desce a zero).
  const hoje = new Date();
  const hojeISO = diaOperacionalISO(hoje);
  const dias = [];
  for (let i = -30; i <= 30; i++) {
    const d = new Date(hoje);
    d.setDate(hoje.getDate() + i);
    dias.push(paraDataISOLocal(d));
  }

  // Busca os registros já fechados na tabela histórica
  const { data: fechados, error } = await supabaseClient
    .from("expedicao_diaria")
    .select("data, itens_expedidos")
    .gte("data", dias[0])
    .lte("data", hojeISO);
  if (error) console.error("Erro ao buscar expedicao_diaria:", error);

  const expedidoPorDia = {};
  dias.forEach(function(d){ if (d <= hojeISO) expedidoPorDia[d] = 0; });
  (fechados || []).forEach(function(r){
    if (expedidoPorDia[r.data] !== undefined) expedidoPorDia[r.data] = r.itens_expedidos;
  });

  // O dia de HOJE não está fechado ainda — calcula ao vivo
  expedidoPorDia[hojeISO] = 0;
  pedidos
    .filter(function(p){ return p.situacao === "EXPEDIDO" && p.status_calculado !== "Cancelado"; })
    .forEach(function(p){
      if (p.processado_em && diaOperacionalISO(p.processado_em) === hojeISO) {
        expedidoPorDia[hojeISO] += p.qtd_total_produto;
      }
    });

  const forecastPorDia = {};
  forecastRows.forEach(function(r){ forecastPorDia[r.data] = r.itens_forecast; });

  const SEM = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
  return {
    dias: dias.map(function(d){ return d.slice(8,10) + "/" + d.slice(5,7); }),
    dias_semana: dias.map(function(d){ return SEM[new Date(d + "T00:00:00Z").getUTCDay()]; }),
    expedido: dias.map(function(d){ return expedidoPorDia[d] === undefined ? null : expedidoPorDia[d]; }),
    forecast: dias.map(function(d){ return forecastPorDia[d] === undefined ? null : forecastPorDia[d]; }),
    hoje_idx: dias.indexOf(hojeISO),
  };
}



function mediaMaxMin(valores, pedidos) {
  const validos = [];
  for (let i = 0; i < valores.length; i++) {
    const v = valores[i];
    if (v !== null && !isNaN(v)) validos.push({ v: v, pedido: pedidos[i] });
  }
  if (validos.length === 0) return null;
  let soma = 0, max = validos[0], min = validos[0];
  for (const x of validos) {
    soma += x.v;
    if (x.v > max.v) max = x;
    if (x.v < min.v) min = x;
  }
  return {
    media: soma / validos.length,
    max: { valor: max.v, pedido: max.pedido },
    min: { valor: min.v, pedido: min.pedido },
  };
}

// Segmento predominante de um pedido: soma quantidade por segmento entre os itens
// da NF e retorna o segmento com maior volume (fallback "Calçados" se sem itens)
function segmentoPredominante(itensP) {
  if (!itensP || itensP.length === 0) return "Calçados";
  const somaPorSeg = {};
  itensP.forEach(function(it){
    const seg = it.segmento || "Calçados";
    somaPorSeg[seg] = (somaPorSeg[seg] || 0) + (Number(it.quantidade) || 0);
  });
  let melhor = "Calçados", melhorValor = -1;
  Object.keys(somaPorSeg).forEach(function(seg){
    if (somaPorSeg[seg] > melhorValor) { melhor = seg; melhorValor = somaPorSeg[seg]; }
  });
  return melhor;
}

async function gerarPayloadOutbound(pedidos, itensPorPedido) {
  // "Em operação" = está no Acompanhamento_Op desta rodada, ponto. Explícito
  // aqui (em vez de confiar só em p.situacao === "ABERTO") pra nunca
  // acidentalmente contar algo vindo do Acompanhamento_Exp — são fontes
  // diferentes: Op decide quem está em operação, Exp só informa o que já
  // saiu/foi cancelado.
  const abertos = pedidos.filter(function(p){
    return p.presente_no_op_em && p.situacao === "ABERTO" && p.status_calculado !== "Cancelado";
  });

  // KPIs simples
  const comOtifDefinido = pedidos.filter(function(p){ return p.status_calculado === "06 - Despachado"; });
  const kpis = {
    pedidos_em_fluxo: abertos.length,
    itens_em_fluxo: abertos.reduce(function(s, p){ return s + p.qtd_total_produto; }, 0),
    otif_pct: comOtifDefinido.length === 0 ? null :
      (comOtifDefinido.filter(function(p){ return p.otif; }).length / comOtifDefinido.length) * 100,
  };

  // Leadtimes (média + máx/mín com nº do pedido)
  const leadtimes = {
    sap_wms: mediaMaxMin(pedidos.map(function(p){ return p.leadtime_sap_wms_horas; }), pedidos.map(function(p){ return p.pedido_venda; })),
    nf:      mediaMaxMin(pedidos.map(function(p){ return p.leadtime_nf_horas; }), pedidos.map(function(p){ return p.pedido_venda; })),
    cd:      mediaMaxMin(pedidos.map(function(p){ return p.leadtime_cd_horas; }), pedidos.map(function(p){ return p.pedido_venda; })),
  };

  // Só pedidos em operação real: ABERTO e não cancelado
  const pedidosOp = pedidos.filter(function(p){
    return p.situacao === "ABERTO" && p.status_calculado !== "Cancelado";
  });

  // Status por etapa x Marca (itens e pedidos)
  // OBS: "06 - Despachado" fica de fora dessas tabelas — só entra no
  // gráfico de Expedição x Forecast, aqui é só o que está em fluxo.
  const marcasSet = {};
  pedidosOp.forEach(function(p){ if (p.marca) marcasSet[p.marca] = true; });
  const marcas = Object.keys(marcasSet);

  const etapasOperacionais = ["01 - Gerar", "02 - Em Separação", "03 - Separado - Aguardando NF",
                  "04 - Separado - Conferir", "05 - Conferido - Despachar"];

  function tabelaStatusPorMarca(unidade) {
    return etapasOperacionais.map(function(etapa){
      const valores = marcas.map(function(marca){
        return pedidosOp
          .filter(function(p){ return p.status_calculado === etapa && p.marca === marca; })
          .reduce(function(s, p){ return s + (unidade === "itens" ? (p.qtd_total_produto || 0) : 1); }, 0);
      });
      const totalEtapa = valores.reduce(function(a, b){ return a + b; }, 0);
      return { status: etapa, marcas: marcas, valores: valores, total: totalEtapa };
    });
  }

  const status_por_etapa_itens = tabelaStatusPorMarca("itens");
  const status_por_etapa_pedidos = tabelaStatusPorMarca("pedidos");

  // Backlog FIFO em itens (só pedidos abertos)
  const backlog_fifo = ["01", "02", "03", "04+"].map(function(bucket){
    return {
      label: bucket,
      valor: abertos.filter(function(p){ return p.backlog_fifo_bucket === bucket; })
                    .reduce(function(s, p){ return s + p.qtd_total_produto; }, 0),
    };
  });

  // NOTA: "Expedição x Forecast" precisa de uma fonte de dados de meta/forecast
  // que ainda não temos — esse bloco fica pendente até definirmos a origem.

  // Forecast e Integração — permanecem como séries de 7 dias, fora do escopo dos filtros
  const forecastRows = await buscarForecastJanela15();
  // Refecha os últimos 7 dias corridos a cada reprocessamento, não só "ontem".
  // fecharExpedicaoDoDia faz upsert (onConflict: "data"), então refechar um
  // dia que já estava certo não tem custo. Isso autocorrige qualquer dia que
  // tenha ficado sem registro em expedicao_diaria — por exemplo, um dia que
  // caiu num fim de semana em que ninguém rodou o abastecimento, e que por
  // isso nunca foi fechado como "ontem" de nenhuma execução.
  await refecharExpedicaoDoMesPeloBanco();
  const expedicao_semana = await computarExpedicaoSemana(pedidos, forecastRows);
  const backlog_previsto = await computarBacklogPrevisto(undefined, kpis.itens_em_fluxo);
  const integracao_7dias = await computarIntegracao7Dias(pedidos);

  // Expedição acumulada do mês (soma do histórico completo do mês em expedicao_diaria).
  // ATENÇÃO: fecharExpedicaoDoDia só fecha de "ontem" pra trás (loop diasAtras=1..7,
  // igual ao "Últimos 7 dias" do gráfico) — o dia de HOJE nunca é gravado na tabela
  // durante o próprio dia. Sem o ajuste abaixo, o acumulado do mês ficava sempre um
  // dia atrasado: no dia 1º de cada mês aparecia zerado mesmo já tendo expedição no
  // dia, e em qualquer outro dia faltava exatamente o itens_expedidos de hoje. O
  // gráfico "Expedição x Forecast" já soma hoje ao vivo (computarExpedicaoSemana),
  // então aqui somamos hoje da mesma forma, e só ele — os demais dias do mês já
  // estão fechados na tabela.
  const hojeExped = new Date();
  const anoAtualExped = hojeExped.getFullYear();
  const mesAtualExped = hojeExped.getMonth();
  const hojeExpedISO = diaOperacionalISO(hojeExped);
  const { data: acumExpedRows } = await supabaseClient
    .from("expedicao_diaria")
    .select("itens_expedidos, pedidos_expedidos, data")
    .gte("data", anoAtualExped + "-" + String(mesAtualExped + 1).padStart(2, "0") + "-01");
  // Hoje ao vivo também vem do banco (tabela pedidos), que já inclui o
  // upload atual E os anteriores do dia — não só o arquivo desta rodada.
  // (a linha de hoje em expedicao_diaria, se existir, é ignorada abaixo e
  // substituída por esse valor ao vivo)
  const hojeAoVivo = (await expedicaoPorDiaDoBanco(hojeExpedISO))[hojeExpedISO] || { itens: 0, pedidos: 0 };
  kpis.acumulado_expedicao_mes =
    (acumExpedRows || []).filter(function(r){ return r.data !== hojeExpedISO; })
      .reduce(function(s, r){ return s + (r.itens_expedidos || 0); }, 0) + hojeAoVivo.itens;
  kpis.acumulado_expedicao_mes_pedidos =
    (acumExpedRows || []).filter(function(r){ return r.data !== hojeExpedISO; })
      .reduce(function(s, r){ return s + (r.pedidos_expedidos || 0); }, 0) + hojeAoVivo.pedidos;

  // Mês passado fechado (valor cheio), para comparar com o acumulado do mês corrente.
  const iniMesAnt = new Date(anoAtualExped, mesAtualExped - 1, 1);
  const iniMesAtual = new Date(anoAtualExped, mesAtualExped, 1);
  const { data: mesAntRows, error: mesAntErr } = await supabaseClient
    .from("expedicao_diaria")
    .select("itens_expedidos, pedidos_expedidos")
    .gte("data", paraDataISOLocal(iniMesAnt))
    .lt("data", paraDataISOLocal(iniMesAtual));
  if (!mesAntErr && mesAntRows && mesAntRows.length) {
    kpis.expedicao_mes_anterior = {
      mes: ["jan","fev","mar","abr","mai","jun","jul","ago","set","out","nov","dez"][iniMesAnt.getMonth()],
      itens: mesAntRows.reduce(function(s, r){ return s + (r.itens_expedidos || 0); }, 0),
      pedidos: mesAntRows.reduce(function(s, r){ return s + (r.pedidos_expedidos || 0); }, 0),
    };
  }

  // MARKETPLACE: calculado diretamente dos pedidos abertos (marketplace_acronimo já vem do SAP).
  // Exibição usa a razão social (dim_acronimos, base "Acrônimos" carregada em Abastecimento de
  // Dados) em vez do acrônimo cru — fallback pro próprio acrônimo se não houver mapeamento.
  // NÃO usa mais a view vw_marketplace_resumo — permite reaproveitar o mesmo dado no filtro.
  const { data: acronimosRows } = await supabaseClient.from("dim_acronimos").select("acronimo, razao_social");
  const acronimoParaRazao = {};
  (acronimosRows || []).forEach(function(r){
    const chave = String(r.acronimo || "").trim().toUpperCase();
    if (chave && !acronimoParaRazao[chave]) acronimoParaRazao[chave] = r.razao_social;
  });
  function nomeMarketplace(acronimo) {
    if (!acronimo) return "Não identificado";
    return acronimoParaRazao[String(acronimo).trim().toUpperCase()] || acronimo;
  }

  const mktContador = {};
  pedidosOp.forEach(function(p){
    const nome = nomeMarketplace(p.marketplace_acronimo);
    mktContador[nome] = (mktContador[nome] || 0) + (p.qtd_total_produto || 0);
  });
  const marketplaces = Object.keys(mktContador)
    .map(function(nome){ return { nome: nome, valor: mktContador[nome] }; })
    .sort(function(a,b){ return b.valor - a.valor; });

  // SEGMENTO: calculado diretamente dos itens já processados (com fallback Calçados)
  // NÃO usa mais a view vw_segmento_resumo — o cruzamento já foi feito na ingestão.
  // Só considera pedidos ABERTOS para refletir o estado atual da operação.
  const segContador = {};
  abertos.forEach(function(p) {
    const itensP = itensPorPedido ? itensPorPedido.get(String(p.pedido_venda)) : null;
    if (itensP && itensP.length > 0) {
      itensP.forEach(function(it) {
        const seg = it.segmento || "Calçados"; // fallback garantido
        segContador[seg] = (segContador[seg] || 0) + (Number(it.quantidade) || 0);
      });
    } else {
      // Pedido sem itens na base de NF: soma pelo total do pedido como Calçados
      segContador["Calçados"] = (segContador["Calçados"] || 0) + (p.qtd_total_produto || 0);
    }
  });
  const totalItensSegmento = Object.values(segContador).reduce(function(a,b){ return a+b; }, 0) || 1;
  const segmentos = Object.keys(segContador).map(function(nome) {
    return { nome: nome, pct: (segContador[nome] / totalItensSegmento) * 100, itens: segContador[nome] };
  }).sort(function(a,b){ return b.pct - a.pct; });

  // PEDIDOS_DETALHE: dado de nível fino para filtros funcionais (Marca, Marketplace, Backlog FIFO)
  // recalculados no navegador sem nova consulta ao Supabase. Só pedidos abertos/não cancelados.
  const pedidos_detalhe = pedidosOp.map(function(p){
    const itensP = itensPorPedido ? itensPorPedido.get(String(p.pedido_venda)) : null;
    return {
      pedido_venda: p.pedido_venda,
      marca: p.marca || "Sem Marca",
      marketplace: nomeMarketplace(p.marketplace_acronimo),
      backlog_fifo_bucket: p.backlog_fifo_bucket,
      status_calculado: p.status_calculado,
      qtd_total_produto: p.qtd_total_produto || 0,
      otif: p.otif,
      leadtime_sap_wms_horas: p.leadtime_sap_wms_horas,
      leadtime_nf_horas: p.leadtime_nf_horas,
      leadtime_cd_horas: p.leadtime_cd_horas,
      segmento_predominante: segmentoPredominante(itensP),
      // Usado pela exportação de Backlog no index.html: quando não há nenhum
      // pedido nas faixas 03/04+, ela cai pros 500 mais antigos por esta data.
      importado_em: p.importado_em ? p.importado_em.toISOString() : null,
    };
  });

  return {
    gerado_em: new Date().toISOString(),
    kpis: kpis,
    leadtimes: leadtimes,
    status_por_etapa_itens: status_por_etapa_itens,
    status_por_etapa_pedidos: status_por_etapa_pedidos,
    backlog_fifo: backlog_fifo,
    expedicao_semana: expedicao_semana,
    backlog_previsto: backlog_previsto,
    integracao_7dias: integracao_7dias,
    marketplaces: marketplaces,
    segmentos: segmentos,
    pedidos_detalhe: pedidos_detalhe,
    // Pedidos em operação sem linha no Pedidos E-comm Geral (SAP): ficam sem marketplace, valor e data do
    // pedido SAP até o próximo abastecimento com o SAP do dia. O index.html/relatorio.html mostram ⚠️ nos
    // gráficos que dependem disso enquanto houver algum (atualização do robô feita sem o SAP novo).
    sem_sap: (function(){
      const s = abertos.filter(function(p){ return !p.marketplace_acronimo && !p.data_pedido_sap; });
      return { pedidos: s.length, itens: s.reduce(function(a, p){ return a + (p.qtd_total_produto || 0); }, 0) };
    })(),
  };
}

// =========================================================
// INBOUND — funções de ingestão
// Adicionar ao final do ingest.js (antes do fechamento, se houver)
// =========================================================

// Colunas obrigatórias por arquivo do Inbound
const COLUNAS_INBOUND = {
  nf_recebs:    ["idNotaFiscal", "Nota Fiscal", "Status", "Data de Emissão", "Operação"],
  itens_entrada:["idNotaFiscal", "Código do Produto", "Barra", "Quantidade"],
  gerenciador:  ["Nota Fiscal", "Data da Conferência", "Qtde. de Volumes"],
  kardex:       ["Data", "Local", "Estoque Antes", "Estoque Após"],
  stage:        ["Local", "Barra", "Produto", "Estoque (UN)"],
};

function validarColunasInbound(header, tipo) {
  const obrigatorias = COLUNAS_INBOUND[tipo] || [];
  const faltando = obrigatorias.filter(function(c){ return !header.includes(c); });
  if (faltando.length > 0) {
    throw new Error(
      "Arquivo inválido para " + tipo + ".\n" +
      "Colunas faltando: " + faltando.join(", ") + "\n" +
      "Encontradas: " + header.slice(0,8).join(", ")
    );
  }
}

// Normaliza segmento para Calçados ou Vestuário (agrupamento do Inbound)
// Calçados = Calçados + Chinelos
// Vestuário = Vestuários + Meias + Acessórios
function normalizarSegmentoInbound(segmento) {
  const s = normalizarEncoding(segmento || "").toLowerCase();
  if (s.includes("chin") || s.includes("cal")) return "Calçados";
  return "Vestuário";
}

// -------------------------------------------------------------------------
// PROCESSAMENTO DO INBOUND
// -------------------------------------------------------------------------
async function processarRelatoriosInbound(files, options) {
  const onProgress = (options && options.onProgress) || function(){};
  // Usado no corte de 7 dias do backfill de Recebimento/Armazenagem, mais abaixo.
  const hoje = new Date();

  onProgress("Lendo arquivos do Inbound...");
  const textoRecebs  = await files.arquivoRecebs.text();
  const textoItens   = await files.arquivoItens.text();
  const textoOR      = await files.arquivoOR.text();
  const textoKardex  = await files.arquivoKardex.text();

  // Parsear cada arquivo
  const linhasRecebs  = parseTSVSelecionado(textoRecebs,  ["idNotaFiscal","Nota Fiscal","Status","Data de Emissão","Data de Cadastro","Data de Processamento","Emitente","Ordem de Recebimento","Operação"]);
  const linhasItens   = parseTSVSelecionado(textoItens,   ["idNotaFiscal","Código do Produto","Produto","Barra","Quantidade"]);
  const linhasOR      = parseTSVSelecionado(textoOR,      ["Nota Fiscal","Data da Conferência","Qtde. de Volumes"]);
  const linhasKardex  = parseTSVSelecionado(textoKardex,  ["Data","Local","Estoque Antes","Estoque Após"]);
  // Recebimento Stage: do Estoque WMS, filtro Setor = RECEBIMENTO - STAGE (24/11; antes era um arquivo à parte)
  if (!files.arquivoWMS) throw new Error("Selecione o Estoque WMS: o Recebimento Stage sai dele.");
  onProgress("Lendo Estoque WMS (Recebimento Stage)...");
  const linhasStage   = ((await lerEstoqueWMS(files.arquivoWMS)) || []).filter(function(r){ return ehSetorRecebimentoStage(r["Setor"]); });

  // Validar colunas. Arquivo sem nenhuma linha de dados (dia sem atividade) é válido:
  // as colunas são conferidas pelo cabeçalho do próprio arquivo e o usuário confirma antes de gravar.
  const temDados = function(linhas){ return linhas.some(function(r){ return Object.values(r).some(function(v){ return String(v).trim() !== ""; }); }); };
  const cabecalho = function(texto){
    const l = String(texto || "").replace(/^﻿/, "").split("\n")[0] || "";
    return l.split("\t").map(function(c){ return c.trim(); }).filter(Boolean);
  };
  const arquivosInbound = [
    { linhas: linhasRecebs, texto: textoRecebs, tipo: "nf_recebs",     nome: "Controle de NF Recebs" },
    { linhas: linhasItens,  texto: textoItens,  tipo: "itens_entrada", nome: "Itens de NF de Entrada" },
    { linhas: linhasOR,     texto: textoOR,     tipo: "gerenciador",   nome: "Gerenciador de OR" },
    { linhas: linhasKardex, texto: textoKardex, tipo: "kardex",        nome: "Kardex de End" },
  ];
  const vazios = [];
  arquivosInbound.forEach(function(a){
    if (temDados(a.linhas)) { validarColunasInbound(Object.keys(a.linhas[0]), a.tipo); return; }
    const cab = cabecalho(a.texto);
    if (cab.length) validarColunasInbound(cab, a.tipo);   // arquivo totalmente em branco: nada a conferir
    vazios.push(a.nome);
  });
  if (vazios.length && options && typeof options.confirmarVazios === "function") {
    const msg = (vazios.length === 1 ? "O arquivo " + vazios[0] + " está" : "Os arquivos " + vazios.slice(0, -1).join(", ") + " e " + vazios[vazios.length - 1] + " estão") +
      " sem informações de atividade. Prosseguir com o lançamento?";
    if (!(await options.confirmarVazios(msg))) {
      const e = new Error("Lançamento cancelado. Nada foi gravado.");
      e.cancelado = true;
      throw e;
    }
  }

  // guarda os originais só depois de validar/confirmar (cancelar não deixa nada gravado)
  await uploadArquivoOriginal("inbound/Controle_de_NF_Recebs.tsv", files.arquivoRecebs);
  // a Reversa reaproveita este mesmo arquivo (não precisa abastecer lá de novo)
  const guardouItens = await uploadArquivoOriginal("inbound/Itens_de_NF_de_Entrada.tsv", files.arquivoItens);
  if (!guardouItens) onProgress("Aviso: não consegui guardar o Itens de NF de Entrada para a Reversa — anexe o arquivo também na Reversa.");

  // Carregar embalas do Supabase para cruzamento
  onProgress("Carregando base de embalagem...");
  const embalasMap = new Map();
  let offset = 0;
  while (true) {
    const { data: lote } = await supabaseClient.from("dim_embalas").select("codigo_barra,segmento,marca").range(offset, offset + 999);
    if (!lote || lote.length === 0) break;
    lote.forEach(function(e){ embalasMap.set(String(e.codigo_barra).trim(), e); });
    if (lote.length < 1000) break;
    offset += 1000;
  }
  onProgress(embalasMap.size + " SKUs carregados.");

  // ---- 1) NFs de recebimento ----
  // O arquivo Controle_de_NF_Recebs.tsv compartilha o mesmo layout do Controle_NF_Reversa.tsv —
  // a coluna "Operação" é o que distingue as duas ("Recebimento" vs "Reversa"). Sem esse filtro,
  // notas de reversa emitidas pela própria Vulcabras acabavam entrando como se fossem recebimento.
  const statusValidos = ["IMPORTADA", "EM CARGA/OR", "PROCESSADA"];
  // Ordem de avanço da NF, do início do fluxo pro fim.
  const prioridadeStatusNF = { "IMPORTADA": 0, "EM CARGA/OR": 1, "PROCESSADA": 2 };
  // DEDUPLICAÇÃO: a mesma NF pode aparecer mais de uma vez no relatório — uma
  // linha por mudança de status ao longo do tempo (vinculada a uma OR,
  // depois processada). Sem agrupar por id_nota_fiscal antes do insert, o
  // lote de 500 que contém a NF duplicada é rejeitado inteiro pelo Supabase
  // (409, chave duplicada) — e a NF some do banco, derrubando junto os itens
  // que dependem dela. Mantemos sempre a linha do status mais avançado.
  const nfPorId = new Map();
  linhasRecebs
    .filter(function(r){ return statusValidos.includes(r["Status"]) && String(r["Operação"] || "").trim().toLowerCase() === "recebimento"; })
    .forEach(function(r){
      const reg = {
        id_nota_fiscal:     Number(r["idNotaFiscal"]),
        nota_fiscal:        r["Nota Fiscal"],
        status:             r["Status"],
        data_emissao:       r["Data de Emissão"]    ? paraDataISOLocal(parseDataBR(r["Data de Emissão"]))    : null,
        data_cadastro:      r["Data de Cadastro"]   ? paraDataISOLocal(parseDataBR(r["Data de Cadastro"]))   : null,
        data_processamento: r["Data de Processamento"] ? paraDataISOLocal(parseDataBR(r["Data de Processamento"])) : null,
        emitente:           r["Emitente"],
        ordem_recebimento:  r["Ordem de Recebimento"],
      };
      const existente = nfPorId.get(reg.id_nota_fiscal);
      if (!existente || prioridadeStatusNF[reg.status] > prioridadeStatusNF[existente.status]) {
        nfPorId.set(reg.id_nota_fiscal, reg);
      }
    });
  const nfRegistros = Array.from(nfPorId.values());

  onProgress("Gravando " + nfRegistros.length + " NFs...");
  // inbound_itens tem FK pra inbound_nfs — apagar a NF (pai) enquanto ainda
  // existem itens (filho) apontando pra ela viola a constraint e o Postgres
  // bloqueia o delete inteiro. Isso é o que estava por trás do 409 nunca
  // diagnosticado: o delete de inbound_nfs falhava TODA vez (silenciosamente,
  // antes de falharSeErro existir), a tabela nunca era limpa de verdade, e o
  // insert seguinte batia direto na chave primária de uma NF que já existia
  // de uma rodada anterior. Corrigido apagando os itens ANTES das NFs — na
  // ordem certa, pai só depois do filho.
  const resultadoDeleteItensPrevio = await supabaseClient.from("inbound_itens").delete().neq("id", 0);
  falharSeErro(resultadoDeleteItensPrevio, "Erro ao limpar inbound_itens (antes de recriar as NFs)");

  const resultadoDelete = await supabaseClient.from("inbound_nfs").delete().neq("id_nota_fiscal", 0);
  falharSeErro(resultadoDelete, "Erro ao limpar inbound_nfs");
  for (let i = 0; i < nfRegistros.length; i += 500) {
    // upsert em vez de insert: mesmo com o delete acima já devendo ter
    // limpo tudo, upsert por id_nota_fiscal é resiliente a qualquer linha
    // remanescente (delete parcial, corrida entre abas, etc.) — sobrescreve
    // em vez de colidir. nfPorId (acima) já garante que não há duplicata
    // DENTRO do próprio arquivo de hoje.
    const resultado = await supabaseClient.from("inbound_nfs").upsert(nfRegistros.slice(i, i+500), { onConflict: "id_nota_fiscal" });
    falharSeErro(resultado, "Erro ao gravar inbound_nfs (lote " + i + ")");
  }

  // ---- 2) Itens das NFs ----
  const nfIds = new Set(nfRegistros.map(function(r){ return String(r.id_nota_fiscal); }));
  const itensRegistros = linhasItens
    .filter(function(r){ return nfIds.has(r["idNotaFiscal"]); })
    .map(function(r){
      const barra = String(r["Barra"] || "").trim();
      const emb   = embalasMap.get(barra);
      // Segmento: dim_embalas primeiro; sem barra correspondente, deduz pelo
      // tamanho no final do Código do Produto (ver segmentoPorCodigoProduto).
      const seg   = emb ? normalizarSegmentoInbound(emb.segmento) : segmentoPorCodigoProduto(r["Código do Produto"]);
      const produtoDescricao = normalizarEncoding(r["Produto"]);
      // Marca: dim_embalas → título do produto → Olympikus (ver marcaComFallbackOlympikus).
      const marca = marcaComFallbackOlympikus(emb, produtoDescricao);
      return {
        id_nota_fiscal: Number(r["idNotaFiscal"]),
        codigo_produto:  r["Código do Produto"],
        produto:         produtoDescricao,
        barra:           barra,
        quantidade:      Number(r["Quantidade"]) || 0,
        segmento:        seg,
        marca:           marca,
      };
    });

  onProgress("Gravando " + itensRegistros.length + " itens...");
  // inbound_itens já foi limpo acima (antes de apagar inbound_nfs, ver
  // comentário lá) — não precisa limpar de novo aqui, só inserir os novos.
  for (let i = 0; i < itensRegistros.length; i += 500) {
    const resultado = await supabaseClient.from("inbound_itens").insert(itensRegistros.slice(i, i+500));
    // Antes só logava — os 409 de conflito de chave neste insert já foram
    // vistos em produção, mas nunca diagnosticados de verdade porque o erro
    // ficava só no console, e o backend de logs do Supabase falhou nas
    // tentativas de investigar via query_logs. Agora o erro real aparece
    // direto pro usuário em "✗ Erro: ...", sem precisar dos logs do Supabase.
    falharSeErro(resultado, "Erro ao gravar inbound_itens (lote " + i + ")");
  }

  // ---- 3) Recebimento diário (Gerenciador de OR cruzado com Itens NF de entrada) ----
  // Definição: itens recebidos no dia = itens das NFs conferidas naquele dia (pelo Gerenciador de OR)
  // A NF do OR é cruzada com itensRegistros para pegar a quantidade real de itens.
  // DEDUPLICAÇÃO: o OR pode ter múltiplas linhas por NF (uma por OR/volume). Cada NF
  // deve contar seus itens apenas UMA vez por dia, senão o total fica inflado.
  const nfParaIdNF = new Map();
  nfRegistros.forEach(function(n){ nfParaIdNF.set(String(n.nota_fiscal).trim(), n.id_nota_fiscal); });

  const idNFParaItens = new Map();
  itensRegistros.forEach(function(it){
    const id = String(it.id_nota_fiscal);
    if (!idNFParaItens.has(id)) idNFParaItens.set(id, 0);
    idNFParaItens.set(id, idNFParaItens.get(id) + (Number(it.quantidade) || 0));
  });

  const recebPorDia = {};
  const nfJaContadaNoDia = new Set(); // evita contar mesma NF 2x no mesmo dia
  linhasOR.forEach(function(r){
    const d = parseDataBR(r["Data da Conferência"]);
    if (!d) return;
    const iso = paraDataISOLocal(d);
    if (!recebPorDia[iso]) recebPorDia[iso] = { nfs: 0, itens: 0 };

    const nfNum = String(r["Nota Fiscal"] || "").trim();
    const chaveDedupNF = iso + "||" + nfNum;
    if (nfJaContadaNoDia.has(chaveDedupNF)) return; // já contou esta NF neste dia
    nfJaContadaNoDia.add(chaveDedupNF);

    recebPorDia[iso].nfs++;
    const idNF = nfParaIdNF.get(nfNum);
    const qtde = idNF ? (idNFParaItens.get(String(idNF)) || 0) : 0;
    recebPorDia[iso].itens += qtde;
  });
  const recebRegistros = Object.keys(recebPorDia).map(function(d){
    return { data_conferencia: d, nfs_recebidas: recebPorDia[d].nfs, itens_recebidos: recebPorDia[d].itens };
  });
  // Recebimento: dias "antigos" (fora da janela de 7 dias) só entram se ainda
  // não existirem — preserva qualquer correção manual feita via SQL. Dias
  // dentro da janela de 7 dias são sempre recalculados (upsert), porque o
  // "Itens NF" às vezes chega com atraso no arquivo-fonte em relação ao dia
  // em que a NF foi conferida — sem isso, um dia processado antes dos itens
  // dele estarem disponíveis fica com itens_recebidos travado em 0 (ou
  // incompleto) para sempre. Mesmo raciocínio do backfill de 7 dias já usado
  // na Expedição.
  const cutoffRecebIso = paraDataISOLocal(new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate() - 7));
  const recebRecentes = recebRegistros.filter(function(r){ return r.data_conferencia >= cutoffRecebIso; });
  const recebAntigos  = recebRegistros.filter(function(r){ return r.data_conferencia <  cutoffRecebIso; });

  if (recebRecentes.length > 0) {
    const { error } = await supabaseClient.from("inbound_recebimento_diario")
      .upsert(recebRecentes, { onConflict: "data_conferencia" });
    if (error) console.error("Erro recebimento_diario (upsert últimos 7 dias):", error);
  }
  const { data: recebExistentes } = await supabaseClient
    .from("inbound_recebimento_diario").select("data_conferencia");
  const diasRecebExistentes = new Set((recebExistentes || []).map(function(r){ return r.data_conferencia; }));
  const recebAntigosNovos = recebAntigos.filter(function(r){ return !diasRecebExistentes.has(r.data_conferencia); });
  for (let i = 0; i < recebAntigosNovos.length; i += 200) {
    const { error } = await supabaseClient.from("inbound_recebimento_diario")
      .insert(recebAntigosNovos.slice(i, i + 200));
    if (error) console.error("Erro recebimento_diario:", error);
  }

  // ---- 4) Armazenagem diária (Kardex de End — endereços H, I, J) ----
  // Definição: itens armazenados no dia = Estoque Antes - Estoque Após (saída do stage para endereço)
  // Upsert para preservar histórico acumulado
  const armPorDia = {};
  linhasKardex.forEach(function(r){
    const local = String(r["Local"] || "").toUpperCase();
    if (!local.startsWith("H") && !local.startsWith("I") && !local.startsWith("J") && !local.startsWith("S")) return;
    const d = parseDataBR(r["Data"]);
    if (!d) return;
    const iso = paraDataISOLocal(d);
    const qtde = (Number(r["Estoque Antes"]) || 0) - (Number(r["Estoque Após"]) || 0);
    if (!armPorDia[iso]) armPorDia[iso] = 0;
    armPorDia[iso] += qtde;
  });
  const armRegistros = Object.keys(armPorDia).map(function(d){
    return { data_alocacao: d, itens_armazenados: armPorDia[d] };
  });
  // Armazenagem: mesma janela de 7 dias que o recebimento — dias antigos só
  // entram se ainda não existirem (preserva correção manual via SQL); dias
  // recentes são sempre recalculados, pra absorver Kardex que chegou com
  // atraso no arquivo-fonte.
  const cutoffArmIso = paraDataISOLocal(new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate() - 7));
  const armRecentes = armRegistros.filter(function(r){ return r.data_alocacao >= cutoffArmIso; });
  const armAntigos   = armRegistros.filter(function(r){ return r.data_alocacao <  cutoffArmIso; });

  if (armRecentes.length > 0) {
    const { error } = await supabaseClient.from("inbound_armazenagem_diario")
      .upsert(armRecentes, { onConflict: "data_alocacao" });
    if (error) console.error("Erro armazenagem_diario (upsert últimos 7 dias):", error);
  }
  const { data: armExistentes } = await supabaseClient
    .from("inbound_armazenagem_diario").select("data_alocacao");
  const diasArmExistentes = new Set((armExistentes || []).map(function(r){ return r.data_alocacao; }));
  const armAntigosNovos = armAntigos.filter(function(r){ return !diasArmExistentes.has(r.data_alocacao); });
  for (let i = 0; i < armAntigosNovos.length; i += 200) {
    const { error } = await supabaseClient.from("inbound_armazenagem_diario")
      .insert(armAntigosNovos.slice(i, i + 200));
    if (error) console.error("Erro armazenagem_diario:", error);
  }

  // ---- 4.5) Integração diária (NF cadastrada x soma de itens da NF) ----
  // Equivalente ao "Integração de Itens no WMS" do Outbound, mas com a
  // data de IMPORTAÇÃO da NF (data_cadastro, quando ela entrou no nosso
  // sistema) em vez de data de conferência/alocação física — é essa a
  // pergunta "quanto entrou no fluxo por dia", não "quanto foi processado".
  // ATENÇÃO com fuso: data_cadastro já é uma string yyyy-mm-dd LOCAL
  // (paraDataISOLocal aplicado no parse, lá em cima) — nunca comparar/
  // gerar essa chave via toISOString() (UTC), mesmo bug de fuso já
  // corrigido antes no Top 10 NFs FIFO.
  const integracaoPorDia = {};
  nfRegistros.forEach(function(n){
    if (!n.data_cadastro) return;
    const qtde = idNFParaItens.get(String(n.id_nota_fiscal)) || 0;
    integracaoPorDia[n.data_cadastro] = (integracaoPorDia[n.data_cadastro] || 0) + qtde;
  });
  const integracaoRegistros = Object.keys(integracaoPorDia).map(function(d){
    return { data_cadastro: d, itens_integrados: integracaoPorDia[d] };
  });
  const cutoffIntegracaoIso = paraDataISOLocal(new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate() - 7));
  const integracaoRecentes = integracaoRegistros.filter(function(r){ return r.data_cadastro >= cutoffIntegracaoIso; });
  const integracaoAntigos  = integracaoRegistros.filter(function(r){ return r.data_cadastro <  cutoffIntegracaoIso; });

  if (integracaoRecentes.length > 0) {
    const { error } = await supabaseClient.from("inbound_integracao_diaria")
      .upsert(integracaoRecentes, { onConflict: "data_cadastro" });
    if (error) console.error("Erro integracao_diaria (upsert últimos 7 dias):", error);
  }
  const { data: integracaoExistentes } = await supabaseClient
    .from("inbound_integracao_diaria").select("data_cadastro");
  const diasIntegracaoExistentes = new Set((integracaoExistentes || []).map(function(r){ return r.data_cadastro; }));
  const integracaoAntigosNovos = integracaoAntigos.filter(function(r){ return !diasIntegracaoExistentes.has(r.data_cadastro); });
  for (let i = 0; i < integracaoAntigosNovos.length; i += 200) {
    const { error } = await supabaseClient.from("inbound_integracao_diaria")
      .insert(integracaoAntigosNovos.slice(i, i + 200));
    if (error) console.error("Erro integracao_diaria:", error);
  }

  // ---- 5) Stage pendente (Recebimento Stage — endereços H, I, J) ----
  const stageRegistros = linhasStage
    .filter(function(r){
      const local = String(r["Local"] || "").toUpperCase();
      return local.startsWith("H") || local.startsWith("I") || local.startsWith("J");
    })
    .map(function(r){
      const barra = String(r["Barra"] || "").trim();
      const emb   = embalasMap.get(barra);
      const produtoDescricao = normalizarEncoding(r["Produto"]);
      // Marca: dim_embalas → título do produto → Olympikus (ver marcaComFallbackOlympikus).
      const marca = marcaComFallbackOlympikus(emb, produtoDescricao);
      return {
        local:       r["Local"],
        barra:       barra,
        produto:     produtoDescricao,
        estoque_un:  Number(r["Estoque (UN)"]) || 0,
        // O Stage não traz "Código do Produto" (só Local/Barra/Produto), então
        // não dá pra aplicar a regra de segmentoPorCodigoProduto aqui como no
        // Recebimento — sem barra correspondente em dim_embalas, mantém
        // "Calçados" (segmento dominante) como fallback.
        segmento:    emb ? normalizarSegmentoInbound(emb.segmento) : "Calçados",
        marca:       marca,
      };
    });

  const resultadoDeleteStage = await supabaseClient.from("inbound_stage").delete().neq("id", 0);
  falharSeErro(resultadoDeleteStage, "Erro ao limpar inbound_stage");
  for (let i = 0; i < stageRegistros.length; i += 500) {
    const resultado = await supabaseClient.from("inbound_stage").insert(stageRegistros.slice(i, i+500));
    falharSeErro(resultado, "Erro ao gravar inbound_stage (lote " + i + ")");
  }

  // ---- Gerar payload do dashboard Inbound ----
  onProgress("Gerando snapshot do Inbound...");
  const payload = await gerarPayloadInbound(nfRegistros, itensRegistros, recebPorDia, armPorDia, stageRegistros);
  await salvarSnapshot("inbound", "auto", payload);
  await registrarLog("inbound", "Relatórios Inbound", nfRegistros.length);

  onProgress("✓ Inbound atualizado! " + nfRegistros.length + " NFs | " + itensRegistros.length + " itens | " + stageRegistros.length + " endereços no stage.");
}

// -------------------------------------------------------------------------
// PAYLOAD DO DASHBOARD INBOUND
// -------------------------------------------------------------------------
async function gerarPayloadInbound(nfRegistros, itensRegistros, recebPorDia, armPorDia, stageRegistros) {
  const hoje = new Date();
  const mesAtual = hoje.getMonth();
  const anoAtual = hoje.getFullYear();

  // KPIs de NFs
  // Pendente Recebimento = NFs com status IMPORTADA (ainda não recebidas fisicamente)
  // Pendente Armazenagem = NFs com status EM CARGA/OR + itens no Stage (H/I/J)
  const nfsPendReceb = nfRegistros.filter(function(n){ return n.status === "IMPORTADA"; });
  const nfsPendArm   = nfRegistros.filter(function(n){ return n.status === "EM CARGA/OR"; });
  const nfIdsReceb   = new Set(nfsPendReceb.map(function(n){ return n.id_nota_fiscal; }));
  const nfIdsArm     = new Set(nfsPendArm.map(function(n){ return n.id_nota_fiscal; }));

  // KPIs de itens
  // Pendente Recebimento: itens das NFs IMPORTADA
  const itensPendReceb = itensRegistros
    .filter(function(i){ return nfIdsReceb.has(i.id_nota_fiscal); })
    .reduce(function(s, i){ return s + i.quantidade; }, 0);

  // Pendente Armazenagem: itens das NFs EM CARGA/OR + itens no Stage (H/I/J)
  const itensPendArmNF = itensRegistros
    .filter(function(i){ return nfIdsArm.has(i.id_nota_fiscal); })
    .reduce(function(s, i){ return s + i.quantidade; }, 0);
  const itensPendArmStage = stageRegistros
    .reduce(function(s, i){ return s + i.estoque_un; }, 0);
  const itensPendArm = itensPendArmNF + itensPendArmStage;
  // Últimos 7 dias — lê do Supabase (não da memória) para incluir dados históricos
  // que já foram inseridos em dias anteriores e não estão mais nos arquivos atuais
  const dias7 = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(hoje);
    d.setDate(hoje.getDate() - i);
    dias7.push(paraDataISOLocal(d));
  }
  const labelsDias = dias7.map(function(d){ return d.slice(8,10) + "/" + d.slice(5,7); });

  const { data: receb7diasDB } = await supabaseClient
    .from("inbound_recebimento_diario")
    .select("data_conferencia, itens_recebidos")
    .in("data_conferencia", dias7);
  const recebDBMap = {};
  (receb7diasDB || []).forEach(function(r){ recebDBMap[r.data_conferencia] = r.itens_recebidos; });
  const receb7dias = dias7.map(function(d){ return recebDBMap[d] || 0; });

  const { data: arm7diasDB } = await supabaseClient
    .from("inbound_armazenagem_diario")
    .select("data_alocacao, itens_armazenados")
    .in("data_alocacao", dias7);
  const armDBMap = {};
  (arm7diasDB || []).forEach(function(r){ armDBMap[r.data_alocacao] = r.itens_armazenados; });
  const arm7dias = dias7.map(function(d){ return armDBMap[d] || 0; });

  // "Integração de Itens no Inbound" — mesmo conceito e mesmo desenho do
  // sparkline "Integração de Itens no WMS" do Outbound: NF cadastrada
  // (importada) x soma de itens da NF, últimos 7 dias. Lê de
  // inbound_integracao_diaria (ver bloco 4.5 em processarRelatoriosInbound)
  // em vez de nfRegistros em memória, pelo mesmo motivo do Recebimento e
  // da Armazenagem acima: nfRegistros só tem NFs pendentes/recentes do
  // arquivo de hoje, não o histórico de dias já fechados.
  const { data: integracao7diasDB } = await supabaseClient
    .from("inbound_integracao_diaria")
    .select("data_cadastro, itens_integrados")
    .in("data_cadastro", dias7);
  const integracaoDBMap = {};
  (integracao7diasDB || []).forEach(function(r){ integracaoDBMap[r.data_cadastro] = r.itens_integrados; });
  const integracaoInbound7dias = dias7.map(function(d){ return integracaoDBMap[d] || 0; });

  // Teto fixo pro sparkline (piso 0, escala absoluta — mesmo raciocínio do
  // buscarTetoHistoricoIntegracao do Outbound): maior total diário dos
  // últimos 60 dias já registrados em inbound_integracao_diaria. Como essa
  // tabela é nova, no início não tem 60 dias de histórico — nesse caso o
  // teto cai pro próprio máximo dos 7 dias visíveis (calculado no front).
  const desde60 = paraDataISOLocal(new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate() - 60));
  const { data: integracaoHistorico } = await supabaseClient
    .from("inbound_integracao_diaria")
    .select("itens_integrados")
    .gte("data_cadastro", desde60);
  const tetoIntegracaoInbound = (integracaoHistorico || []).reduce(function(m, r){ return Math.max(m, r.itens_integrados || 0); }, 0);

  // Acumulado mensal (soma do histórico completo do mês)
  const { data: acumReceb } = await supabaseClient
    .from("inbound_recebimento_diario")
    .select("itens_recebidos, data_conferencia")
    .gte("data_conferencia", anoAtual + "-" + String(mesAtual+1).padStart(2,"0") + "-01");
  const { data: acumArm } = await supabaseClient
    .from("inbound_armazenagem_diario")
    .select("itens_armazenados, data_alocacao")
    .gte("data_alocacao", anoAtual + "-" + String(mesAtual+1).padStart(2,"0") + "-01");

  const totalRecebMes = (acumReceb||[]).reduce(function(s,r){ return s + r.itens_recebidos; }, 0);
  const totalArmMes   = (acumArm||[]).reduce(function(s,r){ return s + r.itens_armazenados; }, 0);

  // NF pendente mais antiga e mais recente (data de emissão) — vai pro histórico de atualizações
  const datasPendentes = nfRegistros
    .filter(function(n){ return (n.status === "IMPORTADA" || n.status === "EM CARGA/OR") && n.data_emissao; })
    .map(function(n){ return n.data_emissao; }).sort();
  // NFs em operação no Inbound (IMPORTADA + EM CARGA/OR), da emissão mais antiga para a mais nova.
  // É a lista completa que alimenta o botão "Exportar NFs em operação" (nfs_fifo); o Top 10 da
  // tela é só o começo dela (top10_nfs_fifo), então os dois nunca divergem.
  //
  // dias_fifo = dias ÚTEIS entre a emissão e hoje, no mesmo calendário do Backlog FIFO do Outbound
  // (fim de semana e feriados de Extrema-MG fora; dias trabalhados/folgas marcados a mão entram).
  // A data de emissão é "aaaa-mm-dd" (data de calendário): monta o Date em horário LOCAL — new Date("aaaa-mm-dd")
  // seria meia-noite UTC e, em Brasília, cairia no dia anterior.
  await carregarDiasOperacao();
  const itensPorNF = new Map();
  itensRegistros.forEach(function(i){
    if (!itensPorNF.has(i.id_nota_fiscal)) itensPorNF.set(i.id_nota_fiscal, []);
    itensPorNF.get(i.id_nota_fiscal).push(i);
  });
  const nfsPendentesTodas = nfRegistros
    .filter(function(n){ return n.status === "IMPORTADA" || n.status === "EM CARGA/OR"; })
    .sort(function(a,b){
      // NF sem data de emissão vai para o FIM (new Date(null) vale 1970 e a poria como "a mais antiga")
      const ta = a.data_emissao ? new Date(a.data_emissao).getTime() : Infinity;
      const tb = b.data_emissao ? new Date(b.data_emissao).getTime() : Infinity;
      return ta === tb ? 0 : (ta < tb ? -1 : 1);
    })
    .map(function(n){
      const itensNF = itensPorNF.get(n.id_nota_fiscal) || [];
      const totalItens = itensNF.reduce(function(s,i){ return s + i.quantidade; }, 0);
      const marcas = [...new Set(itensNF.map(function(i){ return i.marca; }).filter(Boolean))].join(", ");
      const segs   = [...new Set(itensNF.map(function(i){ return i.segmento; }).filter(Boolean))].join(", ");
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(n.data_emissao || ""));
      const diasFifo = m ? Math.max(0, diferencaDiasUteis(new Date(+m[1], +m[2] - 1, +m[3]), hoje)) : null;
      return {
        nota_fiscal:   n.nota_fiscal,
        status:        n.status,
        data_emissao:  n.data_emissao,
        total_itens:   totalItens,
        marcas:        marcas,
        segmentos:     segs,
        dias_fifo:     diasFifo,
      };
    });
  // Top 10 NFs por FIFO (mais antigas primeiro)
  const nfsPendentes = nfsPendentesTodas.slice(0, 10);

  // Pendente por Marca (colunas) x Segmento (linhas: Calçados / Vestuário)
  // Considera IMPORTADA + EM CARGA/OR + Stage
  //
  // Marca e segmento nunca ficam nulos: marcaComFallbackOlympikus e
  // segmentoPorCodigoProduto/normalizarSegmentoInbound sempre devolvem algo
  // concreto (ver definição das duas funções, mais acima). Sem valor nulo
  // possível, todo item cai em alguma célula da tabela, e a soma dela sempre
  // bate com os KPIs de itens pendentes (que não filtram por marca/segmento).
  const marcasSet = {};
  itensRegistros.forEach(function(i){
    if (nfIdsReceb.has(i.id_nota_fiscal) || nfIdsArm.has(i.id_nota_fiscal)) marcasSet[i.marca] = true;
  });
  stageRegistros.forEach(function(i){ marcasSet[i.marca] = true; });
  const marcas = Object.keys(marcasSet).sort();

  const segmentosSet = {};
  itensRegistros.forEach(function(i){
    if (nfIdsReceb.has(i.id_nota_fiscal) || nfIdsArm.has(i.id_nota_fiscal)) segmentosSet[i.segmento] = true;
  });
  stageRegistros.forEach(function(i){ segmentosSet[i.segmento] = true; });
  const ORDEM_SEGMENTO = ["Calçados", "Vestuário"];
  const segmentos = Object.keys(segmentosSet).sort(function(a, b) {
    var ia = ORDEM_SEGMENTO.indexOf(a), ib = ORDEM_SEGMENTO.indexOf(b);
    if (ia === -1) ia = 999; if (ib === -1) ib = 999;
    return ia !== ib ? ia - ib : a.localeCompare(b);
  });

  function somarPendente(seg, marca) {
    // Itens das NFs IMPORTADA
    const deNFs = itensRegistros
      .filter(function(i){ return (nfIdsReceb.has(i.id_nota_fiscal) || nfIdsArm.has(i.id_nota_fiscal)) && i.segmento === seg && i.marca === marca; })
      .reduce(function(s,i){ return s + i.quantidade; }, 0);
    // Itens no Stage
    const doStage = stageRegistros
      .filter(function(i){ return i.segmento === seg && i.marca === marca; })
      .reduce(function(s,i){ return s + i.estoque_un; }, 0);
    return deNFs + doStage;
  }

  const matrizPendente = segmentos.map(function(seg){
    const valores = marcas.map(function(m){ return somarPendente(seg, m); });
    const total   = valores.reduce(function(a,b){ return a+b; }, 0);
    return { segmento: seg, marcas: marcas, valores: valores, total: total };
  });

  return {
    gerado_em:         new Date().toISOString(),
    kpis: {
      nfs_pend_recebimento:  nfsPendReceb.length,
      itens_pend_recebimento: itensPendReceb,
      nfs_pend_armazenagem:  nfsPendArm.length,
      itens_pend_armazenagem: itensPendArm,
      acumulado_recebimento_mes: totalRecebMes,
      acumulado_armazenagem_mes: totalArmMes,
      nf_mais_antiga: datasPendentes[0] || null,
      nf_mais_recente: datasPendentes[datasPendentes.length - 1] || null,
    },
    recebimento_7dias: { dias: labelsDias, itens: receb7dias },
    armazenagem_7dias: { dias: labelsDias, itens: arm7dias },
    integracao_inbound_7dias: { dias: labelsDias, itens_integrados: integracaoInbound7dias, escala_maxima: Math.max(tetoIntegracaoInbound, ...integracaoInbound7dias, 1) },
    top10_nfs_fifo:    nfsPendentes,
    nfs_fifo:          nfsPendentesTodas,
    matriz_pendente:   matrizPendente,
    analise_automatica: null, // depende do Estoque — implementar depois
  };
}
// =========================================================
// ESTOQUE (OPERAÇÃO) + BALANÇO (GESTÃO)
// =========================================================

// Capacidades por piso/bloco.
// Piso 1 (revisão de 22/10, cadastro de endereços do WMS): endereços ATIVOS de calçados no WMS
// × regra física por endereço (ruas 01–34: 60/60/40 por nível; ruas 35–47: bloco A 60/60/40,
// B 50/50/70, C 50/60/60), sem os que a operação confirmou que não existem
// (enderecoNaoExisteConfirmado — A46 lado ímpar, B35 prédio 005 e B36 lado ímpar, validados em 22/10):
//   A 1.248 endereços = 66.560 · B 1.574 = 85.310 · C 1.026 = 54.770.
//   (antes: A 65.920, B 83.360, C 60.660, ajustadas pelo gestor em 11/09)
// Pisos 2–4 e Vestuário (E/F/G): tabela padrão da operação, igual desde 31/08.
const CAPACIDADES = {
  "PISO 1 - A": 66560,  "PISO 1 - B": 85310,  "PISO 1 - C": 54770,
  "PISO 2 - A": 75060,  "PISO 2 - B": 96120,  "PISO 2 - C": 78660,
  "PISO 3 - A": 75060,  "PISO 3 - B": 96120,  "PISO 3 - C": 78660,
  "PISO 4 - A": 75060,  "PISO 4 - B": 96120,  "PISO 4 - C": 78660,
  "PISO 1 - E": 130464, "PISO 1 - F": 157248, "PISO 1 - G": 130176,
};

const CLASS_SAP = {
  "009-01": "Aguardando ação fiscal (Emissão NF-D)",
  "009-02": "Aguardando ação fiscal (Pedidos Loja)",
  "009-03": "Avaria (Incineração)",
  "009-04": "Material de 2° qualidade (Outlet)",
  "009-05": "Não Comercializável",
  "009-07": "Vendável Under Armour",
  "009-10": "Material em Análise",
  "009-11": "Faltas de Recebimento",
  "009-14": "Vendável Olympikus",
  "009-18": "Vendável Mizuno",
  "009-24": "Integração de NFs Reversa",
};

// Classificação WMS baseada no Setor (mapeamento da planilha de referência)
// Mapa completo de prefixo de endereço → classificação (Gabarito_Endereços_E-comm)
//
// IMPORTANTE: esta função é só um ESPELHO de documentação. O cálculo real do
// Balanço WMS×SAP roda inteiramente dentro do Postgres, na function
// `calcular_balanco_wms_final` (chamada via RPC em processarBalanco, mais
// abaixo neste arquivo) — é lá que qualquer ajuste de gabarito precisa ser
// aplicado de verdade. Se alterar a regra aqui e esquecer de alterar a
// function no banco (ou vice-versa), os dois ficam dessincronizados e é
// exatamente esse tipo de divergência que gera "os dados não estão batendo".
var GABARITO_PREFIX = {
  "D01":"Material de 2° qualidade (Outlet)",
  "D02":"Material de 2° qualidade (Outlet)",
  "T06":"Material de 2° qualidade (Outlet)",
  "K01":"Não Comercializável",
  "L05":"DExPARA (Aguardando ação fiscal)",
  "L03":"Aguardando ação fiscal (Emissão NF-D)","L04":"Aguardando ação fiscal (Emissão NF-D)",
  "T02":"Avaria (Incineração)","T07":"Avaria (Incineração)","T08":"Avaria (Incineração)",
  "T03":"Faltas de Recebimento","V03":"Faltas de Recebimento","V04":"Faltas de Recebimento",
  "S01":"Integração de NFs Reversa","S02":"Integração de NFs Reversa","S03":"Integração de NFs Reversa",
  "S04":"Integração de NFs Reversa","S08":"Integração de NFs Reversa",
  "T01":"Integração de NFs Reversa","T04":"Integração de NFs Reversa","T05":"Integração de NFs Reversa",
  "V05":"Material em análise","V08":"Material em análise",
};

// Classificação WMS via gabarito de endereços
// D01 sempre é Outlet, junto com D02 (não é mais um caso ambíguo).
// Letras A, B, C, E, F, G, H, I, J sempre são Vendável, independente do tipo
// de local — regra confirmada pelo gestor da operação.
function classificarEnderecoWMS(local, tipoLocal) {
  var prefix = (local || "").substring(0, 3).toUpperCase();
  var letra  = prefix.charAt(0);
  var tipo   = normalizarEncoding(tipoLocal || "").toUpperCase().trim();

  if (GABARITO_PREFIX[prefix]) return GABARITO_PREFIX[prefix];
  if (["A","B","C","E","F","G","H","I","J"].indexOf(letra) !== -1) return "Vendável";
  if (letra === "S") return "Integração de NFs Reversa";
  if (letra === "K") return "Material em análise";
  if (tipo.includes("PICKING")) return "Vendável";
  return "Outros";
}


// Helper: resolve encoding quebrado nas colunas XLSX
function montarKeyMap(linhas) {
  if (!linhas || linhas.length === 0) return {};
  var mapa = {};
  Object.keys(linhas[0]).forEach(function(k) {
    mapa[normalizarEncoding(k).toLowerCase()] = k;
  });
  return mapa;
}
function coluna(row, keyMap, nome) {
  var realKey = keyMap[normalizarEncoding(nome).toLowerCase()] || nome;
  return row[realKey];
}

// Mapeamento fixo WMS × SAP (todas as classificações, não só vendáveis)
var CROSS_MAP = [
  { bin: "009-18", sap: "Vendável Mizuno",                       wms: "Vendável Mizuno" },
  { bin: "009-14", sap: "Vendável Olympikus",                    wms: "Vendável Olympikus" },
  { bin: "009-07", sap: "Vendável Under Armour",                 wms: "Vendável Under Armour" },
  { bin: "009-03", sap: "Avaria (Incineração)",                  wms: "Avaria (Incineração)" },
  { bin: "009-10", sap: "Material em Análise",                   wms: "Material em análise" },
  { bin: "009-11", sap: "Faltas de Recebimento",                 wms: "Faltas de Recebimento" },
  { bin: "009-24", sap: "Integração de NFs Reversa",             wms: "Integração de NFs Reversa" },
  { bin: "009-04", sap: "Material de 2° qualidade (Outlet)",     wms: "Material de 2° qualidade (Outlet)" },
  { bin: "009-05", sap: "Não Comercializável",                   wms: "Não Comercializável" },
  { bin: "009-01", sap: "Aguardando ação fiscal (Emissão NF-D)", wms: "Aguardando ação fiscal (Emissão NF-D)" },
  // NÃO cruzar 009-02 (SAP "Pedidos Loja") com "DExPARA (Aguardando ação
  // fiscal)"/L05: confirmado com o gestor da operação que os dois NÃO são a
  // mesma coisa. L05 no WMS é só DExPARA — pedidos de loja não têm endereço
  // dedicado no WMS, não existe contrapartida física pra cruzar. Cruzar os
  // dois inflava a diferença do balanço de forma artificial (SAP 14.128 x
  // "WMS" 256, um "furo" que não existia de verdade — eram duas coisas
  // diferentes sendo comparadas como se fossem uma só). Sem entrada aqui,
  // as duas aparecem como linhas próprias pela rede de segurança de
  // reconciliação (ver comentário abaixo): 009-02 como SAP puro, sem
  // classificação no WMS, e DExPARA como WMS puro, sem BIN no SAP — o que
  // reflete a realidade.
];

// ATENÇÃO: o campo `wms` de cada linha acima precisa bater EXATAMENTE (string
// idêntica) com a classificação devolvida pela function calcular_balanco_wms_final
// no Postgres. Se não bater, o cruzamento não acha a classificação e lança 0 no
// lado WMS do balanço — sem erro nenhum, silenciosamente — enquanto o valor
// continua aparecendo certo na tabela de detalhado. Foi exatamente esse o caso
// de "Aguardando ação fiscal (Emissão NF-D)", que aqui estava escrito sem o
// sufixo "(Emissão NF-D)" e derrubava 3.386 itens do balanço.
// A conferência automática dessa consistência está em gerarPayloadBalanco().

// -------------------------------------------------------------------------
// ESTOQUE (OPERAÇÃO) — Estoque_Picking.tsv
// -------------------------------------------------------------------------
// CADASTRO DE ENDEREÇOS (WMS → Armazém → Exportação .tsv)
// Fonte oficial de quais endereços de picking existem. Guarda só os de setor
// Calçados e Confecção (ativos e bloqueados); a planta 3D, o "Endereços com
// disponibilidade" e a capacidade usam os ativos. Rodar quando o cadastro mudar.
// -------------------------------------------------------------------------
// Endereços que o WMS ainda tem como ATIVOS, mas que a operação confirmou que não existem
// fisicamente (pendentes de inativação no WMS — ver Divergencias_cadastro_WMS). Saem da planta 3D,
// do "Endereços com disponibilidade" e da capacidade. Quando inativarem no WMS e o cadastro for
// recarregado, a regra deixa de ter efeito sozinha.
// Validação de 22/10 (planilha Divergencias_cadastro_WMS): o time vai inativar no WMS.
const ENDERECOS_A_INATIVAR_WMS = new Set([
  "B35005101", "B35005102", "B35005103", "B36001101", "B36001102", "B36001103", "B36003101", "B36003102", "B36003103", "B36005101",
  "B36005102", "B36005103", "B36007101", "B36007102", "B36007103", "B36009101", "B36009102", "B36009103", "B36011101", "B36011102",
  "B36011103", "C12010403", "C13009403", "C13010403", "C14009403",
  // B33 prédios 005/007, pisos 2 e 4, cadastrados na região "PISO 1 - B" (vazios)
  "B33005201", "B33005202", "B33005203", "B33005401", "B33005402", "B33005403", "B33007201", "B33007202", "B33007203", "B33007401",
  "B33007402", "B33007403"
]);
function enderecoNaoExisteConfirmado(e) {
  if (ENDERECOS_A_INATIVAR_WMS.has(e)) return "Validado em 22/10: não existe (sem saldo), a inativar no WMS";
  const b = e[0], r = Number(e.slice(1, 3)), pr = Number(e.slice(3, 6)), p = Number(e[6]);
  if (b === "A" && r >= 35 && r <= 46 && p >= 2 && pr > 6) return "Bloco A, ruas 35–46: só vai até o prédio 006 (pisos 2–4)";
  if (b === "A" && r === 46 && p === 1 && pr % 2 === 1) return "A46 piso 1: o lado ímpar não existe";
  return null;
}

async function processarCadastroEnderecos(files, options) {
  const onProgress = (options && options.onProgress) || function(){};
  onProgress("Lendo cadastro de endereços do WMS...");
  const texto = await files.arquivoCadastro.text();
  const linhas = texto.split(/\r?\n/);
  const sem = function(s) { return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim(); };
  const cab = linhas[0].replace(/^﻿/, "").split("\t").map(sem);
  const col = function(n) { return cab.indexOf(sem(n)); };
  const I = { local: col("Local"), bloco: col("Bloco"), rua: col("Rua"), predio: col("Prédio"), andar: col("Andar"), apto: col("Apartamento"),
              lado: col("Lado"), tipo: col("Tipo"), ativo: col("Ativo"), setor: col("Setor"), regiao: col("Região"), estoque: col("Estoque"), skus: col("Qtde. Picking Definido") };
  const faltando = Object.keys(I).filter(function(k) { return I[k] < 0 && k !== "skus" && k !== "estoque" && k !== "lado"; });
  if (faltando.length) { onProgress("✗ O arquivo não parece ser a exportação da tela Armazém (faltam colunas: " + faltando.join(", ") + ")."); return; }

  const registros = [];
  for (let i = 1; i < linhas.length; i++) {
    if (!linhas[i]) continue;
    const c = linhas[i].split("\t");
    if (sem(c[I.tipo]).indexOf("picking") < 0) continue;
    const s = sem(c[I.setor]);
    if (s !== "calcados" && s !== "confeccao") continue;
    const local = String(c[I.local] || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!/^[A-Z]\d{8}$/.test(local)) continue;
    registros.push({
      local: local,
      bloco: String(c[I.bloco] || local[0]).trim().toUpperCase() || local[0],
      rua: Number(c[I.rua]) || Number(local.slice(1, 3)),
      predio: Number(c[I.predio]) || Number(local.slice(3, 6)),
      andar: Number(c[I.andar]) || Number(local[6]),
      apto: Number(c[I.apto]) || Number(local.slice(7, 9)),
      lado: I.lado >= 0 ? (sem(c[I.lado]).charAt(0) === "i" ? "ÍMPAR" : "PAR") : null,
      setor: s === "calcados" ? "CALÇADOS" : "CONFECÇÃO",
      regiao: normalizarEncoding(String(c[I.regiao] || "")).toUpperCase().replace(/\s+/g, " ").trim(),
      ativo: String(c[I.ativo] || "").trim().toUpperCase() === "S",
      estoque: I.estoque >= 0 ? String(c[I.estoque]).trim() === "1" : null,
      skus: I.skus >= 0 ? (Number(c[I.skus]) || 0) : null,
    });
  }
  if (!registros.length) { onProgress("✗ Nenhum endereço de picking de Calçados/Confecção encontrado no arquivo."); return; }

  await uploadArquivoOriginal("estoque/Cadastro_Enderecos_WMS.tsv", files.arquivoCadastro);
  onProgress("Limpando o cadastro anterior...");
  // limpa bloco a bloco (cada delete fica pequeno)
  const blocos = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
  for (const b of blocos) {
    const r = await supabaseClient.from("wms_enderecos").delete().eq("bloco", b);
    falharSeErro(r, "Erro ao limpar o cadastro de endereços (bloco " + b + ")");
  }
  const lotes = [];
  for (let i = 0; i < registros.length; i += 1000) lotes.push(registros.slice(i, i + 1000));
  for (let p = 0; p < lotes.length; p += 4) {
    const res = await Promise.all(lotes.slice(p, p + 4).map(function(l) { return supabaseClient.from("wms_enderecos").insert(l); }));
    res.forEach(function(r, k) { falharSeErro(r, "Erro ao gravar o cadastro de endereços (lote " + (p + k + 1) + ")"); });
    onProgress("Gravando cadastro: " + Math.min(registros.length, (p + 4) * 1000).toLocaleString("pt-BR") + " de " + registros.length.toLocaleString("pt-BR") + "...");
  }
  const calc = registros.filter(function(r) { return r.ativo && r.setor === "CALÇADOS"; }).length;
  const vest = registros.filter(function(r) { return r.ativo && r.setor === "CONFECÇÃO"; }).length;
  await registrarLog("estoque", "Cadastro_Enderecos_WMS", registros.length);
  onProgress("✓ Cadastro atualizado! " + calc.toLocaleString("pt-BR") + " endereços ativos de calçados e " + vest.toLocaleString("pt-BR") + " de vestuário.");
}

// -------------------------------------------------------------------------
async function processarEstoqueOperacao(files, options) {
  const onProgress = (options && options.onProgress) || function(){};
  // Picking: do Estoque WMS, filtro Tipo do Local = PICKING (24/11; antes era o arquivo Estoque_Picking à parte)
  onProgress("Lendo Estoque WMS (Picking)...");
  const linhas = ((await lerEstoqueWMS(files.arquivoWMS)) || []).filter(function(r) {
    return normalizarEncoding(r["Tipo do Local"] || "").toUpperCase().includes("PICKING");
  });
  if (!linhas.length) { onProgress("✗ Nenhuma linha de PICKING no Estoque WMS — confira o arquivo."); return; }
  // cópia para o botão "Exportar Arquivo": só as linhas de picking e as colunas usadas (o arquivo inteiro passa de 200 MB)
  {
    const partes = [COLUNAS_ESTOQUE_WMS.join("\t") + "\n"];
    for (let i = 0; i < linhas.length; i += 20000) {
      partes.push(linhas.slice(i, i + 20000).map(function(r) { return COLUNAS_ESTOQUE_WMS.map(function(c) { return r[c] == null ? "" : String(r[c]); }).join("\t"); }).join("\n") + "\n");
    }
    await uploadArquivoOriginal("estoque/Estoque_Picking.tsv", new Blob(partes, { type: "text/plain" }));
  }

  // Além do total por região (tabela), guarda o saldo por prédio com a região de cada
  // endereço — é o que a planta 3D usa, então ela fecha exatamente com a tabela (mesmo
  // arquivo, mesmas regiões). Se o arquivo não tiver a coluna "Local", o mapa fica vazio
  // e a planta usa o Estoque WMS do Balanço.
  const saldoPorPiso = {};
  const mapaPred = new Map(), regioes = [], idxRegiao = {}, foraDoMapa = {};
  const porEndereco = {};   // calçados (A/B/C): saldo por endereço, para o relatório "Endereços com disponibilidade"
  linhas.forEach(function(r) {
    const tipo = normalizarEncoding(r["Tipo do Local"] || "");
    if (!tipo.toUpperCase().includes("PICKING")) return;
    const regiao = normalizarEncoding(r["Região"] || "").toUpperCase().trim();
    if (!regiao.startsWith("PISO")) return;
    const qtd = Number(r["Estoque (UN)"]) || 0;
    saldoPorPiso[regiao] = (saldoPorPiso[regiao] || 0) + qtd;
    const local = String(r["Local"] || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!/^[ABCEFG]\d{8}$/.test(local)) { if (r["Local"] !== undefined && r["Local"] !== "") foraDoMapa[regiao] = (foraDoMapa[regiao] || 0) + qtd; return; }
    if (!(regiao in idxRegiao)) { idxRegiao[regiao] = regioes.length; regioes.push(regiao); }
    const chave = local.slice(0, 7) + "|" + idxRegiao[regiao];          // bloco+rua+prédio+piso | região
    mapaPred.set(chave, (mapaPred.get(chave) || 0) + qtd);
    if ("ABC".indexOf(local[0]) >= 0) porEndereco[local] = (porEndereco[local] || 0) + qtd;
  });
  // compacto: { "A450031": [saldo do apto 01, 02, 03, ...] } (bloco+rua+prédio+piso -> saldos por nível)
  const saldoEnderecos = {};
  Object.keys(porEndereco).forEach(function(e) {
    const k = e.slice(0, 7), n = Number(e.slice(7, 9));
    if (!(n >= 1 && n <= 99)) return;
    const arr = saldoEnderecos[k] || (saldoEnderecos[k] = []);
    while (arr.length < n) arr.push(0);
    arr[n - 1] += porEndereco[e];
  });
  const mapa = mapaPred.size ? {
    regioes: regioes,
    // [bloco, rua, prédio, piso, saldo, índice da região]
    linhas: Array.from(mapaPred.entries()).map(function(e) {
      const l = e[0].split("|")[0];
      return [l[0], +l.slice(1, 3), +l.slice(3, 6), +l[6], e[1], +e[0].split("|")[1]];
    }),
    fora: foraDoMapa,
  } : null;

  const registros = Object.keys(CAPACIDADES).map(function(pb) {
    const saldo = saldoPorPiso[pb] || 0;
    const cap   = CAPACIDADES[pb];
    return { piso_bloco: pb, saldo: saldo, capacidade: cap, pct_ocupacao: cap > 0 ? (saldo / cap) * 100 : 0 };
  });

  onProgress("Gravando " + registros.length + " pisos/blocos...");
  const resultadoDeleteEstoque = await supabaseClient.from("estoque_picking").delete().neq("id", 0);
  falharSeErro(resultadoDeleteEstoque, "Erro ao limpar estoque_picking");
  const resultado = await supabaseClient.from("estoque_picking").insert(registros);
  falharSeErro(resultado, "Erro ao gravar estoque_picking");

  const payloadEstoque = gerarPayloadEstoque(registros, mapa);
  payloadEstoque.saldo_enderecos = mapa ? saldoEnderecos : null;   // lido por exportarEnderecosComEspaco (index.html)
  await salvarSnapshot("estoque", "auto", payloadEstoque);
  await registrarLog("estoque", "Estoque_Picking", registros.length);
  onProgress("✓ Estoque atualizado! " + registros.length + " pisos/blocos gravados." +
    (mapa ? "" : " (O arquivo não tem a coluna \"Local\": a planta 3D usa o Estoque WMS do último Balanço.)"));
}

function gerarPayloadEstoque(registros, mapa) {
  const totalSaldo = registros.reduce(function(s,r){ return s + r.saldo; }, 0);
  const totalCap   = registros.reduce(function(s,r){ return s + r.capacidade; }, 0);
  return {
    gerado_em: new Date().toISOString(),
    pisos: registros,
    total: { saldo: totalSaldo, capacidade: totalCap, pct_ocupacao: totalCap > 0 ? (totalSaldo / totalCap) * 100 : 0 },
    mapa: mapa || null,   // saldo por prédio e região, para a planta 3D (planta3d.js)
  };
}

// -------------------------------------------------------------------------
// BALANÇO (GESTÃO) — Estoque_completo_WMS.tsv + Estoque_SAP.xlsx
// Lê WMS como TSV (mais leve que XLSX) e filtra só PICKING e PULMÃO BLOCADO
// -------------------------------------------------------------------------
async function processarBalanco(files, options) {
  const onProgress = (options && options.onProgress) || function(){};
  onProgress("Carregando bases auxiliares do Supabase...");

  await uploadArquivoOriginal("balanco/Estoque_completo_WMS.tsv", files.arquivoWMS);
  await uploadArquivoOriginal("balanco/Estoque_SAP.xlsx", files.arquivoSAP);

  // --- dim_custo: sku → custo unitário ---
  const custoMap = new Map();
  var off = 0;
  while (true) {
    const { data } = await supabaseClient.from("dim_custo").select("sku,custo_unitario").range(off, off+999);
    if (!data || data.length === 0) break;
    data.forEach(function(c) { custoMap.set(String(c.sku).trim(), Number(c.custo_unitario) || 0); });
    if (data.length < 1000) break;
    off += 1000;
  }
  onProgress("Custo: " + custoMap.size + " itens carregados.");

  // ==================== WMS (TSV, XLSX ou XLSB) ====================
  // Aceita os três formatos — decide pela extensão do arquivo. XLSX/XLSB são
  // binários (zip / BIFF12); lidos como texto puro (.text()) via
  // parseTSVSelecionado viram lixo (nenhuma linha bate "PICKING"/"PULM"), o
  // balanço processa "com sucesso" e sai tudo zerado do lado WMS sem erro
  // nenhum — foi exatamente o que aconteceu duas vezes: primeiro com um
  // Estoque_WMS.xlsx (campo só esperava .tsv), depois com um .xlsb (esse
  // fix só cobria .xlsx/.xls ainda). parseXLSX (SheetJS) já lê .xlsb com o
  // mesmo método do .xlsx — ver comentário em processarForecastMensal.
  const nomeArquivoWMS = (files.arquivoWMS && files.arquivoWMS.name || "").toLowerCase();
  const wmsEhBinario = /\.(xlsx|xls|xlsb)$/.test(nomeArquivoWMS);
  const wmsEhXLSXGrande = /\.(xlsx|xls)$/.test(nomeArquivoWMS) &&
    files.arquivoWMS && files.arquivoWMS.size > 25 * 1024 * 1024;
  if (wmsEhXLSXGrande) {
    // .xlsx é XML (texto) — um arquivo WMS de centenas de milhares de
    // linhas nesse formato fica grande demais pro navegador processar em
    // tempo razoável (trava a aba, sem erro nenhum pra avisar). .xlsb é
    // binário, bem mais compacto pro mesmo dado — mesma leitura, muito mais
    // rápida. Aviso ANTES de tentar o parse, já que se travar não sobra
    // chance de avisar depois.
    onProgress("⚠ Arquivo .xlsx de " + (files.arquivoWMS.size / 1024 / 1024).toFixed(0) +
      "MB — pode travar o navegador. Se travar, exporte como .xlsb (mesmos dados, bem mais leve) e tente de novo.");
  }
  onProgress("Lendo Estoque WMS (" + (wmsEhBinario ? "XLSX/XLSB" : "TSV") + ")...");
  // Mesmo leitor do Inbound e do Estoque: no abastecimento por pasta o arquivo é lido uma vez só.
  const linhasWMS = await lerEstoqueWMS(files.arquivoWMS);
  if (!linhasWMS || linhasWMS.length === 0) { onProgress("✗ Arquivo WMS vazio."); return; }
  onProgress("WMS: " + linhasWMS.length + " linhas lidas. Agregando...");

  // Filtra só PICKING/PULMÃO com saldo, e agrega por prefixo do
  // Local+barra+código+tipo_local no próprio navegador — assim o banco
  // recebe bem menos linhas que os 400 mil+ linhas cruas do arquivo (isso é
  // o que ajuda a evitar timeout na RPC).
  //
  // CORREÇÃO (11/09): a chave de agregação era só barra+código+tipo_local,
  // SEM o Local — ou seja, o mesmo SKU parado em endereços de PREFIXOS
  // DIFERENTES (ex: uma unidade numa PULMÃO comum e outra numa T07/Avaria)
  // caía na MESMA linha agregada, que só guarda UM Local (o primeiro
  // visto). A classificação inteira daquela linha (que decide se vira
  // Avaria, Vendável, etc.) seguia o Local guardado — o resto silenciosamente
  // "virava" a mesma classificação, mesmo vindo de um endereço diferente.
  // Testado contra um arquivo real do usuário: 36.786 das 65.326 linhas
  // agregadas (mais da metade) misturavam mais de um prefixo de Local, e
  // isso bastava pra fazer o total de "Avaria (Incineração)" divergir do
  // que a soma pura dos endereços T07/T02/T08 do arquivo dava. Como a
  // classificação só depende dos 3 primeiros caracteres do Local (nunca do
  // endereço completo), usar só esse prefixo na chave já resolve — sem
  // voltar a gerar uma linha por endereço completo (que quase triplicaria
  // o volume enviado pro banco à toa).
  //
  // Qualquer linha cujo "Tipo do Local" não contenha PICKING nem PULM é
  // descartada aqui, ANTES de qualquer classificação por prefixo de
  // endereço (GABARITO_PREFIX/classificarEnderecoWMS) — mesmo que o Local
  // seja um prefixo conhecido (ex: T07, sempre "Avaria (Incineração)"), se
  // o Tipo do Local não bater literalmente com PICKING/PULMÃO no arquivo,
  // o item nunca entra no balanço. Diferente de cair em "Outros" (que a
  // tela "Endereços Não Conformes" pega), isso é descarte silencioso —
  // some sem deixar rastro em nenhuma tabela. Por isso soma-se abaixo o
  // total bruto do arquivo (por tipo_local) pra comparar com o que
  // efetivamente entrou, e expor a diferença em vez de escondê-la.
  const brutoPorTipo = new Map();
  const agregadoWMS = new Map();
  // Detalhe por ENDEREÇO COMPLETO (não por prefixo) — é o que alimenta as
  // exportações por endereço (disponibilidade, saldo a mais no WMS). Com a
  // chave por prefixo, o saldo de um SKU em vários endereços da mesma rua
  // ficava todo no primeiro endereço visto, e os outros apareciam vazios.
  const detalhePorEndereco = new Map();
  linhasWMS.forEach(function(r) {
    const tipoLoc = String(r["Tipo do Local"] || "").toUpperCase().trim();
    const estoqueBruto = Number(r["Estoque (UN)"]) || 0;
    brutoPorTipo.set(tipoLoc, (brutoPorTipo.get(tipoLoc) || 0) + estoqueBruto);

    const isPicking = tipoLoc.includes("PICKING");
    const isPulmao = tipoLoc.includes("PULM");
    if (!isPicking && !isPulmao) return;

    const estoque = estoqueBruto;
    if (estoque === 0) return;
    // 29/12: K08 volta a contar como "Material em análise" (todos os K contam, cada um no seu status).
    // Exceções por endereço ficam na tabela gabarito_endereco_excecao (K05 = Vendável provisório; P01 = Material em análise).

    const local = String(r["Local"] || "");
    const barra = String(r["Barra"] || "").trim();
    const codProd = String(r["Código do Produto"] || "").trim();
    const prefixoLocal = local.substring(0, 3).toUpperCase();
    const chave = prefixoLocal + "|" + barra + "|" + codProd + "|" + tipoLoc;

    if (!agregadoWMS.has(chave)) {
      agregadoWMS.set(chave, { barra: barra, codigo_produto: codProd, local: local, tipo_local: tipoLoc, estoque_total: 0 });
    }
    agregadoWMS.get(chave).estoque_total += estoque;

    const chaveDet = local.trim().toUpperCase() + "|" + barra + "|" + codProd + "|" + tipoLoc;
    if (!detalhePorEndereco.has(chaveDet)) {
      detalhePorEndereco.set(chaveDet, { barra: barra, codigo_produto: codProd, local: local.trim(), tipo_local: tipoLoc, estoque_total: 0 });
    }
    detalhePorEndereco.get(chaveDet).estoque_total += estoque;
  });

  const registrosStaging = Array.from(agregadoWMS.values());

  // Guarda contra o mesmo silêncio que já mordeu uma vez: um arquivo lido
  // com sucesso (linhasWMS.length > 0) mas que não gera NENHUMA linha
  // PICKING/PULMÃO válida (formato errado, delimitador errado, arquivo do
  // tipo errado no campo) passava batido — o balanço processava "com
  // sucesso" e saía tudo zerado do lado WMS, sem aviso nenhum. Aborta aqui,
  // antes de limpar/gravar staging ou balanco_wms_detalhado.
  if (registrosStaging.length === 0) {
    onProgress("✗ Nenhuma linha PICKING/PULMÃO válida encontrada no arquivo WMS — confira se o arquivo e o formato (.tsv/.xlsx) estão corretos.");
    return;
  }

  // Diagnóstico: quanto do arquivo bruto ficou de fora por não ser
  // PICKING/PULMÃO, detalhado por Tipo do Local — pra não descobrir isso só
  // quando alguém bate um total manualmente contra o report, semanas depois.
  const totalBrutoWMS = Array.from(brutoPorTipo.values()).reduce(function(s, v) { return s + v; }, 0);
  const totalConsideradoWMS = registrosStaging.reduce(function(s, r) { return s + r.estoque_total; }, 0);
  const excluidosPorTipo = Array.from(brutoPorTipo.entries())
    .filter(function(e) { return !e[0].includes("PICKING") && !e[0].includes("PULM") && e[1] !== 0; })
    .map(function(e) { return { tipo_local: e[0] || "(vazio)", qtde: e[1] }; })
    .sort(function(a, b) { return b.qtde - a.qtde; });
  if (excluidosPorTipo.length > 0) {
    const totalExcluido = excluidosPorTipo.reduce(function(s, e) { return s + e.qtde; }, 0);
    onProgress("⚠ " + totalExcluido.toLocaleString('pt-BR') + " itens do WMS ficaram de fora do balanço (Tipo do Local fora de PICKING/PULMÃO): " +
      excluidosPorTipo.slice(0, 5).map(function(e) { return e.tipo_local + " (" + e.qtde.toLocaleString('pt-BR') + ")"; }).join(", "));
  }
  onProgress("WMS: " + registrosStaging.length + " combinações agregadas. Enviando para staging...");

  // Guarda o detalhe completo (por SKU/local) pra exportação — a tabela
  // balanco_wms só fica com o resumo por classificação, isso aqui é a base cheia.
  const registrosDetalhe = Array.from(detalhePorEndereco.values());
  // 18/12/2026: o detalhe (~290 mil linhas, 54 MB no banco + sobra a cada
  // regravação) vai como ARQUIVO gzip no Storage (~3 MB), e a planta 3D ganha
  // uma tabela já agregada (~8 mil linhas). A tabela balanco_wms_detalhado fica
  // vazia; só volta a ser usada se o upload do arquivo falhar (fallback abaixo).
  const detArquivoOk = await gravarDetalheWmsArquivo(registrosDetalhe, onProgress);
  if (detArquivoOk) {
    await gravarOcupacaoMapa(registrosDetalhe, onProgress);
    const resLimpaDet = await supabaseClient.from("balanco_wms_detalhado").delete().neq("id", 0);
    falharSeErro(resLimpaDet, "Erro ao limpar balanco_wms_detalhado");
  } else {
  onProgress("⚠ Detalhe por endereço não subiu como arquivo — gravando na tabela (modo antigo).");
  const resultadoDeleteWmsDet = await supabaseClient.from("balanco_wms_detalhado").delete().neq("id", 0);
  falharSeErro(resultadoDeleteWmsDet, "Erro ao limpar balanco_wms_detalhado");
  // Mais linhas que antes (uma por endereço) — grava 4 lotes por vez.
  const lotesDet = [];
  for (let iDet = 0; iDet < registrosDetalhe.length; iDet += 1000) lotesDet.push(iDet);
  for (let p = 0; p < lotesDet.length; p += 4) {
    const grupo = lotesDet.slice(p, p + 4);
    const resultados = await Promise.all(grupo.map(function(iDet) {
      return supabaseClient.from("balanco_wms_detalhado").insert(registrosDetalhe.slice(iDet, iDet + 1000));
    }));
    resultados.forEach(function(res, k) { falharSeErro(res, "Erro ao gravar balanco_wms_detalhado (lote " + grupo[k] + ")"); });
    onProgress("Detalhe por endereço: " + Math.min(registrosDetalhe.length, (p + 4) * 1000).toLocaleString('pt-BR') +
      " de " + registrosDetalhe.length.toLocaleString('pt-BR') + " linhas gravadas...");
  }
  await gravarOcupacaoMapa(registrosDetalhe, onProgress);
  }

  const { error: errLimpeza } = await supabaseClient.rpc("limpar_stg_estoque_wms_agg");
  if (errLimpeza) {
    console.error("Erro ao limpar staging WMS:", errLimpeza);
    onProgress("✗ Erro ao limpar staging: " + errLimpeza.message);
    return;
  }

  const LOTE_STAGING = 2000;
  for (let i = 0; i < registrosStaging.length; i += LOTE_STAGING) {
    const lote = registrosStaging.slice(i, i + LOTE_STAGING);
    const { error: errStaging } = await supabaseClient.from("stg_estoque_wms_agg").insert(lote);
    if (errStaging) {
      console.error("Erro ao subir staging WMS:", errStaging);
      onProgress("✗ Erro ao enviar dados do WMS: " + errStaging.message);
      return;
    }
    onProgress("Staging: " + Math.min(i + LOTE_STAGING, registrosStaging.length) + " de " + registrosStaging.length + " combinações enviadas...");
  }

  onProgress("Calculando balanço no banco...");
  var errCalculo = null;
  for (var tentativaCalculo = 1; tentativaCalculo <= 3; tentativaCalculo++) {
    var resultadoRpc = await supabaseClient.rpc("calcular_balanco_wms_final");
    errCalculo = resultadoRpc.error;
    if (!errCalculo) break;
    console.error("Erro ao calcular balanço WMS (tentativa " + tentativaCalculo + "):", errCalculo);
    if (tentativaCalculo < 3) {
      onProgress("⚠ Timeout no cálculo (tentativa " + tentativaCalculo + "). Tentando novamente em 2s...");
      await new Promise(function(resolve){ setTimeout(resolve, 2000); });
    }
  }
  if (errCalculo) {
    onProgress("✗ Erro ao calcular balanço após 3 tentativas: " + errCalculo.message);
    return;
  }

  const { data: resultadoWMS, error: errLeitura } = await supabaseClient
    .from("balanco_wms_resultado")
    .select("classificacao, qtde, valor");
  if (errLeitura) {
    console.error("Erro ao ler resultado do balanço WMS:", errLeitura);
    onProgress("✗ Erro ao ler resultado: " + errLeitura.message);
    return;
  }

  // Limpa a staging já usada, para não acumular dados entre execuções
  const { error: errLimpezaFinal } = await supabaseClient.rpc("limpar_stg_estoque_wms_agg");
  if (errLimpezaFinal) {
    console.error("Aviso: staging não foi limpa ao final:", errLimpezaFinal);
  }

  var wmsPorClass = {};
  resultadoWMS.forEach(function(r) {
    wmsPorClass[r.classificacao] = { qtde: Number(r.qtde), valor: Number(r.valor) };
  });

  // ---- Ajuste: pendente de integração da Reversa ----
  // NFs de reversa com status IMPORTADA ou EM CARGA/OR já estão lançadas no BIN
  // 009-24 do SAP, mas ainda não foram armazenadas num endereço físico do WMS —
  // então não aparecem no arquivo de estoque do WMS. Sem este ajuste o balanço
  // mostra essa defasagem de etapa como se fosse divergência de estoque.
  //
  // O número vem do snapshot mais recente da Reversa, seja ele de hoje ou não:
  // se a Reversa não tiver sido atualizada, vale o último número publicado por
  // ela. A data de origem vai no payload para a tela mostrar de quando é o
  // número — assim um dado defasado fica visível, em vez de silencioso.
  var ajusteReversa = null;
  var resSnapRev = await supabaseClient
    .from("dashboard_snapshots")
    .select("gerado_em, payload")
    .eq("pagina", "reversa")
    .order("gerado_em", { ascending: false })
    .limit(1);

  if (resSnapRev.error) {
    console.error("Erro ao ler snapshot da Reversa para o balanço:", resSnapRev.error);
    onProgress("⚠ Não foi possível ler a Reversa; balanço segue sem o ajuste de integração.");
  } else if (resSnapRev.data && resSnapRev.data.length > 0) {
    var pend = resSnapRev.data[0].payload && resSnapRev.data[0].payload.pendente_integracao;
    if (pend && Number(pend.qtde)) {
      var CLASSE_REVERSA = "Integração de NFs Reversa";
      if (!wmsPorClass[CLASSE_REVERSA]) wmsPorClass[CLASSE_REVERSA] = { qtde: 0, valor: 0 };
      wmsPorClass[CLASSE_REVERSA].qtde  += Number(pend.qtde)  || 0;
      wmsPorClass[CLASSE_REVERSA].valor += Number(pend.valor) || 0;
      ajusteReversa = {
        qtde:  Number(pend.qtde)  || 0,
        valor: Number(pend.valor) || 0,
        origem_gerado_em: resSnapRev.data[0].gerado_em,
      };
      onProgress("✓ Pendente da Reversa somado ao WMS: " + ajusteReversa.qtde.toLocaleString('pt-BR') + " itens.");
    } else {
      onProgress("⚠ Reversa sem 'pendente_integracao' no snapshot — atualize a Reversa para o balanço considerar esse saldo.");
    }
  }

  var totalWMSQtde  = Object.values(wmsPorClass).reduce(function(s,v){ return s + v.qtde; }, 0);
  var totalWMSValor = Object.values(wmsPorClass).reduce(function(s,v){ return s + v.valor; }, 0);

  // Diagnóstico: compara o total agregado no navegador ANTES do cálculo
  // (totalConsideradoWMS, o que realmente foi enviado pra stg_estoque_wms_agg)
  // com o total que voltou de calcular_balanco_wms_final() — descontando o
  // ajuste da Reversa, que é somado depois e não veio do arquivo WMS. Se o
  // filtro de Tipo do Local (isPicking/isPulmao) já não explica uma
  // divergência, isso localiza se a perda está do lado do cálculo em
  // Postgres (que só existe como function no banco — sem acesso a ela por
  // aqui, é só o "mirror" documentado em classificarEnderecoWMS/GABARITO_PREFIX).
  var totalWMSAntesAjuste = totalWMSQtde - (ajusteReversa ? ajusteReversa.qtde : 0);
  var diffCalculoRpc = totalConsideradoWMS - totalWMSAntesAjuste;
  var perdaCalculoRpc = null;
  if (diffCalculoRpc !== 0) {
    perdaCalculoRpc = { agregado_navegador: totalConsideradoWMS, resultado_calculo: totalWMSAntesAjuste, diff: diffCalculoRpc };
    onProgress("⚠ " + Math.abs(diffCalculoRpc).toLocaleString('pt-BR') + " itens de diferença entre o agregado no navegador (" +
      totalConsideradoWMS.toLocaleString('pt-BR') + ") e o resultado do cálculo no banco (" +
      totalWMSAntesAjuste.toLocaleString('pt-BR') + ") — perda dentro de calcular_balanco_wms_final().");
  }

  var wmsRegistros = Object.keys(wmsPorClass).map(function(c) {
    return {
      classificacao: c,
      qtde:  wmsPorClass[c].qtde,
      valor: Math.round(wmsPorClass[c].valor * 100) / 100,
      pct:   totalWMSQtde > 0 ? (wmsPorClass[c].qtde / totalWMSQtde * 100) : 0,
    };
  }).sort(function(a,b){ return b.qtde - a.qtde; });
  onProgress("WMS: " + totalWMSQtde.toLocaleString('pt-BR') + " itens em " + wmsRegistros.length + " classificações.");

  // ==================== SAP (XLSX) ====================
  onProgress("Lendo Estoque SAP...");
  const sapLinhas = await parseXLSX(files.arquivoSAP);
  var kmSap = montarKeyMap(sapLinhas);
  var sapPorBin = {};
  var sapPorBinSku = {}; // detalhe por bin+sku, pra exportação da base completa

  sapLinhas.forEach(function(r) {
    var bin  = String(coluna(r, kmSap, "Posição no depósito") || "").trim();
    var sku  = String(coluna(r, kmSap, "Nº do item") || "").trim();
    var qtde = Number(coluna(r, kmSap, "Quantidade do item")) || 0;
    if (!bin || !sku || qtde === 0) return;

    var custo   = custoMap.get(sku) || 0;
    var classif = CLASS_SAP[bin] || ("BIN " + bin);
    if (!sapPorBin[bin]) sapPorBin[bin] = { classificacao: classif, qtde: 0, valor: 0 };
    sapPorBin[bin].qtde  += qtde;
    sapPorBin[bin].valor += qtde * custo;

    var chaveDet = bin + "|" + sku;
    if (!sapPorBinSku[chaveDet]) sapPorBinSku[chaveDet] = { bin: bin, sku: sku, classificacao: classif, quantidade: 0, custo_unitario: custo };
    sapPorBinSku[chaveDet].quantidade += qtde;
  });

  var totalSAPQtde  = Object.values(sapPorBin).reduce(function(s,v){ return s + v.qtde; }, 0);
  var totalSAPValor = Object.values(sapPorBin).reduce(function(s,v){ return s + v.valor; }, 0);
  var sapRegistros = Object.keys(sapPorBin).map(function(bin) {
    return {
      bin: bin, classificacao: sapPorBin[bin].classificacao,
      qtde: sapPorBin[bin].qtde, valor: Math.round(sapPorBin[bin].valor * 100) / 100,
      pct: totalSAPQtde > 0 ? (sapPorBin[bin].qtde / totalSAPQtde * 100) : 0,
    };
  }).sort(function(a,b){ return b.qtde - a.qtde; });
  onProgress("SAP: " + totalSAPQtde.toLocaleString('pt-BR') + " itens em " + sapRegistros.length + " BINs.");

  // ==================== Gravar no Supabase ====================
  onProgress("Gravando balanço...");
  const resultadoDeleteBWms = await supabaseClient.from("balanco_wms").delete().neq("id", 0);
  falharSeErro(resultadoDeleteBWms, "Erro ao limpar balanco_wms");
  const resultadoDeleteBSap = await supabaseClient.from("balanco_sap").delete().neq("id", 0);
  falharSeErro(resultadoDeleteBSap, "Erro ao limpar balanco_sap");
  for (var i = 0; i < wmsRegistros.length; i += 200) {
    var r1 = await supabaseClient.from("balanco_wms").insert(wmsRegistros.slice(i, i + 200));
    falharSeErro(r1, "Erro ao gravar balanco_wms (lote " + i + ")");
  }
  for (var j = 0; j < sapRegistros.length; j += 200) {
    var r2 = await supabaseClient.from("balanco_sap").insert(sapRegistros.slice(j, j + 200));
    falharSeErro(r2, "Erro ao gravar balanco_sap (lote " + j + ")");
  }

  // Guarda o detalhe completo (por bin+SKU) pra exportação — balanco_sap
  // só fica com o resumo por BIN, isso aqui é a base cheia.
  var sapDetalhado = Object.values(sapPorBinSku);
  var resultadoDeleteSapDet = await supabaseClient.from("balanco_sap_detalhado").delete().neq("id", 0);
  falharSeErro(resultadoDeleteSapDet, "Erro ao limpar balanco_sap_detalhado");
  for (var k = 0; k < sapDetalhado.length; k += 500) {
    var r3 = await supabaseClient.from("balanco_sap_detalhado").insert(sapDetalhado.slice(k, k + 500));
    falharSeErro(r3, "Erro ao gravar balanco_sap_detalhado (lote " + k + ")");
  }

  // ==================== Snapshot ====================
  var payload = gerarPayloadBalanco(wmsRegistros, wmsPorClass, sapRegistros, sapPorBin, totalWMSQtde, totalWMSValor, totalSAPQtde, totalSAPValor, ajusteReversa, excluidosPorTipo, perdaCalculoRpc);
  await salvarSnapshot("balanco", "auto", payload);
  await registrarLog("balanco", "Estoque_WMS.tsv + Estoque_SAP", wmsRegistros.length + sapRegistros.length);
  onProgress("✓ Balanço atualizado! WMS: " + totalWMSQtde.toLocaleString('pt-BR') + " | SAP: " + totalSAPQtde.toLocaleString('pt-BR'));
}

// Gera uma nova versão do balanço com o pendente da Reversa recém-publicado,
// sem precisar reenviar WMS e SAP. A Reversa costuma ser a última base
// carregada (é a mais demorada de extrair), então o balanço gerado antes dela
// ficava com o pendente da Reversa ANTERIOR. Aqui o lado WMS da linha
// "Integração de NFs Reversa" troca o ajuste antigo pelo novo e o resto (WMS,
// SAP, exclusões) é reaproveitado do último snapshot do balanço. Só grava um
// snapshot novo — as tabelas de estoque não são tocadas.
async function recalcularBalancoComReversa(pendente, onProgress) {
  onProgress = onProgress || function(){};
  if (!pendente || !Number(pendente.qtde)) return;
  if (!Number(pendente.valor)) {
    // cálculo local de fallback (sem R$) — não sobrescreve o balanço com valor zerado
    onProgress("⚠ Balanço não recalculado: pendente da Reversa veio sem valor em R$.");
    return;
  }
  const resBal = await supabaseClient.from("dashboard_snapshots")
    .select("payload").eq("pagina", "balanco")
    .order("gerado_em", { ascending: false }).limit(1);
  const antigo = resBal.data && resBal.data[0] && resBal.data[0].payload;
  if (resBal.error || !antigo || !antigo.estoque_wms || !antigo.estoque_sap) {
    onProgress("⚠ Balanço não recalculado com a Reversa nova (sem balanço anterior para reaproveitar).");
    return;
  }
  const resRev = await supabaseClient.from("dashboard_snapshots")
    .select("gerado_em").eq("pagina", "reversa")
    .order("gerado_em", { ascending: false }).limit(1);

  const CLASSE_REVERSA = "Integração de NFs Reversa";
  const wmsPorClass = {};
  antigo.estoque_wms.forEach(function(r) { wmsPorClass[r.classificacao] = { qtde: Number(r.qtde) || 0, valor: Number(r.valor) || 0 }; });
  if (!wmsPorClass[CLASSE_REVERSA]) wmsPorClass[CLASSE_REVERSA] = { qtde: 0, valor: 0 };
  const ajAntigo = antigo.ajuste_reversa || { qtde: 0, valor: 0 };
  const ajusteReversa = {
    qtde: Number(pendente.qtde) || 0,
    valor: Number(pendente.valor) || 0,
    origem_gerado_em: resRev.data && resRev.data[0] ? resRev.data[0].gerado_em : new Date().toISOString(),
  };
  wmsPorClass[CLASSE_REVERSA].qtde  += ajusteReversa.qtde  - (Number(ajAntigo.qtde)  || 0);
  wmsPorClass[CLASSE_REVERSA].valor += ajusteReversa.valor - (Number(ajAntigo.valor) || 0);

  const sapPorBin = {};
  antigo.estoque_sap.forEach(function(r) { sapPorBin[r.bin] = { classificacao: r.classificacao, qtde: Number(r.qtde) || 0, valor: Number(r.valor) || 0 }; });

  const totWMSQ = Object.values(wmsPorClass).reduce(function(s, v){ return s + v.qtde; }, 0);
  const totWMSV = Object.values(wmsPorClass).reduce(function(s, v){ return s + v.valor; }, 0);
  const totSAPQ = Object.values(sapPorBin).reduce(function(s, v){ return s + v.qtde; }, 0);
  const totSAPV = Object.values(sapPorBin).reduce(function(s, v){ return s + v.valor; }, 0);
  const wmsReg = Object.keys(wmsPorClass).map(function(c) {
    return { classificacao: c, qtde: wmsPorClass[c].qtde, valor: Math.round(wmsPorClass[c].valor * 100) / 100,
             pct: totWMSQ > 0 ? (wmsPorClass[c].qtde / totWMSQ * 100) : 0 };
  }).sort(function(a, b){ return b.qtde - a.qtde; });

  const payload = gerarPayloadBalanco(wmsReg, wmsPorClass, antigo.estoque_sap, sapPorBin,
    totWMSQ, totWMSV, totSAPQ, totSAPV, ajusteReversa, antigo.exclusao_tipo_local, antigo.perda_calculo_rpc);
  await salvarSnapshot("balanco", "auto", payload);
  onProgress("✓ Balanço de estoque atualizado com o pendente da Reversa nova: " +
    ajusteReversa.qtde.toLocaleString('pt-BR') + " itens (antes " + (Number(ajAntigo.qtde) || 0).toLocaleString('pt-BR') + ").");
}

function gerarPayloadBalanco(wmsReg, wmsPorClass, sapReg, sapPorBin, totWMSQ, totWMSV, totSAPQ, totSAPV, ajusteReversa, excluidosPorTipo, perdaCalculoRpc) {
  function montarLinha(rotulo, bin, wmsClass, wmsD, sapD) {
    var dQ = wmsD.qtde - sapD.qtde;
    var dV = wmsD.valor - sapD.valor;
    var pct = sapD.qtde > 0 ? (dQ / sapD.qtde * 100) : (wmsD.qtde > 0 ? 100 : 0);
    return {
      classificacao: rotulo, bin: bin, wms_class: wmsClass,
      wms_qtde: wmsD.qtde, wms_valor: Math.round(wmsD.valor * 100) / 100,
      sap_qtde: sapD.qtde, sap_valor: Math.round(sapD.valor * 100) / 100,
      diff_qtde: dQ, diff_valor: Math.round(dV * 100) / 100,
      pct: Math.round(pct * 100) / 100,
    };
  }

  var cruzamento = CROSS_MAP.map(function(m) {
    return montarLinha(
      m.sap, m.bin, m.wms,
      wmsPorClass[m.wms] || { qtde: 0, valor: 0 },
      sapPorBin[m.bin]   || { qtde: 0, valor: 0 }
    );
  });

  // ---- Rede de segurança de reconciliação ----
  // O cruzamento é montado a partir do CROSS_MAP, que é uma lista fixa. Se o
  // gabarito de endereços (no Postgres) passar a produzir uma classificação
  // que não está nessa lista, ou se o SAP trouxer um BIN novo, esse volume
  // simplesmente não entraria no balanço — enquanto continuaria aparecendo nas
  // tabelas de detalhado, fazendo os dois totais divergirem sem nenhum aviso.
  // Como o balanço é justamente a conferência entre os dois estoques, aqui
  // qualquer sobra é anexada como linha própria, garantindo que o Total Geral
  // do balanço SEMPRE feche com o do detalhado dos dois lados.
  var wmsCobertas = {}, sapCobertos = {};
  CROSS_MAP.forEach(function(m) { wmsCobertas[m.wms] = true; sapCobertos[m.bin] = true; });

  // Exceções conhecidas: pares que NÃO devem ser cruzados (confirmado que
  // não são a mesma coisa, ver comentário no CROSS_MAP), então cair aqui é
  // esperado todo dia, não uma sobra que escapou do gabarito — sem isso o
  // console.warn abaixo disparava sempre, mascarando um alerta de verdade
  // no meio de ruído esperado.
  var wmsSemAvisoEsperado = { "DExPARA (Aguardando ação fiscal)": true };
  var sapSemAvisoEsperado = { "009-02": true };

  Object.keys(wmsPorClass).forEach(function(c) {
    if (wmsCobertas[c]) return;
    var d = wmsPorClass[c];
    if (!d.qtde && !d.valor) return;
    // Exceção conhecida: rótulo limpo, sem sufixo — pedido explícito do
    // gestor da operação, a tabela de cruzamento não precisa desse nível de
    // detalhe pra um caso já esperado todo dia. Uma sobra nova e genuína
    // (fora dessa allowlist) continua com o sufixo, pra chamar atenção.
    var rotulo = wmsSemAvisoEsperado[c] ? c : (c + " (sem BIN no SAP)");
    if (!wmsSemAvisoEsperado[c]) console.warn("Balanço: classificação do WMS fora do CROSS_MAP:", c, d);
    cruzamento.push(montarLinha(rotulo, "—", c, d, { qtde: 0, valor: 0 }));
  });

  Object.keys(sapPorBin).forEach(function(bin) {
    if (sapCobertos[bin]) return;
    var d = sapPorBin[bin];
    if (!d.qtde && !d.valor) return;
    var rotulo = sapSemAvisoEsperado[bin] ? d.classificacao : (d.classificacao + " (sem classificação no WMS)");
    if (!sapSemAvisoEsperado[bin]) console.warn("Balanço: BIN do SAP fora do CROSS_MAP:", bin, d);
    cruzamento.push(montarLinha(rotulo, bin, null, { qtde: 0, valor: 0 }, d));
  });

  // Conferência final: os totais do cruzamento têm que bater com os totais
  // gerais. Se não baterem, algo escapou das regras acima — registra no
  // console pra aparecer na atualização de base, em vez de virar um número
  // errado silencioso na tela da diretoria.
  var confWMS = cruzamento.reduce(function(s, r) { return s + r.wms_qtde; }, 0);
  var confSAP = cruzamento.reduce(function(s, r) { return s + r.sap_qtde; }, 0);
  if (confWMS !== totWMSQ || confSAP !== totSAPQ) {
    console.error(
      "Balanço: divergência de reconciliação! " +
      "WMS cruzamento=" + confWMS + " vs total=" + totWMSQ + " | " +
      "SAP cruzamento=" + confSAP + " vs total=" + totSAPQ
    );
  }

  return {
    gerado_em: new Date().toISOString(), cruzamento: cruzamento,
    // Quanto do lado WMS da linha "Integração de NFs Reversa" veio do pendente
    // da Reversa (e de quando é esse número), para a tela poder informar.
    ajuste_reversa: ajusteReversa || null,
    // Itens do arquivo WMS que nunca chegaram a ser classificados — Tipo do
    // Local fora de PICKING/PULMÃO, descartados antes de qualquer regra de
    // endereço (ver comentário em processarBalanco). Diferente de "Outros"
    // (endereço reconhecido mas fora do gabarito, capturado em Abastecimento
    // → Endereços Não Conformes), isso aqui nem chega a virar um endereço —
    // é descarte por tipo de local, então mostra na própria tela do balanço.
    exclusao_tipo_local: excluidosPorTipo && excluidosPorTipo.length ? excluidosPorTipo : null,
    // Diferença entre o total agregado no navegador (o que foi enviado pra
    // stg_estoque_wms_agg) e o total que voltou da function Postgres
    // calcular_balanco_wms_final() — descontado o ajuste da Reversa. Se não
    // for null, a perda acontece dentro do cálculo no banco, não no filtro
    // de Tipo do Local (esse já é medido separadamente acima).
    perda_calculo_rpc: perdaCalculoRpc,
    total_wms: { qtde: totWMSQ, valor: Math.round(totWMSV * 100) / 100 },
    total_sap: { qtde: totSAPQ, valor: Math.round(totSAPV * 100) / 100 },
    estoque_wms: wmsReg, estoque_sap: sapReg,
  };
}

// -------------------------------------------------------------------------
// BASE DE CUSTO (Bases Gerais)
// -------------------------------------------------------------------------
async function processarBaseCusto(file, options) {
  const onProgress = (options && options.onProgress) || function(){};
  onProgress("Lendo Base de Custo...");
  const linhas = await parseXLSX(file);
  // Usa "Préço médio" (não "Custo") — a pedido do usuário, que sempre
  // valoriza o estoque por esse campo. Antes o sistema lia "Custo", que é
  // uma coluna diferente na mesma planilha (Item / Préço médio / Custo) —
  // achado ao investigar uma divergência de valor de ~R$ 89M entre o
  // report e uma extração externa: as QUANTIDADES batiam, só o valor não;
  // recalculando a extração externa com o campo "Custo" o total batia
  // exatamente com o report (confirmando que os dois liam essa coluna),
  // mas quem reflete o valor real usado pela empresa é "Préço médio".
  // coluna()/montarKeyMap() tolera variação de acentuação/maiúsculas no
  // cabeçalho (ex.: "Preço médio" sem acento no É, export diferente).
  // 19/10/2026: a base passa a ser a do FISCAL ("Base_Custo_Att": Nº do item / Código de depósito /
  // Preço médio), mais efetiva que a anterior. Continua aceitando o layout antigo (Item / Préço médio).
  const km = montarKeyMap(linhas);
  const skuDe = function(r){ return String(coluna(r, km, "Nº do item") || coluna(r, km, "Item") || "").trim(); };
  const precoDe = function(r){ return coluna(r, km, "Preço médio") || coluna(r, km, "Préço médio"); };
  const porSku = new Map();
  linhas.forEach(function(r){
    const sku = skuDe(r), preco = Number(precoDe(r));
    if (!sku || !isFinite(preco) || preco <= 0) return;
    porSku.set(sku, preco);   // SKU repetido (outro depósito): fica o último
  });
  if (!porSku.size) throw new Error("Não achei as colunas \"Nº do item\" e \"Preço médio\" na Base de Custo.");
  const registros = Array.from(porSku, function(e){ return { sku: e[0], custo_unitario: e[1] }; });
  onProgress("Gravando " + registros.length + " SKUs de custo...");
  const LOTE = 1000;
  for (let i = 0; i < registros.length; i += LOTE) {
    falharSeErro(await supabaseClient.from("dim_custo").upsert(registros.slice(i, i+LOTE), { onConflict: "sku" }), "Erro ao gravar dim_custo");
    onProgress("Gravando custo: " + Math.min(i + LOTE, registros.length) + " de " + registros.length + "...");
  }
  await registrarLog("custo", file.name, registros.length);
  onProgress("✓ Base de Custo atualizada! " + registros.length + " SKUs. Rode \"Atualizar Balanço\" para os valores refletirem.");
}

// =========================================================
// REVERSA — Controle_NF_Reversa.tsv + Itens_de_NF_de_Entrada.tsv
// =========================================================
async function processarRelatoriosReversa(files, options) {
  const onProgress = (options && options.onProgress) || function(){};
  onProgress("Carregando dim_embalas do Supabase...");

  // --- dim_embalas: barcode → marca, sku → marca ---
var embalasBarraMap = new Map();
  var embalasSkuMap   = new Map();

  // Busca o total real esperado, para detectar carregamento incompleto
  const { count: totalEsperadoEmbalas } = await supabaseClient
    .from("dim_embalas")
    .select("*", { count: "exact", head: true });

  // HISTÓRICO (14/09): primeiro, retry por página em vez de reiniciar tudo
  // do zero a cada falha. Depois, reforçado pra não parar a paginação
  // inteira quando uma página falhasse de vez. Nenhum dos dois mudou o
  // resultado final (ficava sempre perto de 61-63% carregado, mesmo com
  // mais tentativas e lotes menores) — sinal de que não é uma falha
  // aleatória por página: é algo que quebra a conexão de forma consistente
  // depois de um certo tempo/volume e NÃO se recupera dali pra frente numa
  // cadeia sequencial longa (então toda página seguinte também falhava).
  //
  // TENTATIVA DESCARTADA (14/09): paralelizar (6 requisições simultâneas)
  // pra cortar o tempo total de execução. Resultado real: PIOROU — caiu de
  // ~62% pra ~39% carregado. Isso inverte o diagnóstico: não é duração
  // prolongada que quebra essa conexão, é CARGA SIMULTÂNEA — a conexão
  // dessa máquina sofre mais com várias requisições ao mesmo tempo do que
  // com uma fila longa. Voltando pra sequencial (concorrência 1) e
  // adicionando uma pequena pausa fixa entre cada requisição (mesmo as que
  // deram certo), pra não saturar uma conexão que já se mostrou sensível a
  // rajada. Lote menor (2000) mantido — reduz o tamanho de cada
  // transferência individual, o que também ajuda numa conexão fraca.
  // O Supabase devolve no máximo 1000 linhas por consulta (max-rows): lote de 2000 trazia só metade de cada página.
  var LOTE_EMBALAS_2 = 1000;
  var PAUSA_ENTRE_REQUISICOES_MS = 300;
  var PAUSA_APOS_FALHA_MS = 2500;
  // Fallback de segurança: se a contagem exata falhar (não deveria — é só
  // um HEAD leve — mas por garantia), assume um teto generoso em vez de
  // não buscar nada. Páginas além do fim real simplesmente voltam vazias,
  // sem problema.
  var totalConhecido = totalEsperadoEmbalas || 500000;
  var offsets = [];
  for (var offIni = 0; offIni < totalConhecido; offIni += LOTE_EMBALAS_2) offsets.push(offIni);

  // A pedido do usuário: em vez de insistir várias vezes na MESMA página
  // parada (o que trava o progresso ali por até dezenas de segundos antes
  // de seguir), qualquer falha pula pra próxima página na hora — sem
  // reter a fila. As que falharam ficam guardadas numa lista de
  // "pendentes", e só depois de passar por TODAS as páginas uma vez, faz
  // rodadas de repescagem só nas pendentes (com uma pausa maior entre
  // rodadas, dando tempo da conexão se recuperar) — até bastante longe
  // (20 rodadas), já que o usuário prefere esperar mais a ficar
  // incompleto. Isso é mais rápido no caminho feliz (nada trava esperando
  // uma página ruim) e ainda assim persistente no total.
  var MAX_RODADAS_REPESCAGEM = 20;
  var PAUSA_ENTRE_RODADAS_MS = 4000;

  async function buscarPaginaEmbalasUmaVez(off) {
    var resultadoPagina = await supabaseClient.from("dim_embalas").select("codigo_barra,sku,marca").range(off, off + LOTE_EMBALAS_2 - 1);
    if (!resultadoPagina.error) return resultadoPagina.data || [];
    console.error("Erro ao paginar dim_embalas em off=" + off + ":", resultadoPagina.error);
    return null;
  }

  // Passa uma vez pela lista de offsets dada, em sequência, pulando pra
  // próxima na hora que uma falhar. Devolve os offsets que falharam.
  async function passarPorOffsets(listaOffsets, rotulo) {
    var pendentesDaPassada = [];
    var feitas = 0;
    for (var idx = 0; idx < listaOffsets.length; idx++) {
      var off = listaOffsets[idx];
      var data = await buscarPaginaEmbalasUmaVez(off);
      if (data === null) {
        pendentesDaPassada.push(off);
      } else {
        data.forEach(function(e) {
          if (e.codigo_barra) embalasBarraMap.set(String(e.codigo_barra).trim(), e.marca);
          if (e.sku)          embalasSkuMap.set(String(e.sku).trim(), e.marca);
        });
      }
      feitas++;
      onProgress(rotulo + ": " + embalasSkuMap.size + " de " + (totalEsperadoEmbalas || "?") + " SKUs carregados (" + feitas + "/" + listaOffsets.length + " páginas" + (pendentesDaPassada.length ? ", " + pendentesDaPassada.length + " pendente(s)" : "") + ")...");
      if (idx < listaOffsets.length - 1) {
        // Depois de uma falha, espera mais que o normal antes de seguir —
        // "pular pra próxima" não pode virar "martelar a conexão sem
        // pausa", que foi o mesmo problema do paralelo (falhas em rajada
        // se alimentando umas das outras). Só o caminho feliz (sucesso)
        // usa a pausa curta.
        await new Promise(function(resolve){ setTimeout(resolve, data === null ? PAUSA_APOS_FALHA_MS : PAUSA_ENTRE_REQUISICOES_MS); });
      }
    }
    return pendentesDaPassada;
  }

  var pendentes = await passarPorOffsets(offsets, "Embalagem");
  for (var rodada = 1; rodada <= MAX_RODADAS_REPESCAGEM && pendentes.length > 0; rodada++) {
    onProgress("⚠ " + pendentes.length + " página(s) da embalagem pendente(s) — repescagem " + rodada + "/" + MAX_RODADAS_REPESCAGEM + " em " + (PAUSA_ENTRE_RODADAS_MS/1000) + "s...");
    await new Promise(function(resolve){ setTimeout(resolve, PAUSA_ENTRE_RODADAS_MS); });
    pendentes = await passarPorOffsets(pendentes, "Embalagem (repescagem " + rodada + ")");
  }
  var falhouDeVez = pendentes.length > 0;
  if (falhouDeVez) {
    onProgress("✗ " + pendentes.length + " página(s) da embalagem não carregaram mesmo após " + MAX_RODADAS_REPESCAGEM + " rodadas de repescagem — seguindo com o que carregou.");
  }
  if (totalEsperadoEmbalas && embalasSkuMap.size < totalEsperadoEmbalas * 0.99) {
    onProgress("✗ ATENÇÃO: só " + embalasSkuMap.size + " de " + totalEsperadoEmbalas + " SKUs de embalagem foram carregados" + (falhouDeVez ? " (uma página falhou mesmo após retentativas)" : "") + ". Os valores de marca podem estar incompletos.");
    console.error("Carregamento de dim_embalas permaneceu incompleto:", embalasSkuMap.size, "/", totalEsperadoEmbalas);
  } else {
    onProgress("✓ Embalagem carregada completa: " + embalasSkuMap.size + " SKUs.");
  }
  onProgress("Embalas: " + embalasBarraMap.size + " barcodes carregados.");

  // ---- CONTROLE NF REVERSA (1 linha por NF) ----
  onProgress("Lendo Controle NF Reversa...");
  await uploadArquivoOriginal("reversa/Controle_NF_Reversa.tsv", files.arquivoControle);
  var textoControle = await files.arquivoControle.text();
  var linhasControle = parseTSVSelecionado(textoControle, [
    "Nota Fiscal", "Status", "Data de Cadastro"
  ]);

  var STATUS_PEND = { "IMPORTADA": true, "EM CARGA/OR": true };

  // Mapas auxiliares
  var nfStatusMap   = {};   // nf → status
  var nfDataMap     = {};   // nf → data de cadastro (string dd/mm/aaaa ou iso)
  var integ15dias   = {};   // "dd/mm" → {nfs: Set, itens: 0}
  var acumMensal    = {};   // "YYYY-MM" → {nfs: Set, itens: 0}

  // Calcular janela dos últimos 15 dias
  var hoje = new Date();
  var d15  = new Date(hoje); d15.setDate(hoje.getDate() - 14);

  function parseDateBR(str) {
    if (!str) return null;
    str = str.trim();
    // dd/mm/aaaa ou dd/mm/aa
    var m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
    if (m) {
      var y = m[3].length === 2 ? 2000 + parseInt(m[3]) : parseInt(m[3]);
      return new Date(y, parseInt(m[2])-1, parseInt(m[1]));
    }
    // ISO
    var d = new Date(str);
    return isNaN(d) ? null : d;
  }

  function fmtDDMM(d) {
    return String(d.getDate()).padStart(2,'0') + '/' + String(d.getMonth()+1).padStart(2,'0');
  }
  function fmtYYYYMM(d) {
    return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0');
  }

  linhasControle.forEach(function(r) {
    var nf     = (r["Nota Fiscal"] || "").trim();
    var status = (r["Status"] || "").trim().toUpperCase();
    var dataCadStr = r["Data de Cadastro"] || "";
    var dataCad = parseDateBR(dataCadStr);
    if (!nf) return;

    nfStatusMap[nf] = status;
    if (dataCad) nfDataMap[nf] = dataCad;

    // Integração últimos 15 dias — TODAS as NFs (IMPORTADA, EM CARGA/OR, PROCESSADA, CANCELADA)
    if (dataCad && dataCad >= d15 && dataCad <= hoje) {
      var key = fmtDDMM(dataCad);
      if (!integ15dias[key]) integ15dias[key] = { nfs: new Set(), itens: 0 };
      integ15dias[key].nfs.add(nf);
    }

    // Acumulado mensal (todas as NFs)
    if (dataCad) {
      var mes = fmtYYYYMM(dataCad);
      if (!acumMensal[mes]) acumMensal[mes] = { nfs: new Set(), itens: 0 };
      acumMensal[mes].nfs.add(nf);
    }
  });

  // Conjuntos de NFs pendentes por status
  var nfsImportada  = new Set();
  var nfsEmCarga    = new Set();
  Object.keys(nfStatusMap).forEach(function(nf) {
    var s = nfStatusMap[nf];
    if (s === "IMPORTADA")   nfsImportada.add(nf);
    if (s === "EM CARGA/OR") nfsEmCarga.add(nf);
  });
  var nfsPendentes = new Set([...nfsImportada, ...nfsEmCarga]);

  onProgress("Controle: " + nfsPendentes.size + " NFs pendentes. Lendo Itens...");

  // ---- ITENS NF ENTRADA (1 linha por item/SKU) ----
  var textoItens;
  if (files.arquivoItens) {
    textoItens = await files.arquivoItens.text();
  } else {
    onProgress("Usando o Itens_de_NF_de_Entrada abastecido no Inbound...");
    textoItens = await lerArquivoGuardado("inbound/Itens_de_NF_de_Entrada.tsv");
    if (!textoItens) throw new Error("Não achei o Itens_de_NF_de_Entrada do Inbound. Abasteça o Inbound primeiro (ou anexe o arquivo aqui na Reversa).");
  }
  var linhasItens = parseTSVSelecionado(textoItens, [
    "Nota Fiscal", "Status", "Quantidade", "Barra", "Código do Produto"
  ]);

  // KPIs por marca
  var kpiMarca = {};   // marca → {nfs_vinc, itens_vinc, nfs_arm, itens_arm}
  var nfsMarcaMap = {}; // nf → marca (primeira encontrada)

  // Montante pendente por marca (Bloco 3b)
  var montanteMarca = {}; // marca → {itens_vinc, itens_arm}

  // Coleta bruta para enviar à staging (marca calculada no banco, evitando
  // depender do Map de embalas carregado no navegador — mesmo padrão do WMS)
  var registrosParaStaging = [];

  var itensVinc = 0, itensArm = 0;

  // Set de TODAS as NFs do Controle (não só pendentes) para integração
  var todasNfsSet = new Set(Object.keys(nfStatusMap));

  linhasItens.forEach(function(r) {
    var nf      = (r["Nota Fiscal"] || "").trim();
    var status  = (r["Status"] || "").trim().toUpperCase();
    var qtde    = Number(r["Quantidade"]) || 0;
    var barra   = String(r["Barra"] || "").trim();
    var codProd = String(r["Código do Produto"] || "").trim();
    if (qtde === 0) return;

    // Buscar marca via embalas (para todas as NFs de reversa)
    if (todasNfsSet.has(nf)) {
      var marca = embalasBarraMap.get(barra) || embalasSkuMap.get(codProd) || "Outros";
      if (!nfsMarcaMap[nf]) nfsMarcaMap[nf] = marca;

      // Itens no gráfico integração 15 dias e acumulado mensal (TODAS as NFs)
      var dataCad = nfDataMap[nf];
      if (dataCad && dataCad >= d15 && dataCad <= hoje) {
        var key = fmtDDMM(dataCad);
        if (integ15dias[key]) integ15dias[key].itens += qtde;
      }
      if (dataCad) {
        var mes = fmtYYYYMM(dataCad);
        if (acumMensal[mes]) acumMensal[mes].itens += qtde;
      }
    }

    // KPIs e Montante: só NFs pendentes
    if (!nfsPendentes.has(nf)) return;

    // Itens globais (pendentes)
    if (status === "IMPORTADA")   itensVinc += qtde;
    if (status === "EM CARGA/OR") itensArm  += qtde;

    // Montante por marca (pendentes) — cálculo local como fallback
    var marcaPend = embalasBarraMap.get(barra) || embalasSkuMap.get(codProd) || "Outros";
    if (!montanteMarca[marcaPend]) montanteMarca[marcaPend] = { itens_vinc: 0, itens_arm: 0 };
    if (status === "IMPORTADA")   montanteMarca[marcaPend].itens_vinc += qtde;
    if (status === "EM CARGA/OR") montanteMarca[marcaPend].itens_arm  += qtde;

    // Guarda para recalcular via banco (mais confiável)
    registrosParaStaging.push({ barra: barra, codigo_produto: codProd, status: status, qtde: qtde });
  });

  // Recalcula o Montante por marca via banco, para evitar a mesma falha de
  // carregamento incompleto de dim_embalas que já vimos no Balanço de Estoque
  // Total pendente de integração da Reversa (IMPORTADA + EM CARGA/OR).
  // Essas NFs já estão lançadas no BIN 009-24 do SAP, mas ainda não foram
  // armazenadas num endereço físico do WMS — então não aparecem no arquivo de
  // estoque do WMS, e o balanço acusava divergência que não é perda, é só
  // defasagem de etapa. O balanço soma este número no lado WMS da classificação
  // "Integração de NFs Reversa" (ver processarBalanco).
  // Começa com o cálculo local como fallback; o RPC abaixo sobrescreve com o
  // número do banco, que também traz o valor em R$ via dim_custo.
  var pendenteIntegracao = { qtde: itensVinc + itensArm, valor: 0 };

  onProgress("Enviando itens de reversa para staging (" + registrosParaStaging.length + ")...");
  const { error: errLimpezaReversa } = await supabaseClient.rpc("limpar_stg_reversa_itens");
  if (errLimpezaReversa) {
    console.error("Erro ao limpar staging de reversa:", errLimpezaReversa);
  } else {
    var LOTE_REVERSA = 2000;
    var falhouEnvioReversa = false;
    for (var iRev = 0; iRev < registrosParaStaging.length; iRev += LOTE_REVERSA) {
      var loteRev = registrosParaStaging.slice(iRev, iRev + LOTE_REVERSA);
      var resRev = await supabaseClient.from("stg_reversa_itens").insert(loteRev);
      if (resRev.error) {
        console.error("Erro ao enviar staging de reversa:", resRev.error);
        falhouEnvioReversa = true;
        break;
      }
    }

    if (!falhouEnvioReversa) {
      var errCalculoReversa = null;
      for (var tentRev = 1; tentRev <= 3; tentRev++) {
        var resCalcRev = await supabaseClient.rpc("calcular_reversa_montante_final");
        errCalculoReversa = resCalcRev.error;
        if (!errCalculoReversa) break;
        console.error("Erro ao calcular montante de reversa (tentativa " + tentRev + "):", errCalculoReversa);
        if (tentRev < 3) await new Promise(function(resolve){ setTimeout(resolve, 2000); });
      }

      if (!errCalculoReversa) {
        var { data: resultadoMontante, error: errLeituraMontante } = await supabaseClient
          .from("reversa_montante_resultado")
          .select("marca, itens_vinc, itens_arm");
        if (!errLeituraMontante && resultadoMontante) {
          // Sobrescreve o cálculo local (fallback) com o resultado confiável do banco
          montanteMarca = {};
          resultadoMontante.forEach(function(r) {
            montanteMarca[r.marca] = { itens_vinc: Number(r.itens_vinc), itens_arm: Number(r.itens_arm) };
          });
          onProgress("✓ Montante por marca recalculado via banco.");
        } else {
          console.error("Erro ao ler resultado do montante de reversa:", errLeituraMontante);
        }
      }
    }

    // Pendente de integração valorizado — precisa rodar ANTES de limpar a staging,
    // que é de onde a function lê os itens.
    var resPend = await supabaseClient.rpc("calcular_reversa_pendente_integracao");
    if (!resPend.error && resPend.data && resPend.data.length > 0) {
      pendenteIntegracao = {
        qtde:  Number(resPend.data[0].qtde)  || 0,
        valor: Number(resPend.data[0].valor) || 0,
      };
      onProgress("✓ Pendente de integração (vai pro balanço): " + pendenteIntegracao.qtde.toLocaleString('pt-BR') + " itens.");
    } else {
      console.error("Erro ao calcular pendente de integração da reversa:", resPend.error);
      onProgress("⚠ Pendente de integração via banco falhou; usando cálculo local (sem valor em R$).");
    }

    await supabaseClient.rpc("limpar_stg_reversa_itens");
  }

  // KPIs por marca (baseado em nfsMarcaMap)
  nfsImportada.forEach(function(nf) {
    var marca = nfsMarcaMap[nf] || "Outros";
    if (!kpiMarca[marca]) kpiMarca[marca] = {nfs_vinc:0,itens_vinc:0,nfs_arm:0,itens_arm:0};
    kpiMarca[marca].nfs_vinc++;
  });
  nfsEmCarga.forEach(function(nf) {
    var marca = nfsMarcaMap[nf] || "Outros";
    if (!kpiMarca[marca]) kpiMarca[marca] = {nfs_vinc:0,itens_vinc:0,nfs_arm:0,itens_arm:0};
    kpiMarca[marca].nfs_arm++;
  });
  // Itens já contados acima — reatribuir por marca
  Object.keys(montanteMarca).forEach(function(marca) {
    if (!kpiMarca[marca]) kpiMarca[marca] = {nfs_vinc:0,itens_vinc:0,nfs_arm:0,itens_arm:0};
    kpiMarca[marca].itens_vinc = montanteMarca[marca].itens_vinc;
    kpiMarca[marca].itens_arm  = montanteMarca[marca].itens_arm;
  });

  // Integração de NFs por marca (últimos 15 dias) — recalculado agora que
  // nfsMarcaMap está completo (marca só é conhecida após processar os itens)
  var integ15diasPorMarca = {}; // marca → {"dd/mm" → {nfs:Set, itens:0}}
  todasNfsSet.forEach(function(nf) {
    var dataCad = nfDataMap[nf];
    if (!dataCad || dataCad < d15 || dataCad > hoje) return;
    var marca = nfsMarcaMap[nf] || "Outros";
    var key = fmtDDMM(dataCad);
    if (!integ15diasPorMarca[marca]) integ15diasPorMarca[marca] = {};
    if (!integ15diasPorMarca[marca][key]) integ15diasPorMarca[marca][key] = { nfs: new Set(), itens: 0 };
    integ15diasPorMarca[marca][key].nfs.add(nf);
  });
  // Itens por marca/dia: reaproveita a mesma passada de linhasItens já feita acima
  // (a variável "itens" por dia já soma tudo; para manter simples, repetimos o
  // filtro de itens vinculados a NFs dessa marca)
  linhasItens.forEach(function(r) {
    var nf = (r["Nota Fiscal"] || "").trim();
    if (!todasNfsSet.has(nf)) return;
    var dataCad = nfDataMap[nf];
    if (!dataCad || dataCad < d15 || dataCad > hoje) return;
    var qtde = Number(r["Quantidade"]) || 0;
    if (qtde === 0) return;
    var marca = nfsMarcaMap[nf] || "Outros";
    var key = fmtDDMM(dataCad);
    if (integ15diasPorMarca[marca] && integ15diasPorMarca[marca][key]) {
      integ15diasPorMarca[marca][key].itens += qtde;
    }
  });

  // 15/12: o Troca E-comm só abastece a tela de Reversa (ainda sem uso na operação): sem o arquivo a Reversa grava mesmo assim,
  // com os números do Troca zerados, e o Controle de NF Reversa (que alimenta o Balanço) não fica parado esperando o CSV.
  var semTroca = !files.arquivoTroca;
  onProgress(semTroca ? "Itens processados. Sem o arquivo do Troca E-comm (só abastece a tela de Reversa)..." : "Itens processados. Lendo Troca E-comm...");

  // ---- TROCA E-COMM (CSV/TSV) — encoding Latin-1/CP1252 ----
  // O arquivo exportado pelo Troca E-comm usa Latin-1, não UTF-8
    var textoTroca = semTroca ? "" : await new Promise(function(resolve) {
    var r = new FileReader();
    r.onload = function(e){ resolve(e.target.result); };
    r.readAsText(files.arquivoTroca, 'utf-8');
  });
  // Detectar separador (o arquivo usa TAB)
  var primLinha = textoTroca.split('\n')[0];
  var sep = primLinha.includes('\t') ? '\t' : (primLinha.includes(';') ? ';' : ',');

  // Parser CSV real (RFC 4180): respeita campos entre aspas, que podem conter
  // o próprio separador ou quebras de linha (ex: observações/endereços de entrega).
  // Um split ingênuo por linha/separador quebra nesses casos, deslocando colunas.
  function parseCSVCompleto(texto, separador) {
    var linhas = [];
    var linhaAtual = [];
    var campoAtual = "";
    var dentroAspas = false;
    var i = 0;
    while (i < texto.length) {
      var ch = texto[i];
      if (dentroAspas) {
        if (ch === '"') {
          if (texto[i+1] === '"') { campoAtual += '"'; i += 2; continue; }
          dentroAspas = false; i++; continue;
        }
        campoAtual += ch; i++; continue;
      } else {
        if (ch === '"') { dentroAspas = true; i++; continue; }
        if (ch === separador) { linhaAtual.push(campoAtual); campoAtual = ""; i++; continue; }
        if (ch === '\r') { i++; continue; }
        if (ch === '\n') {
          linhaAtual.push(campoAtual);
          linhas.push(linhaAtual);
          linhaAtual = []; campoAtual = ""; i++; continue;
        }
        campoAtual += ch; i++; continue;
      }
    }
    if (campoAtual.length > 0 || linhaAtual.length > 0) {
      linhaAtual.push(campoAtual);
      linhas.push(linhaAtual);
    }
    return linhas;
  }

  // Colunas localizadas pelo NOME no cabeçalho: a plataforma inclui colunas novas no meio
  // (07/12: "ID da reversa" no início e leitura por posição gravou telefone no lugar do estado).
  // A chave ignora acentos e caracteres fora de a-z, para não depender do encoding.
  var linhasTrocaParseadas = parseCSVCompleto(textoTroca, sep);
  function chaveColuna(nome) {
    return String(nome || "").normalize("NFC").toLowerCase().replace(/[^a-z]/g, "");
  }
  var cabecalhoTroca = (linhasTrocaParseadas[0] || []).map(chaveColuna);
  var colTroca = {};
  var colAusentes = [];
  ["Loja", "Reversa", "Data de criação", "Status", "Previsão de entrega", "Estado", "Nota Fiscal de Devolução"].forEach(function(nome) {
    colTroca[nome] = cabecalhoTroca.indexOf(chaveColuna(nome));
    if (colTroca[nome] < 0) colAusentes.push(nome);
  });
  if (colAusentes.length && !semTroca) {
    throw new Error("O CSV do Troca E-comm veio sem a(s) coluna(s): " + colAusentes.join(", ") + ". A Reversa não foi atualizada.");
  }
  var linhasTroca = [];
  for (var ti = 1; ti < linhasTrocaParseadas.length; ti++) {
    var cols = linhasTrocaParseadas[ti];
    if (cols.length < 9) continue;
    linhasTroca.push({
      "Loja":            (cols[colTroca["Loja"]]||"").trim(),
      "Reversa":         (cols[colTroca["Reversa"]]||"").trim(),
      "Data de criacao":  (cols[colTroca["Data de criação"]]||"").trim(),
      "Status":          (cols[colTroca["Status"]]||"").trim(),
      "Previsao":        (cols[colTroca["Previsão de entrega"]]||"").trim(),
      "Estado":          (cols[colTroca["Estado"]]||"").trim(),
      "NF Devolucao":    (cols[colTroca["Nota Fiscal de Devolução"]]||"").trim()
    });
  }
  console.log("Troca E-comm:", linhasTroca.length, "linhas lidas (parser CSV com aspas)");

  // Previsão de entrega (próximos 15 dias) — exceto Cancelado
  var prevEntrega = {}; // "dd/mm" → count
  var prevEntregaPorMarca = {}; // marca → {"dd/mm" → count}
  var hoje15 = new Date(hoje); hoje15.setDate(hoje.getDate() + 14);

  // Mapa estado → {nfs: Set} para mapa do Brasil
  var mapaEstados = {};

  // Reversas pendentes por marca (Bloco 3c)
  var reversasPend = {}; // marca → count

  // Pendente Troca-Ecommerce (Status = "Entrega Realizada")
  var trocaEcommTotal = 0;

  linhasTroca.forEach(function(r) {
    var status = (r["Status"] || "").trim();
    if (status === "Cancelado") return;

    var loja   = (r["Loja"] || "").trim();
    var reversa= (r["Reversa"] || "").trim();
    var estado = (r["Estado"] || "").trim();
    var nfDev  = (r["NF Devolucao"] || "").trim();

    // Marca a partir da Loja (remove " - Marketplace", aspas, etc.)
    var marca = loja.replace(/\s*-\s*Marketplace/i,'').replace(/\s*-\s*Pedidos manuais.*/i,'').replace(/["\']/g,'').trim();
    if (!marca) marca = "Outros";

    // Reversas pendentes de chegada
    if (!reversasPend[marca]) reversasPend[marca] = 0;
    reversasPend[marca]++;

    // Pendente Troca-Ecommerce
    if (status === "Entrega Realizada") {
      trocaEcommTotal++;
      if (!kpiMarca[marca]) kpiMarca[marca] = {nfs_vinc:0,itens_vinc:0,nfs_arm:0,itens_arm:0};
      kpiMarca[marca].troca_ecomm_realizada = (kpiMarca[marca].troca_ecomm_realizada || 0) + 1;
    }

    // Mapa estados (acumulado)
    if (estado) {
      if (!mapaEstados[estado]) mapaEstados[estado] = { count: 0 };
      mapaEstados[estado].count++;
    }

    // Previsão de entrega
    var prevStr = (r["Previsao"] || "").trim();
    var dataCriacao = parseDateBR(r["Data de criacao"]);
    var dataPrevisao;
    if (prevStr) {
      dataPrevisao = parseDateBR(prevStr);
    } else if (dataCriacao) {
      dataPrevisao = new Date(dataCriacao);
      dataPrevisao.setDate(dataPrevisao.getDate() + 7);
    }
    if (dataPrevisao && dataPrevisao >= hoje && dataPrevisao <= hoje15) {
      var key = fmtDDMM(dataPrevisao);
      prevEntrega[key] = (prevEntrega[key] || 0) + 1;
      if (!prevEntregaPorMarca[marca]) prevEntregaPorMarca[marca] = {};
      prevEntregaPorMarca[marca][key] = (prevEntregaPorMarca[marca][key] || 0) + 1;
    }
  });

  // ---- Montar séries de datas para gráficos ----
  // Integração 15 dias: gerar array de 15 dias corridos
  var integSerie = [];
  for (var d = 0; d < 15; d++) {
    var dt = new Date(d15);
    dt.setDate(d15.getDate() + d);
    var key = fmtDDMM(dt);
    var bucket = integ15dias[key] || { nfs: new Set(), itens: 0 };
    integSerie.push({ data: key, nfs: bucket.nfs.size, itens: bucket.itens });
  }

  // Integração 15 dias, por marca — mesma estrutura, uma série por marca conhecida
  var integSeriePorMarca = {};
  Object.keys(integ15diasPorMarca).forEach(function(marca) {
    var serieMarca = [];
    for (var dm = 0; dm < 15; dm++) {
      var dtm = new Date(d15);
      dtm.setDate(d15.getDate() + dm);
      var keym = fmtDDMM(dtm);
      var bucketm = integ15diasPorMarca[marca][keym] || { nfs: new Set(), itens: 0 };
      serieMarca.push({ data: keym, nfs: bucketm.nfs.size, itens: bucketm.itens });
    }
    integSeriePorMarca[marca] = serieMarca;
  });

  // Previsão 15 dias: gerar array de 15 dias futuros
  var prevSerie = [];
  for (var d2 = 0; d2 < 15; d2++) {
    var dt2 = new Date(hoje);
    dt2.setDate(hoje.getDate() + d2);
    var key2 = fmtDDMM(dt2);
    prevSerie.push({ data: key2, reversas: prevEntrega[key2] || 0 });
  }

  // Previsão 15 dias, por marca
  var prevSeriePorMarca = {};
  Object.keys(prevEntregaPorMarca).forEach(function(marca) {
    var serieMarca2 = [];
    for (var dp = 0; dp < 15; dp++) {
      var dtp = new Date(hoje);
      dtp.setDate(hoje.getDate() + dp);
      var keyp = fmtDDMM(dtp);
      serieMarca2.push({ data: keyp, reversas: (prevEntregaPorMarca[marca] && prevEntregaPorMarca[marca][keyp]) || 0 });
    }
    prevSeriePorMarca[marca] = serieMarca2;
  });

  // Acumulado mensal: ordenar por mês
  var acumSerie = Object.keys(acumMensal).sort().map(function(mes) {
    return { mes: mes, nfs: acumMensal[mes].nfs.size, itens: acumMensal[mes].itens };
  });

  // Montante por marca como array ordenado
  var montanteArr = Object.keys(montanteMarca).map(function(m) {
    return {
      marca: m,
      itens_vinc: montanteMarca[m].itens_vinc,
      itens_arm:  montanteMarca[m].itens_arm,
      total: montanteMarca[m].itens_vinc + montanteMarca[m].itens_arm
    };
  }).sort(function(a,b){ return b.total - a.total; });

  // Reversas pendentes como array
  var reversasPendArr = Object.keys(reversasPend).map(function(m) {
    return { marca: m, qtde: reversasPend[m] };
  }).sort(function(a,b){ return b.qtde - a.qtde; });

  // ---- Payload final ----
  var payload = {
    gerado_em: new Date().toISOString(),
    kpis: {
      total: {
        nfs_vinculacao:   nfsImportada.size,
        itens_vinculacao: itensVinc,
        nfs_armazenagem:  nfsEmCarga.size,
        itens_armazenagem: itensArm,
        nfs_total:   nfsPendentes.size,
        itens_total: itensVinc + itensArm,
        troca_ecomm_realizada: trocaEcommTotal,
      },
      por_marca: kpiMarca,
    },
    integracao_15dias: integSerie,
    integracao_15dias_por_marca: integSeriePorMarca,
    previsao_15dias:   prevSerie,
    previsao_15dias_por_marca: prevSeriePorMarca,
    acumulado_mensal:  acumSerie,
    montante_marca:    montanteArr,
    reversas_pendentes: reversasPendArr,
    mapa_estados:      mapaEstados,
    // Consumido pelo Balanço WMS x SAP para somar no lado WMS da classificação
    // "Integração de NFs Reversa". Fica no snapshot (e não numa tabela à parte)
    // porque assim o balanço sempre acha o último número publicado pela Reversa,
    // mesmo que a Reversa não tenha sido atualizada hoje.
    pendente_integracao: pendenteIntegracao,
  };

  await salvarSnapshot("reversa", "auto", payload);
  await registrarLog("reversa", "Controle_NF_Reversa + Itens_NF_Entrada + Troca_Ecomm", nfsPendentes.size);
  try {
    await recalcularBalancoComReversa(pendenteIntegracao, onProgress);
  } catch (e) {
    console.error("Erro ao atualizar o balanço com a Reversa nova:", e);
    onProgress("⚠ Reversa atualizada, mas o balanço não foi recalculado: " + e.message);
  }

  onProgress("✓ Reversa atualizada! " + nfsPendentes.size + " NFs pendentes | " + (itensVinc+itensArm).toLocaleString('pt-BR') + " itens.");
}

// Helper: parseTSV com separador customizável
// Matching robusto: remove acentos para comparar nomes de colunas
function stripAccents(s) {
  return (s||"").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

// Fallback: inferir marca pelo nome/descrição do item quando dim_embalas não retorna marca
function inferirMarcaPorDescricao(descricao) {
  var d = normalizarEncoding(String(descricao || "")).toUpperCase();
  if (/MIZUNO|\bMIZ\b/.test(d))                    return "Mizuno";
  if (/UNDER ARMOUR|\bUA\b|UNDERARMOUR/.test(d))   return "Under Armour";
  if (/OLYMPIKUS|\bOLY\b|\bOLK\b/.test(d))       return "Olympikus";
  if (/OPANKA/.test(d))                              return "Opanka";
  return null;
}

// Marca: dim_embalas (via Barra) é sempre a primeira tentativa. Se não achou
// ali, procura por palavra-chave no título/descrição do produto
// (inferirMarcaPorDescricao). Se mesmo assim não reconhecer nada, cai pra
// Olympikus — instrução direta do gestor da operação, pra nunca deixar um
// item sem marca nenhuma (a marca dominante do mix é a Olympikus).
function marcaComFallbackOlympikus(emb, produtoDescricao) {
  if (emb && emb.marca) return emb.marca;
  return inferirMarcaPorDescricao(produtoDescricao) || "Olympikus";
}

// Segmento pelo código do produto, usado só quando dim_embalas não resolve
// (sem barra correspondente). Formato observado: PREFIXO-COR-TAMANHO, ex.:
// "101182182-014-42" (calçado) ou "P2GEDW01-030-M" (vestuário) — o tamanho
// sempre fica no último segmento separado por hífen. Tamanho de letra
// (PP/P/M/G/GG) = Vestuário; tamanho numérico = Calçados.
var TAMANHOS_VESTUARIO = ["PP", "P", "M", "G", "GG"];
function segmentoPorCodigoProduto(codigoProduto) {
  var partes = String(codigoProduto || "").trim().toUpperCase().split(/[-_\s]+/).filter(Boolean);
  var tamanho = partes.length ? partes[partes.length - 1] : "";
  if (TAMANHOS_VESTUARIO.indexOf(tamanho) !== -1) return "Vestuário";
  if (/^\d+$/.test(tamanho)) return "Calçados";
  return "Calçados"; // fallback conservador quando o código não segue o padrão esperado
}
function parseTSVComSep(texto, sep, colsDesejadas) {
  var linhas = texto.split('\n');
  if (linhas.length === 0) return [];
  var header = linhas[0].split(sep).map(function(h){ return h.trim().replace(/^\ufeff/,''); });
  var idxMap = {};
  colsDesejadas.forEach(function(col) {
    var normCol = stripAccents(col);
    var idx = header.findIndex(function(h){ return stripAccents(h) === normCol; });
    if (idx >= 0) idxMap[col] = idx;
  });
  console.log("parseTSVComSep — colunas encontradas:", Object.keys(idxMap).join(", "), "| não encontradas:", colsDesejadas.filter(function(c){ return !(c in idxMap); }).join(", ") || "nenhuma");
  var resultado = [];
  for (var i = 1; i < linhas.length; i++) {
    var row = linhas[i].split(sep);
    if (row.length < 2) continue;
    var obj = {};
    colsDesejadas.forEach(function(col) {
      var idx = idxMap[col];
      obj[col] = idx !== undefined ? (row[idx] || "").trim() : "";
    });
    resultado.push(obj);
  }
  return resultado;
}
