/** 数字员工 · dsh 会话台账（#/workforce · P0-3 组合拼缝，2026-12-28）：
 *  dsh 等 agent 宿主经 x-ybk-session 头归集的模型（/v1/chat/completions）与工具
 *  （/mcp/services/*）调用量按会话聚合——「哪个会话、哪个主体、调了什么、花了多少」一本账。
 *  数据源：GET /api/usage/dsh-sessions?days=（usage.dshSessions 真实聚合，contextId 前缀
 *  dsh-session: 命名空间，与 A2A 协作链区分；空数据空态，零演示数据）。
 *  接入指引：模型桥 base_url 指向实例 /v1（挂载形态 /rq/v1）+ PAT；工具面 dshctl mcp dsh-config
 *  生成 mcp.json 片段；两端携带 x-ybk-session: <dsh 会话 id> 即进本台账。 */
import { api } from '../api.js'
import { icon } from '../icons.js'
import { $, esc, fmtNum, emptyState, sectionHead, tabRow, emptyHint } from '../ui.js'
import rqI18n from '../i18n.js'

export async function renderWorkforce(content, params, ctx) {
  const days = ['7', '30', '90'].includes(params.get('days')) ? params.get('days') : '30'
  content.innerHTML = `<div style="padding:48px;text-align:center;color:var(--text-3)">${esc(rqI18n.t('会话台账加载中…'))}</div>`

  let data = null
  let loadError = null
  try {
    data = await api.get(`/api/usage/dsh-sessions?days=${days}`)
  } catch (error) {
    loadError = error
  }

  content.innerHTML = `
    ${sectionHead({
      label: 'WORKFORCE / DSH SESSIONS',
      title: '数字员工 · dsh 会话',
      extra: 'x-ybk-session 归集的模型与工具调用量按会话聚合 · 模型走 /v1、工具走 /mcp/services · 成本为内部成本参考（零价快照口径）',
    })}
    <div id="workforce-body"></div>`

  const body = $('#workforce-body')
  if (loadError) {
    body.appendChild(emptyState({
      title: loadError.status === 403 ? '无会话台账读取权限' : '会话台账暂不可用',
      desc: loadError.status === 403
        ? '会话台账接口需要 usage.read 权限；如需查看请联系管理员开通。'
        : rqI18n.t('{msg}——/api/usage/dsh-sessions 可能尚未在当前宿主部署。', { msg: loadError.message }),
      actionText: '重试',
      onAction: () => ctx.rerender(),
      icon: 'bot',
    }))
    return
  }

  const sessions = data?.sessions ?? []
  const tabs = tabRow([
    { key: '7', label: '近 7 天' },
    { key: '30', label: '近 30 天' },
    { key: '90', label: '近 90 天' },
  ], days, (key) => { location.hash = `#/workforce?days=${key}` })
  const tabsMount = document.createElement('div')
  tabsMount.appendChild(tabs)

  // 汇总条（诚实口径：流式调用上游未回 usage 时只有 calls 米、token 如实为 0）
  const totalCalls = sessions.reduce((sum, row) => sum + Number(row.calls || 0), 0)
  const totalTokens = sessions.reduce((sum, row) => sum + Number(row.inputTokens || 0) + Number(row.outputTokens || 0), 0)
  const totalCost = sessions.reduce((sum, row) => sum + Number(row.cost_cents || 0), 0)
  const chips = `
    <div class="card card-pad mb-20" style="display:flex;gap:32px;flex-wrap:wrap">
      <div><div class="fs-12 text-3">${esc(rqI18n.t('会话数'))}</div><div class="tnum mono" style="font-size:22px;font-weight:600">${fmtNum(sessions.length)}</div></div>
      <div><div class="fs-12 text-3">${esc(rqI18n.t('总调用'))}</div><div class="tnum mono" style="font-size:22px;font-weight:600">${fmtNum(totalCalls)}</div></div>
      <div><div class="fs-12 text-3">${esc(rqI18n.t('总 tokens（输入+输出）'))}</div><div class="tnum mono" style="font-size:22px;font-weight:600">${fmtNum(totalTokens)}</div></div>
      <div><div class="fs-12 text-3">${esc(rqI18n.t('成本参考（元）'))}</div><div class="tnum mono" style="font-size:22px;font-weight:600">${(totalCost / 100).toFixed(2)}</div></div>
    </div>`

  body.innerHTML = `
    ${tabsMount.outerHTML}
    ${chips}
    ${sessions.length ? `
      <div class="card card-pad">
        <table class="tbl">
          <thead><tr>
            <th>${esc(rqI18n.t('会话'))}</th><th>${esc(rqI18n.t('主体'))}</th><th>${esc(rqI18n.t('资源'))}</th>
            <th style="text-align:right">${esc(rqI18n.t('事件'))}</th><th style="text-align:right">${esc(rqI18n.t('调用'))}</th>
            <th style="text-align:right">${esc(rqI18n.t('输入 tokens'))}</th><th style="text-align:right">${esc(rqI18n.t('输出 tokens'))}</th>
            <th style="text-align:right">${esc(rqI18n.t('成本参考（元）'))}</th><th>${esc(rqI18n.t('最近活跃'))}</th>
          </tr></thead>
          <tbody>
            ${sessions.map((row) => `
              <tr>
                <td><div class="col-strong mono fs-12" title="${esc(row.contextId)}">${esc(row.contextId.replace(/^dsh-session:/, ''))}</div></td>
                <td><div class="col-sub mono fs-12">${esc(row.subjects.join('、') || '—')}</div></td>
                <td><div class="col-sub mono fs-12" title="${esc(row.resources.join('、'))}">${esc(row.resources.length ? row.resources.map((item) => item.replace(/^(model|mcp):/, '')).join('、') : '—')}</div></td>
                <td class="tnum mono fs-12" style="text-align:right">${fmtNum(row.events)}</td>
                <td class="tnum mono fs-12" style="text-align:right">${fmtNum(row.calls)}</td>
                <td class="tnum mono fs-12" style="text-align:right">${fmtNum(row.inputTokens)}</td>
                <td class="tnum mono fs-12" style="text-align:right">${fmtNum(row.outputTokens)}</td>
                <td class="tnum mono fs-12" style="text-align:right">${(Number(row.cost_cents || 0) / 100).toFixed(2)}</td>
                <td><div class="col-sub fs-12">${esc(String(row.lastAt).replace('T', ' ').slice(0, 19))}</div></td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>` : emptyHint(rqI18n.t('暂无会话调用——dsh 侧携带 x-ybk-session 头的模型（/v1/chat/completions）与工具（/mcp/services/*）调用会自动进本台账；接入配方见 dshctl mcp dsh-config 与部署指南第三节'))}
    <div class="card card-pad mt-20">
      ${sectionHead({ label: 'WIRING', title: '接入配方', extra: '让 dsh 会话进台账的三步' })}
      <div style="display:grid;gap:10px;font-size:13px;line-height:1.8;color:var(--text-2)">
        <div>${icon('route', 14)} <b>${esc(rqI18n.t('模型桥'))}</b>：dsh 模型配置 base_url 指向本实例 <span class="mono fs-12">/v1</span>（挂载形态 <span class="mono fs-12">/rq/v1</span>），api_key 用个人接入令牌（「我的接入」签发，仅限本人）。</div>
        <div>${icon('plug', 14)} <b>${esc(rqI18n.t('工具面'))}</b>：<span class="mono fs-12">dshctl mcp dsh-config &lt;服务ID或slug&gt;</span> 生成 mcp.json 片段，粘进 dsh 的 MCP 配置。</div>
        <div>${icon('flow', 14)} <b>${esc(rqI18n.t('会话归集'))}</b>：调用头带 <span class="mono fs-12">x-ybk-session: &lt;dsh 会话 id&gt;</span>，调用量即按会话落账；机器实例可用 client-credentials 令牌（2h，到期重换）。</div>
      </div>
    </div>`
}
