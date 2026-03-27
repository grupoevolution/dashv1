const router = require('express').Router();
const { db } = require('../db/database');
const auth = require('../middleware/auth');

router.use(auth);

// ── Helpers de data Brasília ──
function dateRange(periodo, di, df) {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  const pad = n => String(n).padStart(2,'0');
  const fmt = d => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
  let ini, fim = fmt(now);
  switch(periodo) {
    case 'hoje':      ini = fim; break;
    case 'ontem':     { const y=new Date(now);y.setDate(y.getDate()-1);ini=fmt(y);fim=fmt(y);break; }
    case '7d':        { const d=new Date(now);d.setDate(d.getDate()-7);ini=fmt(d);break; }
    case '15d':       { const d=new Date(now);d.setDate(d.getDate()-15);ini=fmt(d);break; }
    case '30d':       { const d=new Date(now);d.setDate(d.getDate()-30);ini=fmt(d);break; }
    case '60d':       { const d=new Date(now);d.setDate(d.getDate()-60);ini=fmt(d);break; }
    case '90d':       { const d=new Date(now);d.setDate(d.getDate()-90);ini=fmt(d);break; }
    case 'mes_atual': ini=`${now.getFullYear()}-${pad(now.getMonth()+1)}-01`;break;
    case 'custom':    ini=di||fmt(now);fim=df||fmt(now);break;
    default:          { const d=new Date(now);d.setDate(d.getDate()-30);ini=fmt(d); }
  }
  return { ini, fim };
}

function whereBase(ini, fim, plataforma, alias='') {
  const p = alias ? alias+'.' : '';
  let sql = `${p}data_venda BETWEEN ? AND ? AND ${p}status='aprovado'`;
  const params = [ini, fim];
  if (plataforma) { sql += ` AND ${p}plataforma=?`; params.push(plataforma); }
  return { sql, params };
}

// GET /api/dashboard/resumo
router.get('/resumo', (req, res) => {
  const { periodo='30d', data_inicio, data_fim, plataforma } = req.query;
  const { ini, fim } = dateRange(periodo, data_inicio, data_fim);
  const { sql, params } = whereBase(ini, fim, plataforma);

  const kpis = db.prepare(`
    SELECT SUM(valor_bruto) as fat_bruto, SUM(valor_liquido) as fat_liquido,
           COUNT(*) as total_vendas, AVG(valor_bruto) as ticket_medio
    FROM vendas WHERE ${sql}
  `).get(...params);

  const reimb = db.prepare(`
    SELECT COUNT(*) as qtd, SUM(valor_bruto) as valor
    FROM vendas WHERE data_venda BETWEEN ? AND ? AND status='reembolsado'
    ${plataforma ? 'AND plataforma=?' : ''}
  `).get(...(plataforma ? [ini, fim, plataforma] : [ini, fim]));

  const gastos = db.prepare(`SELECT SUM(valor) as total FROM gastos_ads WHERE data_gasto BETWEEN ? AND ?`).get(ini, fim);

  // Por categoria (novo) — com nome do canal específico quando tiver plano
  const porCategoria = db.prepare(`
    SELECT
      COALESCE(cat.nome, 'Sem categoria') as categoria,
      COALESCE(cat.tipo, 'organico') as tipo,
      cat.id as categoria_id,
      COUNT(*) as vendas,
      SUM(v.valor_bruto) as faturamento,
      AVG(v.valor_bruto) as ticket
    FROM vendas v
    LEFT JOIN categorias cat ON v.categoria_id = cat.id
    WHERE ${sql.replace(/data_venda/g,'v.data_venda').replace(/status=/g,'v.status=').replace(/plataforma=/g,'v.plataforma=')}
    GROUP BY COALESCE(v.categoria_id, -1)
    ORDER BY faturamento DESC
  `).all(...params);

  // Por oferta/canal detalhado
  const porOferta = db.prepare(`
    SELECT
      CASE
        WHEN pl.id IS NOT NULL THEN pl.nome
        WHEN o.id IS NOT NULL THEN o.nome || ' (Geral)'
        WHEN cat.id IS NOT NULL THEN cat.nome || ' Geral'
        ELSE 'Sem canal'
      END as oferta,
      COALESCE(cat.tipo, o.tipo, 'organico') as tipo,
      COALESCE(cat.nome, 'Sem categoria') as categoria,
      COUNT(*) as vendas,
      SUM(v.valor_bruto) as faturamento,
      AVG(v.valor_bruto) as ticket
    FROM vendas v
    LEFT JOIN planos pl ON v.plano_id = pl.id
    LEFT JOIN ofertas o ON v.oferta_id = o.id
    LEFT JOIN categorias cat ON v.categoria_id = cat.id
    WHERE ${sql.replace(/data_venda/g,'v.data_venda').replace(/status=/g,'v.status=').replace(/plataforma=/g,'v.plataforma=')}
    GROUP BY COALESCE(v.plano_id,-1), COALESCE(v.oferta_id,-1), COALESCE(v.categoria_id,-1)
    ORDER BY faturamento DESC
  `).all(...params);

  const porPlataforma = db.prepare(`
    SELECT plataforma, COUNT(*) as vendas, SUM(valor_bruto) as faturamento
    FROM vendas WHERE ${sql} GROUP BY plataforma ORDER BY faturamento DESC
  `).all(...params);

  const porMetodo = db.prepare(`
    SELECT CASE
        WHEN LOWER(metodo_pagamento)='pix' THEN 'pix'
        WHEN LOWER(metodo_pagamento)='boleto' THEN 'boleto'
        ELSE 'cartao'
      END as metodo,
      COUNT(*) as qtd, SUM(valor_bruto) as valor
    FROM vendas WHERE ${sql} GROUP BY metodo ORDER BY qtd DESC
  `).all(...params);

  const fatBruto = kpis.fat_bruto || 0;
  const imposto  = fatBruto * 0.06;
  const fatLiq   = fatBruto - imposto - (reimb.valor || 0);
  const lucro    = fatLiq - (gastos.total || 0);

  res.json({
    periodo: { ini, fim },
    fat_bruto: fatBruto, fat_liquido: fatLiq,
    lucro_bruto: fatLiq, lucro_liquido: lucro, imposto,
    total_vendas: kpis.total_vendas || 0,
    ticket_medio: kpis.ticket_medio || 0,
    reembolsos_qtd: reimb.qtd || 0, reembolsos_valor: reimb.valor || 0,
    gastos_ads: gastos.total || 0,
    por_oferta: porOferta,
    por_categoria: porCategoria,
    por_plataforma: porPlataforma,
    por_metodo: porMetodo,
  });
});

