// Netlify Function — cadastro de Emissões (vendas confirmadas), via Supabase.
// Sem senha: a aba Emissões é de uso livre pra qualquer um no escritório, igual Clientes.
// Ao criar uma emissão, cada produto gera automaticamente um lançamento de entrada no
// Financeiro (fonte 'emissao_app') — assim a dívida com fornecedores de milhas
// (financeiro-fornecedores.js) e o caixa continuam corretos sem precisar da planilha.
//
// Variável de ambiente necessária no painel do Netlify:
//   SUPABASE_SECRET_KEY — mesma usada por clientes-data.js/financeiro-data.js
//
// Tabelas necessárias no Supabase (criar uma vez via SQL Editor — nessa ordem, depois
// de já existirem "clientes" e "fornecedores"):
//
// IMPORTANTE: o nome é "venda_emissoes" (não "emissoes") porque já existe uma tabela
// "emissoes" nesse mesmo projeto Supabase, usada pelo Portal Corporativo
// (empresas-admin.js) — nada a ver com esta aba. Usar "emissoes" aqui colidiria com ela.
//
//   create table venda_emissoes (
//     id uuid primary key default gen_random_uuid(),
//     destino text,
//     data_ida date,
//     data_volta date,
//     tipo_viagem text,
//     observacoes_gerais text,
//     criado_em timestamptz not null default now()
//   );
//   alter table venda_emissoes enable row level security;
//
//   create table venda_emissoes_passageiros (
//     id uuid primary key default gen_random_uuid(),
//     emissao_id uuid not null references venda_emissoes(id) on delete cascade,
//     cliente_id uuid not null references clientes(id),
//     tamanho_mala text,
//     observacoes text,
//     criado_em timestamptz not null default now()
//   );
//   alter table venda_emissoes_passageiros enable row level security;
//
//   create table venda_emissoes_produtos (
//     id uuid primary key default gen_random_uuid(),
//     emissao_id uuid not null references venda_emissoes(id) on delete cascade,
//     tipo text not null check (tipo in ('passagem','hospedagem','seguro','carro','trem','passeio','transfer','chip','mala','assento','consultoria_milhas','visto_americano','venda_milhas','outro')),
//     passageiro_ids jsonb not null default '[]',
//     dados jsonb not null default '{}',
//     fornecedor_id uuid references fornecedores(id),
//     valor_milha numeric(10,5),
//     qtd_milhas numeric(14,0),
//     custo numeric(12,2),
//     valor_venda numeric(12,2) not null,
//     lucro numeric(12,2) not null,
//     forma_pagamento text not null check (forma_pagamento in ('pix','sumup','valepay','faturado')),
//     data_faturamento date,
//     pagamentos jsonb not null default '[]', -- [{forma, valor, data_faturamento}] — detalhe completo
//                                              -- quando o produto é pago em mais de uma forma;
//                                              -- forma_pagamento/data_faturamento acima guardam só a 1ª
//     funcionaria text,
//     origem_lead text,
//     data_venda date not null default current_date,
//     criado_em timestamptz not null default now()
//   );
//   alter table venda_emissoes_produtos enable row level security;
//
//   -- Liga cada lançamento de entrada gerado automaticamente ao produto de origem, e
//   -- libera a nova fonte 'emissao_app' (além de 'planilha_venda' já existente):
//   alter table financeiro_lancamentos add column emissao_produto_id uuid references venda_emissoes_produtos(id) on delete set null;
//   alter table financeiro_lancamentos drop constraint financeiro_lancamentos_fonte_check;
//   alter table financeiro_lancamentos add constraint financeiro_lancamentos_fonte_check
//     check (fonte in ('manual','extrato_texto','extrato_ofx','extrato_csv','extrato_pdf','planilha_venda','emissao_app'));
//
//   -- Se a tabela venda_emissoes_produtos já existia antes destes tipos novos
//   -- (assento, consultoria_milhas, visto_americano, venda_milhas, trem), rodar uma vez
//   -- (inclui "trem", adicionado depois e esquecido aqui até 2026-08-17):
//   alter table venda_emissoes_produtos drop constraint venda_emissoes_produtos_tipo_check;
//   alter table venda_emissoes_produtos add constraint venda_emissoes_produtos_tipo_check
//     check (tipo in ('passagem','hospedagem','seguro','carro','trem','passeio','transfer','mala','assento','consultoria_milhas','visto_americano','venda_milhas','outro'));
//
//   -- Idem, pra liberar "chip" (2026-11-03):
//   alter table venda_emissoes_produtos drop constraint venda_emissoes_produtos_tipo_check;
//   alter table venda_emissoes_produtos add constraint venda_emissoes_produtos_tipo_check
//     check (tipo in ('passagem','hospedagem','seguro','carro','trem','passeio','transfer','chip','mala','assento','consultoria_milhas','visto_americano','venda_milhas','outro'));
//
//   -- Se a tabela já existia antes do campo "pagamentos" (múltiplas formas de pagamento
//   -- por produto), rodar uma vez:
//   alter table venda_emissoes_produtos add column if not exists pagamentos jsonb not null default '[]';
//
//   -- Necessário pra importar o histórico da planilha antiga (importar-planilha-antiga.js):
//   -- essas formas de pagamento só existem em vendas antigas, não aparecem como opção
//   -- nova no formulário de Nova Emissão daqui pra frente.
//   alter table venda_emissoes_produtos drop constraint venda_emissoes_produtos_forma_pagamento_check;
//   alter table venda_emissoes_produtos add constraint venda_emissoes_produtos_forma_pagamento_check
//     check (forma_pagamento in ('pix','sumup','valepay','faturado','pix_valepay','pix_sumup','wise','boleto','mittu','maquina_c6','stone','mercado_pago','dinheiro','infinity','inter_pj','btg','outro_pagamento'));

const https = require("https");
const zlib = require("zlib");
const { validarSessao, tokenDoEvento, registrarAtividade } = require("./_auth");

const SUPABASE_URL = "https://emadqnrylsqjmevxasup.supabase.co";
const CLIENTE_CAMPOS = ["nome", "nascimento", "rg", "cpf", "passaporte", "venc_passaporte", "email", "telefone", "endereco"];

const AÇÕES_QUE_PRECISAM_LOGIN = new Set([
  "criar_emissao", "editar_emissao", "excluir_emissao", "excluir_produto", "criar_fornecedor",
  "diagnosticar_versoes_antigas", "corrigir_origem_lead", "reconciliar_convencao",
  "juntar_fornecedores",
]);

const TIPO_LABEL = {
  passagem:   "Passagem aérea",
  hospedagem: "Hospedagem",
  seguro:     "Seguro viagem",
  carro:      "Aluguel de carro",
  trem:       "Trem",
  passeio:    "Passeio / Ingresso",
  transfer:   "Transfer",
  chip:       "Chip/eSIM internacional",
  mala:       "Adicional de mala",
  assento:             "Assento",
  consultoria_milhas:  "Consultoria de milhas",
  visto_americano:     "Visto americano",
  venda_milhas:        "Venda de milhas",
  outro:               "Outro / Diversos",
};

