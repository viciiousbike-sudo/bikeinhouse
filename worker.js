// BikeIn'House — servidor do curso/PDF (Cloudflare Worker)
// Fluxo: verificar e-mail -> cobrança PicPay (Link de Pagamento API) -> webhook
// -> PDF por e-mail (anexo via Resend) + download na tela. Desistência 7 dias (CDC 49).
// Segredos (wrangler secret put): PICPAY_CLIENT_ID, PICPAY_CLIENT_SECRET,
// PICPAY_WEBHOOK_KEY, RESEND_API_KEY, TEST_KEY
// Vars: EMAIL_FROM, OWNER_EMAIL, SITE_ORIGIN, PICPAY_BASE (opcional)

export const MODULOS = {
  "parte-1": { titulo: "120 Diagnósticos — Parte 1", kv: "pdf:parte-1", arquivo: "120-diagnosticos-parte-1.pdf", precoCentavos: 2999, tipo: "PDF", contentType: "application/pdf" },
  "parte-2": { titulo: "120 Diagnósticos — Parte 2", kv: "pdf:parte-2", arquivo: "120-diagnosticos-parte-2.pdf", precoCentavos: 2999, tipo: "PDF", contentType: "application/pdf" },
  "parte-3": { titulo: "120 Diagnósticos — Parte 3", kv: "pdf:parte-3", arquivo: "120-diagnosticos-parte-3.pdf", precoCentavos: 2999, tipo: "PDF", contentType: "application/pdf" },
  "montagem": { titulo: "+30 Diagnósticos — Montagem e Kit Elétrico", kv: "pdf:montagem", arquivo: "30-diagnosticos-montagem-e-kit.pdf", precoCentavos: 2999, tipo: "PDF", contentType: "application/pdf" },
  "modelo-9": { titulo: "Modelo 9 — Casinha Oficina", kv: "img:modelo-9", arquivo: "modelo-9-casinha-oficina.png", precoCentavos: 100, tipo: "Imagem", contentType: "image/png" },
};
const PICPAY_BASE_PADRAO = "https://ecommerce-api.svc.picpay.com";
// Módulos do curso liberados pelo ticket de isenção.
const MODULOS_CURSO = ["parte-1", "parte-2", "parte-3", "montagem"];

const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", ...extra } });
const agora = () => Math.floor(Date.now() / 1000);
const emailOk = (e) => typeof e === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && e.length <= 254;
async function sha256(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const token = () => crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
// Ticket de isenção: BIH-XXXX-XXXX-XXXX (sem letras/números que confundem: I, L, O, 0, 1)
const TICKET_ALFABETO = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function gerarCodigoTicket() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const chars = [...bytes].map((b) => TICKET_ALFABETO[b % TICKET_ALFABETO.length]).join("");
  return `BIH-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}
const normalizarTicket = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "")
  .replace(/^BIH/, "").replace(/(.{4})(.{4})(.{4})/, "BIH-$1-$2-$3");
function cors(env, req) {
  const origin = req.headers.get("origin") || "";
  const allowed = [env.SITE_ORIGIN, "https://www.bikeinhousee.com.br", "https://bikeinhousee.com.br"].filter(Boolean);
  return allowed.includes(origin)
    ? { "access-control-allow-origin": origin, "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type,x-test-key", vary: "origin" }
    : {};
}
async function corpo(req) { try { return await req.json(); } catch { return {}; } }

async function enviarEmail(env, { para, assunto, html, anexo }) {
  const payload = { from: env.EMAIL_FROM, to: [para], subject: assunto, html };
  if (anexo) payload.attachments = [anexo]; // {filename, path} — Resend busca o arquivo
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!r.ok) throw new Error(`resend_${r.status}`);
  return r.json();
}

const PICPAY_HEADERS = {
  "content-type": "application/json",
  accept: "application/json",
  "accept-language": "pt-BR,pt;q=0.9",
  "user-agent": "BikeInHouse-Curso/1.0 (+https://www.bikeinhousee.com.br/cursos.html)",
};
async function picpayToken(env) {
  const base = env.PICPAY_BASE || PICPAY_BASE_PADRAO;
  const r = await fetch(`${base}/oauth2/token`, {
    method: "POST",
    headers: PICPAY_HEADERS,
    body: JSON.stringify({ grant_type: "client_credentials", client_id: env.PICPAY_CLIENT_ID, client_secret: env.PICPAY_CLIENT_SECRET }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`picpay_token_${r.status}:${JSON.stringify(d).slice(0, 1500)}`);
  const tk = d.access_token || d.accessToken;
  if (!tk) throw new Error(`picpay_token_sem_token:${JSON.stringify(d).slice(0, 1500)}`);
  return tk;
}

// Doc oficial: POST /v1/paymentlink/create (developers-business.picpay.com).
// 24/12/2026: sem User-Agent/Accept-Language o WAF do PicPay devolvia 403
// Cloudflare em /v1/ (token passava). Com headers descritivos, a API respondeu
// 422 e revelou o esquema real: charge.amounts.product (centavos),
// charge.payment.methods ["CREDIT_CARD","BRCODE"], brcode_arrangements ["PIX"],
// options.card_max_installment_number e options.allow_create_pix_key.
// Resposta 201: { link, amount, paymentMethods, details.productAmount }.
async function picpayCriarCobranca(env, pedido, modulo, origem) {
  const base = env.PICPAY_BASE || PICPAY_BASE_PADRAO;
  const tk = await picpayToken(env);
  const expira = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  const payload = {
    charge: {
      details: { description: `BikeIn'House — ${modulo.titulo} (${modulo.tipo})`, expiresAt: expira },
      amounts: { product: modulo.precoCentavos },
      payment: { methods: ["CREDIT_CARD", "BRCODE"], brcode_arrangements: ["PIX"] }, redirect_url: origem + "/obrigado?pedido=" + pedido.id,
    },
    options: { card_max_installment_number: 1, allow_create_pix_key: true },
  };
  const r = await fetch(`${base}/v1/paymentlink/create`, {
    method: "POST",
    headers: { ...PICPAY_HEADERS, authorization: `Bearer ${tk}` },
    body: JSON.stringify(payload),
  });
  const texto = await r.text();
  let d = {};
  try { d = JSON.parse(texto); } catch { d = { corpo: texto.replace(/\s+/g, " ").slice(0, 200) }; }
  if (!r.ok) throw new Error(`picpay_create_${r.status}:cf-ray=${r.headers.get("cf-ray") || "-"}:${JSON.stringify(d).slice(0, 1500)}`);
  const charge = d.data?.charge || d.charge || d;
  const checkoutLink = charge.checkoutLink || charge.link || charge.details?.checkoutLink || d.checkoutLink || d.link || null;
  const paymentLinkId = charge.paymentLinkId || charge.details?.paymentLinkId || d.paymentLinkId
    || (checkoutLink ? checkoutLink.split("/p/")[1] || null : null);
  if (!checkoutLink) throw new Error(`picpay_create_sem_checkoutLink:${JSON.stringify(d).slice(0, 1500)}`);
  return { paymentLinkId, checkoutLink };
}