// GET /api/dashboard/grafico-diario
router.get('/grafico-diario', (req, res) => {
  const { periodo='30d', data_inicio, data_fim, plataforma } = req.query;
  const { ini, fim } = dateRange(periodo, data_inicio, data_fim);
  const { sql, params } = whereBase(ini, fim, plataforma);
  const dados = db.prepare(`
    SELECT data_venda as dia, COUNT(*) as vendas, SUM(valor_bruto) as faturamento
    FROM vendas WHERE ${sql} GROUP BY data_venda ORDER BY data_venda
  `).all(...params);
  res.json(dados);
});

// GET /api/dashboard/grafico-plataforma-diario
router.get('/grafico-plataforma-diario', (req, res) => {
  const { periodo='30d', data_inicio, data_fim } = req.query;
  const { ini, fim } = dateRange(periodo, data_inicio, data_fim);
  const dados = db.prepare(`
    SELECT data_venda as dia, plataforma, COUNT(*) as vendas, SUM(valor_bruto) as faturamento
    FROM vendas WHERE data_venda BETWEEN ? AND ? AND status='aprovado'
    GROUP BY data_venda, plataforma ORDER BY data_venda
  `).all(ini, fim);
  res.json(dados);
});

// GET /api/dashboard/grafico-ofertas-diario
router.get('/grafico-ofertas-diario', (req, res) => {
  const { periodo='30d', data_inicio, data_fim, plataforma } = req.query;
  const { ini, fim } = dateRange(periodo, data_inicio, data_fim);
  const { sql, params } = whereBase(ini, fim, plataforma, 'v');
  const dados = db.prepare(`
    SELECT v.data_venda as dia,
      CASE
        WHEN pl.id IS NOT NULL THEN pl.nome
        WHEN o.id IS NOT NULL THEN o.nome || ' (Geral)'
        WHEN cat.id IS NOT NULL THEN cat.nome || ' Geral'
        ELSE 'Sem canal'
      END as oferta,
      COUNT(*) as vendas, SUM(v.valor_bruto) as faturamento
    FROM vendas v
    LEFT JOIN planos pl ON v.plano_id = pl.id
    LEFT JOIN ofertas o ON v.oferta_id = o.id
    LEFT JOIN categorias cat ON v.categoria_id = cat.id
    WHERE ${sql} GROUP BY v.data_venda, COALESCE(v.plano_id,-1), COALESCE(v.oferta_id,-1), COALESCE(v.categoria_id,-1)
    ORDER BY v.data_venda
  `).all(...params);
  res.json(dados);
});

