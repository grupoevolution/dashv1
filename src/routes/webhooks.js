const router = require('express').Router();
const { db } = require('../db/database');

// ── Helpers de horário Brasília ──
function agoraBrasilia() {
  return new Date().toLocaleString('sv-SE', { timeZone: 'America/Sao_Paulo' }).replace('T', ' ');
}
function dataBrasilia() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
}

// ── Registra log do último evento ──
function logWebhook(plataforma, resumo, status = 'ok') {
  try {
    db.prepare('INSERT INTO webhook_logs (plataforma, status, payload_resumo, criado_em) VALUES (?,?,?,?)')
      .run(plataforma, status, resumo, agoraBrasilia());
    // Mantém só os últimos 100 logs por plataforma
    db.prepare(`DELETE FROM webhook_logs WHERE plataforma=? AND id NOT IN (
      SELECT id FROM webhook_logs WHERE plataforma=? ORDER BY id DESC LIMIT 100
    )`).run(plataforma, plataforma);
  } catch(e) { console.error('Log webhook:', e.message); }
}

// ── Resolução de oferta/plano/categoria ──
// Prioridade: 1) plano específico pelo código  2) oferta-pai pelo código  3) null
function resolverVinculo(plataforma, codigo, afiliadoEmail) {
  const campo = plataforma === 'kiwify' ? 'cod_kiwify'
              : plataforma === 'ticto'   ? 'cod_ticto'
              : plataforma === 'lastlink'? 'cod_lastlink' : null;

  if (campo && codigo) {
    const cod = String(codigo).trim();

    // 1. Tenta plano específico
    const plano = db.prepare(`SELECT p.id as plano_id, p.oferta_id, o.categoria_id, o.tipo
      FROM planos p JOIN ofertas o ON p.oferta_id = o.id
      WHERE p.${campo}=? AND p.ativo=1 LIMIT 1`).get(cod);
    if (plano) return {
      plano_id: plano.plano_id,
      oferta_id: plano.oferta_id,
      categoria_id: plano.categoria_id || getCategoriaByTipo(plano.tipo),
    };

    // 2. Tenta oferta-pai
    const oferta = db.prepare(`SELECT id, categoria_id, tipo FROM ofertas WHERE ${campo}=? AND ativo=1 LIMIT 1`).get(cod);
    if (oferta) return {
      plano_id: null,
      oferta_id: oferta.id,
      categoria_id: oferta.categoria_id || getCategoriaByTipo(oferta.tipo),
    };
  }

  // 3. Afiliado/vendedor cadastrado
  if (afiliadoEmail) {
    const isVendedor = db.prepare("SELECT id FROM vendedores WHERE email=? AND ativo=1").get(String(afiliadoEmail).toLowerCase().trim());
    if (isVendedor) {
      const cat = db.prepare("SELECT id FROM categorias WHERE tipo='comercial' AND ativo=1 LIMIT 1").get();
      return { plano_id: null, oferta_id: null, categoria_id: cat?.id || null };
    }
    const cat = db.prepare("SELECT id FROM categorias WHERE tipo='afiliado' AND ativo=1 LIMIT 1").get();
    return { plano_id: null, oferta_id: null, categoria_id: cat?.id || null };
  }

  return { plano_id: null, oferta_id: null, categoria_id: null };
}

function getCategoriaByTipo(tipo) {
  const cat = db.prepare("SELECT id FROM categorias WHERE tipo=? AND ativo=1 LIMIT 1").get(tipo || 'organico');
  return cat?.id || null;
}