// Avisos mostrados na tela quando a planilha de backup não confirma a mudança.
const AVISO_PLANILHA_REMOCAO = "O sistema salvou, mas a planilha PASSAGENS EMITIDAS não confirmou a remoção da linha antiga. Confira se ela ficou repetida ou sobrando.";
const AVISO_PLANILHA_ENVIO = "O sistema salvou, mas a planilha PASSAGENS EMITIDAS não confirmou a inclusão da venda. Confira se ela está lá.";

const FORMA_PAG_LABEL = { pix: "Pix", sumup: "Sumup", valepay: "Valepay", faturado: "Faturado" };

exports.handler = async (event) => {
  const secretKey = process.env.SUPABASE_SECRET_KEY;
  if (!secretKey) {
    return { statusCode: 500, body: JSON.stringify({ error: "SUPABASE_SECRET_KEY não configurada no Netlify" }) };
  }

  try {
    if (event.httpMethod === "GET") {
      // O Supabase corta em 1000 linhas por padrão — sem paginar aqui, viagens antigas
      // (criado_em mais distante) somem da lista assim que a tabela passa de 1000 linhas
      // (ex: depois da importação do histórico da planilha antiga).
      const rows = await supabaseRestPaginado(
        "/venda_emissoes?select=*,venda_emissoes_passageiros(*),venda_emissoes_produtos(*)&order=criado_em.desc",
        secretKey
      );
      // A resposta sem compressão já passou do teto de 6MB do Netlify Functions (a function
      // é interrompida e devolve "Function.ResponseSizeTooLarge" — 502 pro navegador, mesmo
      // com os dados certinhos no Supabase) — "venda_emissoes" só tende a crescer, então
      // comprime aqui. JSON repetitivo como este costuma cair bastante (a mesma estrutura de
      // chaves se repete em cada linha), o que deve segurar por bastante tempo — mas o teto
      // ainda existe comprimido, então algum dia listar TUDO de uma vez vai precisar virar
      // paginação/filtro por período de verdade (ver listar_produtos_periodo, que já é assim).
      const corpo = zlib.gzipSync(Buffer.from(JSON.stringify(rows || []), "utf8"));
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" },
        isBase64Encoded: true,
        body: corpo.toString("base64"),
      };
    }

    if (event.httpMethod === "POST") {
      let payload;
      try { payload = JSON.parse(event.body || "{}"); }
      catch { return { statusCode: 400, body: JSON.stringify({ error: "JSON inválido" }) }; }

      const sessao = await validarSessao(tokenDoEvento(event), secretKey);
      if (AÇÕES_QUE_PRECISAM_LOGIN.has(payload.action) && !sessao.valido) {
        return { statusCode: 401, body: JSON.stringify({ error: "Sessão expirada — faça login novamente." }) };
      }

      const resultado = await executarAcao(payload.action, payload.data || {}, secretKey, sessao);
      return { statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(resultado) };
    }

    return { statusCode: 405, body: "Method Not Allowed" };
  } catch (err) {
    console.error("[emissoes-data] erro:", err.message);
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};