async function reconciliarPicPay(env, pedido, origem) { if (!pedido || pedido.status !== "aguardando_pagamento" || !pedido.payment_link_id) return pedido; try { const tk = await picpayToken(env); let r = await fetch((env.PICPAY_BASE || PICPAY_BASE_PADRAO) + "/v1/paymentlink/" + ((pedido.checkout_link || "").split("/").pop() || pedido.payment_link_id), { headers: { authorization: "Bearer " + tk } }); if (!r.ok) r = await fetch((env.PICPAY_BASE || PICPAY_BASE_PADRAO) + "/v1/paymentlink/" + pedido.payment_link_id, { headers: { authorization: "Bearer " + tk } }); if (!r.ok) { console.log("reconciliar picpay http", r.status, pedido.id); return pedido; } const d = await r.json().catch(() => null); const total = Number((((JSON.stringify(d || {}).split('"totalSales":')[1] || "0").match(/^\d+/) || [])[0]) || 0); console.log("reconciliar picpay resposta", JSON.stringify(d).slice(0, 400)); console.log("reconciliar picpay", pedido.id, "totalSales", total); if (total < 1) { await env.DB.prepare("UPDATE pedidos SET erro_entrega=? WHERE id=?").bind(("reconciliar http " + r.status + " " + JSON.stringify(d).slice(0, 400)), pedido.id).run(); return pedido; } const t = agora(); await env.DB.prepare("UPDATE pedidos SET status='pago', pago_em=COALESCE(pago_em,?) WHERE id=?").bind(t, pedido.id).run(); const p2 = { ...pedido, status: "pago", pago_em: pedido.pago_em || t }; try { await entregar(env, p2, origem); } catch (e) { await env.DB.prepare("UPDATE pedidos SET erro_entrega=? WHERE id=?").bind(String(e).slice(0, 500), pedido.id).run(); } return p2; } catch (e) { console.log("reconciliar picpay erro", String(e)); return pedido; } } async function entregar(env, pedido, origem, { isencao = false } = {}) {
  const modulo = MODULOS[pedido.modulo];
  const link = `${origem}/download/${pedido.download_token}`;
  await enviarEmail(env, {
    para: pedido.email,
    assunto: `Seu PDF chegou — ${modulo.titulo} | BikeIn'House`,
    html: `<p>${isencao ? "Ticket de isenção resgatado: módulo liberado sem pagamento." : "Obrigado pela compra!"}</p><p>Segue, em anexo, <b>${modulo.titulo}</b>.</p>
      <p>Se não conseguir abrir o anexo, faça o download aqui (link válido por 30 dias):<br><a href="${link}">${link}</a></p>
      ${isencao ? "" : `<p>Desistência: dentro de 7 dias corridos contados do recebimento, você pode desistir e receber o valor integral de volta (art. 49 do CDC), pelo mesmo meio de pagamento: ${origem}/desistir</p>`}
      <p>BikeIn'House — Oficina de bicicletas a domicílio • Porto Alegre<br>https://www.bikeinhousee.com.br/</p>`,
    anexo: { filename: modulo.arquivo, path: link, content_type: modulo.contentType },
  });
  await env.DB.prepare("UPDATE pedidos SET email_enviado_em=? WHERE id=?").bind(agora(), pedido.id).run();
}