// GET /api/dashboard/comercial
router.get('/comercial', (req, res) => {
  const { periodo='30d', data_inicio, data_fim } = req.query;
  const { ini, fim } = dateRange(periodo, data_inicio, data_fim);

  const afiliados = db.prepare(`
    SELECT COALESCE(v.afiliado_nome, v.afiliado_email, 'Direto') as nome,
      v.afiliado_email as email, COUNT(*) as vendas,
      SUM(v.valor_bruto) as faturamento, AVG(v.valor_bruto) as ticket,
      GROUP_CONCAT(DISTINCT v.plataforma) as plataformas
    FROM vendas v
    INNER JOIN categorias cat ON v.categoria_id = cat.id
    WHERE v.data_venda BETWEEN ? AND ? AND v.status='aprovado' AND cat.tipo='comercial'
    GROUP BY COALESCE(v.afiliado_email, v.afiliado_nome, 'direto')
    ORDER BY faturamento DESC
  `).all(ini, fim);

  const total = db.prepare(`
    SELECT COUNT(*) as vendas, SUM(v.valor_bruto) as faturamento
    FROM vendas v INNER JOIN categorias cat ON v.categoria_id = cat.id
    WHERE v.data_venda BETWEEN ? AND ? AND v.status='aprovado' AND cat.tipo='comercial'
  `).get(ini, fim);

  const ofertasComercial = db.prepare(`
    SELECT o.id, o.nome, o.cod_kiwify, o.cod_ticto, o.cod_lastlink
    FROM ofertas o JOIN categorias cat ON o.categoria_id = cat.id
    WHERE cat.tipo='comercial' AND o.ativo=1
  `).all();

  res.json({
    periodo:{ini,fim}, afiliados,
    total_vendas: total.vendas || 0,
    total_faturamento: total.faturamento || 0,
    ofertas_comercial: ofertasComercial,
  });
});

// GET /api/dashboard/afiliados
router.get('/afiliados', (req, res) => {
  const { periodo='30d', data_inicio, data_fim } = req.query;
  const { ini, fim } = dateRange(periodo, data_inicio, data_fim);

  const afiliados = db.prepare(`
    SELECT COALESCE(afiliado_nome,'—') as nome, afiliado_email as email,
      afiliado_codigo as codigo, COUNT(*) as vendas,
      SUM(valor_bruto) as faturamento, AVG(valor_bruto) as ticket,
      GROUP_CONCAT(DISTINCT plataforma) as plataformas
    FROM vendas
    WHERE data_venda BETWEEN ? AND ? AND status='aprovado' AND afiliado_email IS NOT NULL
    GROUP BY afiliado_email ORDER BY faturamento DESC
  `).all(ini, fim);

  const total = db.prepare(`
    SELECT COUNT(*) as vendas, SUM(valor_bruto) as faturamento
    FROM vendas WHERE data_venda BETWEEN ? AND ? AND status='aprovado' AND afiliado_email IS NOT NULL
  `).get(ini, fim);

  res.json({ afiliados, total_vendas:total.vendas||0, total_faturamento:total.faturamento||0 });
});

// GET /api/dashboard/webhooks-status — inclui último log
router.get('/webhooks-status', (req, res) => {
  const plats = ['kiwify','ticto','lastlink'];
  const status = plats.map(p => {
    const r = db.prepare(`
      SELECT MAX(criado_em) as ultimo, COUNT(*) as total_30d FROM vendas
      WHERE plataforma=? AND data_venda >= date('now','-30 days')
    `).get(p);
    // Último log de webhook
    const log = db.prepare(`
      SELECT payload_resumo, status, criado_em FROM webhook_logs
      WHERE plataforma=? ORDER BY id DESC LIMIT 1
    `).get(p);
    return {
      plataforma: p,
      ultimo_evento: r?.ultimo || null,
      total_30d: r?.total_30d || 0,
      ultimo_log: log || null,
    };
  });
  res.json(status);
});

// GET /api/dashboard/gastos
router.get('/gastos', (req, res) => {
  const { periodo='30d', data_inicio, data_fim } = req.query;
  const { ini, fim } = dateRange(periodo, data_inicio, data_fim);
  res.json(db.prepare(`
    SELECT fonte, SUM(valor) as total, COUNT(*) as registros
    FROM gastos_ads WHERE data_gasto BETWEEN ? AND ?
    GROUP BY fonte ORDER BY total DESC
  `).all(ini, fim));
});

router.post('/gastos', (req, res) => {
  const { fonte, data_gasto, valor, campanha } = req.body;
  if (!fonte || !data_gasto || !valor) return res.status(400).json({ erro: 'fonte, data_gasto e valor obrigatórios' });
  const r = db.prepare('INSERT INTO gastos_ads (fonte,data_gasto,valor,campanha) VALUES (?,?,?,?)').run(fonte, data_gasto, parseFloat(valor), campanha||null);
  res.json({ ok:true, id:r.lastInsertRowid });
});

router.delete('/gastos/:id', (req, res) => {
  db.prepare('DELETE FROM gastos_ads WHERE id=?').run(req.params.id);
  res.json({ ok:true });
});

router.get('/gastos-lista', (req, res) => {
  const { periodo='30d', data_inicio, data_fim } = req.query;
  const { ini, fim } = dateRange(periodo, data_inicio, data_fim);
  res.json(db.prepare(`SELECT * FROM gastos_ads WHERE data_gasto BETWEEN ? AND ? ORDER BY data_gasto DESC`).all(ini, fim));
});

module.exports = router;