async function executarAcao(action, data, secretKey, sessao) {
  const usuarioNome = sessao && sessao.nome;
  switch (action) {
    case "criar_emissao": {
      const resultado = await criarEmissao(data, secretKey);
      await registrarAtividade(secretKey, {
        usuarioNome, acao: "criar", area: "emissao",
        descricao: "Emissão" + ((data.emissao || {}).destino ? " — " + data.emissao.destino : ""),
        registroId: resultado.emissao && resultado.emissao.id,
      });
      return resultado;
    }

    case "excluir_emissao": {
      if (!data.id) throw new Error("id é obrigatório");
      // Remove da planilha de backup AS LINHAS dessa emissão ANTES de apagar do banco —
      // depois de apagada, removerVersaoAntigaDaPlanilha não acha mais os produtos pra
      // montar a chave de busca. Sem isso, toda exclusão deixava a linha pra sempre na
      // planilha (ela nunca soube que a venda tinha sido apagada), inflando o total dela
      // acima do Dashboard com o tempo.
      const removeuDaPlanilha = await removerVersaoAntigaDaPlanilha(data.id, secretKey);
      const produtos = await supabaseRest(
        "/venda_emissoes_produtos?emissao_id=eq." + encodeURIComponent(data.id) + "&select=id",
        "GET", secretKey
      );
      const idsProdutos = (produtos || []).map((p) => p.id);
      if (idsProdutos.length > 0) {
        await supabaseRest(
          "/financeiro_lancamentos?emissao_produto_id=in.(" + idsProdutos.join(",") + ")",
          "DELETE", secretKey
        );
      }
      await supabaseRest("/venda_emissoes?id=eq." + encodeURIComponent(data.id), "DELETE", secretKey);
      await registrarAtividade(secretKey, { usuarioNome, acao: "excluir", area: "emissao", descricao: "Emissão excluída", registroId: data.id });
      return { ok: true, aviso: removeuDaPlanilha ? null : AVISO_PLANILHA_REMOCAO };
    }

    case "editar_emissao": {
      if (!data.id) throw new Error("id é obrigatório");

      // A edição recria a emissão do zero (ver criarEmissao) — sem isso, ela ganharia um
      // criado_em novo e pularia pro topo da lista/Emissões como se tivesse sido cadastrada
      // hoje, mesmo sendo só uma correção de algo antigo. Preserva a data original.
      const [antiga] = await supabaseRest(
        "/venda_emissoes?id=eq." + encodeURIComponent(data.id) + "&select=criado_em",
        "GET", secretKey
      );
      // Segundo envio da mesma edição (duplo clique ou nova tentativa depois de um timeout):
      // a versão antiga já foi trocada, então continuar aqui criaria a venda em dobro.
      if (!antiga) throw new Error("Esta venda já foi alterada ou excluída. Clique em Atualizar na aba Emissões e confira antes de salvar de novo.");

      // Remove da planilha de backup as linhas da versão que vai ser substituída (pelo
      // "excluir_correspondente" do Apps Script — casa por nome+reserva+valor) ANTES de
      // criar a versão corrigida, pra ela não ficar esquecida lá com dado desatualizado
      // (foi o que aconteceu quando corrigimos a data de umas vendas direto no banco e a
      // planilha nunca soube da correção).
      const removeuDaPlanilha = await removerVersaoAntigaDaPlanilha(data.id, secretKey);

      // Cria a versão nova primeiro; só apaga a antiga depois de confirmar sucesso — se a
      // criação falhar no meio do caminho (criarEmissao já reverte o que criou), a emissão
      // antiga continua intacta em vez de a usuária perder os dados. Manda pra planilha
      // normalmente (a linha antiga já foi removida acima, então isso não duplica) —
      // pularSyncCorporativo continua pulando só o Portal Corporativo, que não deve
      // receber um segundo registro numa edição (o da venda original já está lá).
      const resultado = await criarEmissao(data, secretKey, {
        criadoEm: antiga.criado_em,
        pularSyncCorporativo: true,
      });
      await registrarAtividade(secretKey, {
        usuarioNome, acao: "editar", area: "emissao",
        descricao: "Emissão editada" + ((data.emissao || {}).destino ? " — " + data.emissao.destino : ""),
        registroId: data.id,
      });

      // Se a limpeza da versão antiga falhar por qualquer motivo, isso NÃO pode ficar em
      // silêncio — senão a emissão antiga fica esquecida no banco parecendo duplicada
      // (foi exatamente isso que aconteceu antes desta correção). Reporta um aviso em vez
      // de engolir o erro.
      let avisoLimpeza = null;
      try {
        const produtosAntigos = await supabaseRest(
          "/venda_emissoes_produtos?emissao_id=eq." + encodeURIComponent(data.id) + "&select=id",
          "GET", secretKey
        );
        const idsAntigos = (produtosAntigos || []).map((p) => p.id);
        if (idsAntigos.length > 0) {
          await supabaseRest("/financeiro_lancamentos?emissao_produto_id=in.(" + idsAntigos.join(",") + ")", "DELETE", secretKey);
        }
        await supabaseRest("/venda_emissoes?id=eq." + encodeURIComponent(data.id), "DELETE", secretKey);
      } catch (err) {
        console.error("[emissoes-data] editar_emissao: falha ao remover a versão antiga (id " + data.id + "):", err.message);
        avisoLimpeza = "A edição foi salva, mas a versão antiga (id " + data.id + ") não pôde ser removida automaticamente — pode ter ficado duplicada. Vá em Emissões → Por viagem e exclua a versão antiga manualmente.";
      }

      const avisos = [
        avisoLimpeza,
        removeuDaPlanilha ? null : AVISO_PLANILHA_REMOCAO,
        resultado.aviso,
      ].filter(Boolean);
      return { ...resultado, aviso: avisos.join("\n\n") || null };
    }

    case "excluir_produto": {
      if (!data.id) throw new Error("id é obrigatório");
      const [produto] = await supabaseRest(
        "/venda_emissoes_produtos?id=eq." + encodeURIComponent(data.id) + "&select=*",
        "GET", secretKey
      );
      if (!produto) throw new Error("Produto não encontrado");

      // Mesmo motivo do excluir_emissao — sem isso, a linha desse produto ficava pra
      // sempre na planilha de backup mesmo depois de excluído do sistema.
      const removeuDaPlanilha = await removerProdutoDaPlanilha(produto, secretKey);

      await supabaseRest("/financeiro_lancamentos?emissao_produto_id=eq." + encodeURIComponent(data.id), "DELETE", secretKey);
      await supabaseRest("/venda_emissoes_produtos?id=eq." + encodeURIComponent(data.id), "DELETE", secretKey);

      // Se a viagem ficou sem nenhum produto, apaga a viagem (e os passageiros ligados a
      // ela) também, pra não deixar um card vazio boiando na aba Emissões.
      const restantes = await supabaseRest(
        "/venda_emissoes_produtos?emissao_id=eq." + encodeURIComponent(produto.emissao_id) + "&select=id",
        "GET", secretKey
      );
      if (!restantes || restantes.length === 0) {
        await supabaseRest("/venda_emissoes?id=eq." + encodeURIComponent(produto.emissao_id), "DELETE", secretKey);
      }
      await registrarAtividade(secretKey, { usuarioNome, acao: "excluir", area: "emissao", descricao: "Produto excluído da emissão", registroId: data.id });
      return { ok: true, aviso: removeuDaPlanilha ? null : AVISO_PLANILHA_REMOCAO };
    }

    // Correção rápida da origem do lead de UM produto já lançado — sem recriar a emissão
    // inteira (editar_emissao), só esse campo. Criado pra consertar produtos que deveriam
    // estar marcados "Convenção" mas saíram com outra origem (ver aba Convenção). Não
    // atualiza a planilha de backup — esse campo lá é só informativo, não vale o custo de
    // mexer na linha só por isso.
    case "corrigir_origem_lead": {
      if (!data.id || !data.origem_lead) throw new Error("id e origem_lead são obrigatórios");
      await supabaseRest("/venda_emissoes_produtos?id=eq." + encodeURIComponent(data.id), "PATCH", secretKey,
        { origem_lead: data.origem_lead }, { "Prefer": "return=minimal" });
      await registrarAtividade(secretKey, { usuarioNome, acao: "editar", area: "emissao", descricao: "Corrigiu origem do lead para \"" + data.origem_lead + "\"", registroId: data.id });
      return { ok: true };
    }

    // Reclassificação em lote pra Convenção (evento de novembro/2026) — regra dada direto
    // pela usuária: viagem pra Itália/Assis com data dentro da janela do evento é Convenção;
    // chip dentro da mesma janela também (independente do destino, já que às vezes é um
    // produto solto sem destino preenchido); o que não bater, tira a marcação (pra não ficar
    // contando lixo no relatório). Roda tudo de uma vez — sem confirmação por item, a pedido
    // dela (revisar um por um estava dando trabalho demais) — mas devolve o resumo de tudo
    // que mudou pra conferência rápida depois.
    case "reconciliar_convencao": {
      const DE = "2026-11-10", ATE = "2026-11-25";
      const PALAVRAS_ITALIA = /italia|roma|assis|florenc|firenze|venez|venice|europa/i;

      // Paginado — "venda_emissoes" já passou de 1000 linhas (ver supabaseRestPaginado no
      // handler GET), e o corte silencioso do Supabase faria essa reconciliação ignorar
      // tudo que não estivesse nas primeiras 1000.
      const emissoes = await supabaseRestPaginado(
        "/venda_emissoes?select=id,destino,data_ida,data_volta,venda_emissoes_produtos(id,tipo,origem_lead)",
        secretKey
      );

      const marcados = [], desmarcados = [], ambiguos = [];
      for (const e of (emissoes || [])) {
        const destinoBate = PALAVRAS_ITALIA.test(e.destino || "");
        // Sobreposição de intervalo — cobre viagens que atravessam a janela sem a data_ida
        // exata cair dentro dela (ex: embarca dia 10, volta dia 14).
        const fimViagem = e.data_volta || e.data_ida;
        const dataBate = e.data_ida && fimViagem && e.data_ida <= ATE && fimViagem >= DE;
        const semData = !e.data_ida;

        for (const prod of (e.venda_emissoes_produtos || [])) {
          // Sem data de viagem não dá pra aplicar a regra com confiança — não toca no que
          // já está (nem marca nem desmarca), só reporta pra conferência manual.
          if (semData) { ambiguos.push({ id: prod.id, destino: e.destino, tipo: prod.tipo, origem_atual: prod.origem_lead }); continue; }

          const deveSerConvencao = prod.tipo === "chip" ? dataBate : (destinoBate && dataBate);
          const jaEConvencao = prod.origem_lead === "Convenção";

          if (deveSerConvencao && !jaEConvencao) {
            await supabaseRest("/venda_emissoes_produtos?id=eq." + encodeURIComponent(prod.id), "PATCH", secretKey,
              { origem_lead: "Convenção" }, { "Prefer": "return=minimal" });
            marcados.push({ id: prod.id, destino: e.destino, tipo: prod.tipo });
          } else if (!deveSerConvencao && jaEConvencao) {
            await supabaseRest("/venda_emissoes_produtos?id=eq." + encodeURIComponent(prod.id), "PATCH", secretKey,
              { origem_lead: null }, { "Prefer": "return=minimal" });
            desmarcados.push({ id: prod.id, destino: e.destino, tipo: prod.tipo });
          }
        }
      }

      await registrarAtividade(secretKey, {
        usuarioNome, acao: "editar", area: "emissao",
        descricao: `Reconciliação automática da Convenção — marcou ${marcados.length}, desmarcou ${desmarcados.length}`,
      });
      return { marcados, desmarcados, ambiguos };
    }

    // Acha "versões fantasmas" de uma edição — quando editar_emissao cria a versão corrigida
    // mas por algum motivo falha ao apagar a antiga depois (ver aviso em editar_emissao acima),
    // as duas ficam com o MESMO criado_em (a edição propositalmente preserva essa data, pra não
    // pular pro topo da lista). Isso faz o lucro do Dashboard (soma tudo que está no banco)
    // ficar maior que o da planilha de backup (que teve a linha antiga removida corretamente).
    // Só admin, só leitura — não apaga nada, só aponta onde olhar.
    case "diagnosticar_versoes_antigas": {
      if (!sessao.admin) throw new Error("Só a administradora pode ver isso.");
      const rows = await supabaseRest(
        "/venda_emissoes?select=id,destino,data_ida,criado_em,venda_emissoes_produtos(tipo,valor_venda,lucro,data_venda)&order=criado_em.desc",
        "GET", secretKey
      );
      const porCriadoEm = {};
      (rows || []).forEach((e) => (porCriadoEm[e.criado_em] || (porCriadoEm[e.criado_em] = [])).push(e));
      return Object.values(porCriadoEm).filter((lista) => lista.length > 1);
    }

    case "listar_produtos_periodo": {
      if (!data.de || !data.ate) throw new Error("de e ate são obrigatórios");
      // Período de ano inteiro (ex: Dashboard/comparativos) facilmente passa de 1000 linhas,
      // o limite padrão de 1 página do PostgREST — sem paginação, isso cortava os meses mais
      // recentes em silêncio (dados "sumiam" sem erro nenhum). Ver supabaseRestPaginado.
      return supabaseRestPaginado(
        "/venda_emissoes_produtos?select=*,venda_emissoes(destino)" +
          "&data_venda=gte." + encodeURIComponent(data.de) +
          "&data_venda=lte." + encodeURIComponent(data.ate) +
          "&order=data_venda.asc",
        secretKey
      );
    }

    // ===== Fornecedores (mesma tabela do Financeiro, sem exigir a senha do Financeiro
    // pra só escolher/cadastrar um milheiro/site/operadora na hora de registrar uma venda) =====
    case "listar_fornecedores":
      return supabaseRest("/fornecedores?select=*&order=nome.asc", "GET", secretKey);

    case "criar_fornecedor": {
      if (!data.nome) throw new Error("Nome do fornecedor é obrigatório");
      const resultado = await supabaseRest("/fornecedores", "POST", secretKey, { nome: data.nome });
      await registrarAtividade(secretKey, { usuarioNome, acao: "criar", area: "fornecedor", descricao: data.nome, registroId: resultado && resultado[0] && resultado[0].id });
      return resultado;
    }

    // Junta cadastros repetidos do mesmo fornecedor: passa vendas, lançamentos, pagamentos e
    // apelidos pro cadastro que fica. Os repetidos NÃO são apagados, só desativados e marcados
    // com "[juntado" (o seletor da Nova Emissão esconde só esses). Devolve os ids movidos, pra
    // dar pra desfazer. Pode rodar de novo com segurança se parar no meio.
    case "juntar_fornecedores": {
      if (!sessao.admin) throw new Error("Só a administradora pode fazer isso.");
      const manter = data.manter_id;
      const remover = (data.remover_ids || []).filter((id) => id !== manter);
      if (!manter || remover.length === 0) throw new Error("manter_id e remover_ids são obrigatórios");
      const uuid = /^[0-9a-f-]{36}$/i;
      if (![manter, ...remover].every((id) => uuid.test(id))) throw new Error("id inválido");
      const lista = "in.(" + remover.join(",") + ")";

      const achados = await supabaseRest("/fornecedores?id=in.(" + [manter, ...remover].join(",") + ")&select=*", "GET", secretKey);
      if (!achados || achados.length !== remover.length + 1) throw new Error("Algum fornecedor não foi encontrado");
      const oficial = achados.find((f) => f.id === manter);
      const nome = data.nome || oficial.nome;

      const movidos = {};
      for (const tabela of ["venda_emissoes_produtos", "financeiro_lancamentos", "fornecedor_pagamentos", "fornecedor_aliases"]) {
        const rows = await supabaseRest("/" + tabela + "?fornecedor_id=" + lista + "&select=id,fornecedor_id", "PATCH", secretKey, { fornecedor_id: manter });
        movidos[tabela] = (rows || []).map((r) => r.id);
      }

      // Passagens guardam também o fornecedor de cada trecho dentro de "dados".
      const passagens = await supabaseRestPaginado("/venda_emissoes_produtos?tipo=eq.passagem&select=id,dados&order=id.asc", secretKey);
      movidos.dados_trechos = [];
      for (const p of passagens || []) {
        const antes = JSON.stringify(p.dados || {});
        let depois = antes;
        remover.forEach((id) => { depois = depois.split(id).join(manter); });
        if (depois === antes) continue;
        await supabaseRest("/venda_emissoes_produtos?id=eq." + p.id, "PATCH", secretKey, { dados: JSON.parse(depois) });
        movidos.dados_trechos.push(p.id);
      }

      if (nome !== oficial.nome) await supabaseRest("/fornecedores?id=eq." + manter, "PATCH", secretKey, { nome });
      for (const f of achados.filter((x) => x.id !== manter)) {
        await supabaseRest("/fornecedores?id=eq." + f.id, "PATCH", secretKey, {
          ativo: false, observacoes: "[juntado em " + nome + "] " + (f.observacoes || ""),
        });
      }
      await registrarAtividade(secretKey, { usuarioNome, acao: "editar", area: "fornecedor", descricao: "Fornecedores juntados em " + nome, registroId: manter });
      return { ok: true, nome, movidos };
    }

    // Só nome/id (sem CNPJ nem nada sensível) — pra popular o seletor de empresa numa
    // venda marcada como Corporativo, sem exigir a senha do Portal Corporativo
    // (empresas-admin.js) só pra isso.
    case "listar_empresas_nomes":
      return supabaseRest("/empresas?select=id,nome&order=nome.asc", "GET", secretKey);

    // Cria uma empresa a partir do "+ Nova empresa..." no seletor de uma venda Corporativo —
    // mesma tabela "empresas" do Portal Corporativo (empresas-admin.js), sem exigir a senha
    // de lá, igual já acontece com "criar_fornecedor" acima.
    case "criar_empresa": {
      if (!data.nome) throw new Error("Nome da empresa é obrigatório");
      const resultado = await supabaseRest("/empresas", "POST", secretKey, { nome: data.nome });
      await registrarAtividade(secretKey, { usuarioNome, acao: "criar", area: "empresa", descricao: data.nome, registroId: resultado && resultado[0] && resultado[0].id });
      return resultado;
    }

    default:
      throw new Error("Ação desconhecida: " + action);
  }
}