// Código de verificação de e-mail (6 dígitos, 10 min, máx. 1000/hora por e-mail)
async function enviarCodigoVerificacao(env, email, modulo, textoExtra) {
  const recentes = await env.DB.prepare("SELECT COUNT(*) n FROM codigos WHERE email=? AND criado_em>?")
    .bind(email.toLowerCase(), agora() - 3600).first();
  if (recentes.n >= 1000) return { erro: "Muitos códigos pedidos; tente novamente daqui a 1 hora.", status: 429 };
  const codigo = String(Math.floor(100000 + Math.random() * 900000));
  await env.DB.prepare("INSERT INTO codigos(email,modulo,codigo_hash,criado_em,expira_em) VALUES(?,?,?,?,?)")
    .bind(email.toLowerCase(), modulo, await sha256(codigo + email.toLowerCase()), agora(), agora() + 600).run();
  await enviarEmail(env, { para: email, assunto: `${codigo} é o seu código BikeIn'House`,
    html: `<p>Seu código de verificação é <b style="font-size:22px">${codigo}</b> (válido por 10 minutos).</p><p>${textoExtra}</p>` });
  return { ok: true };
}
function linkResgateDireto(origem, email, cupom) {
  const q = new URLSearchParams({ email: email.toLowerCase(), cupom });
  return `${origem}/ticket#${q.toString()}`; // fragmento: não vai ao servidor/logs
}
async function conferirCodigoVerificacao(env, email, modulo, codigo) {
  const linha = await env.DB.prepare(
    "SELECT * FROM codigos WHERE email=? AND modulo=? AND usado_em IS NULL AND expira_em>? ORDER BY id DESC LIMIT 1")
    .bind(email.toLowerCase(), modulo, agora()).first();
  if (!linha || linha.codigo_hash !== (await sha256(codigo + email.toLowerCase()))) return null;
  return linha;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const origem = url.origin;
    const ch = cors(env, req);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: ch });
    const R = (o, s = 200) => json(o, s, ch);
    try {
      if (url.pathname === "/saude") return R({ ok: true, servico: "curso-bikeinhouse" });
      if (url.pathname === "/teste" && req.method === "GET")
        return new Response(PAGINA_TESTE, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (url.pathname === "/desistir" && req.method === "GET")
        return new Response(PAGINA_DESISTIR, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (url.pathname === "/obrigado" && req.method === "GET")
        return new Response(PAGINA_OBRIGADO, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (url.pathname === "/ticket" && req.method === "GET")
        return new Response(PAGINA_TICKET, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (url.pathname === "/compartilhar" && req.method === "GET")
        return new Response(PAGINA_COMPARTILHAR, { headers: { "content-type": "text/html; charset=utf-8" } });

      // 1) Enviar código de verificação
      if (url.pathname === "/api/codigo" && req.method === "POST") {
        if (url.pathname === "/api/teste/reenviar") { const pid = url.searchParams.get("pedido") || ""; const ped = await env.DB.prepare("SELECT * FROM pedidos WHERE id=?").bind(pid).first(); if (!ped) return json({ erro: "pedido não encontrado" }, 404); const t = agora(); await env.DB.prepare("UPDATE pedidos SET status='pago', pago_em=COALESCE(pago_em,?) WHERE id=?").bind(t, pid).run(); const ped2 = { ...ped, status: "pago", pago_em: ped.pago_em || t }; await entregar(env, ped2, origem); const depois = await env.DB.prepare("SELECT status,email_enviado_em,erro_entrega FROM pedidos WHERE id=?").bind(pid).first(); return json({ ok: true, pedido: pid, ...depois }); }         const { email, modulo } = await corpo(req);
        if (!emailOk(email) || !MODULOS[modulo]) return R({ erro: "E-mail ou módulo inválido." }, 422);
        const envio = await enviarCodigoVerificacao(env, email, modulo,
          "É para este e-mail que o arquivo será enviado após o pagamento.");
        if (envio.erro) return R({ erro: envio.erro }, envio.status);
        return R({ ok: true });
      }

      // 1b) Confirmar o código do cadastro SEM queimá-lo: abre as duas opções
      // (ir para o pagamento ou barganhar por compartilhamentos). O código só
      // é queimado quando uma das opções é concluída.
      if (url.pathname === "/api/verificar-codigo" && req.method === "POST") {
        const { email, modulo, codigo } = await corpo(req);
        if (!emailOk(email) || !MODULOS[modulo] || !/^\d{6}$/.test(codigo || ""))
          return R({ erro: "Dados inválidos." }, 422);
        const linha = await conferirCodigoVerificacao(env, email, modulo, codigo);
        if (!linha) return R({ erro: "Código incorreto ou expirado." }, 422);
        return R({ ok: true, opcoes: ["pagamento", "compartilhar"] });
      }

      // 2) Confirmar código e criar cobrança
      if (url.pathname === "/api/comprar" && req.method === "POST") {
        const { email, modulo, codigo } = await corpo(req);
        if (!emailOk(email) || !MODULOS[modulo] || !/^\d{6}$/.test(codigo || "")) return R({ erro: "Dados inválidos." }, 422);
        const linha = await conferirCodigoVerificacao(env, email, modulo, codigo);
        if (!linha) return R({ erro: "Código incorreto ou expirado." }, 422);
        const pedido = { id: crypto.randomUUID(), email: email.toLowerCase(), modulo,
          valor_centavos: MODULOS[modulo].precoCentavos, download_token: token() };
        await env.DB.prepare(
          "INSERT INTO pedidos(id,email,modulo,valor_centavos,status,download_token,criado_em) VALUES(?,?,?,?,?,?,?)")
          .bind(pedido.id, pedido.email, modulo, pedido.valor_centavos, "aguardando_pagamento", pedido.download_token, agora()).run();
        let cob;
        try {
          cob = await picpayCriarCobranca(env, pedido, MODULOS[modulo], origem);
        } catch (e) {
          // Não queima o código: cliente pode tentar de novo com o mesmo código.
          await env.DB.prepare("UPDATE pedidos SET status='erro_cobranca', erro_entrega=? WHERE id=?")
            .bind(String(e).slice(0, 300), pedido.id).run();
          // Erro do PicPay não é "falha interna" genérica: 401 = credenciais
          // recusadas (integração errada/transcrição); mostrar causa acionável.
          const detalhe = String(e).slice(0, 1500);
          return R({ erro: detalhe.includes("picpay_token_401")
            ? "Pagamento temporariamente indisponível: credenciais do PicPay recusadas. Tente novamente mais tarde."
            : "Não foi possível criar a cobrança no PicPay. Tente novamente.", detalhe }, 502);
        }
        await env.DB.prepare("UPDATE codigos SET usado_em=? WHERE id=?").bind(agora(), linha.id).run();
        await env.DB.prepare("UPDATE pedidos SET payment_link_id=?, checkout_link=? WHERE id=?")
          .bind(cob.paymentLinkId, cob.checkoutLink, pedido.id).run();
        return R({ ok: true, pedido: pedido.id, checkoutLink: cob.checkoutLink });
      }

      // 3) Webhook PicPay (URL configurada no Painel: Configurações > Meu checkout)
      if (url.pathname === "/webhook/picpay" && req.method === "POST") {
        if (!env.PICPAY_WEBHOOK_KEY || (req.headers.get("authorization") !== env.PICPAY_WEBHOOK_KEY
          && req.headers.get("x-seller-token") !== env.PICPAY_WEBHOOK_KEY))
          return R({ erro: "Não autorizado." }, 401);
        const ev = await corpo(req); console.log("webhook picpay recebido", ev && ev.data && ev.data.transaction && ev.data.transaction.status, ev && ev.data && ev.data.charge && ev.data.charge.paymentLinkId);
        const charge = ev?.data?.charge || {}, tx = ev?.data?.transaction || {};
        const pedido = charge.paymentLinkId
          ? await env.DB.prepare("SELECT * FROM pedidos WHERE payment_link_id=?").bind(charge.paymentLinkId).first() : null;
        if (!pedido) return R({ ok: true, ignorado: true });
        if (tx.status === "PAYED" && pedido.status !== "pago") {
          if (charge.amount && charge.amount !== pedido.valor_centavos) return R({ erro: "Valor divergente." }, 422);
          await env.DB.prepare("UPDATE pedidos SET status='pago', transaction_id=?, pago_em=?, download_expira_em=? WHERE id=?")
            .bind(tx.id || null, agora(), agora() + 30 * 86400, pedido.id).run();
          const atualizado = { ...pedido, status: "pago" };
          ctx.waitUntil(entregar(env, atualizado, origem).catch(async (e) => {
            await env.DB.prepare("UPDATE pedidos SET erro_entrega=? WHERE id=?").bind(String(e).slice(0, 300), pedido.id).run();
          }));
        }
        if (["REFUNDED", "PARTREFUNDED"].includes(tx.status))
          await env.DB.prepare("UPDATE pedidos SET status='reembolsado' WHERE id=?").bind(pedido.id).run();
        return R({ ok: true });
      }

      // 4) Status p/ tela de obrigado (download na tela)
      const mStatus = url.pathname.match(/^\/api\/pedido\/([\w-]+)\/status$/);
      if (mStatus && req.method === "GET") {
        const p = await env.DB.prepare("SELECT * FROM pedidos WHERE id=?").bind(mStatus[1]).first();
        if (!p) return R({ erro: "Pedido não encontrado." }, 404); const p2 = await reconciliarPicPay(env, p, origem);
        return R({ status: p2.status, modulo: p2.modulo,
          download: p2.status === "pago" ? origem + "/download/" + p2.download_token : null });
      }

      // 5) Download do PDF (token, 30 dias)
      const mDl = url.pathname.match(/^\/download\/([a-f0-9]+)$/);
      if (mDl && req.method === "GET") {
        const p = await env.DB.prepare("SELECT * FROM pedidos WHERE download_token=?").bind(mDl[1]).first();
        if (!p || p.status !== "pago") return new Response("Link inválido.", { status: 404 });
        if (p.download_expira_em && p.download_expira_em < agora()) return new Response("Link expirado.", { status: 410 });
        const modulo = MODULOS[p.modulo];
        const arquivo = await env.PDFS.get(modulo.kv, "stream");
        if (!arquivo) return new Response("Arquivo indisponível; fale com a BikeIn'House.", { status: 503 });
        await env.DB.prepare("UPDATE pedidos SET downloads=downloads+1 WHERE id=?").bind(p.id).run();
        return new Response(arquivo, { headers: { "content-type": modulo.contentType,
          "content-disposition": `attachment; filename="${modulo.arquivo}"` } });
      }

      // 6) Desistência em 7 dias (CDC art. 49) — registra e avisa o dono p/ estornar no PicPay
      if (url.pathname === "/api/desistir" && req.method === "POST") {
        const { email, pedido: id } = await corpo(req);
        const p = await env.DB.prepare("SELECT * FROM pedidos WHERE id=? AND email=?").bind(id || "", (email || "").toLowerCase()).first();
        if (!p) return R({ erro: "Pedido não encontrado para este e-mail." }, 404);
        if (p.status !== "pago") return R({ erro: "Pedido não está pago." }, 422);
        if (!p.valor_centavos) return R({ erro: "Código de isenção: não há valor pago para devolver." }, 422);
        if (agora() - p.pago_em > 7 * 86400) return R({ erro: "Prazo de 7 dias encerrado." }, 422);
        await env.DB.prepare("UPDATE pedidos SET status='desistencia_solicitada', desistencia_em=? WHERE id=?").bind(agora(), p.id).run();
        if (env.OWNER_EMAIL) ctx.waitUntil(enviarEmail(env, { para: env.OWNER_EMAIL,
          assunto: `Desistência (7 dias) — pedido ${p.id}`,
          html: `<p>Cliente ${p.email} desistiu do módulo ${p.modulo} (R$ ${(p.valor_centavos/100).toFixed(2).replace('.', ',')}).</p><p>Estorne o valor integral no PicPay Empresas (transação ${p.transaction_id || "—"}) e avise o cliente.</p>` }).catch(() => {}));
        return R({ ok: true, mensagem: "Desistência registrada. O valor integral será devolvido pelo mesmo meio de pagamento." });
      }

      // 6b) TICKET DE ISENÇÃO de todo o curso — código único, uso único, sem cobrança.
      // Cliente verifica o e-mail, digita o ticket e recebe os 4 PDFs (1 e-mail por
      // módulo, porque os 4 anexos juntos estouram o limite de anexo) + downloads.
      if (url.pathname === "/api/ticket/codigo" && req.method === "POST") {
        const { email } = await corpo(req);
        if (!emailOk(email)) return R({ erro: "E-mail inválido." }, 422);
        const envio = await enviarCodigoVerificacao(env, email, "curso-todo",
          "É para este e-mail que os 4 PDFs do curso serão enviados ao resgatar o ticket de isenção.");
        if (envio.erro) return R({ erro: envio.erro }, envio.status);
        return R({ ok: true });
      }
      if (url.pathname === "/api/ticket/resgatar" && req.method === "POST") {
        const { email, codigo, ticket, codigoModulo } = await corpo(req);
        if (!emailOk(email) || !/^\d{6}$/.test(codigo || "") || !ticket)
          return R({ erro: "Dados inválidos." }, 422);
        // Mesma sessão da barganha: reaproveita o código já verificado no
        // cadastro/compartilhamento, sem pedir outro. Pelo e-mail, sem esse
        // código em mãos, a página pede uma verificação nova (curso-todo).
        const escopos = ["curso-todo", "compartilhar"];
        if (MODULOS[codigoModulo]) escopos.unshift(codigoModulo);
        let linha = null;
        for (const escopo of escopos) {
          linha = await conferirCodigoVerificacao(env, email, escopo, codigo);
          if (linha) break;
        }
        if (!linha) return R({ erro: "Código de verificação incorreto ou expirado." }, 422);
        const ticketNorm = normalizarTicket(ticket);
        const registro = await env.DB.prepare("SELECT * FROM tickets WHERE codigo_hash=?")
          .bind(await sha256(ticketNorm)).first();
        if (!registro || registro.resgatado_em)
          return R({ erro: "Código de isenção inválido ou já usado." }, 422);
        // Reivindica o ticket de forma atômica: só um resgate vence, mesmo simultâneo.
        const reivindicado = await env.DB.prepare(
          "UPDATE tickets SET resgatado_em=?, email=? WHERE id=? AND resgatado_em IS NULL")
          .bind(agora(), email.toLowerCase(), registro.id).run();
        if (reivindicado?.meta?.changes !== 1)
          return R({ erro: "Código de isenção inválido ou já usado." }, 422);
        await env.DB.prepare("UPDATE codigos SET usado_em=? WHERE id=?").bind(agora(), linha.id).run();
        const downloads = [];
        for (const modulo of (registro.modulo === "parte-1" ? ["parte-1"] : MODULOS_CURSO)) {
          const pedido = { id: crypto.randomUUID(), email: email.toLowerCase(), modulo,
            valor_centavos: 0, download_token: token() };
          await env.DB.prepare(
            "INSERT INTO pedidos(id,email,modulo,valor_centavos,status,download_token,criado_em,pago_em,download_expira_em,transaction_id) VALUES(?,?,?,?,?,?,?,?,?,?)")
            .bind(pedido.id, pedido.email, modulo, 0, "pago", pedido.download_token,
              agora(), agora(), agora() + 30 * 86400, "ticket:" + registro.id).run();
          downloads.push({ modulo, titulo: MODULOS[modulo].titulo,
            download: `${origem}/download/${pedido.download_token}` });
          try { await entregar(env, pedido, origem, { isencao: true }); }
          catch (e) {
            await env.DB.prepare("UPDATE pedidos SET erro_entrega=? WHERE id=?")
              .bind(String(e).slice(0, 300), pedido.id).run();
          }
        }
        return R({ ok: true, mensagem: "Cupom resgatado! O Módulo 1 gratuito foi enviado para o seu e-mail (um e-mail por módulo) e os links de download estão liberados abaixo.",
          downloads });
      }

      // 6c) COMPARTILHAR PARA LIBERAR — Facebook 1x no feed (link do site) OU
      // Instagram 1x no feed (regra: publicação no perfil, não story)
      // (cliques confirmados na página; a rede social não confirma
      // para nós a conclusão do compartilhamento) e recebe um cupom de
      // isenção gerado na hora, de uso único, um por e-mail verificado.
      if (url.pathname === "/api/barganha-status" && req.method === "POST") { const { email, codigo, modulo } = await corpo(req); if (!emailOk(email) || !/^\d{6}$/.test(codigo || "")) return R({ erro: "Dados inválidos." }, 422); const linha = await conferirCodigoVerificacao(env, email, MODULOS[modulo] ? modulo : "compartilhar", codigo); if (!linha) return R({ erro: "Código de verificação incorreto ou expirado." }, 422); const total = await env.DB.prepare("SELECT COUNT(*) AS total FROM compartilhamentos").first(); const jaTem = await env.DB.prepare("SELECT email FROM compartilhamentos WHERE email = ?").bind(email.toLowerCase()).first(); const usados = total ? total.total : 0; return R({ ok: true, restantes: Math.max(0, 50 - usados), esgotado: usados >= 50, jaTem: !!jaTem }); } if (url.pathname === "/api/compartilhar/codigo" && req.method === "POST") { if (url.pathname === "/api/compartilhar/codigo" && req.method === "POST") { if (url.pathname === "/api/compartilhar/codigo" && req.method === "POST") {
        const { email } = await corpo(req);
        if (!emailOk(email)) return R({ erro: "E-mail inválido." }, 422);
        const jaTem = await env.DB.prepare("SELECT email FROM compartilhamentos WHERE email=?")
          .bind(email.toLowerCase()).first();
        if (jaTem) return R({ erro: "Este e-mail já recebeu o cupom de isenção pelo compartilhamento. Confira sua caixa de entrada e a pasta de spam." }, 409);
        const envio = await enviarCodigoVerificacao(env, email, "compartilhar",
          "É para este e-mail que o cupom de isenção do curso será enviado.");
        if (envio.erro) return R({ erro: envio.erro }, envio.status);
        return R({ ok: true });
      }
      if (url.pathname === "/api/compartilhar/liberar" && req.method === "POST") {
        const { email, codigo, facebook, instagram, modulo } = await corpo(req);
        if (!emailOk(email) || !/^\d{6}$/.test(codigo || "")) return R({ erro: "Dados inválidos." }, 422);
        const cliquesFacebook = Number.isInteger(facebook) ? facebook : (facebook === true ? 1 : 0);
        const cliquesInstagram = Number.isInteger(instagram) ? instagram : (instagram === true ? 1 : 0);
        if (cliquesFacebook < 1 && cliquesInstagram < 1)
          return R({ erro: "Compartilhe 1 vez no seu feed do Facebook ou 1 vez no feed do Instagram para liberar o cupom." }, 422);
        // Cadastro no aplicativo: o mesmo código do módulo vale para barganhar.
        // Página /compartilhar avulsa continua usando o código "compartilhar".
        const linha = await conferirCodigoVerificacao(env, email,
          MODULOS[modulo] ? modulo : "compartilhar", codigo);
        if (!linha) return R({ erro: "Código de verificação incorreto ou expirado." }, 422);
        const emailNorm = email.toLowerCase();
        // Um cupom por e-mail: a chave primária da tabela trava a segunda vez,
        // mesmo se duas liberações chegarem ao mesmo tempo.
        let cupom = null, ticketId = null;
        for (let tentativa = 0; tentativa < 5 && !cupom; tentativa++) {
          const candidato = gerarCodigoTicket();
          const id = crypto.randomUUID();
          try {
            const insercaoCompartilhamento = await env.DB.prepare("INSERT INTO compartilhamentos(email,ticket_id,criado_em) SELECT ?,?,? WHERE (SELECT COUNT(*) FROM compartilhamentos) < 50")
              .bind(emailNorm, id, agora()).run(); if (!insercaoCompartilhamento.meta || insercaoCompartilhamento.meta.changes !== 1) return R({ erro: "Os 50 tickets da barganha já foram resgatados.", esgotado: true, restantes: 0 }, 422);
          } catch {
            return R({ erro: "Este e-mail já recebeu o cupom de isenção pelo compartilhamento. Confira sua caixa de entrada e a pasta de spam." }, 409);
          }
          try {
            try { await env.DB.prepare("ALTER TABLE tickets ADD COLUMN modulo TEXT").run(); } catch {} await env.DB.prepare("INSERT INTO tickets(id,codigo_hash,criado_em,modulo) VALUES(?,?,?,?)")
              .bind(id, await sha256(candidato), agora(), "parte-1").run();
            cupom = candidato; ticketId = id;
          } catch {
            await env.DB.prepare("DELETE FROM compartilhamentos WHERE email=? AND ticket_id=?")
              .bind(emailNorm, id).run();
            if (tentativa === 4) throw new Error("compartilhar_colisao_ticket");
          }
        }
        // Não queima o código de verificação aqui: ele segue válido por até
        // 10 minutos para o botão “Resgatar curso agora” concluir sem repetir
        // a verificação. Um segundo cupom continua barrado por
        // compartilhamentos(email) e o código é queimado no resgate.
        const resgatar = linkResgateDireto(origem, emailNorm, cupom);
        try {
          await enviarEmail(env, { para: emailNorm,
            assunto: "Seu cupom de isenção do curso BikeIn'House",
            html: `<p>Obrigado por compartilhar o aplicativo da BikeIn'House!</p>
              <p>Seu cupom de isenção, que dá acesso somente ao <b>Módulo 1 gratuito</b> (somente 50 tickets), sem prazo de validade e de uso único, é:</p>
              <p><b style="font-size:24px">${cupom}</b></p>
              <p style="margin:24px 0"><a href="${resgatar}" style="display:inline-block;background:#66ff33;color:#000;font-size:22px;font-weight:bold;text-decoration:none;padding:18px 28px;border-radius:12px">Resgatar curso agora</a></p>
              <p><b>Próximo passo:</b> toque no botão acima para abrir a área de login e resgate.</p>
              <p>Na tela que abrir, confira a caixa <b>e-mail</b> e a caixa <b>Copie seu cupom aqui</b>. Elas já vão preenchidas. Depois, toque em <b>Enviar código para o meu e-mail</b>, digite o código de 6 dígitos que chegar e toque em <b>Resgatar curso agora</b> para liberar os 4 módulos.</p>
              <p>Se o botão não abrir, use este link direto:<br><a href="${resgatar}">${resgatar}</a></p>
              <p>BikeIn'House — Oficina de bicicletas a domicílio • Porto Alegre<br>https://www.bikeinhousee.com.br/</p>` });
        } catch { /* o cupom também aparece na tela; e-mail é a cópia de segurança */ }
        return R({ ok: true, cupom, email: emailNorm, resgatar,
          mensagem: "Cupom revelado! Ele apareceu na tela para copiar e também foi enviado para o seu e-mail. Próximo passo: confira seu e-mail e seu cupom logo abaixo e toque em “Resgatar curso agora”." });
      }

      // 7) ABA DE TESTE (sem venda real) — protegida por TEST_KEY
      if (url.pathname.startsWith("/api/teste/")) {
        if (!env.TEST_KEY || (req.headers.get("x-test-key") !== env.TEST_KEY && url.searchParams.get("key") !== env.TEST_KEY)) return R({ erro: "Chave de teste inválida." }, 401);
        if (url.pathname === "/api/teste/reenviar") { const pid = url.searchParams.get("pedido") || ""; const ped = await env.DB.prepare("SELECT * FROM pedidos WHERE id=?").bind(pid).first(); if (!ped) return json({ erro: "pedido não encontrado" }, 404); const t = agora(); await env.DB.prepare("UPDATE pedidos SET status='pago', pago_em=COALESCE(pago_em,?) WHERE id=?").bind(t, pid).run(); const ped2 = { ...ped, status: "pago", pago_em: ped.pago_em || t }; await entregar(env, ped2, origem); const depois = await env.DB.prepare("SELECT status,email_enviado_em,erro_entrega FROM pedidos WHERE id=?").bind(pid).first(); return json({ ok: true, pedido: pid, ...depois }); }       if (url.pathname === "/api/teste/fluxo" && req.method === "POST") {
          if (url.pathname === "/api/teste/reenviar") { const pid = url.searchParams.get("pedido") || ""; const ped = await env.DB.prepare("SELECT * FROM pedidos WHERE id=?").bind(pid).first(); if (!ped) return json({ erro: "pedido não encontrado" }, 404); const t = agora(); await env.DB.prepare("UPDATE pedidos SET status='pago', pago_em=COALESCE(pago_em,?) WHERE id=?").bind(t, pid).run(); const ped2 = { ...ped, status: "pago", pago_em: ped.pago_em || t }; await entregar(env, ped2, origem); const depois = await env.DB.prepare("SELECT status,email_enviado_em,erro_entrega FROM pedidos WHERE id=?").bind(pid).first(); return json({ ok: true, pedido: pid, ...depois }); }         const { email, modulo } = await corpo(req);
          if (!emailOk(email) || !MODULOS[modulo]) return R({ erro: "E-mail ou módulo inválido." }, 422);
          const pedido = { id: "teste-" + crypto.randomUUID(), email: email.toLowerCase(), modulo,
            valor_centavos: MODULOS[modulo].precoCentavos, download_token: token() };
          await env.DB.prepare(
            "INSERT INTO pedidos(id,email,modulo,valor_centavos,status,download_token,criado_em,pago_em,download_expira_em) VALUES(?,?,?,?,?,?,?,?,?)")
            .bind(pedido.id, pedido.email, modulo, pedido.valor_centavos, "pago", pedido.download_token, agora(), agora(), agora() + 3600).run();
          // código de verificação de teste + entrega real do PDF p/ conferir o e-mail
          const codigo = String(Math.floor(100000 + Math.random() * 900000));
          await enviarEmail(env, { para: email, assunto: `[TESTE] ${codigo} é o seu código BikeIn'House`,
            html: `<p>[TESTE — sem venda real] Código: <b style="font-size:22px">${codigo}</b></p>` });
          await entregar(env, pedido, origem);
          return R({ ok: true, pedido: pedido.id, codigoTeste: codigo,
            download: `${origem}/download/${pedido.download_token}`,
            nota: "E-mails de teste enviados; nenhuma cobrança PicPay foi criada." });
        }
        // Gerar ticket(s) de isenção de todo o curso — código aparece só aqui, uma vez.
        if (url.pathname === "/api/teste/ticket" && req.method === "POST") {
          const { quantidade } = await corpo(req);
          const qtd = Math.min(50, Math.max(1, Math.floor(quantidade) || 1));
          const tickets = [];
          for (let i = 0; i < qtd; i++) {
            for (let tentativa = 0; tentativa < 5; tentativa++) {
              const codigoTicket = gerarCodigoTicket();
              try {
                await env.DB.prepare("INSERT INTO tickets(id,codigo_hash,criado_em) VALUES(?,?,?)")
                  .bind(crypto.randomUUID(), await sha256(codigoTicket), agora()).run();
                tickets.push(codigoTicket);
                break;
              } catch (e) { if (tentativa === 4) throw e; } // colisão de hash: gera outro
            }
          }
          return R({ ok: true, tickets,
            nota: "Guarde o código: ele só aparece agora. Cada ticket libera os 4 módulos uma única vez, em " + origem + "/ticket" });
        }
        if (url.pathname === "/api/teste/tickets" && req.method === "GET") {
          const { results } = await env.DB.prepare(
            "SELECT id,criado_em,resgatado_em,email FROM tickets ORDER BY criado_em DESC LIMIT 200").all();
          return R({ tickets: results.map((t) => ({ ...t, status: t.resgatado_em ? "usado" : "livre" })) });
        }
        if (url.pathname === "/api/teste/pedidos" && req.method === "GET") {
          const { results } = await env.DB.prepare(
            "SELECT id,email,modulo,valor_centavos,status,criado_em,pago_em,email_enviado_em,downloads FROM pedidos ORDER BY criado_em DESC LIMIT 50").all();
          return R({ pedidos: results });
        }
      }
      return R({ erro: "Rota não encontrada." }, 404);
    } catch (e) {
      return R({ erro: "Falha interna.", detalhe: String(e).slice(0, 300) }, 500);
    }
  },
};

const PAGINA_TESTE = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Teste — Curso BikeIn'House</title>
<style>body{background:#000;color:#fff;font-family:Arial;padding:24px;max-width:560px;margin:auto}
h1 span{color:#66ff33}input,select,button{width:100%;padding:13px;margin:8px 0;border-radius:10px;font-size:16px}
button{background:#66ff33;border:0;font-weight:bold}pre{background:#111;padding:14px;border-radius:10px;white-space:pre-wrap;word-break:break-all}
a{color:#66ff33}</style></head><body>
<h1>Aba de <span>teste</span> do curso</h1>
<p>Confira o fluxo inteiro <b>sem venda real</b>: código de verificação por e-mail, entrega do PDF em anexo e download pela tela. Nenhuma cobrança PicPay é criada aqui.</p>
<input id="chave" type="password" placeholder="Chave de teste">
<input id="email" type="email" placeholder="Seu e-mail para receber o teste">
<select id="modulo"><option value="parte-1">Parte 1</option><option value="parte-2">Parte 2</option>
<option value="parte-3">Parte 3</option><option value="montagem">Montagem e Kit Elétrico</option></select>
<button onclick="rodar()">Executar teste completo (sem cobrança)</button>
<hr>
<h2>Ticket de isenção — todo o curso grátis</h2>
<p>Gere um código único que dá acesso aos <b>4 módulos sem pagamento</b>. O cliente resgata em <b>/ticket</b> com e-mail verificado; cada ticket vale <b>uma única vez</b>. O código só aparece ao gerar — copie-o imediatamente.</p>
<input id="qtdTicket" type="number" min="1" max="50" value="1" placeholder="Quantos códigos de isenção você quer gerar?">
<button onclick="gerarTicket()">Gerar ticket de isenção</button>
<button onclick="listarTickets()">Ver códigos (livres/usados)</button>
<button onclick="listar()">Ver últimos pedidos/vendas</button>
<pre id="saida">Aguardando…</pre>
<script>
const h=()=>({'content-type':'application/json','x-test-key':document.getElementById('chave').value});
async function rodar(){const s=document.getElementById('saida');s.textContent='Rodando…';
 const r=await fetch('/api/teste/fluxo',{method:'POST',headers:h(),body:JSON.stringify(
 {email:document.getElementById('email').value,modulo:document.getElementById('modulo').value})});
 const d=await r.json();s.innerHTML=JSON.stringify(d,null,2)+(d.download?'\\n\\n<a href="'+d.download+'">Baixar o arquivo de teste</a>':'');}
async function listar(){const r=await fetch('/api/teste/pedidos',{headers:h()});
 document.getElementById('saida').textContent=JSON.stringify(await r.json(),null,2);}
async function gerarTicket(){const s=document.getElementById('saida');s.textContent='Gerando código de isenção…';
 const r=await fetch('/api/teste/ticket',{method:'POST',headers:h(),body:JSON.stringify(
 {quantidade:Number(document.getElementById('qtdTicket').value)||1})});
 const d=await r.json();
 s.textContent=(d.tickets?'CÓDIGO(S) DE ISENÇÃO (copie agora: só aparece uma vez):\\n\\n'+d.tickets.join('\\n')+'\\n\\n':'')
  +JSON.stringify(d,null,2);}
async function listarTickets(){const r=await fetch('/api/teste/tickets',{headers:h()});
 document.getElementById('saida').textContent=JSON.stringify(await r.json(),null,2);}
</script></body></html>`;

const PAGINA_OBRIGADO = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Obrigado — BikeIn'House</title>
<style>body{background:#000;color:#fff;font-family:Arial;padding:24px;max-width:560px;margin:auto;text-align:center}
a.botao{display:inline-block;background:#66ff33;color:#000;padding:14px 22px;border-radius:10px;font-weight:bold;text-decoration:none}</style></head>
<body><h1>Obrigado!</h1><p id="msg">Confirmando seu pagamento…</p><p id="dl"></p>
<script>const id=new URLSearchParams(location.search).get('pedido');
async function checar(){const r=await fetch('/api/pedido/'+id+'/status');const d=await r.json();
 if(d.status==='pago'){document.getElementById('msg').textContent='Pagamento confirmado! O arquivo também foi enviado para o seu e-mail.';
  document.getElementById('dl').innerHTML='<a class="botao" href="'+d.download+'">Baixar agora</a>';}
 else setTimeout(checar,4000);}checar();</script></body></html>`;

const PAGINA_DESISTIR = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Desistência — BikeIn'House</title>
<style>body{background:#000;color:#fff;font-family:Arial;padding:24px;max-width:560px;margin:auto}
input,button{width:100%;padding:13px;margin:8px 0;border-radius:10px;font-size:16px}
button{background:#66ff33;border:0;font-weight:bold}</style></head><body>
<h1>Desistir da compra</h1><p>Dentro de 7 dias corridos contados do recebimento, você pode desistir sem explicar o motivo e receber o valor integral de volta (art. 49 do CDC).</p>
<input id="email" type="email" placeholder="E-mail usado na compra">
<input id="pedido" placeholder="Código do pedido (veio no e-mail de entrega)">
<button onclick="enviar()">Registrar desistência</button><p id="msg"></p>
<script>async function enviar(){const r=await fetch('/api/desistir',{method:'POST',
headers:{'content-type':'application/json'},body:JSON.stringify({email:email.value,pedido:pedido.value})});
const d=await r.json();msg.textContent=d.mensagem||d.erro;}</script></body></html>`;

const PAGINA_TICKET = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Ticket de isenção — BikeIn'House</title>
<style>body{background:#000;color:#fff;font-family:Arial;padding:24px;max-width:560px;margin:auto}
h1 span{color:#66ff33}input,button{width:100%;padding:13px;margin:8px 0;border-radius:10px;font-size:16px}
button{background:#66ff33;border:0;font-weight:bold}a{color:#66ff33}
button.grande{font-size:24px;padding:20px;margin:16px 0}
.aviso{background:#111;border:1px solid #66ff33;border-radius:12px;padding:16px}</style></head><body>
<h1>Resgatar <span>curso</span></h1>
<p>Seu cupom dá acesso aos <b>4 módulos do curso sem pagamento</b>, uma única vez.</p>
<p class="aviso" id="orientacao"><b>Etapa 1 de 3 — Entre com seu e-mail e seu cupom.</b> Digite seu e-mail na primeira caixa, copie seu cupom na segunda caixa e toque em “Enviar código para o meu e-mail”. <b>Próximo passo:</b> você receberá um código de 6 dígitos para confirmar que o e-mail é seu.</p>
<input id="email" type="email" placeholder="e-mail" autocomplete="email">
<input id="ticket" placeholder="Copie seu cupom aqui" autocomplete="off" style="text-transform:uppercase">
<button onclick="pedirCodigo()">Enviar código para o meu e-mail</button>
<p class="aviso"><b>Etapa 2 de 3 — Confirme seu e-mail.</b> Depois de tocar no botão acima, abra seu e-mail, copie o código de 6 dígitos e cole na caixa abaixo. <b>Próximo passo:</b> toque em “Resgatar curso agora”.</p>
<input id="codigo" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="Código de 6 dígitos enviado ao seu e-mail">
<p class="aviso"><b>Etapa 3 de 3 — Libere seu curso.</b> Confira o e-mail, o cupom e o código. <b>Próximo passo:</b> toque no botão verde grande abaixo. Os 4 módulos serão liberados nesta tela e enviados para o seu e-mail.</p>
<button class="grande" id="btnResgatar" onclick="resgatar()">Resgatar curso agora</button>
<p id="msg"></p><div id="links"></div>
<script>
var parametros=new URLSearchParams(location.search);
var fragmento=new URLSearchParams(location.hash.replace(/^#/, ''));
var codigoModulo=fragmento.get('modulo')||'';
if(fragmento.get('email')||parametros.get('email'))email.value=fragmento.get('email')||parametros.get('email');
if(fragmento.get('cupom')||parametros.get('cupom')||parametros.get('ticket'))ticket.value=fragmento.get('cupom')||parametros.get('cupom')||parametros.get('ticket');
if(fragmento.get('codigo'))codigo.value=fragmento.get('codigo');
if(email.value&&ticket.value&&codigo.value){
 orientacao.textContent='Seu e-mail e seu cupom já estão preenchidos e seu e-mail já foi confirmado. Próximo passo: aguarde enquanto resgatamos seu curso e liberamos os 4 módulos.';
} else if(email.value&&ticket.value){
 orientacao.textContent='Seu e-mail e seu cupom já estão preenchidos. Próximo passo: toque em “Enviar código para o meu e-mail”, digite o código de 6 dígitos que chegar e depois toque em “Resgatar curso agora”.';
}
async function pedirCodigo(){msg.textContent='Enviando código…';
 const r=await fetch('/api/ticket/codigo',{method:'POST',headers:{'content-type':'application/json'},
 body:JSON.stringify({email:email.value})});const d=await r.json();
 msg.textContent=d.ok?'Etapa 2 de 3 — Código enviado. Próximo passo: abra seu e-mail, digite o código de 6 dígitos na caixa do código e toque em “Resgatar curso agora”.':d.erro+' Confira seu e-mail e seu cupom e tente outra vez.';}
async function resgatar(){msg.textContent='Etapa 3 de 3 — Resgatando seu cupom e liberando os 4 módulos. Aguarde nesta tela.';
 const r=await fetch('/api/ticket/resgatar',{method:'POST',headers:{'content-type':'application/json'},
 body:JSON.stringify({email:email.value,codigo:codigo.value,ticket:ticket.value,codigoModulo:codigoModulo})});
 const d=await r.json();msg.textContent=d.mensagem||d.erro;
 if(d.downloads)links.innerHTML='<p class="aviso"><b>Pronto! Curso liberado.</b> Próximo passo: toque em cada módulo abaixo para baixar. Os 4 PDFs também foram enviados para o seu e-mail, um e-mail por módulo.</p>'+d.downloads.map(function(x){
  return '<p><a href="'+x.download+'">Baixar: '+x.titulo+'</a></p>';}).join('');}
if(email.value&&ticket.value&&codigo.value)resgatar();
</script></body></html>`;

const PAGINA_COMPARTILHAR = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Compartilhe e ganhe o curso — BikeIn'House</title>
<style>body{background:#000;color:#fff;font-family:Arial;padding:24px;max-width:600px;margin:auto;font-size:19px;line-height:1.5}
h1{font-size:34px;line-height:1.2}h1 span{color:#66ff33}
input,button{width:100%;padding:17px;margin:9px 0;border-radius:12px;font-size:20px;box-sizing:border-box}
button{background:#66ff33;border:0;font-weight:bold;color:#000;cursor:pointer}
button:disabled{background:#444;color:#bbb;cursor:not-allowed}
button.rede{background:#fff}
button.feito{background:#66ff33}
.passo{background:#111;border:1px solid #333;border-radius:14px;padding:18px;margin:18px 0}
.cupom{background:#111;border:2px dashed #66ff33;border-radius:14px;padding:20px;text-align:center;margin:18px 0}
.cupom b{font-size:30px;color:#66ff33;letter-spacing:1px;word-break:break-all}
.login-cupom{border:1px solid #66ff33;border-radius:14px;padding:18px;margin-top:18px;background:#0a0a0a;text-align:left}
.proximo-passo{background:#111;border-left:5px solid #66ff33;padding:12px;border-radius:8px}
.cupom-copiavel{text-align:center;font-weight:bold;color:#66ff33;letter-spacing:1px}
a{color:#66ff33}</style></head><body>
<h1>Compartilhe para ganhar o <span>Módulo 1 gratuito</span></h1>
<p>Compartilhe o aplicativo da BikeIn'House <b>1 vez no seu feed do Facebook ou 1 vez no feed do Instagram</b> e receba, na hora, um <b>cupom de isenção</b> que dá acesso somente ao <b>Módulo 1 gratuito</b> (somente 50 tickets). É um cupom por e-mail, sem prazo de validade e de uso único: só deixa de funcionar depois de resgatado uma vez.</p>

<div class="passo">
<p><b>Etapa 1 de 4 — Seu e-mail</b></p>
<p class="proximo-passo">Digite seu e-mail e toque em “Enviar código para o meu e-mail”. <b>Próximo passo:</b> você receberá um código de 6 dígitos nesse e-mail. Digite esse código na caixa abaixo para confirmar o cadastro.</p>
<input id="email" type="email" placeholder="e-mail" autocomplete="email">
<button onclick="pedirCodigo()">Enviar código para o meu e-mail</button>
<input id="codigo" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="Código de 6 dígitos enviado ao seu e-mail">
</div>

<div class="passo">
<p><b>Etapa 2 de 4 — Compartilhe no Facebook ou no Instagram</b></p><p class="proximo-passo">Compartilhe 1 vez no feed de uma das duas redes. <b>Próximo passo:</b> volte para esta tela e toque em “Revelar meu cupom”.</p>
<img src="https://www.bikeinhousee.com.br/assets/compartilhar/arte-cliente-compartilha.png" alt="BikeIn'House — oficina domiciliar somente em Porto Alegre, loja e cursos para todo o Brasil" style="width:100%;border-radius:12px;border:1px solid #66ff33">
<p>Este é o material que vai ser compartilhado, com este texto pronto:</p>
<p style="background:#000;border:1px solid #444;border-radius:10px;padding:12px;white-space:pre-line">Conheçam a BikeIn'House! 🚲🏠

São + de 15 anos de oficina, agora em um aplicativo completo.

🚲 Oficina domiciliar somente em Porto Alegre: conforto, sem deslocamento.

🛒 Loja de Patrocinadores para todo o Brasil, com materiais para atletas.

🎓 Cursos Profissionais para todo o Brasil, com formação técnica para quem quer aprender de verdade.

E tem a barganha do curso: compartilhe 1 vez no feed para ganhar o Módulo 1 gratuito. Mas corre: são somente 50 tickets disponíveis! Corre ou vai perder!

A Escola BikeIn'House também está chegando.

Entrem pelo site e conheçam tudo:
https://www.bikeinhousee.com.br/

BikeIn'House — a oficina que vai até você em Porto Alegre e o conhecimento que vai com você para todo o Brasil.</p>
<p>Facebook: <b>1 compartilhamento no seu feed</b> — confirme a publicação na tela do Facebook.</p>
<button id="btnFacebook" class="rede" onclick="compartilharFacebook()">Compartilhar no meu feed do Facebook — 0 de 1</button>
<p id="contadorFacebook">Facebook: 0 de 1 compartilhamento</p>
<p><b>Regra do Instagram:</b> tem que mandar <b>no feed</b> (publicação no perfil), não no story. Ao tocar no botão, escolha o Instagram na tela do celular e publique no feed. Nada é baixado.</p>
<button id="btnInstagram" class="rede" onclick="compartilharInstagram()" disabled>Preparando a imagem do feed do Instagram...</button>
<p id="contadorInstagram">Instagram (feed): 0 de 1 compartilhamento</p>
</div>

<div class="passo">
<p><b>Etapa 3 de 4 — Revele seu cupom</b></p>
<p class="proximo-passo">Depois de compartilhar, toque no botão abaixo. <b>Próximo passo:</b> seu cupom aparecerá nesta tela para copiar e também será enviado para o seu e-mail. Logo abaixo dele, abrirá a área de login e resgate.</p>
<button id="btnLiberar" onclick="liberar()" disabled>Revelar meu cupom</button>
<p id="msg"></p>
<div id="resultado"></div>
</div>

<p>BikeIn'House — Oficina de bicicletas a domicílio • Porto Alegre<br>
<a href="https://www.bikeinhousee.com.br/">https://www.bikeinhousee.com.br/</a></p>
<script>
var cliquesFacebook=0;
var cliquesInstagram=0;
var arquivoInstagram=null;
var LINK_APLICATIVO='https://www.bikeinhousee.com.br/';
var LINK_CURSOS='https://www.bikeinhousee.com.br/cursos.html';
var TEXTO_COMPARTILHAR="Conheçam a BikeIn'House! 🚲🏠\n\nSão + de 15 anos de oficina, agora em um aplicativo completo.\n\n🚲 Oficina domiciliar somente em Porto Alegre: conforto, sem deslocamento.\n\n🛒 Loja de Patrocinadores para todo o Brasil, com materiais para atletas.\n\n🎓 Cursos Profissionais para todo o Brasil, com formação técnica para quem quer aprender de verdade.\n\nE tem a barganha do curso: compartilhe 1 vez no feed para ganhar o Módulo 1 gratuito. Mas corre: são somente 50 tickets disponíveis! Corre ou vai perder!\n\nA Escola BikeIn'House também está chegando.\n\nEntrem pelo site e conheçam tudo:\nhttps://www.bikeinhousee.com.br/\n\nBikeIn'House — a oficina que vai até você em Porto Alegre e o conhecimento que vai com você para todo o Brasil.";
function conferir(){document.getElementById('btnLiberar').disabled=!(cliquesFacebook>=1||cliquesInstagram>=1);}
async function pedirCodigo(){msg.textContent='Enviando código…';
 const r=await fetch('/api/compartilhar/codigo',{method:'POST',headers:{'content-type':'application/json'},
 body:JSON.stringify({email:email.value})});const d=await r.json();
 msg.textContent=d.ok?'Etapa 1 de 4 — Código enviado. Próximo passo: abra seu e-mail, digite o código de 6 dígitos na Etapa 1 e depois compartilhe na Etapa 2.':d.erro+' Confira seu e-mail e tente outra vez.';}
function compartilharFacebook(){
 if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(TEXTO_COMPARTILHAR).catch(function(){});
 window.open('https://www.facebook.com/sharer/sharer.php?u='+encodeURIComponent(LINK_CURSOS)+'&quote='+encodeURIComponent(TEXTO_COMPARTILHAR),'_blank');
 if(cliquesFacebook<1)cliquesFacebook++;
 document.getElementById('contadorFacebook').textContent='Facebook: '+cliquesFacebook+' de 1 compartilhamento';
 if(cliquesFacebook>=1){btnFacebook.classList.add('feito');
  btnFacebook.textContent='✓ Facebook — 1 de 1 compartilhamento no feed';}
 else{btnFacebook.textContent='Compartilhar no meu feed do Facebook — '+cliquesFacebook+' de 1';}
 conferir();}
async function prepararImagemInstagram(){
 if(arquivoInstagram)return;
 try{
  var resposta=await fetch('https://www.bikeinhousee.com.br/assets/compartilhar/arte-cliente-compartilha.png');
  var blob=await resposta.blob();
  arquivoInstagram=new File([blob],'bikeinhouse-feed.png',{type:'image/png'});
  if(navigator.share&&navigator.canShare&&navigator.canShare({files:[arquivoInstagram]})){
   btnInstagram.disabled=false;
   btnInstagram.textContent=cliquesInstagram>=1?'✓ Instagram — 1 de 1 compartilhamento no feed':'Compartilhar no feed do Instagram — 0 de 1';}
  else{btnInstagram.textContent='Instagram: só pelo celular';}
 }catch(e){btnInstagram.textContent='Instagram: imagem não carregou';}}
async function compartilharInstagram(){
 if(!arquivoInstagram){prepararImagemInstagram();return;}
 try{
  await navigator.share({files:[arquivoInstagram],title:"BikeIn'House",text:TEXTO_COMPARTILHAR});
  if(cliquesInstagram<1)cliquesInstagram++;
  document.getElementById('contadorInstagram').textContent='Instagram (feed): '+cliquesInstagram+' de 1 compartilhamento';
  btnInstagram.classList.add('feito');
  btnInstagram.textContent='✓ Instagram — 1 de 1 compartilhamento no feed';
  conferir();
 }catch(e){
  if(e&&e.name==='AbortError')return;
  msg.textContent='Não abriu o compartilhamento neste aparelho. Use o Facebook ou tente pelo celular.';}}
prepararImagemInstagram();
async function copiarCupomRevelado(){const campo=document.getElementById('cupomRevelado');campo.select();
 try{await navigator.clipboard.writeText(campo.value);}catch(e){document.execCommand('copy');}
 msg.textContent='Cupom copiado. Próximo passo: confira seu e-mail e o cupom logo abaixo e toque em “Resgatar curso agora”.';}
var codigoResgateReveladoEnviado=false;
async function resgatarCupomRevelado(){
 const emailResgate=document.getElementById('emailResgateRevelado').value.trim();
 const cupomResgate=document.getElementById('cupomResgateRevelado').value.trim();
 const codigoNovo=document.getElementById('codigoResgateRevelado').value.trim();
 if(!emailResgate.includes('@')){msg.textContent='Digite seu e-mail na primeira caixa. Próximo passo: confira o cupom logo abaixo.';return;}
 if(!cupomResgate){msg.textContent='Copie seu cupom na caixa “Copie seu cupom aqui”. Próximo passo: toque em “Resgatar curso agora”.';return;}
 let codigoUsado=codigo.value;let codigoModulo='compartilhar';
 if(emailResgate.toLowerCase()!==email.value.trim().toLowerCase()||codigoResgateReveladoEnviado){
  if(!codigoResgateReveladoEnviado){
   msg.textContent='Enviando um código de confirmação para este e-mail…';
   const rc=await fetch('/api/ticket/codigo',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:emailResgate})});
   const dc=await rc.json();
   if(!dc.ok){msg.textContent=dc.erro+' Confira o e-mail e tente outra vez.';return;}
   codigoResgateReveladoEnviado=true;
   document.getElementById('codigoResgateRevelado').style.display='block';
   document.getElementById('codigoResgateRevelado').focus();
   msg.textContent='Código enviado. Próximo passo: digite o código de 6 dígitos que chegou ao seu e-mail e toque novamente em “Resgatar curso agora”.';return;}
  codigoUsado=codigoNovo;codigoModulo='';
  if(!/^\d{6}$/.test(codigoUsado)){msg.textContent='Digite o código de 6 dígitos que chegou ao seu e-mail. Próximo passo: toque em “Resgatar curso agora”.';return;}}
 msg.textContent='Etapa 4 de 4 — Resgatando seu cupom e liberando os 4 módulos. Aguarde nesta tela.';
 const r=await fetch('/api/ticket/resgatar',{method:'POST',headers:{'content-type':'application/json'},
 body:JSON.stringify({email:emailResgate,codigo:codigoUsado,ticket:cupomResgate,codigoModulo:codigoModulo})});
 const d=await r.json();msg.textContent=d.mensagem||(d.erro+' Confira o e-mail e o cupom logo abaixo e tente outra vez.');
 if(d.downloads){document.getElementById('resultadoResgateRevelado').innerHTML=
  '<p class="proximo-passo"><b>Pronto! Curso liberado.</b> Próximo passo: toque em cada módulo abaixo para baixar. Os 4 PDFs também foram enviados para o seu e-mail, um e-mail por módulo.</p>'+
  d.downloads.map(function(x){return '<p><a href="'+x.download+'">Baixar: '+x.titulo+'</a></p>';}).join('');
  document.getElementById('btnResgateRevelado').disabled=true;}}
async function liberar(){msg.textContent='Revelando seu cupom e enviando uma cópia para o seu e-mail…';
 const r=await fetch('/api/compartilhar/liberar',{method:'POST',headers:{'content-type':'application/json'},
 body:JSON.stringify({email:email.value,codigo:codigo.value,facebook:cliquesFacebook,instagram:cliquesInstagram})});
 const d=await r.json();msg.textContent=d.mensagem||d.erro;
 if(d.cupom){codigoResgateReveladoEnviado=false;
  document.getElementById('resultado').innerHTML=
  '<div class="cupom"><p><b>Etapa 4 de 4 — Seu cupom foi revelado.</b></p>'+
  '<p>Ele também foi enviado para o seu e-mail. Copie o cupom abaixo:</p>'+
  '<input class="cupom-copiavel" id="cupomRevelado" readonly value="'+d.cupom+'" aria-label="Seu cupom">'+
  '<button type="button" onclick="copiarCupomRevelado()">Copiar cupom</button></div>'+
  '<div class="login-cupom"><p><b>Agora entre para resgatar seu curso.</b></p>'+
  '<p class="proximo-passo"><b>Próximo passo:</b> confira seu e-mail, copie seu cupom na caixa abaixo e toque em “Resgatar curso agora”. Como seu e-mail já foi confirmado nesta tela, não será pedido outro código.</p>'+
  '<input type="email" id="emailResgateRevelado" placeholder="e-mail" autocomplete="email" value="'+(d.email||email.value)+'">'+
  '<input type="text" id="cupomResgateRevelado" placeholder="Copie seu cupom aqui" autocomplete="off" style="text-transform:uppercase" value="'+d.cupom+'">'+
  '<input type="text" id="codigoResgateRevelado" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="Código de 6 dígitos enviado ao seu e-mail" style="display:none">'+
  '<button id="btnResgateRevelado" type="button" onclick="resgatarCupomRevelado()" style="font-size:26px;padding:22px">Resgatar curso agora</button>'+
  '<div id="resultadoResgateRevelado"></div></div>';
  document.getElementById('btnLiberar').disabled=true;
  document.getElementById('resultado').scrollIntoView({behavior:'smooth'});}}
</script></body></html>`;