function salvarVenda(dados) {
  return db.prepare(`
    INSERT INTO vendas (
      plataforma, evento, oferta_id, plano_id, categoria_id,
      codigo_externo, nome_externo,
      valor_bruto, valor_liquido, metodo_pagamento, status,
      utm_source, utm_medium, utm_campaign, utm_content, src,
      comprador_nome, comprador_email, comprador_fone,
      afiliado_nome, afiliado_email, afiliado_codigo,
      vendedor_nome, vendedor_email, vendedor_codigo,
      payload_raw, data_venda, criado_em
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    dados.plataforma, dados.evento,
    dados.oferta_id || null, dados.plano_id || null, dados.categoria_id || null,
    dados.codigo_externo || null, dados.nome_externo || null,
    dados.valor_bruto || 0, dados.valor_liquido || 0,
    dados.metodo_pagamento || null, dados.status || 'aprovado',
    dados.utm_source || null, dados.utm_medium || null,
    dados.utm_campaign || null, dados.utm_content || null, dados.src || null,
    dados.comprador_nome || null, dados.comprador_email || null, dados.comprador_fone || null,
    dados.afiliado_nome || null, dados.afiliado_email || null, dados.afiliado_codigo || null,
    dados.vendedor_nome || null, dados.vendedor_email || null, dados.vendedor_codigo || null,
    dados.payload_raw || null,
    dados.data_venda || dataBrasilia(),
    agoraBrasilia()
  );
}

// ── KIWIFY ──
// Kiwify: identificação pelo nome do produto (cod_kiwify = nome exato do produto)
router.post('/kiwify', (req, res) => {
  try {
    const body = req.body;
    const evento = body.event || body.webhook_event || 'unknown';
    const eventosValidos = ['order_approved','order_complete','order.approved','compra_aprovada'];
    if (!eventosValidos.includes(evento))
      return res.json({ ok: true, ignorado: true });

    const d = body.data || body;
    const nomeProduto = d?.product?.name || d?.product_name || null;
    const afiliadoEmail = d?.affiliate?.email || null;
    const vinculo = resolverVinculo('kiwify', nomeProduto, afiliadoEmail);

    const metodo = (d?.payment?.payment_method || '').toLowerCase();
    const metodoPag = metodo.includes('credit') ? 'cartao' : metodo.includes('pix') ? 'pix' : metodo.includes('boleto') ? 'boleto' : metodo || null;

    salvarVenda({
      plataforma: 'kiwify', evento,
      ...vinculo,
      codigo_externo: d?.product?.id || null,
      nome_externo: nomeProduto,
      valor_bruto: parseFloat(d?.order_value || d?.value || 0),
      valor_liquido: parseFloat(d?.net_value || d?.order_value || 0),
      metodo_pagamento: metodoPag,
      utm_source: d?.utm_source || d?.tracking?.utm_source || null,
      utm_medium: d?.utm_medium || d?.tracking?.utm_medium || null,
      utm_campaign: d?.utm_campaign || d?.tracking?.utm_campaign || null,
      utm_content: d?.utm_content || d?.tracking?.utm_content || null,
      src: d?.src || d?.tracking?.src || null,
      comprador_nome: d?.customer?.name || d?.buyer?.name || null,
      comprador_email: d?.customer?.email || d?.buyer?.email || null,
      comprador_fone: d?.customer?.phone || d?.buyer?.phone || null,
      afiliado_nome: d?.affiliate?.name || null,
      afiliado_email: afiliadoEmail,
      afiliado_codigo: d?.affiliate?.id || null,
      vendedor_nome: d?.producer?.name || null,
      vendedor_email: d?.producer?.email || null,
      vendedor_codigo: d?.producer?.id || null,
      payload_raw: JSON.stringify(body),
    });

    logWebhook('kiwify', `${nomeProduto || 'produto'} — R$${parseFloat(d?.order_value||0).toFixed(2)}`);
    res.json({ ok: true, plataforma: 'kiwify' });
  } catch(e) {
    console.error('Webhook Kiwify:', e.message);
    logWebhook('kiwify', 'Erro: ' + e.message, 'erro');
    res.status(500).json({ erro: 'Erro interno' });
  }
});

// ── TICTO ──
// Ticto v2: identificação pelo item.offer_code (código do plano)
router.post('/ticto', (req, res) => {
  try {
    const body = req.body;

    // Suporte a v1 e v2
    const version = body.version || '1.0';
    let tipo, statusVenda, item, tracking, customer, affiliates, order;

    if (version === '2.0') {
      // Ticto v2
      statusVenda = body.status;
      const statusValidos = ['authorized'];
      if (!statusValidos.includes(statusVenda))
        return res.json({ ok: true, ignorado: true });

      item = body.item || {};
      tracking = body.tracking || {};
      customer = body.customer || {};
      affiliates = body.affiliates || [];
      order = body.order || {};

      const offerCode = item.offer_code || String(item.offer_id || '');
      const afiliadoEmail = affiliates[0]?.email || null;
      const vinculo = resolverVinculo('ticto', offerCode, afiliadoEmail);

      const metodo = (body.payment_method || '').toLowerCase();
      const metodoPag = metodo.includes('credit') ? 'cartao' : metodo === 'pix' ? 'pix' : metodo.includes('bank') ? 'boleto' : metodo || null;

      const valorBruto = (order.paid_amount || item.amount || 0) / 100;

      salvarVenda({
        plataforma: 'ticto', evento: 'authorized_v2',
        ...vinculo,
        codigo_externo: offerCode,
        nome_externo: item.offer_name || item.product_name || null,
        valor_bruto: valorBruto,
        valor_liquido: (body.producer?.amount || order.paid_amount || 0) / 100,
        metodo_pagamento: metodoPag,
        utm_source: tracking.utm_source !== 'Não Informado' ? tracking.utm_source : null,
        utm_medium: tracking.utm_medium !== 'Não Informado' ? tracking.utm_medium : null,
        utm_campaign: tracking.utm_campaign !== 'Não Informado' ? tracking.utm_campaign : null,
        utm_content: tracking.utm_content !== 'Não Informado' ? tracking.utm_content : null,
        src: tracking.src !== 'Não Informado' ? tracking.src : null,
        comprador_nome: customer.name || null,
        comprador_email: customer.email || null,
        comprador_fone: customer.phone ? `${customer.phone.ddd}${customer.phone.number}` : null,
        afiliado_nome: affiliates[0]?.name || null,
        afiliado_email: afiliadoEmail,
        afiliado_codigo: affiliates[0]?.id ? String(affiliates[0].id) : null,
        payload_raw: JSON.stringify(body),
      });

      logWebhook('ticto', `${item.offer_name||item.product_name||'produto'} — R$${valorBruto.toFixed(2)}`);
      return res.json({ ok: true, plataforma: 'ticto', version: '2.0' });

    } else {
      // Ticto v1 (legado)
      tipo = body.tipo || body.event || body.type || 'unknown';
      const validos = ['purchase.approved','venda.aprovada','order.approved','PURCHASE_APPROVED'];
      if (!validos.some(e => e.toLowerCase() === tipo.toLowerCase()))
        return res.json({ ok: true, ignorado: true });

      const v = body.venda || body.data || body;
      const prodCodigo = String(v?.produto_id || v?.product_id || '');
      const afiliadoEmail = v?.afiliado?.email || v?.affiliate?.email || null;
      const vinculo = resolverVinculo('ticto', prodCodigo, afiliadoEmail);

      const metodo = (v?.forma_pagamento || '').toLowerCase();
      const metodoPag = metodo.includes('cart') ? 'cartao' : metodo.includes('pix') ? 'pix' : metodo.includes('boleto') ? 'boleto' : metodo || null;

      salvarVenda({
        plataforma: 'ticto', evento: tipo,
        ...vinculo,
        codigo_externo: prodCodigo,
        nome_externo: v?.produto_nome || null,
        valor_bruto: parseFloat(v?.valor || v?.amount || 0),
        valor_liquido: parseFloat(v?.valor_liquido || v?.valor || 0),
        metodo_pagamento: metodoPag,
        utm_source: v?.utm_source || null,
        utm_medium: v?.utm_medium || null,
        utm_campaign: v?.utm_campaign || null,
        src: v?.src || null,
        comprador_nome: v?.cliente?.nome || v?.customer?.name || null,
        comprador_email: v?.cliente?.email || v?.customer?.email || null,
        comprador_fone: v?.cliente?.telefone || v?.customer?.phone || null,
        afiliado_nome: v?.afiliado?.nome || null,
        afiliado_email: afiliadoEmail,
        afiliado_codigo: v?.afiliado?.id ? String(v.afiliado.id) : null,
        payload_raw: JSON.stringify(body),
      });

      logWebhook('ticto', `${v?.produto_nome||'produto'} — R$${parseFloat(v?.valor||0).toFixed(2)}`);
      return res.json({ ok: true, plataforma: 'ticto', version: '1.0' });
    }
  } catch(e) {
    console.error('Webhook Ticto:', e.message);
    logWebhook('ticto', 'Erro: ' + e.message, 'erro');
    res.status(500).json({ erro: 'Erro interno' });
  }
});

// ── LASTLINK ──
router.post('/lastlink', (req, res) => {
  try {
    const body = req.body;
    const evento = body.event_type || body.event || body.tipo || 'unknown';
    const validos = ['sale_approved','sale.approved','purchase_approved','SALE_APPROVED'];
    if (!validos.some(e => e.toLowerCase() === evento.toLowerCase()))
      return res.json({ ok: true, ignorado: true });

    const s = body.sale || body.data || body;
    const nomeProduto = s?.product_name || s?.produto_nome || null;
    const afiliadoEmail = s?.affiliate?.email || null;
    const vinculo = resolverVinculo('lastlink', nomeProduto, afiliadoEmail);

    const valorBruto = parseFloat(s?.amount || s?.valor || 0) / 100;
    const metodo = (s?.payment_type || '').toLowerCase();
    const metodoPag = metodo.includes('credit') || metodo.includes('card') ? 'cartao' : metodo.includes('pix') ? 'pix' : metodo.includes('bole') ? 'boleto' : metodo || null;

    salvarVenda({
      plataforma: 'lastlink', evento,
      ...vinculo,
      codigo_externo: s?.product_id || null,
      nome_externo: nomeProduto,
      valor_bruto: valorBruto,
      valor_liquido: parseFloat(s?.net_amount || 0) / 100 || valorBruto * 0.9,
      metodo_pagamento: metodoPag,
      utm_source: s?.utm_source || null,
      utm_medium: s?.utm_medium || null,
      utm_campaign: s?.utm_campaign || null,
      src: s?.src || null,
      comprador_nome: s?.customer?.name || null,
      comprador_email: s?.customer?.email || null,
      comprador_fone: s?.customer?.phone || null,
      afiliado_nome: s?.affiliate?.name || null,
      afiliado_email: afiliadoEmail,
      afiliado_codigo: s?.affiliate?.id || null,
      payload_raw: JSON.stringify(body),
    });

    logWebhook('lastlink', `${nomeProduto||'produto'} — R$${valorBruto.toFixed(2)}`);
    res.json({ ok: true, plataforma: 'lastlink' });
  } catch(e) {
    console.error('Webhook Lastlink:', e.message);
    logWebhook('lastlink', 'Erro: ' + e.message, 'erro');
    res.status(500).json({ erro: 'Erro interno' });
  }
});

module.exports = router;