async function criarEmissao(data, secretKey, opcoes) {
  opcoes = opcoes || {};
  const emissao     = data.emissao || {};
  const passageiros = Array.isArray(data.passageiros) ? data.passageiros : [];
  const produtos     = Array.isArray(data.produtos) ? data.produtos : [];

  if (passageiros.length === 0) throw new Error("Informe ao menos um passageiro");
  if (produtos.length === 0) throw new Error("Informe ao menos um produto");

  // Os inserts abaixo são feitos em sequência via REST (sem transação real do Postgres).
  // Se qualquer etapa falhar no meio do caminho, o catch desfaz manualmente tudo que já
  // foi criado nesta chamada — senão o usuário reenvia o formulário depois de corrigir o
  // erro e acaba duplicando a emissão (aconteceu: erro no financeiro_lancamentos do 2º
  // produto deixou a emissão e o 1º produto já salvos, e o reenvio criou tudo de novo).
  const clientesCriadosNestaChamada = [];
  const produtosCriados = [];
  let planilhaOk = true;
  let emissaoCriada = null;

  try {
    [emissaoCriada] = await supabaseRest("/venda_emissoes", "POST", secretKey, {
      destino:            emissao.destino || null,
      data_ida:           emissao.data_ida || null,
      data_volta:         emissao.data_volta || null,
      tipo_viagem:        emissao.tipo_viagem || null,
      observacoes_gerais: emissao.observacoes_gerais || null,
      criado_em:          opcoes.criadoEm || undefined,
    });

    // Criados em sequência (não em lote) porque a ordem da resposta do PostgREST não é
    // garantida em inserts múltiplos — e os produtos abaixo precisam saber o id exato de
    // cada passageiro pela posição no array que o front mandou.
    const passageirosCriados = [];
    for (const p of passageiros) {
      let clienteId = p.cliente_id || null;
      if (!clienteId) {
        if (!p.dados_novos || !p.dados_novos.nome) throw new Error("Passageiro sem cliente_id precisa de dados_novos.nome");
        const registroCliente = {};
        CLIENTE_CAMPOS.forEach((c) => { registroCliente[c] = p.dados_novos[c] || null; });
        const [clienteCriado] = await supabaseRest("/clientes", "POST", secretKey, registroCliente);
        clienteId = clienteCriado.id;
        clientesCriadosNestaChamada.push(clienteId);
      }
      const [passageiroCriado] = await supabaseRest("/venda_emissoes_passageiros", "POST", secretKey, {
        emissao_id: emissaoCriada.id,
        cliente_id: clienteId,
        tamanho_mala: p.tamanho_mala || null,
        observacoes: p.observacoes || null,
      });
      passageirosCriados.push(passageiroCriado);
    }

    // Nomes dos clientes — só pra linha de backup na planilha (ver enviarParaPlanilhaBackup
    // logo abaixo); o resto da função só guarda cliente_id.
    const idsClientesUnicos = [...new Set(passageirosCriados.map((p) => p.cliente_id).filter(Boolean))];
    const clienteNomePorId = new Map();
    if (idsClientesUnicos.length > 0) {
      try {
        const clientesRows = await supabaseRest("/clientes?id=in.(" + idsClientesUnicos.join(",") + ")&select=id,nome", "GET", secretKey);
        (clientesRows || []).forEach((c) => clienteNomePorId.set(c.id, c.nome));
      } catch (err) {
        console.error("[emissoes-data] falha ao buscar nomes pro backup da planilha:", err.message);
      }
    }

    // Nomes dos fornecedores — coluna MILHEIRO da planilha. Falha aqui só deixa a coluna vazia.
    const fornecedorNomePorId = new Map();
    const idsFornecedores = [...new Set(produtos.flatMap(idsFornecedoresDoProduto))];
    if (idsFornecedores.length > 0) {
      try {
        const rows = await supabaseRest("/fornecedores?id=in.(" + idsFornecedores.map(encodeURIComponent).join(",") + ")&select=id,nome", "GET", secretKey);
        (rows || []).forEach((f) => fornecedorNomePorId.set(f.id, (f.nome || "").trim()));
      } catch (err) {
        console.error("[emissoes-data] falha ao buscar fornecedores pro backup da planilha:", err.message);
      }
    }

    // "new Date().toISOString()" pega a data em UTC — à noite no Brasil (UTC-3) o UTC já
    // virou o dia seguinte, então uma venda feita às 21h de um dia era gravada com a data
    // de amanhã. Desconta o fuso antes de cortar pra data (Fortaleza é UTC-3 o ano todo,
    // sem horário de verão desde 2019).
    const hoje = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);

    for (const prod of produtos) {
      if (!TIPO_LABEL[prod.tipo]) throw new Error("Tipo de produto inválido: " + prod.tipo);

      // O custo é sempre digitado à mão, nunca calculado a partir de qtd_milhas ×
      // valor_milha — o valor final combinado com o milheiro às vezes tem pequenos
      // ajustes que a conta simples não capta. valor_milha/qtd_milhas continuam sendo
      // gravados (servem só pro controle de dívida com fornecedores em
      // financeiro-fornecedores.js, que lê sheet_meta separadamente).
      const custoTotal = Number(prod.custo) || 0;

      // Uma ou mais formas de pagamento, cada uma com seu próprio valor (ex: parte de
      // entrada no Pix, parte faturada) — o valor total do produto é sempre a soma delas.
      // Registro antigo sem "pagamentos" (de antes desse campo existir) vira uma linha só.
      const pagamentos = (Array.isArray(prod.pagamentos) && prod.pagamentos.length > 0)
        ? prod.pagamentos
        : [{ forma: prod.forma_pagamento || "pix", valor: prod.valor_venda, data_faturamento: prod.data_faturamento || null }];
      const valorVenda = pagamentos.reduce((s, pg) => s + (Number(pg.valor) || 0), 0);
      const lucro = valorVenda - custoTotal;
      const primeiroPagamento = pagamentos[0] || {};
      const faturadoPrimeiro = primeiroPagamento.forma === "faturado";

      const idxList = Array.isArray(prod.passageiro_indices) ? prod.passageiro_indices : [];
      const passageiroIds = idxList.map((i) => passageirosCriados[i] && passageirosCriados[i].id).filter(Boolean);
      const dataVenda = prod.data_venda || hoje;

      const [produtoCriado] = await supabaseRest("/venda_emissoes_produtos", "POST", secretKey, {
        emissao_id: emissaoCriada.id,
        tipo: prod.tipo,
        passageiro_ids: passageiroIds,
        dados: prod.dados || {},
        fornecedor_id: prod.fornecedor_id || null,
        valor_milha: prod.valor_milha || null,
        qtd_milhas: prod.qtd_milhas || null,
        custo: prod.custo || null,
        valor_venda: valorVenda,
        lucro,
        // forma_pagamento/data_faturamento guardam só a 1ª forma, por compatibilidade com
        // telas antigas — o detalhe completo (todas as formas) fica em "pagamentos".
        forma_pagamento: primeiroPagamento.forma || "pix",
        data_faturamento: faturadoPrimeiro ? (primeiroPagamento.data_faturamento || null) : null,
        pagamentos: pagamentos.map((pg) => ({
          forma: pg.forma,
          valor: Number(pg.valor) || 0,
          data_faturamento: pg.forma === "faturado" ? (pg.data_faturamento || null) : null,
        })),
        funcionaria: prod.funcionaria || null,
        origem_lead: prod.origem_lead || null,
        data_venda: dataVenda,
      });
      produtosCriados.push(produtoCriado);

      // Backup: espelha esta linha na planilha antiga do Drive (Apps Script), pra nunca
      // depender só do Supabase. "await" aqui não é pra travar a emissão — é só pra
      // garantir que o envio realmente saia antes da function encerrar (em ambiente
      // serverless, sem esperar, a chamada pode ser cortada antes de completar). Falha
      // no backup nunca derruba a emissão (enviarParaPlanilhaBackup nunca lança erro).
      // Roda sempre, inclusive em edição — editar_emissao já removeu a linha antiga da
      // planilha antes de chegar aqui (removerVersaoAntigaDaPlanilha), então isso não
      // duplica, só substitui.
      const nomesPaxProduto = passageiroIds.map((id) => {
        const pax = passageirosCriados.find((p) => p.id === id);
        return pax && clienteNomePorId.get(pax.cliente_id);
      }).filter(Boolean).join(" / ");
      const enviou = await enviarParaPlanilhaBackup(montarLinhaBackup(emissao, prod, produtoCriado, nomesPaxProduto, fornecedorNomePorId));
      if (!enviou) planilhaOk = false;

      // Venda corporativa com empresa selecionada: cria automaticamente o registro
      // correspondente no Portal Corporativo (aba Empresas), pra não precisar cadastrar
      // duas vezes. Só na criação — numa edição (pularSyncCorporativo) o registro já existe
      // lá desde a venda original, sincronizar de novo criaria um duplicado. Nunca pode
      // derrubar a venda em si — qualquer erro aqui só fica registrado no log da function.
      if (!opcoes.pularSyncCorporativo && prod.origem_lead === "Corporativo" && prod.dados && prod.dados.empresa_id) {
        try {
          await sincronizarEmissaoCorporativa({ emissao, prod, dataVenda, valorVenda, nomesPaxProduto }, secretKey);
        } catch (err) {
          console.error("[emissoes-data] falha ao sincronizar venda corporativa com o Portal Corporativo (produto " + produtoCriado.id + "):", err.message);
        }
      }

      // Um lançamento financeiro POR forma de pagamento — assim uma entrada de Pix e um
      // saldo faturado do mesmo produto aparecem como eventos de caixa distintos.
      const paxCount = passageiroIds.length || 1;
      for (const pg of pagamentos) {
        const valorPg = Number(pg.valor) || 0;
        if (valorPg <= 0) continue;
        const faturadoPg = pg.forma === "faturado";
        const sufixoForma = pagamentos.length > 1 ? " [" + (FORMA_PAG_LABEL[pg.forma] || pg.forma) + "]" : "";
        await supabaseRest("/financeiro_lancamentos", "POST", secretKey, {
          tipo: "entrada",
          status: faturadoPg ? "pendente" : "pago",
          fonte: "emissao_app",
          descricao: TIPO_LABEL[prod.tipo] + (emissao.destino ? " — " + emissao.destino : "") + (paxCount > 1 ? " (" + paxCount + " pax)" : "") + sufixoForma,
          categoria: TIPO_LABEL[prod.tipo],
          valor: valorPg,
          vencimento: faturadoPg ? (pg.data_faturamento || null) : dataVenda,
          fornecedor_id: prod.fornecedor_id || null,
          sheet_meta: (prod.valor_milha != null && prod.qtd_milhas != null)
            ? { valor_milha: prod.valor_milha, qtd_milhas: prod.qtd_milhas } : null,
          emissao_produto_id: produtoCriado.id,
        });
      }

      // Passagem com 2+ trechos, cada um com fornecedor/milhas próprios (comprados
      // separado, ex: ida e volta ou trechos de um roteiro em companhias diferentes): o
      // custo de cada trecho já entrou somado no "custo" do produto acima (pro lucro total
      // ficar certo) e o 1º trecho já vira o lançamento normal (fornecedor_id/sheet_meta
      // do produto, no loop de pagamentos acima) — aqui é só o restante dos trechos (2º em
      // diante), cada um com seu próprio lançamento extra de valor 0 (não é uma cobrança a
      // mais do cliente, só registro de custo/milhas pro controle daquele fornecedor).
      const trechosPassagem = prod.tipo === "passagem" && prod.dados && Array.isArray(prod.dados.trechos) ? prod.dados.trechos : [];
      for (const trecho of trechosPassagem.slice(1)) {
        const fin = trecho.financeiro;
        if (!fin || !fin.fornecedor_id || fin.valor_milha == null || fin.qtd_milhas == null) continue;
        await supabaseRest("/financeiro_lancamentos", "POST", secretKey, {
          tipo: "entrada",
          status: "pago",
          fonte: "emissao_app",
          descricao: "Custo — " + (trecho.label || "trecho") + " (fornecedor separado)" + (emissao.destino ? " — " + emissao.destino : ""),
          categoria: TIPO_LABEL[prod.tipo],
          valor: 0,
          vencimento: dataVenda,
          fornecedor_id: fin.fornecedor_id,
          sheet_meta: { valor_milha: fin.valor_milha, qtd_milhas: fin.qtd_milhas },
          emissao_produto_id: produtoCriado.id,
        });
      }
    }

    return { emissao: emissaoCriada, passageiros: passageirosCriados, produtos: produtosCriados, aviso: planilhaOk ? null : AVISO_PLANILHA_ENVIO };
  } catch (err) {
    await reverterEmissaoParcial(emissaoCriada, produtosCriados, clientesCriadosNestaChamada, secretKey);
    throw err;
  }
}

async function reverterEmissaoParcial(emissaoCriada, produtosCriados, clientesCriadosNestaChamada, secretKey) {
  const idsProdutos = produtosCriados.map((p) => p.id);
  if (idsProdutos.length > 0) {
    await supabaseRest("/financeiro_lancamentos?emissao_produto_id=in.(" + idsProdutos.join(",") + ")", "DELETE", secretKey).catch(() => {});
  }
  if (emissaoCriada) {
    // Cascata apaga também venda_emissoes_passageiros e venda_emissoes_produtos.
    await supabaseRest("/venda_emissoes?id=eq." + encodeURIComponent(emissaoCriada.id), "DELETE", secretKey).catch(() => {});
  }
  for (const clienteId of clientesCriadosNestaChamada) {
    await supabaseRest("/clientes?id=eq." + encodeURIComponent(clienteId), "DELETE", secretKey).catch(() => {});
  }
}

// ===== Sincronização automática com o Portal Corporativo (aba Empresas) =====
// Quando uma venda é marcada como "Corporativo" com uma empresa selecionada, replica o
// produto como uma "emissão" da empresa (tabela "emissoes", mesmo projeto Supabase, usada
// pelo Portal Corporativo em empresas-admin.js/empresas.js) — assim a empresa já aparece
// com a venda sem precisar cadastrar de novo à mão. Mesma extração de saída/localizador já
// usada no backup da planilha (montarLinhaBackup), só que mapeada pras colunas da tabela
// "emissoes" (bem diferente da "venda_emissoes_produtos": um serviço só, sem trechos/perna).
function extrairSaidaDestino(prod, emissao) {
  const d = prod.dados || {};
  if (prod.tipo === "passagem") {
    const ida = d.ida || d;
    const seg = (ida.segmentos && ida.segmentos[0]) || ida;
    const partes = (seg.trecho || "").split("→").map((s) => s.trim()).filter(Boolean);
    return { saida: partes[0] || null, destino: partes[1] || emissao.destino || null };
  }
  if (prod.tipo === "hospedagem") return { saida: null, destino: d.hotel || emissao.destino || null };
  return { saida: null, destino: emissao.destino || null };
}

function extrairLocalizador(prod) {
  const d = prod.dados || {};
  return (prod.tipo === "passagem" ? (d.ida || d).localizador : d.localizador) || null;
}

async function sincronizarEmissaoCorporativa(ctx, secretKey) {
  const { emissao, prod, dataVenda, valorVenda, nomesPaxProduto } = ctx;
  const d = prod.dados || {};
  const { saida, destino } = extrairSaidaDestino(prod, emissao);

  await supabaseRest("/emissoes", "POST", secretKey, {
    empresa_id: d.empresa_id,
    data_emissao: dataVenda,
    servico: TIPO_LABEL[prod.tipo] || prod.tipo,
    passageiro: nomesPaxProduto || "—",
    data_ida: prod.tipo === "hospedagem" ? (d.checkin || null) : (emissao.data_ida || null),
    data_volta: prod.tipo === "hospedagem" ? (d.checkout || null) : (emissao.data_volta || null),
    saida,
    destino,
    localizador: extrairLocalizador(prod),
    valor: valorVenda,
    data_pagamento: null,
    status_pagamento: "aguardando",
    nota_fiscal_status: "nao_solicitada",
  });
}

// ===== Backup automático na planilha antiga do Drive (Apps Script) =====
// Variável de ambiente opcional: PLANILHA_BACKUP_URL — URL do Web App do Apps Script
// (ver netlify/functions/../apps-script-backup.gs, ou o arquivo que a Thay tem). Se não
// estiver configurada, simplesmente não faz nada (não é erro).
function fmtDataBR(iso) {
  if (!iso) return "";
  const partes = String(iso).slice(0, 10).split("-");
  return partes.length === 3 ? `${partes[2]}/${partes[1]}/${partes[0]}` : iso;
}

// Reserva/localizador de um produto, por tipo — mesma regra usada pra montar a linha de
// backup e pra identificar qual linha apagar quando uma edição substitui a antiga.
function extrairReservaCompanhia(prod) {
  const d = prod.dados || {};
  let saida = "", companhia = "", reserva = "";

  if (prod.tipo === "passagem") {
    const ida = d.ida || d;
    const seg = (ida.segmentos && ida.segmentos[0]) || ida;
    const partesTrecho = (seg.trecho || "").split("→").map((s) => s.trim()).filter(Boolean);
    saida = partesTrecho[0] || "";
    companhia = seg.companhia || "";
    reserva = ida.localizador || "";
  } else if (prod.tipo === "hospedagem") {
    companhia = d.hotel || "";
    reserva = d.localizador || "";
  } else if (prod.tipo === "carro") {
    companhia = d.locadora || "";
    reserva = d.localizador || "";
  } else if (prod.tipo === "seguro") {
    companhia = d.seguradora || "";
    reserva = d.localizador || "";
  } else if (prod.tipo === "trem") {
    companhia = d.companhia || "";
    reserva = d.localizador || "";
  } else {
    reserva = d.localizador || "";
  }
  return { saida, companhia, reserva };
}

// Fornecedor principal + o de cada trecho (passagem com trechos comprados separado), sem repetir.
function idsFornecedoresDoProduto(prod) {
  const trechos = (prod.dados && Array.isArray(prod.dados.trechos)) ? prod.dados.trechos : [];
  const ids = [prod.fornecedor_id, ...trechos.map((t) => t && t.financeiro && t.financeiro.fornecedor_id)];
  return [...new Set(ids.filter(Boolean))];
}

function montarLinhaBackup(emissao, prod, produtoCriado, nomesPax, fornecedorNomePorId) {
  const { saida, companhia, reserva } = extrairReservaCompanhia(prod);
  const primeiraForma = (prod.pagamentos && prod.pagamentos[0] && prod.pagamentos[0].forma) || prod.forma_pagamento;

  return {
    data: fmtDataBR(produtoCriado.data_venda),
    situacao: "AGUARDANDO VIAGEM",
    venda: prod.funcionaria || "",
    lead: prod.origem_lead || "",
    nome: nomesPax || "",
    ida: fmtDataBR(emissao.data_ida),
    volta: fmtDataBR(emissao.data_volta),
    saida,
    destino: emissao.destino || "",
    companhia,
    milheiro: [...new Set(idsFornecedoresDoProduto(prod).map((id) => fornecedorNomePorId.get(id)).filter(Boolean))].join(" / "),
    reserva,
    forma: FORMA_PAG_LABEL[primeiraForma] || primeiraForma || "",
    taxaEmbarque: prod.tipo === "passagem" ? ((prod.dados || {}).taxa_embarque || "") : "",
    valorTotal: produtoCriado.valor_venda || "",
    lucro: produtoCriado.lucro || "",
    valorMilha: produtoCriado.valor_milha || "",
    taxas: "",
    qtdMilhas: produtoCriado.qtd_milhas || "",
  };
}

// Desiste de ESPERAR uma promessa depois de "ms" (a promessa original continua rodando em
// segundo plano, só paramos de bloquear a function por causa dela) — usado só nas chamadas
// de backup pra planilha. O Apps Script do Google às vezes demora demais pra responder, e
// sozinho já estourava o limite de execução da Netlify Function: a emissão tinha sido criada
// com sucesso no Supabase, mas a funcionária via um 502 porque a function inteira foi morta
// esperando o backup. Perder uma linha do backup ocasionalmente é aceitável (o Supabase
// continua sendo a fonte de verdade); travar a venda por causa de uma planilha não é.
function comLimiteDeTempo(promessa, ms, contexto) {
  const cronometro = new Promise((resolve) => {
    setTimeout(() => {
      console.error("[emissoes-data] " + contexto + " passou de " + ms + "ms — seguindo sem esperar.");
      resolve(null);
    }, ms);
  });
  return Promise.race([promessa, cronometro]);
}

// Resposta nula = estourou o tempo. Também falha se o Google devolver página de erro (HTML),
// erro HTTP ou um JSON dizendo que não deu certo.
function planilhaConfirmou(resp) {
  if (!resp || resp.status >= 400) return false;
  const corpo = String(resp.corpo || "").trim();
  if (corpo.startsWith("<")) return false;
  try {
    const j = JSON.parse(corpo);
    return !(j && (j.ok === false || j.error || j.erro));
  } catch { return true; } // texto simples
}

// As funções abaixo devolvem true/false e nunca lançam erro.
async function enviarParaPlanilhaBackup(linha) {
  const url = process.env.PLANILHA_BACKUP_URL;
  if (!url) return true; // backup não configurado — segue normalmente
  try {
    // GET, não POST: nesta conta do Google, o redirecionamento do Apps Script Web App só
    // aceita GET/HEAD até o ponto de execução real (POST dá 405 antes do script rodar,
    // confirmado testando manualmente) — os dados vão como parâmetro "dados" na URL.
    const urlComDados = new URL(url);
    urlComDados.searchParams.set("dados", JSON.stringify(linha));
    return planilhaConfirmou(await comLimiteDeTempo(getSeguindoRedirect(urlComDados.toString()), 6000, "envio pra planilha de backup"));
  } catch (err) {
    console.error("[emissoes-data] falha ao espelhar na planilha de backup:", err.message);
    return false;
  }
}

// Pede pro Apps Script apagar a linha cuja nome+reserva+valorTotal batam com os enviados
// (ação "excluir_correspondente", já existente no script — apaga só a PRIMEIRA que bater).
async function excluirLinhaBackup(chave) {
  const url = process.env.PLANILHA_BACKUP_URL;
  if (!url) return true;
  try {
    const urlComDados = new URL(url);
    urlComDados.searchParams.set("acao", "excluir_correspondente");
    urlComDados.searchParams.set("dados", JSON.stringify(chave));
    return planilhaConfirmou(await comLimiteDeTempo(getSeguindoRedirect(urlComDados.toString()), 6000, "remoção de linha antiga na planilha de backup"));
  } catch (err) {
    console.error("[emissoes-data] falha ao remover linha antiga da planilha de backup:", err.message);
    return false;
  }
}

// Remove da planilha de backup a linha de UM produto específico (ex: excluir_produto) —
// precisa buscar os nomes dos passageiros dele à parte, já que esse produto sozinho não vem
// com o join de venda_emissoes_passageiros (diferente de removerVersaoAntigaDaPlanilha, que
// já tem a emissão inteira carregada). Nunca lança erro.
async function removerProdutoDaPlanilha(prod, secretKey) {
  if (!process.env.PLANILHA_BACKUP_URL) return true;
  try {
    let nomesPax = "";
    if (Array.isArray(prod.passageiro_ids) && prod.passageiro_ids.length > 0) {
      const paxRows = await supabaseRest(
        "/venda_emissoes_passageiros?id=in.(" + prod.passageiro_ids.join(",") + ")&select=cliente_id",
        "GET", secretKey
      );
      const idsClientesUnicos = [...new Set((paxRows || []).map((p) => p.cliente_id).filter(Boolean))];
      if (idsClientesUnicos.length > 0) {
        const clientesRows = await supabaseRest("/clientes?id=in.(" + idsClientesUnicos.join(",") + ")&select=id,nome", "GET", secretKey);
        const nomePorId = new Map((clientesRows || []).map((c) => [c.id, c.nome]));
        nomesPax = (paxRows || []).map((p) => nomePorId.get(p.cliente_id)).filter(Boolean).join(" / ");
      }
    }
    const { reserva } = extrairReservaCompanhia(prod);
    return await excluirLinhaBackup({ nome: nomesPax, reserva: reserva || "", valorTotal: prod.valor_venda || "" });
  } catch (err) {
    console.error("[emissoes-data] falha ao remover produto da planilha de backup:", err.message);
    return false;
  }
}

// Antes de uma edição recriar a emissão do zero, remove da planilha de backup a linha de
// cada produto da versão que vai deixar de existir — senão a planilha fica com o dado
// antigo (errado) pra sempre, já que a edição não sabe "atualizar" uma linha, só apagar e
// criar de novo. Nunca lança erro: falha aqui não pode impedir a edição de ser salva.
async function removerVersaoAntigaDaPlanilha(emissaoId, secretKey) {
  if (!process.env.PLANILHA_BACKUP_URL) return true;
  try {
    const [antiga] = await supabaseRest(
      "/venda_emissoes?id=eq." + encodeURIComponent(emissaoId) +
        "&select=venda_emissoes_passageiros(*),venda_emissoes_produtos(*)",
      "GET", secretKey
    );
    if (!antiga) return true;

    const idsClientesUnicos = [...new Set((antiga.venda_emissoes_passageiros || []).map((p) => p.cliente_id).filter(Boolean))];
    const clienteNomePorId = new Map();
    if (idsClientesUnicos.length > 0) {
      const clientesRows = await supabaseRest("/clientes?id=in.(" + idsClientesUnicos.join(",") + ")&select=id,nome", "GET", secretKey);
      (clientesRows || []).forEach((c) => clienteNomePorId.set(c.id, c.nome));
    }

    // Em paralelo (não um await por produto) — cada remoção já tem seu próprio limite de
    // tempo (comLimiteDeTempo dentro de excluirLinhaBackup), então rodar em sequência só
    // multiplicaria essa espera por produto sem necessidade (são remoções independentes).
    const removidas = await Promise.all((antiga.venda_emissoes_produtos || []).map((prod) => {
      const nomesPax = (prod.passageiro_ids || [])
        .map((paxId) => {
          const pax = (antiga.venda_emissoes_passageiros || []).find((p) => p.id === paxId);
          return pax && clienteNomePorId.get(pax.cliente_id);
        })
        .filter(Boolean)
        .join(" / ");
      const { reserva } = extrairReservaCompanhia(prod);
      return excluirLinhaBackup({ nome: nomesPax || "", reserva: reserva || "", valorTotal: prod.valor_venda || "" });
    }));
    return removidas.every(Boolean);
  } catch (err) {
    console.error("[emissoes-data] falha ao limpar versão antiga na planilha de backup (emissão " + emissaoId + "):", err.message);
    return false;
  }
}

function getSeguindoRedirect(urlStr, redirectsRestantes) {
  if (redirectsRestantes == null) redirectsRestantes = 4;
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: "GET" }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsRestantes > 0) {
        res.resume();
        getSeguindoRedirect(res.headers.location, redirectsRestantes - 1).then(resolve, reject);
        return;
      }
      let chunks = "";
      res.on("data", (c) => (chunks += c));
      res.on("end", () => resolve({ status: res.statusCode, corpo: chunks }));
    });
    req.on("error", reject);
    req.end();
  });
}

// ===== Chamada genérica para a REST API do Supabase (PostgREST) =====
// Busca todas as páginas de um GET, usando o header Range do PostgREST — necessário
// porque o Supabase corta em 1000 linhas por página por padrão.
//
// IMPORTANTE: já tentamos pedir todas as páginas em paralelo (Promise.all) aqui — piorou
// tudo. A query tem embed de passageiros/produtos (join), e com "venda_emissoes" já em ~4 mil
// linhas, disparar várias de uma vez sobrecarrega o Postgres o suficiente pra ele cancelar
// por "statement timeout" (erro 57014), derrubando TODA leitura em vez de só demorar. Voltou
// pra sequencial — lento, mas correto. A causa raiz provável é falta de índice nas colunas
// "emissao_id" de venda_emissoes_produtos/venda_emissoes_passageiros (FK não cria índice
// sozinha no Postgres); ver aviso no final do arquivo.
async function supabaseRestPaginado(path, secretKey) {
  const PAGE = 1000;
  let offset = 0;
  let todas = [];
  while (true) {
    const pagina = await supabaseRest(path, "GET", secretKey, null, { Range: `${offset}-${offset + PAGE - 1}` });
    if (!pagina || pagina.length === 0) break;
    todas = todas.concat(pagina);
    if (pagina.length < PAGE) break;
    offset += PAGE;
  }
  return todas;
}

function supabaseRest(path, method, secretKey, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const u = new URL(SUPABASE_URL + "/rest/v1" + path);
    const options = {
      hostname: u.hostname,
      path: u.pathname + u.search,
      method,
      headers: {
        "apikey": secretKey,
        "Authorization": "Bearer " + secretKey,
        "Content-Type": "application/json",
        "Prefer": "return=representation",
        ...(extraHeaders || {}),
      },
    };
    if (payload) options.headers["Content-Length"] = Buffer.byteLength(payload);

    const req = https.request(options, (res) => {
      let chunks = "";
      res.on("data", (c) => (chunks += c));
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve(chunks ? JSON.parse(chunks) : null); }
          catch { resolve(null); }
        } else {
          reject(new Error("Supabase " + res.statusCode + ": " + chunks));
        }
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
